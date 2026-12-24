export const EVENT_COMPANION_STATE = 'companion-overlay:state';
export const EVENT_COMPANION_READY = 'companion-overlay:ready';

export type CompanionOverlayMode = 'hidden' | 'idle' | 'working' | 'dodging' | 'paused';

export type CompanionOverlayPhase =
  | 'hidden'
  | 'idle'
  | 'observing'
  | 'acting'
  | 'handover'
  | 'emergency_stopped';

export interface CompanionVisualSnapshot {
  mode: CompanionOverlayMode;
  phase?: CompanionOverlayPhase;
  generation: number;
  layoutVersion: number;
  updatedAtMs: number;
}

export const DEFAULT_COMPANION_SNAPSHOT: CompanionVisualSnapshot = {
  mode: 'hidden',
  generation: 0,
  layoutVersion: 0,
  updatedAtMs: 0,
};

export function isCompanionOverlayRoute(search: string): boolean {
  return new URLSearchParams(search).get('companionOverlay') === '1';
}

/**
 * Minimalist 3B sans-serif status capsule labels.
 * Per ISS-038 decision 5A, sensitive input and general pause share one unified
 * calm label with zero window-title / password / field leakage.
 */
export function companionStatusLabel(
  mode: Exclude<CompanionOverlayMode, 'hidden'>,
  phase?: CompanionOverlayPhase,
): string {
  if (phase === 'observing') return '观察中';
  if (phase === 'acting') return '操作中';
  if (phase === 'handover') return '等待接管';
  if (phase === 'emergency_stopped') return '已急停';
  switch (mode) {
    case 'working':
      return '工作中';
    case 'dodging':
      return '避让中';
    case 'paused':
      return '已暂停 · 等待接管';
    case 'idle':
      return '待命中';
  }
}
