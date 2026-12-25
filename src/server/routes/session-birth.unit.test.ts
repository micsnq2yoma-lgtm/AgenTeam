import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import { validatePreparedSessionBirth } from './session-birth';

type SessionStoreModule = typeof import('../SessionStore');

let home: string;
let store: SessionStoreModule;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'agenteam-prepared-birth-'));
  // Windows os.homedir() ignores HOME. Verify isolation before the first write.
  vi.stubEnv('AGENTEAM_DATA_DIR', join(home, '.agenteam'));
  vi.resetModules();
  const { resolveAgenteamDataDir } = await import('../utils/data-root');
  expect(resolveAgenteamDataDir()).toBe(join(home, '.agenteam'));
  store = await import('../SessionStore');
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('validatePreparedSessionBirth (#68a)', () => {
  it('allows desktop external system-cli prepared birth (antigravity + gemini-4-neon, claude-code, system codex)', () => {
    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
      }),
    ).toEqual({ ok: true });

    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'claude-code',
        runtimeSource: 'system-cli',
      }),
    ).toEqual({ ok: true });

    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.5',
      }),
    ).toEqual({ ok: true });
  });

  it('allows desktop builtin override prepared birth with explicit providerId or model', () => {
    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'builtin',
        providerId: 'deepseek',
        model: 'deepseek-chat',
      }),
    ).toEqual({ ok: true });

    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'builtin',
        providerId: 'anthropic-sub',
      }),
    ).toEqual({ ok: true });
  });

  it('allows desktop managed-provider prepared birth when providerExecutionIdentity is present', () => {
    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.5',
        providerExecutionIdentity: {
          kind: 'runtime-backed-provider',
          providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
          runtime: 'codex',
          runtimeSource: 'managed-provider',
          model: 'gpt-5.5',
        },
      }),
    ).toEqual({ ok: true });
  });

  it('rejects non-desktop origin, managed-provider without providerExecutionIdentity, and bare builtin without provider/model', () => {
    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: 'Prepared session birth is only supported for desktop sessions.',
    });

    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        model: 'gpt-5.5',
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: 'Prepared session birth requires providerExecutionIdentity.',
    });

    expect(
      validatePreparedSessionBirth({
        origin: { kind: 'desktop', surface: 'agent_card' },
        runtime: 'builtin',
      }),
    ).toEqual({
      ok: false,
      status: 400,
      error: expect.stringContaining('Prepared session birth requires'),
    });
  });

  it('commits an antigravity prepared session on first user turn while keeping runtime/model and hides/rolls back unused ones', async () => {
    const workspaceDir = join(home, 'daily-chat');
    const created = await store.createSession(workspaceDir, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      origin: { kind: 'desktop', surface: 'agent_card' },
      materializationState: 'prepared',
      materializationSourceSessionId: 'pending-tab-agy-1',
    });

    expect(store.isHistoryVisibleSession(created)).toBe(false);

    const committed = await store.commitPreparedSessionForFirstUserTurn(created.id, {
      messageText: '帮我写一段摘要',
      lastActiveAt: '2026-12-24T22:30:00.000Z',
      lastMessagePreview: '帮我写一段摘要',
    });

    expect(committed).toEqual(
      expect.objectContaining({
        id: created.id,
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        materializationState: undefined,
        materializationSourceSessionId: undefined,
        title: '帮我写一段摘要',
      }),
    );
    expect(store.isHistoryVisibleSession(store.getSessionMetadata(created.id)!)).toBe(true);

    // Unused prepared session rolls back cleanly without leaving an empty session behind
    const abandoned = await store.createSession(workspaceDir, {
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      model: 'gemini-4-neon',
      origin: { kind: 'desktop', surface: 'agent_card' },
      materializationState: 'prepared',
      materializationSourceSessionId: 'pending-tab-agy-abandoned',
    });
    expect(store.isHistoryVisibleSession(abandoned)).toBe(false);

    const rollback = await store.deleteSession(abandoned.id, {
      kind: 'prepared-materialization-rollback',
      sourceSessionId: 'pending-tab-agy-abandoned',
    });
    expect(rollback.deleted).toBe(true);
    expect(store.getSessionMetadata(abandoned.id)).toBeNull();
  });
});
