import { describe, expect, it } from 'vitest';

import {
  buildSessionSnapshotPatchUpdates,
  validateSessionPermissionModeForPatch,
  validateSessionRuntimeFieldsForPatch,
} from './session-snapshot-patch';
import type { SessionMetadata } from '../types/session';

function metadata(partial: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'session-1',
    agentDir: '/workspace',
    title: 'Session',
    createdAt: '2026-06-24T00:00:00.000Z',
    lastActiveAt: '2026-06-24T00:00:00.000Z',
    ...partial,
  };
}

describe('buildSessionSnapshotPatchUpdates', () => {
  it('does not inherit Agent libraries on legacy promotion and clears a Session binding explicitly', () => {
    const kb = 'kb_0123456789ab';
    const common = { baseSnapshot: { knowledgeBaseIds: [kb] }, nowIso: '2026-06-24T01:00:00.000Z' };
    expect(buildSessionSnapshotPatchUpdates({
      ...common, existing: metadata(), payload: { model: 'new-model' },
    })).not.toHaveProperty('knowledgeBaseIds');
    expect(buildSessionSnapshotPatchUpdates({
      ...common, existing: metadata({ knowledgeBaseIds: [kb] }), payload: { knowledgeBaseIds: null },
    }).knowledgeBaseIds).toEqual([]);
  });

  it('promotes a legacy model-only patch with a complete snapshot baseline', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({ runtime: 'builtin' }),
      baseSnapshot: {
        runtime: 'builtin',
        providerId: 'zhipu',
        model: 'glm-4.7',
        permissionMode: 'fullAgency',
        reasoningEffort: 'default',
        mcpEnabledServers: ['fs'],
        enabledPluginIds: ['reviewer'],
      },
      payload: { model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      runtime: 'builtin',
      providerId: 'zhipu',
      model: 'glm-4.7-air',
      permissionMode: 'fullAgency',
      reasoningEffort: 'default',
      mcpEnabledServers: ['fs'],
      enabledPluginIds: ['reviewer'],
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('lets existing metadata override the agent baseline before applying the explicit patch', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        providerId: 'deepseek',
        model: 'deepseek-v4-flash',
        permissionMode: 'fullAgency',
      }),
      baseSnapshot: {
        providerId: 'zhipu',
        model: 'glm-4.7',
        permissionMode: 'auto',
      },
      payload: { model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toMatchObject({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      permissionMode: 'fullAgency',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('clears stale providerEnvJson when providerId changes without an explicit env payload', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"old"}',
      }),
      payload: { providerId: 'deepseek', model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('preserves providerEnvJson when provider-scoped model patch stays on the same provider', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: { providerId: 'zhipu', model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerId: 'zhipu',
      model: 'glm-4.7-air',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
    expect('providerEnvJson' in updates).toBe(false);
  });

  it('normalizes concrete providerRoute into providerId/model and clears frozen env', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: {
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('does not persist providerEnvJson even when the same payload sends a concrete providerRoute', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: {
        providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
        providerEnvJson: '{"providerId":"deepseek","apiKey":"must-not-stick"}',
      },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: { kind: 'provider', providerId: 'deepseek', model: 'deepseek-v4-pro' },
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('clears provider identity when providerRoute is explicitly cleared', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T00:30:00.000Z',
        providerId: 'zhipu',
        providerRoute: { kind: 'provider', providerId: 'zhipu', model: 'glm-4.7' },
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      }),
      payload: { providerRoute: null },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      providerRoute: undefined,
      providerId: undefined,
      providerEnvJson: undefined,
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('keeps base providerEnvJson during first promotion when provider does not change', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      baseSnapshot: {
        runtime: 'builtin',
        providerId: 'zhipu',
        providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
        model: 'glm-4.7',
        permissionMode: 'fullAgency',
      },
      payload: { providerId: 'zhipu', model: 'glm-4.7-air' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toMatchObject({
      runtime: 'builtin',
      providerId: 'zhipu',
      providerEnvJson: '{"providerId":"zhipu","apiKey":"frozen"}',
      model: 'glm-4.7-air',
      permissionMode: 'fullAgency',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('uses runtime defaults when no agent baseline exists during promotion', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      payload: { model: 'deepseek-v4-pro' },
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({
      runtime: 'builtin',
      model: 'deepseek-v4-pro',
      permissionMode: 'auto',
      reasoningEffort: 'default',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });
  });

  it('does not stamp configSnapshotAt for metadata-only patches', () => {
    const updates = buildSessionSnapshotPatchUpdates({
      existing: metadata(),
      payload: {},
      nowIso: '2026-06-24T01:00:00.000Z',
    });

    expect(updates).toEqual({});
  });

  it('persists activeTarget updates and clears activeTarget when patched with null', () => {
    const target = {
      executor: 'agy-acp' as const,
      providerId: 'antigravity-cli',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'high',
    };
    const setUpdates = buildSessionSnapshotPatchUpdates({
      existing: metadata({ configSnapshotAt: '2026-06-24T00:00:00.000Z' }),
      payload: {
        activeTarget: target,
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      },
      nowIso: '2026-06-24T01:00:00.000Z',
    });
    expect(setUpdates).toEqual({
      activeTarget: target,
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      configSnapshotAt: '2026-06-24T01:00:00.000Z',
    });

    const clearUpdates = buildSessionSnapshotPatchUpdates({
      existing: metadata({
        configSnapshotAt: '2026-06-24T01:00:00.000Z',
        activeTarget: target,
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      }),
      payload: {
        activeTarget: null,
        model: null,
        reasoningEffort: null,
      },
      nowIso: '2026-06-24T02:00:00.000Z',
    });
    expect(clearUpdates).toEqual({
      activeTarget: undefined,
      model: undefined,
      reasoningEffort: undefined,
      configSnapshotAt: '2026-06-24T02:00:00.000Z',
    });
  });

  it('validates permissionMode using activeTarget executor alone when payload.runtime is omitted', () => {
    const builtinExisting = metadata({ runtime: 'builtin', permissionMode: 'auto' });

    // activeTarget alone derives antigravity -> accepts 'accept-edits', rejects builtin 'smartAuto'
    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'agy-acp', providerId: 'antigravity-cli', modelId: 'gemini-4-neon' },
          permissionMode: 'accept-edits',
        },
      }),
    ).toEqual({ ok: true, permissionMode: 'accept-edits' });

    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'agy-acp', providerId: 'antigravity-cli', modelId: 'gemini-4-neon' },
          permissionMode: 'smartAuto',
        },
      }).ok,
    ).toBe(false);

    // activeTarget alone derives codex managed-provider vs system-cli
    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'managed-codex', providerId: 'codex-sub', modelId: 'gpt-5.3-codex' },
          permissionMode: 'no-restrictions',
        },
      }),
    ).toEqual({ ok: true, permissionMode: 'no-restrictions' });

    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'managed-codex', providerId: 'codex-sub', modelId: 'gpt-5.3-codex' },
          permissionMode: 'full-auto',
        },
      }).ok,
    ).toBe(false);

    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'system-codex', providerId: 'codex-cli', modelId: 'gpt-5.3-codex' },
          permissionMode: 'full-auto',
        },
      }),
    ).toEqual({ ok: true, permissionMode: 'full-auto' });

    // activeTarget alone derives claude-code
    expect(
      validateSessionPermissionModeForPatch({
        existing: builtinExisting,
        payload: {
          activeTarget: { executor: 'claude-code', providerId: 'claude-code-cli', modelId: 'claude-sonnet-4-5' },
          permissionMode: 'bypassPermissions',
        },
      }),
    ).toEqual({ ok: true, permissionMode: 'bypassPermissions' });
  });

  it('validates runtime and runtimeSource against canonical whitelists', () => {
    expect(validateSessionRuntimeFieldsForPatch({ runtime: 'antigravity', runtimeSource: 'system-cli' })).toEqual({ ok: true });
    expect(validateSessionRuntimeFieldsForPatch({ runtime: null, runtimeSource: null })).toEqual({ ok: true });
    expect(validateSessionRuntimeFieldsForPatch({ runtime: 'unknown-rt' }).ok).toBe(false);
    expect(validateSessionRuntimeFieldsForPatch({ runtime: 'codex', runtimeSource: 'unknown-src' }).ok).toBe(false);
    expect(validateSessionRuntimeFieldsForPatch({ runtime: 'builtin', runtimeSource: 'system-cli' }).ok).toBe(false);
  });
});
