import { describe, it, expect } from 'vitest';

import { buildAgentForProject } from '../../shared/agentWorkspaceIdentity';
import { ANTIGRAVITY_FULL_ACCESS } from '../../shared/types/runtime';
import { continuationBirthFields, snapshotForImRuntimeSwitch, snapshotForForkedSession, snapshotForOwnedSession, snapshotForImSession } from './session-snapshot';
import type { SessionMetadata } from '../types/session';
import type { AgentConfig } from '../../shared/types/agent';

// #324 regression (cross-review Critical): owned desktop/cron sessions must
// FREEZE reasoningEffort at creation, with the same runtime-aware dispatch as
// model (issue #224) — otherwise later agent-level effort changes silently
// change old sessions, violating the D1 ownership contract.
function makeAgent(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: 'a1',
    name: 'A',
    enabled: true,
    permissionMode: 'auto',
    channels: [],
    ...overrides,
  };
}

it.each(['builtin', 'codex'] as const)('freezes %s library bindings at Session birth', runtime => {
  const before = 'kb_0123456789ab';
  const after = 'kb_fedcba987654';
  const agent = makeAgent({ runtime, knowledgeBaseIds: [before] });
  const existing = snapshotForOwnedSession(agent);
  agent.knowledgeBaseIds![0] = after;
  expect(existing.knowledgeBaseIds).toEqual([before]);
  expect(snapshotForOwnedSession(agent).knowledgeBaseIds).toEqual([after]);
  expect(snapshotForForkedSession(existing as SessionMetadata, snapshotForOwnedSession(agent)).knowledgeBaseIds).toEqual([before]);
});

