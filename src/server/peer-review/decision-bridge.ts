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
