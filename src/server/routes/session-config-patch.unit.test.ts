import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { shouldBroadcastSessionConfigChanged } from './session-config-patch';

describe('session-config-patch broadcast predicate (P1-1)', () => {
  it('returns true when model, provider, or runtime fields are patched', () => {
    expect(shouldBroadcastSessionConfigChanged({ model: 'deepseek-reasoner' })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ providerId: 'anthropic' })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ providerRoute: null })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ providerExecutionIdentity: null })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ activeTarget: { runtime: 'builtin' } })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ runtime: 'codex' })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ runtimeConfig: { model: 'gpt-5' } })).toBe(true);
    expect(shouldBroadcastSessionConfigChanged({ reasoningEffort: 'high' })).toBe(true);
  });

  it('returns false for non-config metadata patches like title, favorite, or pin', () => {
    expect(shouldBroadcastSessionConfigChanged({ title: 'Renamed', titleSource: 'user' })).toBe(false);
    expect(shouldBroadcastSessionConfigChanged({ favorite: true })).toBe(false);
    expect(shouldBroadcastSessionConfigChanged({ pinned: true })).toBe(false);
    expect(shouldBroadcastSessionConfigChanged({})).toBe(false);
    expect(shouldBroadcastSessionConfigChanged(null)).toBe(false);
  });

  it('wires generic PATCH /sessions/:id in server/index.ts to broadcast chat:session-config-changed', () => {
    const serverSource = readFileSync(
      resolve(import.meta.dirname, '../index.ts'),
      'utf8',
    );
    const routeSource = readFileSync(
      resolve(import.meta.dirname, './session-patch.ts'),
      'utf8',
    );
    expect(serverSource).toContain('handlePatchSessionRoute(sessionId, request,');
    expect(serverSource).toContain('broadcast,');
    expect(routeSource).toContain('shouldBroadcastSessionConfigChanged(payload');
    expect(routeSource).toContain("broadcast?.('chat:session-config-changed', { sessionId: updated.id })");
  });
});
