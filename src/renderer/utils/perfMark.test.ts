import { describe, expect, it } from 'vitest';

import {
    BASELINE_RENDERER_PERF_PHASES,
    isPerfEnabled,
    isPerfPhaseEnabled,
} from './perfMark';

describe('isPerfEnabled — perf-mark gating', () => {
    it('is enabled in a dev/debug build (DEV or VITE_DEBUG_MODE) regardless of localStorage', () => {
        expect(isPerfEnabled(true, () => null)).toBe(true);
        expect(isPerfEnabled(true, () => '0')).toBe(true);
    });

    it('is enabled in a prod build only when the localStorage flag is exactly "1"', () => {
        expect(isPerfEnabled(false, () => '1')).toBe(true);
    });

    it('is disabled in a prod build without the flag', () => {
        expect(isPerfEnabled(false, () => null)).toBe(false);
        expect(isPerfEnabled(false, () => '0')).toBe(false);
        expect(isPerfEnabled(false, () => 'true')).toBe(false);
    });

    it('is disabled and never throws when localStorage access throws', () => {
        expect(isPerfEnabled(false, () => { throw new Error('blocked'); })).toBe(false);
    });
});

describe('isPerfPhaseEnabled — baseline production telemetry', () => {
    it('enables low-frequency baseline phases by default in prod unless opted out with "0"', () => {
        expect(BASELINE_RENDERER_PERF_PHASES.has('history_rows_visible')).toBe(true);
        expect(BASELINE_RENDERER_PERF_PHASES.has('longtask_window')).toBe(true);
        expect(isPerfPhaseEnabled('history_rows_visible', false, () => null)).toBe(true);
        expect(isPerfPhaseEnabled('longtask_window', false, () => null)).toBe(true);
        expect(isPerfPhaseEnabled('history_rows_visible', false, () => '0')).toBe(false);
        expect(isPerfPhaseEnabled('longtask_window', false, () => '0')).toBe(false);
    });

    it('keeps non-baseline phases gated behind debug or explicit "1" flag', () => {
        expect(isPerfPhaseEnabled('custom_debug_phase', false, () => null)).toBe(false);
        expect(isPerfPhaseEnabled('custom_debug_phase', false, () => '1')).toBe(true);
        expect(isPerfPhaseEnabled('custom_debug_phase', true, () => '0')).toBe(true);
    });
});
