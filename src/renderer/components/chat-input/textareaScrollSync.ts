/**
 * Helpers for keeping the composer <textarea> caret visible when overflowing
 * and keeping the inline mention highlight backdrop scroll-synced.
 */

export function syncTextareaBackdropScroll(
  textarea: HTMLTextAreaElement | null,
  backdrop: HTMLDivElement | null,
): void {
  if (!textarea || !backdrop) return;
  if (backdrop.scrollTop !== textarea.scrollTop) {
    backdrop.scrollTop = textarea.scrollTop;
  }
  if (backdrop.scrollLeft !== textarea.scrollLeft) {
    backdrop.scrollLeft = textarea.scrollLeft;
  }
}

export function scrollTextareaCaretIntoView(
  textarea: HTMLTextAreaElement,
  caretPos: number,
  lineHeight: number,
): void {
  const scrollHeight = textarea.scrollHeight;
  const clientHeight = textarea.clientHeight;
  if (scrollHeight <= clientHeight || clientHeight <= 0) {
    if (textarea.scrollTop !== 0) {
      textarea.scrollTop = 0;
    }
    return;
  }

  const text = textarea.value;
  const clampedCaret = Math.max(0, Math.min(caretPos, text.length));
  if (clampedCaret >= text.length) {
    textarea.scrollTop = scrollHeight;
    return;
  }

  const ratio = text.length > 0 ? clampedCaret / text.length : 0;
  const approxY = Math.round(ratio * scrollHeight);
  const viewTop = textarea.scrollTop;
  const viewBottom = viewTop + clientHeight;

  if (approxY < viewTop || approxY + lineHeight > viewBottom) {
    const centered = approxY - Math.floor(clientHeight / 2);
    textarea.scrollTop = Math.max(0, Math.min(scrollHeight - clientHeight, centered));
  }
}

export interface FocusAndRevealCaretOptions {
  /**
   * When true, do not steal focus if the user moved focus to an unrelated
   * control (e.g. a modal dialog opened while an async upload was in flight).
   */
  respectExternalFocus?: boolean;
  /**
   * Focus within this container (such as the composer's own "+" trigger
   * button) is still considered local to the composer and may return to the
   * textarea.
   */
  allowedFocusRoot?: HTMLElement | null;
}

export function focusAndRevealTextareaCaret(
  textarea: HTMLTextAreaElement | null,
  backdrop: HTMLDivElement | null,
  caretPos: number,
  lineHeight: number,
  options?: FocusAndRevealCaretOptions,
): void {
  if (!textarea) return;
  if (options?.respectExternalFocus) {
    const active = document.activeElement;
    const isAllowed =
      active === textarea ||
      active === document.body ||
      active === null ||
      (!!options.allowedFocusRoot && !!active && options.allowedFocusRoot.contains(active));
    if (!isAllowed) return;
  }

  const clamped = Math.max(0, Math.min(caretPos, textarea.value.length));
  textarea.focus();
  textarea.setSelectionRange(clamped, clamped);
  scrollTextareaCaretIntoView(textarea, clamped, lineHeight);
  syncTextareaBackdropScroll(textarea, backdrop);
}
