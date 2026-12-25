import { useSyncExternalStore } from 'react';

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
