import { useEffect, useSyncExternalStore } from 'react';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';

type Listener = () => void;

let focusReadingActive = false;
const listeners = new Set<Listener>();

function syncDocumentAttribute(active: boolean) {
  if (typeof document === 'undefined') return;
  if (active) {
    document.documentElement.dataset.focusReading = 'true';
  } else {
    delete document.documentElement.dataset.focusReading;
  }
}

export function isFocusReadingMode(): boolean {
  return focusReadingActive;
}

export function setFocusReadingMode(next: boolean): void {
  if (focusReadingActive === next) return;
  focusReadingActive = next;
  syncDocumentAttribute(next);
  listeners.forEach((listener) => listener());
}

export function toggleFocusReadingMode(): boolean {
  const next = !focusReadingActive;
  setFocusReadingMode(next);
  return next;
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFocusReadingMode(): boolean {
  return useSyncExternalStore(subscribe, isFocusReadingMode, () => false);
}

/**
 * Shared controller for Chat views: handles Cmd+W via `useCloseLayer`,
 * `Ctrl+\` / `Cmd+\` toggling with IME guard, and `Escape` exit only when
 * upper layers have not already consumed the event (`defaultPrevented`).
 */
export function useFocusReadingController({ isActive }: { isActive: boolean }): boolean {
  const focusReadingMode = useFocusReadingMode();

  useCloseLayer(() => {
    if (!focusReadingMode || !isActive) return false;
    setFocusReadingMode(false);
    return true;
  }, 30);

  useEffect(() => {
    if (!isActive) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key === 'Escape' && focusReadingMode) {
        if (event.defaultPrevented) return;
        event.preventDefault();
        setFocusReadingMode(false);
        return;
      }
      if (
        (event.ctrlKey || event.metaKey)
        && !event.altKey
        && !event.shiftKey
        && (event.key === '\\' || event.code === 'Backslash')
      ) {
        event.preventDefault();
        toggleFocusReadingMode();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [focusReadingMode, isActive]);

  return focusReadingMode;
}
