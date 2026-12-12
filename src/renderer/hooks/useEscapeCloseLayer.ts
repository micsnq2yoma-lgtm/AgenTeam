import { useEffect } from 'react';

import { dismissTopmost } from '@/utils/closeLayer';
import { isImeComposingEvent } from '@/utils/imeKeyboard';

/**
 * Escape dismisses the topmost overlay registered in the close-layer stack —
 * the same stack (and therefore the same z-order priority) Cmd+W uses.
 *
 * Only mount this while an overlay is actually open: the registry always
 * contains lower layers (page panels, the plugin drawer), and a permanently
 * active Escape listener would let a stray key press close those too.
 *
 * Because dismissal follows z-index, one Escape press closes exactly one
 * layer: a config dialog portaled above the plugin drawer (50) closes first
 * and the drawer (40) stays put. `stopImmediatePropagation` keeps other
 * document-level Escape listeners from reacting to the same press.
 */
export function useEscapeCloseLayer(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key !== 'Escape' || !dismissTopmost()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [enabled]);
}
