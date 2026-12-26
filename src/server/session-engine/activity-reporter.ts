import { observeRuntimeActivity } from '../session-core/activity-change';
import type { observeMatterBlock } from '../matter/runtime';
import { timingSafeEqual } from 'node:crypto';
import type { SessionCompletionStatus } from '../../shared/sessionCompletion';
import { managementApi } from '../utils/management-api-client';
import { projectSessionActivity } from './observation';
import { memoryRefreshTracker } from './memory-refresh';
import type { ActiveTurnOriginKind, QueuedWorkSnapshot, SessionEngine } from './types';
import { createProductionNetworkResume, messageErrorText } from './network-resume';

type ActivityReport = 'running' | 'waiting_for_user' | 'idle' | SessionCompletionStatus;

export interface SessionActivityPayload {
  activity: ActivityReport;
  turnOrigin?: ActiveTurnOriginKind;
  turnId?: string;
  matterGrant?: string;
  queuedMessages?: QueuedWorkSnapshot[];
}

export interface SessionActivityDetails {
  monotonicVersion?: number;
  busyReasons?: string[];
  turnId?: string;
  matterGrant?: string;
  queuedMessages?: QueuedWorkSnapshot[];
}

/**
 * Report a detached external CLI child process (`-cli_pgid` on POSIX) to Rust
 * so ISS-021 1A egress retirement can directly SIGKILL the independent process
 * group without leaving escaped children. Fire-and-forget; never blocks turns.
 */
export async function reportExternalCliProcess(
  pid: number | undefined,
  action: 'register' | 'unregister',
): Promise<boolean> {
  if (!pid || pid <= 0) return true;
  const token = activityToken;
  if (!token) return true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await managementApi('/api/session/runtime-process', 'POST', { pid, action }, {
        timeoutMs: 1_500,
        sessionActivityToken: token,
      });
      if (result.ok === true) return true;
    } catch {
      // retry below
    }
  }
  console.warn(`[session-activity] Rust did not accept runtime-process ${action} for pid ${pid}`);
  return false;
}

/**
 * Register a freshly spawned detached external CLI child before the caller may
 * proceed with its session handshake. Registration is awaited and retried; if
 * Rust still refuses (e.g. egress park raced the spawn), the child is killed
 * synchronously and the caller must abort startup. This closes the old
 * fire-and-forget window where a late child escaped egress retirement.
 */
export async function registerExternalCliProcessOrTerminate(
  pid: number | undefined,
  terminate: () => void,
  label = 'external CLI',
): Promise<boolean> {
  if (!pid || pid <= 0) return true;
  const registered = await reportExternalCliProcess(pid, 'register');
  if (registered) return true;
  console.warn(`[session-activity] Terminating ${label} pid ${pid}: runtime-process registration failed`);
  try {
    terminate();
  } catch (error) {
    console.warn(`[session-activity] Failed to terminate unregistered ${label} pid ${pid}`, error);
  }
  return false;
}

let activityToken = process.env.AGENTEAM_SESSION_ACTIVITY_TOKEN;
// This capability belongs to the host Sidecar, never to a Runtime child,
// MCP server or command launched by an Agent.
delete process.env.AGENTEAM_SESSION_ACTIVITY_TOKEN;

/**
 * The Session activity credential currently bound to this Sidecar, for other
 * host-side reporters (usage ledger) that must let Rust resolve the Product
 * Session instead of naming it in the payload. Undefined in Global Sidecars.
 * During a rebind the old credential still resolves to the source Session in
 * Rust until the rebind commits, which is the Session that owned the turn.
 */
export function currentSessionActivityToken(): string | undefined {
  return activityToken;
}

let registeredExecutionTurnIdGetter: (() => string | undefined) | null = null;

/**
 * Read-only accessor for the currently registered SessionEngine's active
 * execution turn ID. Avoids any circular import from inbox handlers back to
 * `session-engine/index.ts`.
 */