describe('snapshotForOwnedSession — reasoning effort capture (#324)', () => {
  it('builtin: captures agent.reasoningEffort', () => {
    const snap = snapshotForOwnedSession(makeAgent({ reasoningEffort: 'max', model: 'claude-fable-5' }));
    expect(snap.reasoningEffort).toBe('max');
    expect(snap.model).toBe('claude-fable-5');
  });

  it('external: captures runtimeConfig.reasoningEffort, not the builtin field', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      runtime: 'codex',
      reasoningEffort: 'max', // stale builtin value must NOT leak (issue #224 class)
      runtimeConfig: { model: 'gpt-5.2-codex', reasoningEffort: 'xhigh' },
    }));
    expect(snap.reasoningEffort).toBe('xhigh');
    expect(snap.model).toBe('gpt-5.2-codex');
  });

  it("external: preserves literal 'default' to pin a session back to runtime defaults", () => {
    const snap = snapshotForOwnedSession(makeAgent({
      runtime: 'codex',
      reasoningEffort: 'max',
      runtimeConfig: { model: 'gpt-5.2-codex', reasoningEffort: 'default' },
    }));

    expect(snap.reasoningEffort).toBe('default');
  });

  it('runtime override snapshots the target runtime view instead of post-hoc mutating runtime', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      runtime: 'builtin',
      model: 'claude-opus-4-7',
      reasoningEffort: 'max',
      permissionMode: 'fullAgency',
      runtimeConfig: { model: 'claude-sonnet-4-5', reasoningEffort: 'xhigh', permissionMode: 'bypassPermissions' },
    }), { runtimeOverride: 'codex' });

    expect(snap.runtime).toBe('codex');
    expect(snap.model).toBeUndefined();
    expect(snap.reasoningEffort).toBeUndefined();
    expect(snap.permissionMode).toBeUndefined();
    expect(snap.configSnapshotAt).toBeTruthy();
  });

  it.each(['max', 'future-effort'])('external: preserves Codex effort %s while dropping foreign model and permission fields', (effort) => {
    const snap = snapshotForOwnedSession(makeAgent({
      runtime: 'codex',
      runtimeConfig: {
        model: 'claude-opus-4-7',
        reasoningEffort: effort,
        permissionMode: 'fullAgency',
      },
    }));

    expect(snap.runtime).toBe('codex');
    expect(snap.model).toBeUndefined();
    // The model catalog validates execution; snapshot creation preserves intent.
    expect(snap.reasoningEffort).toBe(effort);
    expect(snap.permissionMode).toBeUndefined();
  });

  it('absent on both → undefined (resolver falls back to agent at read time)', () => {
    expect(snapshotForOwnedSession(makeAgent({})).reasoningEffort).toBeUndefined();
  });

  it('IM freezes effort with unattended permission', () => {
    const snap = snapshotForImSession(makeAgent({ reasoningEffort: 'max' }));
    expect(snap.reasoningEffort).toBe('max');
    expect(snap.permissionMode).toBe('fullAgency');
  });
  it('uses desktop distribution and subscription constraints for IM template births', () => {
    const options = { runtimePolicy: { defaultIntegratedRuntime: 'dsh' } };
    expect(snapshotForImSession(makeAgent({ runtime: 'dsh' as never, runtimePreference: { family: 'integrated', id: 'dsh' } as never,
      providerId: 'anthropic-sub', model: 'claude-sonnet-4-6' }), options))
      .toMatchObject({ runtime: 'builtin', providerId: 'anthropic-sub', model: 'claude-sonnet-4-6', permissionMode: 'fullAgency' });
    expect(snapshotForImSession(makeAgent({ runtime: undefined, providerId: 'deepseek' }),
      { runtimePolicy: { defaultIntegratedRuntime: 'dsh' } }))
      // Integrated DSH is retired, so a DSH global default is not admitted.
      .toMatchObject({ runtime: 'builtin', permissionMode: 'fullAgency' });
  });
  it('keeps an explicit SDK choice when the global default is DSH', () => {
    expect(snapshotForImSession(makeAgent({ runtime: 'builtin', providerId: 'deepseek' }),
      { runtimePolicy: { defaultIntegratedRuntime: 'dsh' } }))
      .toMatchObject({ runtime: 'builtin', permissionMode: 'fullAgency' });
  });
  it('rejects an unavailable Managed Codex template instead of publishing a partial identity', () => {
    expect(() => snapshotForImSession(makeAgent({ providerId: 'codex-sub', model: 'codex-live' }),
      { runtimePolicy: {}, managedCodexProviderReady: false }))
      .toThrow('not ready');
  });

  it('Managed Codex provider snapshots runtime-backed identity instead of builtin provider env', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      permissionMode: 'fullAgency',
      runtimeConfig: {
        model: 'stale-runtime-model',
        reasoningEffort: 'high',
      },
      mcpEnabledServers: ['myagents'],
    }), { managedCodexProviderReady: true });

    expect(snap).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-5.4-codex',
      },
      permissionMode: 'no-restrictions',
      reasoningEffort: 'high',
      mcpEnabledServers: ['myagents'],
    });
    expect(snap.providerRoute).toBeUndefined();
    expect(snap.providerEnvJson).toBeUndefined();
  });

  it('Managed Codex provider defaults are ignored until readiness is explicit', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: {
        model: 'gpt-5.5-codex',
        source: 'managed-provider',
      },
      providerEnvJson: '{"apiKey":"stale"}',
    }));

    expect(snap.runtime).toBe('builtin');
    expect(snap.runtimeSource).toBeUndefined();
    expect(snap.providerId).toBeUndefined();
    expect(snap.providerRoute).toBeUndefined();
    expect(snap.providerExecutionIdentity).toBeUndefined();
    expect(snap.model).toBeUndefined();
    expect(snap.providerEnvJson).toBeUndefined();
  });

  it('explicit runtime override is not hijacked by stale Managed Codex provider defaults', () => {
    const builtinSnap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { model: 'gpt-5.5-codex', source: 'system-cli' },
    }), { runtimeOverride: 'builtin' });

    expect(builtinSnap.runtime).toBe('builtin');
    expect(builtinSnap.runtimeSource).toBeUndefined();
    expect(builtinSnap.providerId).toBeUndefined();
    expect(builtinSnap.providerRoute).toBeUndefined();
    expect(builtinSnap.providerExecutionIdentity).toBeUndefined();
    expect(builtinSnap.model).toBeUndefined();
    expect(builtinSnap.providerEnvJson).toBeUndefined();

    const systemCliSnap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { model: 'gpt-5.5-codex', source: 'system-cli' },
    }), { runtimeOverride: 'codex' });

    expect(systemCliSnap.runtime).toBe('codex');
    expect(systemCliSnap.runtimeSource).toBe('system-cli');
    expect(systemCliSnap.providerExecutionIdentity).toBeUndefined();
    expect(systemCliSnap.providerId).toBeUndefined();
    expect(systemCliSnap.model).toBeUndefined();
  });

  it('implicit system Codex identity is not hijacked by a dormant managed provider id', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtime: 'codex',
      runtimeConfig: {
        source: 'system-cli',
        model: 'gpt-5.6-sol',
        permissionMode: 'full-auto',
      },
    }), { managedCodexProviderReady: true });

    expect(snap.runtime).toBe('codex');
    expect(snap.runtimeSource).toBe('system-cli');
    expect(snap.providerExecutionIdentity).toBeUndefined();
    expect(snap.model).toBe('gpt-5.6-sol');
    expect(snap.permissionMode).toBe('full-auto');
  });

  it('explicit managed-provider runtime override preserves Managed Codex provider identity', () => {
    const snap = snapshotForOwnedSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.5',
      runtime: 'builtin',
      runtimeConfig: {
        source: 'system-cli',
        model: 'stale-system-codex-model',
        permissionMode: 'no-restrictions',
      },
    }), {
      runtimeOverride: 'codex',
      runtimeSourceOverride: 'managed-provider',
      managedCodexProviderReady: true,
    });

    expect(snap).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerId: 'codex-sub',
      model: 'gpt-5.5',
      providerExecutionIdentity: {
        kind: 'runtime-backed-provider',
        providerId: 'codex-sub',
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model: 'gpt-5.5',
      },
    });
    expect(snap.providerRoute).toBeUndefined();
    expect(snap.providerEnvJson).toBeUndefined();
  });

  it('Managed Codex IM snapshot freezes full provider identity', () => {
    expect(snapshotForImSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      permissionMode: 'fullAgency',
    }), { managedCodexProviderReady: true })).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerExecutionIdentity: { providerId: 'codex-sub', model: 'gpt-5.4-codex' },
      permissionMode: 'no-restrictions',
    });
  });

  it('Managed Codex IM snapshot also respects explicit runtime override', () => {
    expect(snapshotForImSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { source: 'system-cli' },
    }), { runtimeOverride: 'codex' })).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'system-cli',
    });
  });

  it('Managed Codex IM snapshot preserves explicit managed-provider runtime identity', () => {
    expect(snapshotForImSession(makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      runtimeConfig: { source: 'system-cli' },
    }), {
      runtimeOverride: 'codex',
      runtimeSourceOverride: 'managed-provider',
      managedCodexProviderReady: true,
    })).toMatchObject({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      providerExecutionIdentity: { providerId: 'codex-sub', model: 'gpt-5.4-codex' },
      permissionMode: 'no-restrictions',
    });
  });

  it.each([
    ['builtin', 'fullAgency', 'auto', 'smartAuto', 'plan'],
    ['antigravity', 'dangerously-skip-permissions', 'accept-edits', 'auto', 'plan'],
    ['claude-code', 'bypassPermissions', 'manual', 'auto', 'plan'],
    ['codex', 'no-restrictions', 'full-auto', 'full-auto', 'suggest'],
  ] as const)(
    'inherits global defaultPermissionMode for %s when agent does not override permissionMode',
    (runtime, fullMode, autoMode, smartAutoMode, planMode) => {
      const agent = makeAgent({
        runtime,
        permissionMode: undefined,
        runtimeConfig: runtime === 'builtin' ? undefined : { model: 'runtime-model' },
      });
      expect(snapshotForOwnedSession(agent, {
        runtimeOverride: runtime,
        permissionPolicy: { defaultPermissionMode: 'fullAgency' },
      }).permissionMode).toBe(fullMode);
      expect(snapshotForOwnedSession(agent, {
        runtimeOverride: runtime,
        permissionPolicy: { defaultPermissionMode: 'auto' },
      }).permissionMode).toBe(autoMode);
      expect(snapshotForOwnedSession(agent, {
        runtimeOverride: runtime,
        permissionPolicy: { defaultPermissionMode: 'smartAuto' },
      }).permissionMode).toBe(smartAutoMode);
      expect(snapshotForOwnedSession(agent, {
        runtimeOverride: runtime,
        permissionPolicy: { defaultPermissionMode: 'plan' },
      }).permissionMode).toBe(planMode);
    },
  );

  it('inherits project and global defaultPermissionMode for Managed Codex and builtin, while respecting agent overrides', () => {
    const managedAgent = makeAgent({
      providerId: 'codex-sub',
      model: 'gpt-5.4-codex',
      permissionMode: undefined,
    });
    expect(snapshotForOwnedSession(managedAgent, {
      managedCodexProviderReady: true,
      permissionPolicy: { defaultPermissionMode: 'fullAgency' },
    }).permissionMode).toBe('no-restrictions');
    expect(snapshotForOwnedSession(managedAgent, {
      managedCodexProviderReady: true,
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: 'auto' },
    }).permissionMode).toBe('auto-edit');

    const builtinAgent = makeAgent({ permissionMode: undefined });
    expect(snapshotForOwnedSession(builtinAgent, {
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: 'plan' },
    }).permissionMode).toBe('plan');
    expect(snapshotForOwnedSession(makeAgent({ permissionMode: 'auto' }), {
      permissionPolicy: { defaultPermissionMode: 'fullAgency', projectPermissionMode: 'plan' },
    }).permissionMode).toBe('auto');

    const antigravityAgent = makeAgent({
      runtime: 'antigravity',
      permissionMode: undefined,
      runtimeConfig: { permissionMode: 'auto' },
    });
    expect(snapshotForOwnedSession(antigravityAgent, {
      runtimeOverride: 'antigravity',
      permissionPolicy: { defaultPermissionMode: 'fullAgency' },
    }).permissionMode).toBe('dangerously-skip-permissions');
  });

  it('ignores legacy dirty runtimeConfig.permissionMode="auto" when agent.permissionMode="fullAgency" on external snapshot while preserving foreign-permission drop contract', () => {
    const dirtyAgyAgent = makeAgent({
      runtime: 'antigravity',
      permissionMode: 'fullAgency',
      runtimeConfig: { model: 'gemini-4-neon-medium', permissionMode: 'auto' },
    });
    expect(snapshotForOwnedSession(dirtyAgyAgent, {
      runtimeOverride: 'antigravity',
    }).permissionMode).toBe('dangerously-skip-permissions');
    expect(snapshotForOwnedSession(dirtyAgyAgent, {
      runtimeOverride: 'codex',
    }).permissionMode).toBe('no-restrictions');
    expect(snapshotForOwnedSession(dirtyAgyAgent, {
      runtimeOverride: 'claude-code',
    }).permissionMode).toBe('bypassPermissions');

    // Foreign permission without the dirty-auto-under-fullAgency signature still drops to undefined.
    const foreignAgent = makeAgent({
      runtime: 'claude-code',
      permissionMode: 'fullAgency',
      runtimeConfig: { permissionMode: 'no-restrictions' },
    });
    expect(snapshotForOwnedSession(foreignAgent, {
      runtimeOverride: 'claude-code',
    }).permissionMode).toBeUndefined();
  });
});

