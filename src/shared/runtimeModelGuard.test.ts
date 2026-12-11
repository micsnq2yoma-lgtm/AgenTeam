import { describe, expect, it } from 'vitest';

import { validateChatSendRuntimeCompatibility } from './runtimeModelGuard';

describe('validateChatSendRuntimeCompatibility', () => {
  it('rejects Codex gpt-6-astra and subscription providerEnv sent to an antigravity runtime', () => {
    const result = validateChatSendRuntimeCompatibility({
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gpt-6-astra',
      providerEnv: { baseUrl: 'subscription' },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/antigravity/i);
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
});