export function getRegisteredExecutionTurnId(): string | undefined {
  try {
    const raw = registeredExecutionTurnIdGetter?.();
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function __resetRegisteredExecutionTurnIdForTest(): void {
  registeredExecutionTurnIdGetter = null;
}

const TRANSITION_EVENTS = /^(?:chat:(?:status|message-complete|message-stopped|message-error)|(?:permission|ask-user-question|enter-plan-mode|exit-plan-mode):(?:request|expired))$/;

export function createSessionActivityReporter(
  getEngine: () => Pick<SessionEngine, 'getLiveSessionState' | 'getSessionCompletionTerminal'>
    & Partial<Pick<SessionEngine, 'getCurrentTurnOrigin' | 'getActiveMatterGrant' | 'getExecutionTurnId' | 'getCurrentTurnIdentity' | 'getQueuedWorkSnapshot'>>,
  send: (activity: ActivityReport, turnOrigin?: ActiveTurnOriginKind, details?: SessionActivityDetails) => Promise<void>,
  options?: { canSample: () => boolean; previousTerminalId?: string; refreshEpoch?: () => number },
): (() => void) & { flush: () => Promise<void> } {
  let lastTerminalTurnId = options?.previousTerminalId;
  let sequence = 0;
  let ackedReport: string | undefined;
  let pendingReport: string | undefined;
  let sampleValid = false;
  let scheduled = false;
  let inFlight = Promise.resolve();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 250;
  let failedKey: string | undefined;

  registeredExecutionTurnIdGetter = () => {
    const engine = getEngine();
    return engine.getExecutionTurnId?.() ?? engine.getCurrentTurnIdentity?.()?.queueId ?? undefined;
  };

  const sampleNow = (force = false): void => {
    sampleValid = false;
    if (options && !options.canSample()) return;
    try {
      const engine = getEngine();
      const liveState = engine.getLiveSessionState();
      const live = projectSessionActivity(liveState);
      const terminal = engine.getSessionCompletionTerminal();
      let report: ActivityReport;
      let terminalTurnId: string | undefined;
      if (live === 'waiting_user_action') report = 'waiting_for_user';
      else if (live === 'running') report = 'running';
      else if (terminal && terminal.turnId !== lastTerminalTurnId) {
        terminalTurnId = terminal.turnId;
        report = terminal.status;
      } else {
        report = 'idle';
      }
      const active = report === 'running' || report === 'waiting_for_user';
      const turnOrigin: ActiveTurnOriginKind | undefined =
        active ? (engine.getCurrentTurnOrigin?.() ?? undefined) : undefined;
      const turnId: string | undefined = active
        ? (engine.getExecutionTurnId?.() ?? engine.getCurrentTurnIdentity?.()?.queueId ?? undefined)
        : terminalTurnId;
      const queuedMessages = engine.getQueuedWorkSnapshot?.();
      const matterGrant = turnOrigin === 'im_private' ? engine.getActiveMatterGrant?.() : undefined;
      const busyReasons = [];
      if (liveState.isBusy || liveState.sessionState === 'starting' || liveState.sessionState === 'running') busyReasons.push('runtime');
      if (liveState.hasBackgroundWork) busyReasons.push('background');
      if (queuedMessages?.length) busyReasons.push('queue');
      const key = JSON.stringify([report, turnOrigin, turnId, queuedMessages, matterGrant, busyReasons, options?.refreshEpoch?.()]);
      sampleValid = true;
      if (!options?.refreshEpoch?.() && !force && sequence === 0 && report === 'idle' && queuedMessages === undefined) return;
      if (key === pendingReport || key === ackedReport) return;
      if (key !== failedKey) retryDelay = 250;
      if (retry) clearTimeout(retry);
      retry = undefined;
      const seq = ++sequence;
      ackedReport = undefined;
      pendingReport = key;
      const details: SessionActivityDetails = options ? { monotonicVersion: seq, busyReasons } : {};
      if (turnId !== undefined) details.turnId = turnId;
      if (matterGrant) details.matterGrant = matterGrant;
      if (queuedMessages !== undefined) details.queuedMessages = queuedMessages;
      const hasDetails = options !== undefined || turnId !== undefined || queuedMessages !== undefined;
      // Serialize reports so an older request cannot arrive after a newer
      // state for this same generation. Failure never gates a turn.
      inFlight = inFlight.then(async () => {
        if (hasDetails) await send(report, turnOrigin, details);
        else if (turnOrigin !== undefined) await send(report, turnOrigin);
        else await send(report);
        if (seq === sequence) {
          failedKey = undefined;
          retryDelay = 250;
          ackedReport = key;
          if (terminalTurnId) lastTerminalTurnId = terminalTurnId;
        }
      }).catch(() => {
        if (seq !== sequence) return;
        if (options && !options.canSample()) return;
        if (failedKey !== key) console.warn('[session-activity] Activity acknowledgement unavailable');
        failedKey = key;
        // A retired generation can never acknowledge its final snapshot. Leave
        // it unacknowledged so an explicit flush still retries and fails closed.
        if (!active && retryDelay >= 10_000) return;
        // Re-read live state under the original credential. A newer sample
        // supersedes this retry, including a terminal followed by a new turn.
        retry = setTimeout(() => {
          retry = undefined;
          if (seq === sequence) sampleNow(true);
        }, retryDelay);
        retry.unref?.();
        retryDelay = Math.min(10_000, retryDelay * 2);
      }).finally(() => {
        if (seq === sequence) pendingReport = undefined;
      });
    } catch (error) {
      console.warn('[session-activity] Could not read Runtime activity', error);
    }
  };

  const trigger = (() => {
    // Runtime broadcasts and request-map mutations can have several
    // synchronous edges in one operation. Sample their settled live facts.
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      sampleNow();
    });
  }) as (() => void) & { flush: () => Promise<void> };

  trigger.flush = async () => {
    scheduled = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      sampleNow(true);
      const seq = sequence;
      await inFlight;
      if (sampleValid && sequence === seq && ackedReport && (!options || options.canSample())) return;
    }
    throw new Error('Session activity unconfirmed');
  };

  return trigger;
}

