export const EVENT_COMPANION_STATE = 'companion-overlay:state';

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

const ALLOWED_MODES = new Set<CompanionOverlayMode>([
  'hidden',
  'idle',
  'working',
  'dodging',
  'paused',
]);

const ALLOWED_PHASES = new Set<CompanionOverlayPhase>([
  'hidden',
  'idle',
  'observing',
  'acting',
  'handover',
  'emergency_stopped',
]);

export function isCompanionOverlayRoute(search: string): boolean {
  return new URLSearchParams(search).get('companionOverlay') === '1';
}

/**
 * Strictly parse whitelisted initial enum query parameters passed by the Rust
 * host when creating the companion overlay window (`?companionOverlay=1&mode=...&phase=...`).
 * Any unknown or malformed parameter safely falls back to `DEFAULT_COMPANION_SNAPSHOT`
 * (`hidden`) with zero free-text or PII surface.
 */
export function parseInitialCompanionSnapshot(search: string): CompanionVisualSnapshot {
  if (!search) {
    return DEFAULT_COMPANION_SNAPSHOT;
  }
  const params = new URLSearchParams(search);
  const rawMode = params.get('mode');
  if (!rawMode || !ALLOWED_MODES.has(rawMode as CompanionOverlayMode)) {
    return DEFAULT_COMPANION_SNAPSHOT;
  }
  const mode = rawMode as CompanionOverlayMode;
  const rawPhase = params.get('phase');
  if (rawPhase !== null && !ALLOWED_PHASES.has(rawPhase as CompanionOverlayPhase)) {
    return DEFAULT_COMPANION_SNAPSHOT;
  }
  const phase = rawPhase ? (rawPhase as CompanionOverlayPhase) : undefined;
  return {
    mode,
    ...(phase ? { phase } : {}),
    generation: 0,
    layoutVersion: 0,
    updatedAtMs: 0,
  };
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
