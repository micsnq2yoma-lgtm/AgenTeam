import { describe, expect, it } from 'vitest';

import { validateChatSendRuntimeCompatibility } from './runtimeModelGuard';

describe('validateChatSendRuntimeCompatibility', () => {
  it('allows desktop subscription sentinel payloads on external system-CLI runtimes (antigravity / claude-code / codex)', () => {
    // TabProvider.tsx sends `providerEnv: 'subscription'` whenever no custom
    // third-party provider is attached (including all external system-CLI sends).
    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon-medium',
        providerEnv: 'subscription',
      }),
    ).toEqual({ ok: true });

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon-medium',
        providerEnv: { baseUrl: 'subscription' },
      }),
    ).toEqual({ ok: true });

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'claude-code',
        runtimeSource: 'system-cli',
        model: 'claude-sonnet-4-6',
        providerEnv: 'subscription',
      }),
    ).toEqual({ ok: true });

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.3-codex',
        providerEnv: 'subscription',
      }),
    ).toEqual({ ok: true });
  });

  it('still rejects real third-party providerEnv / providerRoute on external system-CLI runtimes', () => {
    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon-medium',
        providerEnv: { baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'sk-test' },
      }).ok,
    ).toBe(false);

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon-medium',
        providerEnv: { baseUrl: 'subscription', apiKey: 'sk-should-not-pass' },
      }).ok,
    ).toBe(false);

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon-medium',
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' },
      }).ok,
    ).toBe(false);

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'claude-code',
        runtimeSource: 'system-cli',
        model: 'claude-sonnet-4-6',
        providerEnv: { baseUrl: 'https://proxy.example.com/v1', apiKey: 'sk-test' },
      }).ok,
    ).toBe(false);

    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.3-codex',
        providerRoute: { kind: 'provider', providerId: 'openai', model: 'gpt-5.3-codex' },
      }).ok,
    ).toBe(false);
  });

  it('rejects Codex gpt-6-astra sent to an antigravity runtime even with subscription sentinel', () => {
    const withStringSentinel = validateChatSendRuntimeCompatibility({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gpt-6-astra',
      providerEnv: 'subscription',
    });
    expect(withStringSentinel.ok).toBe(false);
    expect(withStringSentinel.reason).toMatch(/gpt-6-astra/i);
    expect(withStringSentinel.reason).toMatch(/antigravity/i);

    const withObjectSentinel = validateChatSendRuntimeCompatibility({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gpt-6-astra',
      providerEnv: { baseUrl: 'subscription' },
    });
    expect(withObjectSentinel.ok).toBe(false);
    expect(withObjectSentinel.reason).toMatch(/antigravity/i);
  });

  it('rejects foreign model families across antigravity, codex, and claude-code runtimes', () => {
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'antigravity', runtimeSource: 'system-cli', model: 'gpt-6-astra' }).ok,
    ).toBe(false);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'antigravity', runtimeSource: 'system-cli', model: 'deepseek-flash' }).ok,
    ).toBe(false);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'codex', runtimeSource: 'managed-provider', model: 'claude-sonnet-4-6' }).ok,
    ).toBe(false);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'codex', runtimeSource: 'system-cli', model: 'gemini-4-neon' }).ok,
    ).toBe(false);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'claude-code', runtimeSource: 'system-cli', model: 'gpt-5.3-codex' }).ok,
    ).toBe(false);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'claude-code', runtimeSource: 'system-cli', model: 'deepseek-chat' }).ok,
    ).toBe(false);
  });

  it('allows compatible models for each external runtime and any provider model for builtin', () => {
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'antigravity', runtimeSource: 'system-cli', model: 'gemini-4-neon' }).ok,
    ).toBe(true);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'antigravity', runtimeSource: 'system-cli', model: 'claude-sonnet-4-6' }).ok,
    ).toBe(true);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'codex', runtimeSource: 'managed-provider', model: 'gpt-6-astra' }).ok,
    ).toBe(true);
    expect(
      validateChatSendRuntimeCompatibility({ runtime: 'claude-code', runtimeSource: 'system-cli', model: 'claude-opus-4-6' }).ok,
    ).toBe(true);
    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'builtin',
        model: 'deepseek-flash',
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' },
      }).ok,
    ).toBe(true);
    expect(
      validateChatSendRuntimeCompatibility({
        runtime: 'builtin',
        model: 'gpt-5.4',
        providerEnv: { baseUrl: 'https://proxy.example.com/v1' },
      }).ok,
    ).toBe(true);
  });

  it('mirrors TabProvider desktop sendPayload construction across all 4 runtimes without false positives', () => {
    const buildDesktopSendPayload = (args: {
      model?: string;
      providerRoute?: { kind: 'provider'; providerId: string; model: string };
      providerEnv?: { baseUrl?: string; apiKey?: string };
    }) => ({
      model: args.model,
      providerRoute: args.providerRoute,
      ...(args.providerRoute ? {} : { providerEnv: args.providerEnv ?? 'subscription' }),
    });

    const cases = [
      {
        runtime: 'antigravity' as const,
        runtimeSource: 'system-cli' as const,
        payload: buildDesktopSendPayload({ model: 'gemini-4-neon-medium' }),
      },
      {
        runtime: 'claude-code' as const,
        runtimeSource: 'system-cli' as const,
        payload: buildDesktopSendPayload({ model: 'claude-opus-4-6' }),
      },
      {
        runtime: 'codex' as const,
        runtimeSource: 'system-cli' as const,
        payload: buildDesktopSendPayload({ model: 'gpt-5.3-codex' }),
      },
      {
        runtime: 'codex' as const,
        runtimeSource: 'managed-provider' as const,
        payload: buildDesktopSendPayload({ model: 'gpt-6-astra' }),
      },
      {
        runtime: 'builtin' as const,
        runtimeSource: undefined,
        payload: buildDesktopSendPayload({
          model: 'deepseek-flash',
          providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-flash' },
        }),
      },
    ];

    for (const c of cases) {
      expect(
        validateChatSendRuntimeCompatibility({
          runtime: c.runtime,
          runtimeSource: c.runtimeSource,
          model: c.payload.model,
          providerRoute: c.payload.providerRoute,
          providerEnv: c.payload.providerEnv,
        }),
      ).toEqual({ ok: true });
    }
  });
});
