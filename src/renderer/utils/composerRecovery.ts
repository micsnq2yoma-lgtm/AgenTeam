import type { SimpleChatInputHandle, ImageAttachment } from '@/components/SimpleChatInput';
import type { useAsyncQuestionComposerDraft } from '@/context/AsyncQuestionContext';
import type { QueuedMessageInfo } from '@/types/queue';
import { restoreAsyncQuestionAnswerDraft } from '../../shared/asyncUserQuestions';
import { shouldRestoreFailedDraftToComposer } from './dispatchFailedRecovery';

type Draft = ReturnType<typeof useAsyncQuestionComposerDraft>;
type Composer = Pick<SimpleChatInputHandle, 'getCurrentValue' | 'getImages' | 'setValue' | 'setImages'>;

interface QueueCancellation {
  queueId: string;
  queuedMsg?: QueuedMessageInfo;
  cancelledSessionId: string | null;
  sourceContents: unknown[];
  cancelQueuedMessage: (id: string) => Promise<string | null>;
  sessionIdRef: { current: string | null };
  chatInputRef: { current: Composer | null };
  setQuestionDraft: Draft['setDraft'];
  captureQuestionDraft: Draft['capture'];
}

export async function cancelAndRestoreQueuedMessage({
  queueId, queuedMsg, cancelledSessionId, sourceContents, cancelQueuedMessage,
  sessionIdRef, chatInputRef, setQuestionDraft, captureQuestionDraft,
}: QueueCancellation) {
  const cancelledText = await cancelQueuedMessage(queueId);
  const input = chatInputRef.current;
  if (cancelledText === null || sessionIdRef.current !== cancelledSessionId || !input) return;
  if (!shouldRestoreFailedDraftToComposer(
    input.getCurrentValue(), input.getImages().length, !!captureQuestionDraft(),
  )) return;

  const restored = queuedMsg?.asyncQuestionReply
    ? restoreAsyncQuestionAnswerDraft(
        queuedMsg.asyncQuestionReply,
        cancelledText,
        sourceContents,
      )
    : null;
  setQuestionDraft(
    restored
      ? {
          sessionId: cancelledSessionId,
          reply: restored.reply,
          title: restored.title,
        }
      : null,
  );
  input.setValue(restored?.text ?? cancelledText, {
    agentMentions: queuedMsg?.agentMentions,
    primaryContext: queuedMsg?.primaryContext,
  });
  // Queued images retain previews and metadata, but not the original File.
  if (queuedMsg?.images?.length) {
    input.setImages(queuedMsg.images.map(img => ({
      ...img,
      file: new File([], img.name, { type: img.mimeType || 'application/octet-stream' }),
    })));
  }
}

export function shouldRollbackRewind(
  current: string,
  expected: string,
  images: ImageAttachment[],
  expectedImages: ImageAttachment[],
  sameQuestion: boolean,
) {
  return sameQuestion && current === expected && images.length === expectedImages.length
    && images.every((image, index) => image.id === expectedImages[index].id);
}