let sampleActivity: ((() => void) & { flush: () => Promise<void> }) | undefined;
let getReportingEngine: (() => SessionEngine) | undefined;
let transitionInProgress = false;
let refreshEpoch = 0;

// A transient busy state can disappear between samples. The pending Goal
// needs a fresh acknowledgement even if the live state matches the last one.
export function refreshGoalActivity(): void {
  refreshEpoch++;
  sampleActivity?.();
}
let reportingRequired = false;

/**
 * Flush any pending host-side activity + turn-origin report to Rust before
 * forwarding a turn-origin-gated capability request (e.g. `agenteam mail`).
 */
export async function flushPendingSessionActivityReports(): Promise<void> {
  if (!sampleActivity) {
    if (activityToken || reportingRequired) throw new Error('Session activity unavailable');
    return;
  }
  const reporter = sampleActivity;
  await reporter.flush();
  if (reporter !== sampleActivity) throw new Error('Session activity changed');
}

function installActivityReporter(
  getEngine: () => SessionEngine,
  token: string,
  previousTerminalId?: string,
): void {
  sampleActivity = createSessionActivityReporter(getEngine, async (activity, turnOrigin, details) => {
    // Queued reports retain the credential active when they were sampled.
    const body: Record<string, unknown> = {
      activity, monotonicVersion: details?.monotonicVersion, busyReasons: details?.busyReasons,
    };
    if (turnOrigin) body.turnOrigin = turnOrigin;
    if (details?.turnId) body.turnId = details.turnId;
    if (details?.matterGrant) body.matterGrant = details.matterGrant;
    if (details?.queuedMessages !== undefined) body.queuedMessages = details.queuedMessages;
    if (!details?.turnId && (activity === 'complete' || activity === 'stopped' || activity === 'error')) {
      const terminalTurnId = getEngine().getSessionCompletionTerminal()?.turnId;
      if (terminalTurnId) {
        body.turnId = terminalTurnId;
      }
    }
    const result = await managementApi('/api/session/activity', 'POST', body, {
      timeoutMs: 1_000,
      sessionActivityToken: token,
    });
    if (result.ok !== true) throw new Error('Activity not acknowledged');
  }, {
    refreshEpoch: () => refreshEpoch,
    canSample: () => !transitionInProgress && activityToken === token,
    previousTerminalId,
  });
  sampleActivity();
}

