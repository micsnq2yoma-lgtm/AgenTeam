/**
 * Continue a desktop turn that ended because the network failed.
 *
 * The SDK retries a failed request itself; this only acts after it gave up
 * and the turn ended in a network error. Rust owns whether the conversation
 * may be continued (`/api/session/network-interrupted`: desktop only; IM and
 * Agent network conversations get a notification there and are never
 * continued). Node waits for the network, then sends one `network.resume`
 * prompt. See `specs/tech_docs/network_interruption_resume.md`.
 */
import { buildNetworkResumeReminder } from '../../shared/systemReminder';
import { managementApi } from '../utils/management-api-client';
import type { SessionEngine } from './types';

const NETWORK_ERROR_PATTERNS = [
  /econnreset|econnrefused|enotfound|etimedout|eai_again|enetunreach|ehostunreach|epipe/i,
  /connection error|unable to connect|fetch failed|socket hang up|network (?:error|is unreachable)|network connection/i,
  /getaddrinfo|dns lookup|tls handshake|connect timeout|timed? ?out connecting/i,
  /网络(?:连接|错误|异常|中断)|连接(?:失败|超时|中断)/,
];

/** Host egress restriction paused model traffic until verification recovers. */
const EGRESS_PAUSE_PATTERN = /出口\s*IP[\s\S]*已暂停(?:本轮)?模型(?:请求|相关的网络访问)/;

/** Provider answered (rate limit, auth, overload): not a network failure. */
const HTTP_STATUS_ERROR = /\b(?:http|status)\s*[:=]?\s*[1-5]\d\d\b|\b(?:401|403|404|429|500|502|503|529)\b/i;

export function isEgressPauseText(text: string): boolean {
  return Boolean(text) && EGRESS_PAUSE_PATTERN.test(text);
}

export function isNetworkErrorText(text: string): boolean {
  if (!text || HTTP_STATUS_ERROR.test(text)) return false;
  return isEgressPauseText(text) || NETWORK_ERROR_PATTERNS.some(pattern => pattern.test(text));
}

/** The text of a `chat:message-error` payload, however the adapter wrapped it. */
export function messageErrorText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    const message = (data as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

const POLL_INTERVAL_MS = 15_000;
const MAX_WAIT_MS = 30 * 60 * 1000;

export interface NetworkResumeDeps {
  engine: () => Pick<
    SessionEngine,
    'getCurrentSessionContext' | 'getSessionCompletionTerminal' | 'isBusy' | 'enqueueInboxMessage'
  >;
  /** Resolves true when the model provider is reachable again. */
  probe: () => Promise<boolean>;
  /** Asks Rust whether this conversation may be continued. */
  mayContinue: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}

/**
 * Reachability through the user's own proxy settings. Any HTTP answer (even an
 * error status) proves the network is back; only a connection failure does not.
 */
export async function probeGeneralNetwork(): Promise<boolean> {
  const [{ fetch: undiciFetch }, { getGeneralRequestDispatcher }] = await Promise.all([
    import('undici'),
    import('../proxy-state'),
  ]);
  for (const url of ['https://api.anthropic.com/', 'https://www.baidu.com/']) {
    try {
      const response = await undiciFetch(url, {
        method: 'HEAD',
        dispatcher: getGeneralRequestDispatcher(),
        signal: AbortSignal.timeout(6_000),
        redirect: 'manual',
      });
      await response.body?.cancel();
      return true;
    } catch {
      // try the next target
    }
  }
  return false;
}

/** `errorText` is a network failure, or `null` for a turn that ended otherwise. */
export function createNetworkResume(deps: NetworkResumeDeps): (errorText: string | null) => void {
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms).unref?.()));
  const maxWaitMs = deps.maxWaitMs ?? MAX_WAIT_MS;
  let waiting = false;
  // One automatic continuation per interrupted stretch: cleared only by a
  // turn that is not another network failure, so a dead network cannot loop.
  let resumedAfter: string | null = null;

  return errorText => {
    if (errorText === null) {
      resumedAfter = null;
      return;
    }
    if (!isNetworkErrorText(errorText) || waiting) return;
    const engine = deps.engine();
    const context = engine.getCurrentSessionContext();
    const terminal = engine.getSessionCompletionTerminal();
    const { sessionId, workspacePath } = context;
    if (!sessionId || !workspacePath || !terminal) return;
    const interruptedTurn = terminal.turnId;
    if (resumedAfter !== null) return;
    waiting = true;
    void (async () => {
      try {
        if (!(await deps.mayContinue())) return;
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
          await sleep(POLL_INTERVAL_MS);
          const current = deps.engine();
          // The user (or anything else) moved on: this resume is stale.
          if (current.isBusy()
            || current.getSessionCompletionTerminal()?.turnId !== interruptedTurn
            || current.getCurrentSessionContext().sessionId !== sessionId) return;
          if (!(await deps.probe())) continue;
          resumedAfter = interruptedTurn;
          await current.enqueueInboxMessage({
            text: buildNetworkResumeReminder(),
            sessionId,
            workspacePath,
          });
          return;
        }
      } catch (error) {
        console.warn('[network-resume] could not continue after the network error', error);
      } finally {
        waiting = false;
      }
    })();
  };
}

/** Production wiring for one adapter's `chat:message-error` broadcasts.
 *
 * ISS-021 P0-1: Disable independent public HTTP probing & self-injection from
 * Node to eliminate dual Rust/Node resume races and egress-gate bypass. Node
 * only reports the interruption to Rust (`/api/session/network-interrupted`)
 * so the host single coordinator resumes from the durable work ledger after
 * authoritative egress verification.
 */
export function createProductionNetworkResume(
  engine: NetworkResumeDeps['engine'],
  // Passed in by activity-reporter, which owns the token, so this module does
  // not import its caller.
  currentSessionActivityToken: () => string | undefined,
): (errorText: string | null) => void {
  let reportedTurnId: string | null = null;
  return (errorText) => {
    if (errorText === null) {
      reportedTurnId = null;
      return;
    }
    if (!isNetworkErrorText(errorText)) return;
    const current = engine();
    const terminal = current.getSessionCompletionTerminal();
    if (!terminal || reportedTurnId === terminal.turnId) return;
    const token = currentSessionActivityToken();
    if (!token) return;
    reportedTurnId = terminal.turnId;
    void managementApi('/api/session/network-interrupted', 'POST', { turnId: terminal.turnId }, {
      timeoutMs: 2_000,
      sessionActivityToken: token,
    }).catch((error) => {
      console.warn('[network-resume] failed to report interruption to host coordinator', error);
    });
  };
}
