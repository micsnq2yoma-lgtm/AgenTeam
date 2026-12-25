import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import {
  isFocusReadingMode,
  setFocusReadingMode,
  toggleFocusReadingMode,
  useFocusReadingMode,
} from './focusReadingMode';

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
});
