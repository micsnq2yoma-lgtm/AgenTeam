import { describe, expect, it } from 'vitest';

import {
  ANTIGRAVITY_NATIVE_FULL_ACCESS,
  CANONICAL_PERMISSION_LABELS,
  CANONICAL_PERMISSION_MODES,
  canonicalPermissionLabel,
  canonicalToNativePermissionMode,
  canonicalToRuntimePermissionMode,
  getAgyAcpPermissionPolicy,
  getMaxCanonicalPermissionMode,
  isCanonicalPermissionMode,
  nativeToCanonicalPermissionMode,
  runtimeToCanonicalPermissionMode,
  tryNativeToCanonicalPermissionMode,
  type CanonicalPermissionMode,
} from './canonicalPermission';
import type { ExecutorKind } from './executionTarget';

describe('canonicalPermission contract', () => {
  it('exposes the 4 unified canonical modes with PR #41 Chinese labels', () => {
    expect(CANONICAL_PERMISSION_MODES).toEqual(['plan', 'ask', 'auto', 'full_access']);
    expect(CANONICAL_PERMISSION_LABELS).toEqual({
      plan: '规划模式',
      ask: '请求批准',
      auto: '智能批准',
      full_access: '完全自主',
    });
    expect(canonicalPermissionLabel('full_access')).toBe('完全自主');
    expect(getMaxCanonicalPermissionMode()).toBe('full_access');
    expect(isCanonicalPermissionMode('plan')).toBe(true);
    expect(isCanonicalPermissionMode('fullAgency')).toBe(false);
  });

  it.each<[ExecutorKind, Record<CanonicalPermissionMode, string>]>([
    ['claude-sdk', { plan: 'plan', ask: 'auto', auto: 'smartAuto', full_access: 'fullAgency' }],
    ['agy-acp', { plan: 'plan', ask: 'accept-edits', auto: 'auto', full_access: ANTIGRAVITY_NATIVE_FULL_ACCESS }],
    ['managed-codex', { plan: 'suggest', ask: 'auto-edit', auto: 'full-auto', full_access: 'no-restrictions' }],
    ['system-codex', { plan: 'suggest', ask: 'auto-edit', auto: 'full-auto', full_access: 'no-restrictions' }],
    ['claude-code', { plan: 'plan', ask: 'acceptEdits', auto: 'auto', full_access: 'bypassPermissions' }],
  ])('maps canonical modes to native strings for %s', (executor, expected) => {
    for (const mode of CANONICAL_PERMISSION_MODES) {
      expect(canonicalToNativePermissionMode(executor, mode)).toBe(expected[mode]);
    }
  });

  it('round-trips every 4-level executor losslessly between canonical and native values', () => {
    const fourLevelExecutors: ExecutorKind[] = ['claude-sdk', 'agy-acp', 'managed-codex', 'system-codex', 'claude-code'];
    for (const executor of fourLevelExecutors) {
      for (const mode of CANONICAL_PERMISSION_MODES) {
        const nativeMode = canonicalToNativePermissionMode(executor, mode);
        expect(tryNativeToCanonicalPermissionMode(executor, nativeMode)).toBe(mode);
        expect(nativeToCanonicalPermissionMode(executor, nativeMode)).toBe(mode);
      }
    }
  });

  it('normalizes legacy and alias native permission strings safely', () => {
    expect(nativeToCanonicalPermissionMode('claude-sdk', 'acceptEdits')).toBe('ask');
    expect(nativeToCanonicalPermissionMode('claude-sdk', 'custom')).toBe('ask');
    expect(nativeToCanonicalPermissionMode('claude-sdk', 'bypassPermissions')).toBe('full_access');
    expect(nativeToCanonicalPermissionMode('agy-acp', 'default')).toBe('ask');
    expect(nativeToCanonicalPermissionMode('claude-code', 'manual')).toBe('ask');
    expect(nativeToCanonicalPermissionMode('claude-code', 'dontAsk')).toBe('ask');
    expect(tryNativeToCanonicalPermissionMode('agy-acp', 'unknown-mode')).toBeUndefined();
    expect(nativeToCanonicalPermissionMode('agy-acp', 'unknown-mode', 'plan')).toBe('plan');
  });

  it('maps agy-acp policy for zero-restart hot switching (no --dangerously-skip-permissions)', () => {
    expect(getAgyAcpPermissionPolicy('plan')).toEqual({
      acpMode: 'plan',
      hostAutoAllow: false,
      hostEnforceReadOnly: true,
    });
    expect(getAgyAcpPermissionPolicy('ask')).toEqual({
      acpMode: 'accept-edits',
      hostAutoAllow: false,
      hostEnforceReadOnly: false,
    });
    expect(getAgyAcpPermissionPolicy('auto')).toEqual({
      acpMode: 'auto',
      hostAutoAllow: false,
      hostEnforceReadOnly: false,
    });
    expect(getAgyAcpPermissionPolicy('full_access')).toEqual({
      acpMode: 'accept-edits',
      hostAutoAllow: true,
      hostEnforceReadOnly: false,
    });
  });

  it('bridges legacy RuntimeType helpers accurately', () => {
    expect(canonicalToRuntimePermissionMode('antigravity', 'full_access')).toBe(ANTIGRAVITY_NATIVE_FULL_ACCESS);
    expect(canonicalToRuntimePermissionMode('antigravity', 'plan')).toBe('plan');
    expect(runtimeToCanonicalPermissionMode('codex', 'full-auto')).toBe('auto');
    expect(runtimeToCanonicalPermissionMode('builtin', 'fullAgency')).toBe('full_access');
  });
});
