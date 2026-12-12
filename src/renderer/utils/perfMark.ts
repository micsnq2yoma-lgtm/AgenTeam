/**
 * Renderer perf instrumentation (P0). No-op unless enabled, so call sites are
 * safe to leave in production. Enabled in dev (Vite dev server) OR a debug build
 * (build_dev.sh sets VITE_DEBUG_MODE=true — the same signals as @/utils/debug's
 * isDebugMode()), OR when `localStorage['agenteam:perf'] === '1'` (to profile a
 * production build). The env is read directly here, rather than importing
 * debug.ts, to avoid its `__DEBUG_MODE__` vite-define global under unit tests.
 *
 * Two outputs when enabled: (1) `performance.mark/measure` for the devtools
 * Performance panel; (2) a stable `[perf] trace=renderer phase=...` line emitted
 * via `console.debug`, which `frontendLogger` intercepts and forwards to the
 * unified log — so perf is greppable, NOT a parallel observability system. The
 * line shape reuses the shared perf-trace vocabulary (`@/shared/perfTrace`),
 * the same field vocabulary as the server-side perf-trace contract.
 *
 * See specs/prd/prd_0.2.31_frontend_perf_round1.md §P0.
 */

import {
    formatPerfLine,
    RENDERER_PERF_PHASE,
    type PerfTraceDetail,
} from '../../shared/perfTrace';

declare const __BUILD_VERSIONS__: { app?: string } | undefined;

/**
 * Low-frequency baseline renderer milestones that remain enabled in production
 * builds unless explicitly opted out via `localStorage['agenteam:perf'] = '0'`.
 * Keeps baseline telemetry comparable across releases without hot-loop overhead.
 */
export const BASELINE_RENDERER_PERF_PHASES: ReadonlySet<string> = new Set<string>([
    RENDERER_PERF_PHASE.historyPageRequested,
    RENDERER_PERF_PHASE.historyResponseDecoded,
    RENDERER_PERF_PHASE.historyRowsVisible,
    RENDERER_PERF_PHASE.longTaskWindow,
    RENDERER_PERF_PHASE.eventTimingWindow,
    RENDERER_PERF_PHASE.newTabReveal,
    'chat_painted',
]);

/** Pure gating decision — unit-tested directly (debug-flag/localStorage injected). */
export function isPerfEnabled(isDebug: boolean, lsGet: (key: string) => string | null): boolean {
    if (isDebug) return true;
    try {
        return lsGet('agenteam:perf') === '1';
    } catch {
        return false;
    }
}

/**
 * Phase-aware gating: full debug/opt-in enables every phase; production builds
 * also emit low-frequency baseline phases unless explicitly disabled with `'0'`.
 */
export function isPerfPhaseEnabled(
    phase: string,
    isDebug: boolean,
    lsGet: (key: string) => string | null,
): boolean {
    if (isDebug) return true;
    let flag: string | null = null;
    try {
        flag = lsGet('agenteam:perf');
    } catch {
        return BASELINE_RENDERER_PERF_PHASES.has(phase);
    }
    if (flag === '0') return false;
    if (flag === '1') return true;
    return BASELINE_RENDERER_PERF_PHASES.has(phase);
}

const IS_DEBUG_BUILD = Boolean(import.meta.env?.DEV) || import.meta.env?.VITE_DEBUG_MODE === 'true';

function readPerfStorageFlag(key: string): string | null {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
}

const ENABLED = isPerfEnabled(IS_DEBUG_BUILD, readPerfStorageFlag);

function resolveRendererAppVersion(): string | undefined {
    try {
        if (typeof __BUILD_VERSIONS__ !== 'undefined' && __BUILD_VERSIONS__?.app) {
            return __BUILD_VERSIONS__.app;
        }
    } catch {
        // Not defined under unit tests
    }
    return undefined;
}

/**
 * Mark a renderer interaction phase. `phase` is a `RENDERER_PERF_PHASE` value or
 * a free-form sub-phase (e.g. `tab_cache_hit`); `detail` carries structured
 * context (tabId, surface, …).
 */
export function perfMark(phase: string, detail?: PerfTraceDetail): void {
    if (!ENABLED && !isPerfPhaseEnabled(phase, IS_DEBUG_BUILD, readPerfStorageFlag)) return;
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
        try {
            performance.mark(phase);
        } catch {
            // best-effort — never throw into a render path
        }
    }
    try {
        // frontendLogger intercepts console.debug → unified log
        console.debug(formatPerfLine({
            trace: 'renderer',
            phase,
            appVersion: resolveRendererAppVersion(),
            detail,
        }));
    } catch {
        // ignore
    }
}

export function perfMeasure(name: string, startMark: string, endMark: string): void {
    if (!ENABLED && !isPerfPhaseEnabled(name, IS_DEBUG_BUILD, readPerfStorageFlag)) return;
    if (typeof performance === 'undefined' || typeof performance.measure !== 'function') return;
    try {
        performance.measure(name, startMark, endMark);
        const entry = performance.getEntriesByName?.(name).pop();
        const durationMs = entry ? Math.round(entry.duration) : undefined;
        console.debug(formatPerfLine({
            trace: 'renderer',
            phase: name,
            appVersion: resolveRendererAppVersion(),
            durationMs,
        }));
    } catch {
        // ignore — e.g. a start mark that never fired
    }
}
