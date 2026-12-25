import type { SubmitPeerReviewDecisionRequest } from '../../shared/types/peer-review';

export type PeerReviewImDecisionHandler = (
  req: SubmitPeerReviewDecisionRequest,
) => Promise<unknown>;

let registeredHandler: PeerReviewImDecisionHandler | null = null;

/**
 * Registers the production IM peer-review decision handler from `runtime-service.ts`
 * without introducing a circular dependency with `session-engine/selector.ts`.
 */
export function registerPeerReviewImDecisionHandler(
  handler: PeerReviewImDecisionHandler,
): void {
  registeredHandler = handler;
}

export function getPeerReviewImDecisionHandler(): PeerReviewImDecisionHandler | null {
  return registeredHandler;
}

export const PEER_REVIEW_OUTBOX_REF_PREFIX = '<!-- peer-review-outbox:';

export function formatPeerReviewOutboxHeader(runId: string, outboxId: string): string {
  return `${PEER_REVIEW_OUTBOX_REF_PREFIX}${runId}:${outboxId} -->\n`;
}

export function extractPeerReviewOutboxHeader(text: string): {
  ref?: { runId: string; outboxId: string };
  cleanText: string;
} {
  const match = text.match(/^<!-- peer-review-outbox:([^:\s]+):([^:\s]+) -->\r?\n?/);
  if (!match) return { cleanText: text };
  return {
    ref: { runId: match[1], outboxId: match[2] },
    cleanText: text.slice(match[0].length),
  };
}
