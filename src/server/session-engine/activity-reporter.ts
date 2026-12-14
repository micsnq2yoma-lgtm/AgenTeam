import { timingSafeEqual } from 'node:crypto';
import type { SessionCompletionStatus } from '../../shared/sessionCompletion';
import { managementApi } from '../utils/management-api-client';
import { projectSessionActivity } from './observation';
import { memoryRefreshTracker } from './memory-refresh';
import type { ActiveTurnOriginKind, SessionEngine } from './types';
import { createProductionNetworkResume, messageErrorText } from './network-resume';

type ActivityReport = 'running' | 'waiting_for_user' | 'idle' | SessionCompletionStatus;

export interface SessionActivityPayload {
  activity: ActivityReport;
  turnOrigin?: ActiveTurnOriginKind;
  turnId?: string;
}

/**
 * Report a detached external CLI child process (`-cli_pgid` on POSIX) to Rust
 * so ISS-021 1A egress retirement can directly SIGKILL the independent process
 * group without leaving escaped children. Fire-and-forget; never blocks turns.
 */
export function reportExternalCliProcess(
  pid: number | undefined,
  action: 'register' | 'unregister',
): void {
  if (!pid || pid <= 0) return;
  const token = activityToken;
  if (!token) return;
  void managementApi('/api/session/runtime-process', 'POST', { pid, action }, {
    timeoutMs: 1_000,
    sessionActivityToken: token,
  }).catch(() => {});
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

const TRANSITION_EVENTS = /^(?:chat:(?:status|message-complete|message-stopped|message-error)|(?:permission|ask-user-question|enter-plan-mode|exit-plan-mode):(?:request|expired))$/;

export function createSessionActivityReporter(
  getEngine: () => Pick<SessionEngine, 'getLiveSessionState' | 'getSessionCompletionTerminal'> & Partial<Pick<SessionEngine, 'getCurrentTurnOrigin'>>,
  send: (activity: ActivityReport, turnOrigin?: ActiveTurnOriginKind) => Promise<void>,
  options?: { canSample: () => boolean; previousTerminalId?: string },
): (() => void) & { flush: () => Promise<void> } {
  let lastTerminalTurnId = options?.previousTerminalId;
  let lastReport: ActivityReport = 'idle';
  let lastTurnOrigin: ActiveTurnOriginKind | undefined;
  let scheduled = false;
  let inFlight = Promise.resolve();

  const sampleNow = (): void => {
    if (options && !options.canSample()) return;
    try {
      const engine = getEngine();
      const liveState = engine.getLiveSessionState();
      const live = projectSessionActivity(liveState);
      const terminal = engine.getSessionCompletionTerminal();
      let report: ActivityReport;
      if (live === 'waiting_user_action') report = 'waiting_for_user';
      else if (live === 'running') report = 'running';
      else if (terminal && terminal.turnId !== lastTerminalTurnId) {
        lastTerminalTurnId = terminal.turnId;
        report = terminal.status;
      } else {
        report = 'idle';
      }
      const turnOrigin: ActiveTurnOriginKind | undefined =
        report === 'running' || report === 'waiting_for_user'
          ? (engine.getCurrentTurnOrigin?.() ?? undefined)
          : undefined;
      if (report === lastReport && turnOrigin === lastTurnOrigin) return;
      lastReport = report;
      lastTurnOrigin = turnOrigin;
      // Serialize reports so an older request cannot arrive after a newer
      // state for this same generation. Failure never gates a turn.
      inFlight = inFlight.then(() => (
        turnOrigin !== undefined ? send(report, turnOrigin) : send(report)
      )).catch((error: unknown) => {
        console.warn('[session-activity] Could not report an activity transition', error);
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
    sampleNow();
    await inFlight;
  };

  return trigger;
}

let sampleActivity: ((() => void) & { flush: () => Promise<void> }) | undefined;
let getReportingEngine: (() => SessionEngine) | undefined;
let transitionInProgress = false;

/**
 * Flush any pending host-side activity + turn-origin report to Rust before
 * forwarding a turn-origin-gated capability request (e.g. `agenteam mail`).
 */
export async function flushPendingSessionActivityReports(): Promise<void> {
  if (!sampleActivity) return;
  await sampleActivity.flush();
}

function installActivityReporter(
  getEngine: () => SessionEngine,
  token: string,
  previousTerminalId?: string,
): void {
  sampleActivity = createSessionActivityReporter(getEngine, async (activity, turnOrigin) => {
    // Queued reports retain the credential active when they were sampled.
    const body: Record<string, unknown> = turnOrigin
      ? { activity, turnOrigin }
      : { activity };
    if (activity === 'complete' || activity === 'stopped' || activity === 'error') {
      const terminalTurnId = getEngine().getSessionCompletionTerminal()?.turnId;
      if (terminalTurnId) {
        body.turnId = terminalTurnId;
      }
    }
    const result = await managementApi('/api/session/activity', 'POST', body, {
      timeoutMs: 1_000,
      sessionActivityToken: token,
    });
    if (result.ok !== true) console.warn('[session-activity] Rust did not accept the activity report');
  }, {
    canSample: () => !transitionInProgress && activityToken === token,
    previousTerminalId,
  });
  sampleActivity();
}

let observeNetworkTurn: ((errorText: string | null) => void) | undefined;

export function startSessionActivityReporting(getEngine: () => SessionEngine): void {
  if (!activityToken) return;
  getReportingEngine = getEngine;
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
export function notifySessionActivityTransition(event?: string, data?: unknown): void {
  if (event !== undefined && TURN_END_EVENTS.test(event)) memoryRefreshTracker.absorbTurnWrites();
  // A turn that ended in a network error may be continued once the network is
  // back; any other terminal resets that allowance.
  if (event === 'chat:message-error') observeNetworkTurn?.(messageErrorText(data));
  else if (event === 'chat:message-complete') observeNetworkTurn?.(null);
  if (event === undefined || TRANSITION_EVENTS.test(event)) sampleActivity?.();
}
