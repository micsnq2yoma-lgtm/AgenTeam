import { getSessionData, getSessionMetadata } from '../SessionStore';
import { projectSessionTextMessage, type SessionTextMessage } from '../session-text-message';
import { buildContinuationExcerpt } from '../../shared/sessionContinuation';
import type { DesktopPrimaryContext } from '../../shared/agentMentions';
import type { DesktopMessageRequest } from './types';

/** Continuations whose handoff turn already produced a reply (process-local memo). */
const settled = new Set<string>();

type HandoffDeps = {
  getMetadata: typeof getSessionMetadata;
  getData: typeof getSessionData;
};

const defaultDeps: HandoffDeps = { getMetadata: getSessionMetadata, getData: getSessionData };

/**
 * The first desktop turn of a cross-Runtime continuation carries the
 * provider-handoff context until the continuation has an assistant reply.
 * Derived from `continuationOf` + transcript, so there is no extra state to
 * persist; the composed context is stored with the query, so Retry replays it.
 */
export async function attachContinuationHandoff(
  request: DesktopMessageRequest,
  deps: HandoffDeps = defaultDeps,
): Promise<DesktopMessageRequest> {
  if (request.queryPrimaryContext || settled.has(request.sessionId)) return request;
  const meta = deps.getMetadata(request.sessionId);
  const predecessorId = meta?.continuationOf?.sessionId;
  if (!meta || !predecessorId) return request;

  const own = await deps.getData(request.sessionId);
  if (own?.messages.some((message) => message.role === 'assistant')) {
    settled.add(request.sessionId);
    return request;
  }

  const predecessor = deps.getMetadata(predecessorId);
  let excerpt: { text: string; omittedEarlier: boolean } | undefined;
  try {
    const data = predecessor ? await deps.getData(predecessorId) : null;
    const projected = (data?.messages ?? [])
      .map(projectSessionTextMessage)
      .filter((message): message is SessionTextMessage => message !== null);
    if (projected.length) excerpt = buildContinuationExcerpt(projected);
  } catch (error) {
    // An unreadable predecessor degrades to the read-on-demand instruction.
    console.warn(`[continuation] predecessor ${predecessorId} excerpt unavailable:`, error);
  }

  const context: DesktopPrimaryContext = {
    kind: 'provider-handoff',
    input: {
      previousSessionId: predecessorId,
      ...(predecessor?.providerId || predecessor?.runtime
        ? { previousProviderName: predecessor.providerId ?? predecessor.runtime }
        : {}),
      ...(predecessor?.model ? { previousModel: predecessor.model } : {}),
      ...(excerpt?.text
        ? { excerpt: excerpt.text, ...(excerpt.omittedEarlier ? { excerptOmittedEarlier: true } : {}) }
        : {}),
      visibleUserMessage: request.text,
    },
  };
  return { ...request, queryPrimaryContext: context };
}

/** Test-only reset of the process-local memo. */
export function resetContinuationHandoffMemo(): void {
  settled.clear();
}
