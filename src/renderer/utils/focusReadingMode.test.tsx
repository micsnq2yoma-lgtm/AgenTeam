import { afterEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import {
  isFocusReadingMode,
  setFocusReadingMode,
  toggleFocusReadingMode,
  useFocusReadingController,
  useFocusReadingMode,
} from './focusReadingMode';

function FocusReadingHarness({
  isActive = true,
  isChatView = true,
  initialOverlayOpen = false,
}: {
  isActive?: boolean;
  isChatView?: boolean;
  initialOverlayOpen?: boolean;
}) {
  const [overlayOpen, setOverlayOpen] = useState(initialOverlayOpen);
  const focusReadingMode = useFocusReadingController({ isActive });

  useEffect(() => {
    if (!isChatView) {
      setFocusReadingMode(false);
    }
  }, [isChatView]);

  // Simulate an upper-layer popover/modal that handles Escape first and calls preventDefault().
  useEffect(() => {
    if (!overlayOpen) return;
    const handleOverlayEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOverlayOpen(false);
      }
    };
    window.addEventListener('keydown', handleOverlayEscape, true);
    return () => window.removeEventListener('keydown', handleOverlayEscape, true);
  }, [overlayOpen]);

  return (
    <div>
      <button
        type="button"
        data-testid="focus-toggle"
        aria-pressed={focusReadingMode}
        onClick={() => toggleFocusReadingMode()}
      >
        专注阅读
      </button>
      {focusReadingMode && isActive && (
        <button
          type="button"
          data-testid="focus-exit"
          onClick={() => setFocusReadingMode(false)}
        >
          退出专注（Esc）
        </button>
      )}
      {overlayOpen && <div data-testid="upper-overlay">Upper Modal</div>}
    </div>
  );
}

describe('focusReadingMode', () => {
  afterEach(() => {
    setFocusReadingMode(false);
  });

  it('toggles documentElement[data-focus-reading] and notifies subscribers', () => {
    const { result } = renderHook(() => useFocusReadingMode());
    expect(result.current).toBe(false);
    expect(isFocusReadingMode()).toBe(false);
    expect(document.documentElement.dataset.focusReading).toBeUndefined();

    act(() => {
      toggleFocusReadingMode();
    });
    expect(result.current).toBe(true);
    expect(document.documentElement.dataset.focusReading).toBe('true');

    act(() => {
      setFocusReadingMode(false);
    });
    expect(result.current).toBe(false);
    expect(document.documentElement.dataset.focusReading).toBeUndefined();
  });

  it('supports header toggle button, Ctrl+\\/Cmd+\\ shortcut, and ignores IME composing events', () => {
    render(<FocusReadingHarness />);

    const toggleBtn = screen.getByTestId('focus-toggle');
    fireEvent.click(toggleBtn);
    expect(isFocusReadingMode()).toBe(true);
    expect(screen.getByTestId('focus-exit')).toBeInTheDocument();

    // IME composing Ctrl+\ must be ignored.
    const imeEvent = new KeyboardEvent('keydown', {
      key: '\\',
      code: 'Backslash',
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(imeEvent);
    });
    expect(isFocusReadingMode()).toBe(true);

    // Non-composing Ctrl+\ toggles off.
    fireEvent.keyDown(window, { key: '\\', code: 'Backslash', ctrlKey: true });
    expect(isFocusReadingMode()).toBe(false);

    // Cmd+\ toggles back on.
    fireEvent.keyDown(window, { key: '\\', code: 'Backslash', metaKey: true });
    expect(isFocusReadingMode()).toBe(true);
  });

  it('respects Escape defaultPrevented from upper layers before exiting focus mode, and resets when leaving Chat view', () => {
    const { rerender } = render(<FocusReadingHarness initialOverlayOpen />);

    fireEvent.click(screen.getByTestId('focus-toggle'));
    expect(isFocusReadingMode()).toBe(true);
    expect(screen.getByTestId('upper-overlay')).toBeInTheDocument();

    // First Escape is consumed by the upper overlay (calls preventDefault) -> focus mode stays active.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('upper-overlay')).toBeNull();
    expect(isFocusReadingMode()).toBe(true);

    // Second Escape is not prevented -> exits focus mode.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(isFocusReadingMode()).toBe(false);

    // Re-enter focus mode, then switch away from Chat view -> automatically resets.
    fireEvent.click(screen.getByTestId('focus-toggle'));
    expect(isFocusReadingMode()).toBe(true);
    rerender(<FocusReadingHarness isChatView={false} />);
    expect(isFocusReadingMode()).toBe(false);
  });
});
