import { useTranslation } from 'react-i18next';
import { lazy, Suspense, useCallback, useState } from 'react';
import type { SimpleChatInputProps } from '@/components/chat-input/types';
import { usePeerReviewComposer, type UsePeerReviewComposerOptions } from './usePeerReviewComposer';
import { PeerReviewProgressBar } from './PeerReviewProgressBar';
import { PeerReviewComposerBar } from './PeerReviewComposerBar';

const Setup = lazy(() => import('./ReviewSetup'));

export function PeerReviewToggle({ enabled, onToggle }: { enabled: boolean; onToggle: () => void }) {
  const { t } = useTranslation('chat');
  return (
    <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
      <button type="button" role="switch" aria-checked={enabled} aria-label={t('peerReview.name')}
        className="settings-switch" onClick={onToggle}>
        <span />
      </button>
      {t('peerReview.name')}
    </label>
  );
}

export function useReviewComposer(options: UsePeerReviewComposerOptions, normal: SimpleChatInputProps['onSend']) {
  const [error, setError] = useState('');
  const review = usePeerReviewComposer({ ...options, onError: setError });
  const { armed, linkedCandidate, visibleProgressRun: run, activeExecutingRun: active,
    startReviewForPrompt, cancelRun } = review;
  const send = useCallback<SimpleChatInputProps['onSend']>(async (...args) => {
    setError('');
    const outcome = await startReviewForPrompt(args[0], { hasAttachments: !!args[1]?.length });
    return outcome === 'passthrough' ? normal(...args) : outcome === 'started';
  }, [normal, startReviewForPrompt]);
  const cancel = useCallback(() => {
    if (active) void cancelRun(active.runId);
  }, [active, cancelRun]);
  const panel = <div className="mx-auto w-full max-w-3xl empty:hidden">
    {run && <PeerReviewProgressBar key={run.runId} run={run}
      cancelling={review.cancellingRunId === run.runId} resuming={review.resumingRunId === run.runId}
      onCancel={cancelRun} onDismiss={review.dismissProgressRun}
      onResume={run.teamId === linkedCandidate?.teamId ? review.resumeRun : undefined} />}
    {(review.setupOpen || review.drawerOpen) && <Suspense fallback={null}><Setup review={review} /></Suspense>}
    {armed && linkedCandidate && !review.setupOpen && !review.drawerOpen && (
      <PeerReviewComposerBar candidate={linkedCandidate} roundMode={review.roundMode}
        pinned={review.pinned} onRoundModeChange={review.setRoundMode} onPinnedChange={review.setPinned}
        onConfigure={review.openDrawer} onDisarm={() => review.setArmed(false)} />
    )}
    {error && <p role="alert" className="text-xs text-[var(--error)]">{error}</p>}
  </div>;
  return { enabled: armed, toggle: review.toggleArmed, panel, send: armed ? send : normal, cancel: active ? cancel : undefined };
}
