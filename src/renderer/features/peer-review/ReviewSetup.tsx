import { PeerReviewSetupCard } from './PeerReviewSetupCard';
import { PeerReviewConfigDrawer } from './PeerReviewConfigDrawer';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

export default function ReviewSetup({ review, onPickerOpen }: { review: PeerReviewComposerState; onPickerOpen: (open: boolean) => void }) {
  if (review.setupOpen) return <PeerReviewSetupCard onPickerOpen={onPickerOpen} candidates={review.candidates}
    initialRoundMode={review.roundMode} onLinked={review.linkTeam} onClose={review.closeSetup} />;
  if (!review.linkedCandidate) return null;
  return <PeerReviewConfigDrawer onPickerOpen={onPickerOpen} candidate={review.linkedCandidate} roundMode={review.roundMode}
    onRoundModeChange={review.setRoundMode} onClose={review.closeDrawer}
    onSwitchTeam={() => { review.closeDrawer(); review.openSetup(); }} />;
}