describe('snapshotForForkedSession', () => {
  it('copies one authoritative Runtime identity without mixing fallback state', () => {
    const source = {
      runtime: 'builtin',
      runtimeBindingCompatibility: {
        state: 'incompatible',
        code: 'invalid-runtime-binding',
        message: 'invalid',
      },
    } as const satisfies Partial<SessionMetadata>;
    const fallback = {
      runtime: 'builtin',
      runtimeBinding: {
        family: 'integrated',
        id: 'claude-agent-sdk',
        implementationVersion: '0.3.233',
      },
      configSnapshotAt: '2026-08-30T00:00:00.000Z',
    } as const;

    const snapshot = snapshotForForkedSession(
      source as SessionMetadata,
      fallback,
    );
    expect(snapshot.runtimeBindingCompatibility).toEqual(
      source.runtimeBindingCompatibility,
    );
    expect(snapshot.runtimeBinding).toBeUndefined();
  });

  it('does not propagate legacy Managed Codex protocol or Host catalog gates', () => {
    const source = {
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      configSnapshotAt: '2026-08-08T00:00:00.000Z',
      managedCodexExtensionProtocolVersion: '0.146.0',
      managedCodexHostCatalogFingerprint: 'catalog-fingerprint',
    } as unknown as SessionMetadata & Record<string, unknown>;

    const snapshot = snapshotForForkedSession(source);

    expect(snapshot).toEqual({
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      configSnapshotAt: '2026-08-08T00:00:00.000Z',
    });
    expect(snapshot).not.toHaveProperty('managedCodexExtensionProtocolVersion');
    expect(snapshot).not.toHaveProperty('managedCodexHostCatalogFingerprint');
  });
});


