import { useState } from 'react';
import { PeerReviewSetupCard } from './PeerReviewSetupCard';
import type { PeerReviewComposerState } from './usePeerReviewComposer';

export default function ReviewSetup({
  review,
  onPickerOpen,
}: {
  review: PeerReviewComposerState;
  onPickerOpen: (open: boolean) => void;
}) {
  const [teamId, setTeamId] = useState(review.linkedCandidate?.teamId);
  const team = review.candidates.find((c) => c.teamId === teamId) ?? review.candidates[0];
  return (
    <PeerReviewSetupCard
      key={team?.teamId}
      team={team}
      configure={review.drawerOpen}
      onTeam={setTeamId}
      onPickerOpen={onPickerOpen}
      candidates={review.candidates}
      initialRoundMode={review.roundMode}
      onLinked={review.linkTeam}
      onClose={review.drawerOpen ? review.closeDrawer : review.closeSetup}
    />
  );
}