let observeNetworkTurn: ((errorText: string | null) => void) | undefined;

let matterObserver: typeof observeMatterBlock | undefined;

export function startSessionActivityReporting(
  getEngine: () => SessionEngine,
  onMatterBlock?: typeof observeMatterBlock,
): void {
  reportingRequired = Boolean(process.env.AGENTEAM_SIDECAR_GENERATION && process.env.AGENTEAM_SIDECAR_ID !== '__global__');
  if (!activityToken) return;
  observeRuntimeActivity(() => sampleActivity?.());
  getReportingEngine = getEngine;
  matterObserver = onMatterBlock;
  observeNetworkTurn = createProductionNetworkResume(getEngine, currentSessionActivityToken);
  installActivityReporter(getEngine, activityToken);
}

type RebindOutcome = 'committed' | 'unchanged' | 'uncertain';
const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Rust sends its current proof and the replacement in the existing request. */
export function beginSessionActivityRebind(
  current: string | null,
  next: unknown,
): ((outcome: RebindOutcome) => void) | null {
  if (!activityToken) return () => undefined;
  if (transitionInProgress || !TOKEN_PATTERN.test(activityToken) || !current
    || !TOKEN_PATTERN.test(current) || typeof next !== 'string' || !TOKEN_PATTERN.test(next)
    || current === next || !timingSafeEqual(Buffer.from(activityToken), Buffer.from(current))) {
    return null;
  }

  transitionInProgress = true;
  return (outcome) => {
    // The Rust lifecycle owner retires an uncertain writer. Keep it muted.
    if (outcome === 'uncertain') return;
    transitionInProgress = false;
    if (outcome === 'unchanged') {
      sampleActivity?.();
      return;
    }

    activityToken = next;
    const getEngine = getReportingEngine;
    if (!getEngine) return;
    let previousTerminalId: string | undefined;
    try {
      // Reset can leave an earlier terminal available on the same adapter.
      previousTerminalId = getEngine().getSessionCompletionTerminal()?.turnId;
    } catch (error) {
      console.warn('[session-activity] Could not read terminal at Session rebind', error);
    }
    installActivityReporter(getEngine, next, previousTerminalId);
  };
}

const TURN_END_EVENTS = /^chat:message-(?:complete|stopped|error)$/;

/** The adapters feed their existing lifecycle edges into one reporter. */
let progressVersion = 0;
export function getProgressVersion(): number {
  return progressVersion;
}

export function notifySessionActivityTransition(event?: string, data?: unknown): void {
  // Count output and tool progress only. Status refreshes and polling are not work.
  if (event && /^chat:(?:message-chunk|thinking-chunk|(?:subagent-)?tool-(?:use(?:-start)?|input-delta|result-(?:start|delta|complete)))$/.test(event)) {
    progressVersion++;
  }
  if (getReportingEngine && !transitionInProgress
    && (event === 'ask-user-question:request' || event === 'permission:request')) {
    try { matterObserver?.(getReportingEngine, event, data); } catch { /* Never gate the live turn. */ }
  }
  if (event !== undefined && TURN_END_EVENTS.test(event)) memoryRefreshTracker.absorbTurnWrites();
  // A turn that ended in a network error may be continued once the network is
  // back; any other terminal resets that allowance.
  if (event === 'chat:message-error') observeNetworkTurn?.(messageErrorText(data));
  else if (event === 'chat:message-complete') observeNetworkTurn?.(null);
  if (event === undefined || TRANSITION_EVENTS.test(event) || event.startsWith('queue:')) sampleActivity?.();
}
