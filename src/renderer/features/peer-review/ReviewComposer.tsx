import { PeerReviewToggle } from './PeerReviewToggle';
import { useCallback, useState } from 'react';
import type { SimpleChatInputProps } from '@/components/chat-input/types';
import { usePeerReviewComposer, type UsePeerReviewComposerOptions } from './usePeerReviewComposer';
import { PeerReviewProgressBar } from './PeerReviewProgressBar';
import { PeerReviewComposerBar } from './PeerReviewComposerBar';

export function useReviewControls(options: UsePeerReviewComposerOptions, validate?: () => boolean) {
  const [error, setError] = useState('');
  const review = usePeerReviewComposer({ ...options, onError: setError });
  const { armed, linkedCandidate, visibleProgressRun: run, activeExecutingRun: active,
    startReviewForPrompt, cancelRun } = review;
  const cancel = useCallback(() => {
    if (active) void cancelRun(active.runId);
  }, [active, cancelRun]);
  const panel = <div className="mx-auto w-full max-w-3xl empty:hidden">
    {run && <PeerReviewProgressBar key={run.runId} run={run}
      cancelling={review.cancellingRunId === run.runId} resuming={review.resumingRunId === run.runId}
      onCancel={cancelRun} onDismiss={review.dismissProgressRun}
      onResume={run.teamId === linkedCandidate?.teamId ? review.resumeRun : undefined} />}
    {armed && linkedCandidate && (
      <PeerReviewComposerBar candidate={linkedCandidate} roundMode={review.roundMode}
        onConfigure={review.openDrawer} onDisarm={() => review.setArmed(false)} />
    )}
    {error && <p role="alert" className="text-xs text-[var(--error)]">{error}</p>}
  </div>;
  const entry = (disabled = options.disabled) => <PeerReviewToggle review={review} validate={validate} disabled={disabled} />;
  return { review, entry, panel, setError, startReviewForPrompt, cancel: active ? cancel : undefined };
}

export function useReviewComposer(options: UsePeerReviewComposerOptions, normal: SimpleChatInputProps['onSend']) {
  return useReviewSend(useReviewControls(options), normal);
}

export function useReviewSend(controls: ReturnType<typeof useReviewControls>, normal: SimpleChatInputProps['onSend']) {
  const { review, startReviewForPrompt, setError } = controls;
  const send = useCallback<SimpleChatInputProps['onSend']>(async (...args) => {
    setError('');
    const outcome = await startReviewForPrompt(args[0], { hasAttachments: !!args[1]?.length });
    return outcome === 'passthrough' ? normal(...args) : outcome === 'started';
  }, [setError, normal, startReviewForPrompt]);
  return { ...controls, send: review.armed || review.activeExecutingRun ? send : normal };
}
