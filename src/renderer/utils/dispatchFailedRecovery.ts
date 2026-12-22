import type { Message } from '@/types/chat';

export interface DispatchFailedDraftSnapshot {
  id: string;
  clientRequestId?: string;
  text: string;
  attachments?: Message['attachments'];
  desktopQuery?: Message['desktopQuery'];
  asyncQuestionReply?: Message['asyncQuestionReply'];
  failedAt: number;
}

export interface RestoredFailedDraftMarker {
  failedMessageId: string;
  text: string;
  imageCount: number;
}

/**
 * Only auto-restore a failed send back into the composer when the composer is
 * completely empty (no text and no attached images), so we never overwrite
 * new input the user has already started typing.
 */
export function shouldRestoreFailedDraftToComposer(
  currentText: string,
  currentImageCount: number,
  hasQuestionDraft = false,
): boolean {
  return !hasQuestionDraft && currentText.trim() === '' && currentImageCount === 0;
}

/**
 * Clear the auto-restored draft after clicking "Resend" on the failed bubble
 * ONLY when the composer still holds that exact restored draft (preventing
 * duplicate bubble + draft sends without clobbering subsequent user edits).
 */
export function shouldClearRestoredDraftAfterResend(
  restored: RestoredFailedDraftMarker | null,
  resentFailedMessageId: string,
  currentText: string,
  currentImageCount: number,
): boolean {
  if (!restored || restored.failedMessageId !== resentFailedMessageId) {
    return false;
  }
  return currentText === restored.text && currentImageCount === restored.imageCount;
}
