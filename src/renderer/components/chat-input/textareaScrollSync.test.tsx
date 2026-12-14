import { describe, expect, it } from 'vitest';
import {
  focusAndRevealTextareaCaret,
  scrollTextareaCaretIntoView,
  syncTextareaBackdropScroll,
} from './textareaScrollSync';

function createOverflowTextarea(value: string, scrollHeight: number, clientHeight: number): HTMLTextAreaElement {
  const textarea = document.createElement('textarea');
  textarea.value = value;
  Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => scrollHeight });
  Object.defineProperty(textarea, 'clientHeight', { configurable: true, get: () => clientHeight });
  return textarea;
}

describe('textareaScrollSync', () => {
  it('scrolls to bottom when caret is at the end of overflowing text and resets to 0 when not overflowing', () => {
    const overflowing = createOverflowTextarea('a'.repeat(400), 500, 180);
    overflowing.scrollTop = 0;
    scrollTextareaCaretIntoView(overflowing, 400, 24);
    expect(overflowing.scrollTop).toBe(500);

    const compact = createOverflowTextarea('short', 80, 180);
    compact.scrollTop = 30;
    scrollTextareaCaretIntoView(compact, 5, 24);
    expect(compact.scrollTop).toBe(0);
  });

  it('brings mid-document caret into viewport without jumping to bottom when inserting in the middle', () => {
    const textarea = createOverflowTextarea('x'.repeat(1000), 1000, 200);
    textarea.scrollTop = 0;
    // Caret at 60% -> approxY = 600, out of [0, 200] -> centers around 600 - 100 = 500
    scrollTextareaCaretIntoView(textarea, 600, 24);
    expect(textarea.scrollTop).toBe(500);

    // Caret already inside [500, 700] -> scrollTop stays untouched
    scrollTextareaCaretIntoView(textarea, 580, 24);
    expect(textarea.scrollTop).toBe(500);
  });

  it('respects external focus (e.g. modal input) while reclaiming focus from composer buttons', () => {
    const composerRoot = document.createElement('div');
    const plusButton = document.createElement('button');
    const textarea = createOverflowTextarea('hello @a.pdf ', 400, 160);
    const backdrop = document.createElement('div');
    composerRoot.append(plusButton, backdrop, textarea);

    const externalInput = document.createElement('input');
    document.body.append(composerRoot, externalInput);

    try {
      // External modal input keeps focus
      externalInput.focus();
      expect(document.activeElement).toBe(externalInput);
      focusAndRevealTextareaCaret(textarea, backdrop, textarea.value.length, 24, {
        respectExternalFocus: true,
        allowedFocusRoot: composerRoot,
      });
      expect(document.activeElement).toBe(externalInput);
      expect(textarea.scrollTop).toBe(0);

      // Composer "+" button returns focus to textarea and syncs scroll + backdrop
      plusButton.focus();
      expect(document.activeElement).toBe(plusButton);
      focusAndRevealTextareaCaret(textarea, backdrop, textarea.value.length, 24, {
        respectExternalFocus: true,
        allowedFocusRoot: composerRoot,
      });
      expect(document.activeElement).toBe(textarea);
      expect(textarea.selectionStart).toBe(textarea.value.length);
      expect(textarea.scrollTop).toBe(400);
      expect(backdrop.scrollTop).toBe(400);

      textarea.scrollLeft = 18;
      syncTextareaBackdropScroll(textarea, backdrop);
      expect(backdrop.scrollLeft).toBe(18);
    } finally {
      composerRoot.remove();
      externalInput.remove();
    }
  });
});
