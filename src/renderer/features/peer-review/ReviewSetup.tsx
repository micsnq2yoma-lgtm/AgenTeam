import { PeerReviewSetupCard } from './PeerReviewSetupCard';
import { PeerReviewConfigDrawer } from './PeerReviewConfigDrawer';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

export default function ReviewSetup({ review }: { review: PeerReviewComposerState }) {
  if (review.setupOpen) return <PeerReviewSetupCard candidates={review.candidates}
    initialRoundMode={review.roundMode} onLinked={review.linkTeam} onClose={review.closeSetup} />;
  if (!review.linkedCandidate) return null;
  return <PeerReviewConfigDrawer candidate={review.linkedCandidate} roundMode={review.roundMode}
    onRoundModeChange={review.setRoundMode} onClose={review.closeDrawer}
    onSwitchTeam={() => { review.closeDrawer(); review.openSetup(); }} />;
}
