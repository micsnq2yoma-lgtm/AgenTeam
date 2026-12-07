import { describe, expect, it } from 'vitest';
import {
  getDefaultNewSessionPermissionMode,
  mapPermissionModeAcrossRuntimes,
} from './runtimeBirthFields';
import { ANTIGRAVITY_FULL_ACCESS, type RuntimeType } from './types/runtime';

describe('getDefaultNewSessionPermissionMode', () => {
  it('maps global fullAgency preference to each runtime full-autonomy equivalent', () => {
    expect(getDefaultNewSessionPermissionMode('builtin', 'fullAgency')).toBe('fullAgency');
    expect(getDefaultNewSessionPermissionMode('claude-code', 'fullAgency')).toBe('bypassPermissions');
    expect(getDefaultNewSessionPermissionMode('codex', 'fullAgency')).toBe('no-restrictions');
    expect(getDefaultNewSessionPermissionMode('antigravity', 'fullAgency')).toBe(ANTIGRAVITY_FULL_ACCESS);
  });

  it('defaults to fullAgency equivalents when preference is omitted', () => {
    expect(getDefaultNewSessionPermissionMode('builtin', undefined)).toBe('fullAgency');
    expect(getDefaultNewSessionPermissionMode('codex', undefined)).toBe('no-restrictions');
    expect(getDefaultNewSessionPermissionMode('antigravity', undefined)).toBe(ANTIGRAVITY_FULL_ACCESS);
    expect(getDefaultNewSessionPermissionMode('claude-code', undefined)).toBe('bypassPermissions');
  });

  it('maps global auto preference to each runtime interactive default', () => {
    expect(getDefaultNewSessionPermissionMode('builtin', 'auto')).toBe('auto');
    expect(getDefaultNewSessionPermissionMode('codex', 'auto')).toBe('full-auto');
    expect(getDefaultNewSessionPermissionMode('antigravity', 'auto')).toBe('accept-edits');
    expect(getDefaultNewSessionPermissionMode('claude-code', 'auto')).toBe('manual');
  });

  it('maps global smartAuto preference to each runtime smart-approval equivalent', () => {
    expect(getDefaultNewSessionPermissionMode('builtin', 'smartAuto')).toBe('smartAuto');
    expect(getDefaultNewSessionPermissionMode('claude-code', 'smartAuto')).toBe('auto');
    expect(getDefaultNewSessionPermissionMode('codex', 'smartAuto')).toBe('full-auto');
    expect(getDefaultNewSessionPermissionMode('antigravity', 'smartAuto')).toBe('auto');
  });

  it('maps global plan preference to plan or the strictest visible mode per runtime', () => {
    expect(getDefaultNewSessionPermissionMode('builtin', 'plan')).toBe('plan');
    expect(getDefaultNewSessionPermissionMode('claude-code', 'plan')).toBe('plan');
    expect(getDefaultNewSessionPermissionMode('codex', 'plan')).toBe('suggest');
    expect(getDefaultNewSessionPermissionMode('antigravity', 'plan')).toBe('plan');
  });
});

describe('mapPermissionModeAcrossRuntimes', () => {
  const fullAutonomyByRuntime: Record<RuntimeType, string> = {
    builtin: 'fullAgency',
    'claude-code': 'bypassPermissions',
    codex: 'no-restrictions',
    antigravity: ANTIGRAVITY_FULL_ACCESS,
  };

  it('preserves full-autonomy semantics across every pair of runtimes', () => {
    const runtimes = Object.keys(fullAutonomyByRuntime) as RuntimeType[];
    for (const source of runtimes) {
      for (const target of runtimes) {
        expect(
          mapPermissionModeAcrossRuntimes(fullAutonomyByRuntime[source], target),
          `${source} -> ${target}`,
        ).toBe(fullAutonomyByRuntime[target]);
      }
    }
  });

  it('preserves plan, ask-approval, and auto-approve semantics across runtimes', () => {
    expect(mapPermissionModeAcrossRuntimes('plan', 'codex')).toBe('suggest');
    expect(mapPermissionModeAcrossRuntimes('suggest', 'builtin')).toBe('plan');
    expect(mapPermissionModeAcrossRuntimes('plan', 'antigravity')).toBe('plan');
    expect(mapPermissionModeAcrossRuntimes('plan', 'claude-code')).toBe('plan');

    expect(mapPermissionModeAcrossRuntimes('auto-edit', 'antigravity')).toBe('accept-edits');
    expect(mapPermissionModeAcrossRuntimes('accept-edits', 'codex')).toBe('auto-edit');
    expect(mapPermissionModeAcrossRuntimes('full-auto', 'antigravity')).toBe('auto');
    expect(mapPermissionModeAcrossRuntimes('full-auto', 'builtin')).toBe('smartAuto');
    expect(mapPermissionModeAcrossRuntimes('smartAuto', 'codex')).toBe('full-auto');
    expect(mapPermissionModeAcrossRuntimes('smartAuto', 'claude-code')).toBe('auto');
    expect(mapPermissionModeAcrossRuntimes('smartAuto', 'antigravity')).toBe('auto');
    expect(mapPermissionModeAcrossRuntimes('auto', 'codex')).toBe('full-auto');
    expect(mapPermissionModeAcrossRuntimes('acceptEdits', 'builtin')).toBe('auto');
  });

  it('returns undefined for empty or unrecognized modes so callers fall back cleanly', () => {
    expect(mapPermissionModeAcrossRuntimes(undefined, 'codex')).toBeUndefined();
    expect(mapPermissionModeAcrossRuntimes('', 'antigravity')).toBeUndefined();
    expect(mapPermissionModeAcrossRuntimes('unknown-mode', 'codex')).toBeUndefined();
  });
});
