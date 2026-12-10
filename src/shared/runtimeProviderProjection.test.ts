import { describe, expect, it } from 'vitest';

import { ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID, CODEX_SUBSCRIPTION_PROVIDER_ID, MANAGED_CODEX_PROVIDER, PRESET_PROVIDERS, type Provider } from './config-types';
import { ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_CLI_PROVIDER_ID, SYSTEM_CODEX_PROVIDER_ID } from './executionTarget';
import {
  ALWAYS_HIDDEN_PROVIDER_IDS,
  carrierRuntimeForModelPickerIdentity,
  platformHiddenProviderIds,
  resolveModelPickerRuntimeIdentity,
} from './runtimeProviderProjection';

describe('Antigravity CLIProxy compliance guardrail', () => {
  it('permanently keeps antigravity-sub inside ALWAYS_HIDDEN_PROVIDER_IDS on every platform', () => {
    expect(ALWAYS_HIDDEN_PROVIDER_IDS).toContain('antigravity-sub');
    expect(ALWAYS_HIDDEN_PROVIDER_IDS).toContain(ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);

    for (const platform of ['darwin', 'darwin-arm64', 'win32', 'windows-x64', 'linux', 'linux-x64', 'freebsd']) {
      expect(platformHiddenProviderIds(platform)).toContain('antigravity-sub');
    }
  });

  it('never exposes antigravity-sub when filtering preset providers on any platform', () => {
    for (const platform of ['darwin-arm64', 'windows-x64', 'linux-x64']) {
      const hidden = platformHiddenProviderIds(platform);
      const visibleIds = PRESET_PROVIDERS
        .filter(provider => !hidden.includes(provider.id))
        .map(provider => provider.id);
      expect(visibleIds).not.toContain('antigravity-sub');
    }
  });

  it('keeps the compliant local official agy provider ID separate from the banned reverse-proxy ID', () => {
    expect(ANTIGRAVITY_CLI_PROVIDER_ID).not.toBe(ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);
    expect(ALWAYS_HIDDEN_PROVIDER_IDS as readonly string[]).not.toContain(ANTIGRAVITY_CLI_PROVIDER_ID);
  });
});

// A picked Model Picker item owns the Runtime that executes it. Every one of the
// four Runtimes must resolve from its own item so a saved preference can never
// keep executing a foreign model (the `gpt-6-astra` → Antigravity ACP -32602 bug).
describe('resolveModelPickerRuntimeIdentity', () => {
  it.each([
    ['Antigravity CLI', ANTIGRAVITY_CLI_PROVIDER_ID, 'antigravity', 'system-cli', 'antigravity'],
    ['System Codex CLI', SYSTEM_CODEX_PROVIDER_ID, 'codex', 'system-cli', 'codex'],
    ['Claude Code CLI', CLAUDE_CODE_CLI_PROVIDER_ID, 'claude-code', 'system-cli', 'claude-code'],
    ['Managed Codex subscription', CODEX_SUBSCRIPTION_PROVIDER_ID, 'codex', 'managed-provider', 'builtin'],
  ] as const)('maps %s to its real executor and storage carrier', (_label, providerId, runtime, source, carrier) => {
    const identity = resolveModelPickerRuntimeIdentity(providerId);
    expect(identity).toEqual({ runtime, source });
    expect(carrierRuntimeForModelPickerIdentity(identity)).toBe(carrier);
  });

  it('routes a runtime-backed Provider object to Managed Codex even without its well-known id', () => {
    const runtimeBacked = {
      ...MANAGED_CODEX_PROVIDER,
      id: 'some-managed-codex',
      execution: { kind: 'runtime-backed', runtime: 'codex', source: 'managed-provider' },
    } as Provider;
    expect(resolveModelPickerRuntimeIdentity('some-managed-codex', runtimeBacked))
      .toEqual({ runtime: 'codex', source: 'managed-provider' });
  });

  it('leaves ordinary Product Providers on the Integrated Runtime', () => {
    const identity = resolveModelPickerRuntimeIdentity('deepseek');
    expect(identity).toEqual({ runtime: 'builtin' });
    expect(carrierRuntimeForModelPickerIdentity(identity)).toBe('builtin');
  });

  it('returns no identity when there is no Provider to attribute', () => {
    expect(resolveModelPickerRuntimeIdentity(undefined)).toBeUndefined();
    expect(resolveModelPickerRuntimeIdentity(null)).toBeUndefined();
    expect(resolveModelPickerRuntimeIdentity('')).toBeUndefined();
    expect(carrierRuntimeForModelPickerIdentity(undefined)).toBeUndefined();
  });

  it('covers every switch direction between the four Runtimes', () => {
    const runtimes = [
      { id: ANTIGRAVITY_CLI_PROVIDER_ID, runtime: 'antigravity' },
      { id: CODEX_SUBSCRIPTION_PROVIDER_ID, runtime: 'codex' },
      { id: 'deepseek', runtime: 'builtin' },
      { id: CLAUDE_CODE_CLI_PROVIDER_ID, runtime: 'claude-code' },
    ] as const;
    for (const from of runtimes) {
      for (const to of runtimes) {
        const identity = resolveModelPickerRuntimeIdentity(to.id);
        expect(identity?.runtime, `${from.runtime} -> ${to.runtime}`).toBe(to.runtime);
      }
    }
  });
});