describe('explicit Team Runtime switch', () => {
  it('scrubs Managed Codex choices when switching the same Runtime to the native CLI owner', () => {
    const source: SessionMetadata = {id:'s',agentDir:'/w',title:'S',createdAt:'',lastActiveAt:'',runtime:'codex',runtimeSource:'managed-provider',providerId:'codex-sub',model:'managed-only',reasoningEffort:'xhigh'};
    expect(snapshotForImRuntimeSwitch(source,'codex')).toMatchObject({runtime:'codex',runtimeSource:'system-cli',model:undefined,providerId:undefined,reasoningEffort:undefined});
  });
  it('does not leak an integrated model into a native CLI birth', () => {
    const source: SessionMetadata = {id:'s',agentDir:'/w',title:'S',createdAt:'',lastActiveAt:'',runtime:'builtin',providerId:'session-provider',model:'claude-model',reasoningEffort:'high'};
    expect(snapshotForImRuntimeSwitch(source,'codex')).toMatchObject({runtime:'codex',runtimeSource:'system-cli',model:undefined,providerId:undefined,reasoningEffort:undefined});
  });
});

describe('template Antigravity agentDefaults -> snapshotForOwnedSession inheritance', () => {
  it('boots owned sessions directly on antigravity with selected model/effort/permission instead of falling back to builtin', () => {
    const agent = buildAgentForProject(
      {
        id: 'proj-agy',
        name: '项目执行团队',
        path: '/Users/me/.agenteam/projects/项目执行团队',
        providerId: null,
        permissionMode: null,
      },
      {
        agentId: 'agent-agy',
        agentDefaults: {
          enabled: true,
          runtime: 'antigravity',
          runtimeConfig: {
            source: 'system-cli',
            model: 'gemini-4-neon',
            reasoningEffort: 'high',
            permissionMode: ANTIGRAVITY_FULL_ACCESS,
          },
        },
      },
    );

    const snapshot = snapshotForOwnedSession(agent);
    expect(snapshot.runtime).toBe('antigravity');
    expect(snapshot.runtimeSource).toBe('system-cli');
    expect(snapshot.model).toBe('gemini-4-neon');
    expect(snapshot.reasoningEffort).toBe('high');
    expect(snapshot.permissionMode).toBe(ANTIGRAVITY_FULL_ACCESS);
    expect(snapshot.providerId).toBeUndefined();
  });
});

describe('continuationBirthFields', () => {
  const at = '2026-12-10T00:00:00.000Z';
  it('links the predecessor and inherits a meaningful title with its source', () => {
    expect(continuationBirthFields({ id: 'p', title: 'Refactor plan', titleSource: 'auto' }, at)).toEqual({
      continuationOf: { sessionId: 'p', at },
      title: 'Refactor plan',
      titleSource: 'auto',
    });
  });
  it('leaves a placeholder title to the normal title flow', () => {
    expect(continuationBirthFields({ id: 'p', title: 'New Chat' }, at)).toEqual({ continuationOf: { sessionId: 'p', at } });
  });
  it('is never inherited by Fork', () => {
    const source = { id: 'tail', agentDir: '/w', title: 't', createdAt: at, lastActiveAt: at, continuationOf: { sessionId: 'p', at } } as SessionMetadata;
    expect(snapshotForForkedSession(source, {})).not.toHaveProperty('continuationOf');
  });
});
