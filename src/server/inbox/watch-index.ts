import type { InboxTurnMeta } from './types';
import { listPendingSessionWatches } from './watch-registry';

// Borrow the runtime's live array. Taking or clearing a turn empties the same
// array, so the index has no separate settlement or persistence lifecycle.
let requests: readonly InboxTurnMeta[] = [];
export function exposeTurnRequests(current: readonly InboxTurnMeta[]) {
  requests = current;
}

export function readWatchIndex(turnId: string | null | undefined) {
  return listPendingSessionWatches().filter(w => !w.networkReturn).map(w => ({
    watcherSessionId: w.watcherSessionId,
    targetSessionId: w.targetSessionId,
    watchId: w.watchId,
    requestEventIds: turnId && w.turnId === turnId ? requests.filter(r => r.replyBack && !r.networkReturn
      && r.fromSessionId === w.watcherSessionId && (r.resultMode ?? 'full') === (w.resultMode ?? 'full'))
      .map(r => r.originalMessageId) : [],
  }));
}
