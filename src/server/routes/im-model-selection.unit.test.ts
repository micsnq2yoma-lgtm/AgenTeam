import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMetadata } from '../types/session';
import { createConcreteProviderRoute } from '../../shared/providerRoute';
import { createRuntimeBackedProviderIdentity } from '../../shared/providerExecution';
import { nativeBindingPatch } from '../utils/native-session-bindings';
import { legacyMetadataFromExecutionTarget, type ExecutionTarget, type NativeThreadMap } from '../../shared/executionTarget';

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  loadProjects: vi.fn(),
  agent: vi.fn(),
  providers: vi.fn(),
  env: vi.fn(),
  availability: vi.fn(),
  resolve: vi.fn(),
  ready: vi.fn(),
  models: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  updateActiveTarget: vi.fn(),
  context: vi.fn(),
  apply: vi.fn(),
  commit: vi.fn(),
  broadcast: vi.fn(),
}));
vi.mock('../utils/admin-config', () => ({
  loadConfig: mocks.loadConfig,
  loadProjects: mocks.loadProjects,
  findProjectAgentByWorkspacePath: mocks.agent,
  getAllEffectiveProviders: mocks.providers,
  resolveProviderEnv: mocks.env,
  getProviderSelectionError: mocks.availability,
  resolveWorkspaceConfig: mocks.resolve,
}));
vi.mock('../utils/managed-codex-readiness', () => ({ isManagedCodexProviderReady: mocks.ready }));
// Model-selection policy is tested with platform filters empty so we can assert
// `antigravity-sub` stays hidden unconditionally via ALWAYS_HIDDEN_PROVIDER_IDS.
vi.mock('../../shared/runtimeProviderProjection', async importOriginal => ({
  ...await importOriginal<typeof import('../../shared/runtimeProviderProjection')>(),
  platformHiddenProviderIds: () => [],
}));
vi.mock('../SessionStore', () => ({ getSessionMetadata: mocks.get, updateSessionMetadata: mocks.update }));
vi.mock('../session-engine', () => ({
  queryRuntimeModels: mocks.models,
  getSessionEngine: () => ({ getCurrentSessionContext: mocks.context, applyModelSelection: mocks.apply }),
  updateSessionActiveTargetAtSelector: mocks.updateActiveTarget,
}));
vi.mock('../admin-api', () => ({ commitAgentModelSelection: mocks.commit }));
vi.mock('../sse', () => ({ broadcast: mocks.broadcast }));
import { composeSidecarRequestHandler, resolveSidecarComposition } from '../sidecar-composition';
import { handleImModelRoute, imSnapshotObservation, modelContext } from './im-model-selection';

const env = { providerId: 'alpha', baseUrl: 'https://alpha.example/v1', apiProtocol: 'anthropic', apiKey: 'isolated-test-key' };
const AGY_COLD_CATALOG = [
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
  { value: 'claude-sonnet-4-6-low', displayName: 'Claude Sonnet 4.6 (Low)' },
  { value: 'claude-sonnet-4-6-medium', displayName: 'Claude Sonnet 4.6 (Medium)' },
  { value: 'claude-sonnet-4-6-high', displayName: 'Claude Sonnet 4.6 (High)' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Gemini Pro Orchestrator (Neon)' },
];

let metadata: SessionMetadata;
function selection(providerId = 'alpha', model = 'two') {
  return { kind: 'product-provider' as const, providerId, model };
}
function agySelection(model = 'gemini-4-neon') {
  return { kind: 'external-cli' as const, runtime: 'antigravity', runtimeSource: 'system-cli', model };
}
async function options(sessionId = 's') {
  const response = await handleImModelRoute('/api/im/model-options', new Request(`http://localhost/api/im/model-options?agentId=a&sessionId=${sessionId}`));
  return response!.json();
}
async function choose(chosen: unknown = selection(), observation = imSnapshotObservation(metadata), allowNewSession = true) {
  return handleImModelRoute('/api/im/model-selection', new Request('http://localhost/api/im/model-selection', {
    method: 'POST',
    body: JSON.stringify({ agentId: 'a', sessionId: 's', configSnapshotAt: metadata.configSnapshotAt, snapshotObservation: observation, selection: chosen, allowNewSession }),
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  metadata = {
    id: 's',
    agentDir: '/workspace/',
    title: '',
    createdAt: '',
    lastActiveAt: '2026-12-06T00:00:00.000Z',
    configSnapshotAt: '2026-10-01T00:00:00.000Z',
    runtime: 'builtin',
    providerId: 'alpha',
    model: 'one',
    sdkSessionId: 'sdk-legacy-1',
    permissionMode: 'plan',
    providerRoute: createConcreteProviderRoute('alpha', 'one'),
    providerEnvJson: JSON.stringify(env),
    reasoningEffort: 'high',
    mcpEnabledServers: ['mcp-a'],
    enabledPluginIds: ['plugin-a'],
  };
  mocks.loadConfig.mockReturnValue({});
  mocks.loadProjects.mockReturnValue([{ id: 'p', agentId: 'a', path: '/workspace' }]);
  mocks.agent.mockReturnValue({ id: 'a', name: 'Agent', enabled: true, permissionMode: 'plan', runtime: 'builtin', providerId: 'alpha', model: 'one' });
  mocks.providers.mockReturnValue([
    { id: 'alpha', name: 'Alpha', type: 'api', models: [{ model: 'one', modelName: 'One' }, { model: 'two', modelName: 'Two' }] },
    { id: 'beta', name: 'Beta', type: 'api', models: [{ model: 'two', modelName: 'Beta Two' }] },
    { id: 'codex-sub', name: 'Codex subscription', type: 'subscription', execution: { kind: 'runtime-backed', runtime: 'codex', source: 'managed-provider' }, models: [{ model: 'codex-live', modelName: 'Codex Live', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] },
    { id: 'antigravity-sub', name: 'Antigravity Legacy Sub', type: 'subscription', models: [{ model: 'forbidden-proxy', modelName: 'Forbidden Proxy' }] },
  ]);
  mocks.env.mockImplementation((id: string) => ({ ...env, providerId: id, baseUrl: `https://${id}.example/v1` }));
  mocks.resolve.mockReturnValue({ providerEnv: env });
  mocks.ready.mockReturnValue(true);
  mocks.models.mockImplementation(async (runtime: string) => {
    if (runtime === 'codex') {
      return [{ value: 'codex-live', displayName: 'Codex Live', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }];
    }
    if (runtime === 'antigravity') {
      return AGY_COLD_CATALOG;
    }
    return [];
  });
  mocks.get.mockImplementation(() => metadata);
  mocks.context.mockReturnValue({ sessionId: 's' });
  mocks.update.mockImplementation(async (_id: string, patch: Partial<SessionMetadata>, predicate?: (current: SessionMetadata) => boolean) => {
    if (predicate && !predicate(metadata)) return null;
    metadata = { ...metadata, ...patch };
    return metadata;
  });
  mocks.updateActiveTarget.mockImplementation(async (args: {
    sessionId: string;
    target: ExecutionTarget;
    nativeSessions?: NativeThreadMap;
    turnSeq?: number;
    extraPatch?: Partial<SessionMetadata>;
    predicate?: (current: SessionMetadata) => boolean;
  }) => {
    if (args.predicate && !args.predicate(metadata)) {
      return { httpStatus: 409, body: { success: false, error: `Failed to update activeTarget for session ${args.sessionId}` } };
    }
    const mergedNativeSessions = nativeBindingPatch(metadata, {
      activeTarget: args.target, nativeSessions: args.nativeSessions,
    }).nativeSessions ?? {};
    const legacy = legacyMetadataFromExecutionTarget(args.target, mergedNativeSessions);
    metadata = {
      ...metadata,
      ...(args.extraPatch ?? {}),
      activeTarget: { ...args.target },
      nativeSessions: mergedNativeSessions,
      ...(args.turnSeq !== undefined ? { turnSeq: args.turnSeq } : {}),
      runtime: legacy.runtime,
      runtimeSource: legacy.runtimeSource,
      providerId: legacy.providerId,
      model: legacy.model,
      reasoningEffort: legacy.reasoningEffort,
      sdkSessionId: legacy.sdkSessionId,
      runtimeSessionId: legacy.runtimeSessionId,
    };
    return {
      httpStatus: 200,
      body: {
        success: true,
        sessionId: args.sessionId,
        activeTarget: { ...args.target },
        nativeSessions: mergedNativeSessions,
        ...(args.turnSeq !== undefined ? { turnSeq: args.turnSeq } : {}),
      },
    };
  });
  mocks.apply.mockResolvedValue({ success: true, status: 'applied' });
  mocks.commit.mockResolvedValue({ success: true, data: { reloadPatch: { model: 'two' } } });
});

describe('private IM Session unified model owner (Phase 3B)', () => {
  it('merges product providers and folded official Antigravity families, hides antigravity-sub, and marks every cross-runtime option hot-switchable', async () => {
    const menu = await options();
    expect(menu.options.map((option: { group: string }) => option.group)).toEqual([
      'Alpha', 'Alpha', 'Beta', 'Codex subscription',
      'Antigravity', 'Antigravity', 'Antigravity',
    ]);
    // Permanently hides deprecated antigravity-sub reverse-proxy provider.
    expect(menu.options.some((option: { selection: { providerId?: string } }) => option.selection.providerId === 'antigravity-sub')).toBe(false);
    // Every cross-runtime target supports in-place hot switching (zero requiresNewSession).
    expect(menu.options.every((option: { requiresNewSession: boolean }) => option.requiresNewSession === false)).toBe(true);
    // Folded Antigravity capabilities match 4-tier / 3-tier / 0-tier Orchestrator.
    const agyOptions = menu.options.filter((option: { group: string }) => option.group === 'Antigravity');
    expect(agyOptions.map((o: { selection: { model: string } }) => o.selection.model)).toEqual([
      'gemini-4-neon',
      'claude-sonnet-4-6',
      'gemini-pro-orchestrator-neon',
    ]);
    expect(agyOptions[0].capabilities.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(agyOptions[1].capabilities.supportedReasoningEfforts.map((e: { reasoningEffort: string }) => e.reasoningEffort)).toEqual(['low', 'medium', 'high']);
    expect(agyOptions[2].capabilities.supportedReasoningEfforts).toEqual([]);
    expect(mocks.models).toHaveBeenCalledWith('codex', { runtimeSource: 'managed-provider' });
    expect(mocks.models).toHaveBeenCalledWith('antigravity', { runtimeSource: 'system-cli' });
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('keeps native Codex CLI models alongside unified product and Antigravity options for cross-runtime escape', async () => {
    metadata.runtime = 'codex';
    metadata.runtimeSource = 'system-cli';
    metadata.providerId = undefined;
    metadata.providerRoute = undefined;
    metadata.model = 'codex-live';
    const menu = await options();
    expect(menu.options.some((option: { group: string; isCurrent: boolean }) => option.group === 'Codex CLI' && option.isCurrent)).toBe(true);
    expect(menu.options.some((option: { group: string }) => option.group === 'Alpha')).toBe(true);
    expect(menu.options.some((option: { group: string }) => option.group === 'Antigravity')).toBe(true);
    expect(menu.options.every((option: { requiresNewSession: boolean }) => option.requiresNewSession === false)).toBe(true);
  });

  it('omits Antigravity cleanly when agy CLI query fails or is unavailable', async () => {
    mocks.models.mockImplementation(async (runtime: string) => {
      if (runtime === 'antigravity') throw new Error('agy not installed');
      return [{ value: 'codex-live', displayName: 'Codex Live' }];
    });
    const menu = await options();
    expect(menu.options.some((option: { group: string }) => option.group === 'Antigravity')).toBe(false);
    expect(menu.options.some((option: { group: string }) => option.group === 'Alpha')).toBe(true);
  });

  it('marks the current provider/model without marking another provider with the same model id', async () => {
    metadata.model = 'two';
    const menu = await options();
    expect(menu.options.filter((option: { isCurrent: boolean }) => option.isCurrent)).toEqual([
      expect.objectContaining({ selection: selection('alpha', 'two') }),
    ]);
  });

  it('matches current Antigravity folded family even when legacy metadata stores a cold effort slug', async () => {
    metadata.runtime = 'antigravity';
    metadata.runtimeSource = 'system-cli';
    metadata.providerId = undefined;
    metadata.providerRoute = undefined;
    metadata.model = 'gemini-4-neon-high';
    const menu = await options();
    expect(menu.options.filter((option: { isCurrent: boolean }) => option.isCurrent)).toEqual([
      expect.objectContaining({ selection: agySelection('gemini-4-neon') }),
    ]);
    expect(menu.reasoningEffortChoices).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('uses product model effort capabilities while preserving the rest of the Session', async () => {
    mocks.providers.mockReturnValue([{ id: 'alpha', name: 'Alpha', type: 'api', models: [
      { model: 'two', modelName: 'Two', supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low' },
    ] }]);
    const response = await choose();
    expect(await response!.json()).toMatchObject({ success: true });
    expect(metadata).toMatchObject({ reasoningEffort: 'default', permissionMode: 'plan', mcpEnabledServers: ['mcp-a'] });
  });

  it('keeps low permission, MCP and plugins while canonical routes materialize current credentials on same-executor switch', async () => {
    const response = await choose();
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({ success: true, sessionConfig: 'saved', agentDefault: 'saved' });
    expect(metadata).toMatchObject({
      model: 'two',
      permissionMode: 'plan',
      providerEnvJson: undefined,
      mcpEnabledServers: ['mcp-a'],
      enabledPluginIds: ['plugin-a'],
      activeTarget: { executor: 'claude-sdk', providerId: 'alpha', modelId: 'two', reasoningEffort: 'high' },
    });
    expect(mocks.apply).toHaveBeenCalledWith({ model: 'two', providerEnv: env, reasoningEffort: 'high' });
    expect(mocks.commit).toHaveBeenCalledWith('a', selection(), 'high');
    expect(mocks.broadcast).toHaveBeenCalledWith('chat:session-config-changed', { sessionId: 's' });
  });

  it('hot-switches Builtin -> Antigravity in place without creating a new Session and preserves legacy sdkSessionId cursor', async () => {
    const response = await choose(agySelection('gemini-4-neon'), imSnapshotObservation(metadata), false);
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({
      success: true,
      sessionConfig: 'saved',
      runtimeApply: 'applied',
      inPlaceCrossRuntime: true,
      runtime: 'antigravity',
      runtimeSource: 'system-cli',
      agentDefault: 'unchanged',
      activeTarget: {
        executor: 'agy-acp',
        providerId: 'antigravity-cli',
        modelId: 'gemini-4-neon',
        reasoningEffort: 'high',
        runtimeSource: 'system-cli',
      },
    });
    expect(mocks.updateActiveTarget).toHaveBeenCalledTimes(1);
    expect(metadata.runtime).toBe('antigravity');
    expect(metadata.runtimeSource).toBe('system-cli');
    expect(metadata.model).toBe('gemini-4-neon');
    // Existing Claude SDK native session is preserved in nativeSessions for seamless resume when switching back.
    expect(metadata.nativeSessions?.['claude-sdk']).toMatchObject({ nativeSessionId: 'sdk-legacy-1' });
    // Builtin agent default stays untouched instead of failing cross-runtime CLI write-back.
    expect(mocks.commit).not.toHaveBeenCalled();
    expect(mocks.broadcast).toHaveBeenCalledWith('chat:session-config-changed', { sessionId: 's' });
  });

  it('resets reasoningEffort to default when hot-switching to 0-tier Antigravity Orchestrator', async () => {
    const response = await choose(agySelection('gemini-pro-orchestrator-neon'));
    expect(response!.status).toBe(200);
    expect(metadata.activeTarget).toMatchObject({
      executor: 'agy-acp',
      modelId: 'gemini-pro-orchestrator-neon',
      reasoningEffort: 'default',
    });
    const menu = await options();
    expect(menu.reasoningEffortChoices).toEqual([]);
  });

  it('hot-switches Builtin -> Managed Codex -> Builtin in place without 409 requiresNewSession', async () => {
    const toCodex = await choose(selection('codex-sub', 'codex-live'), imSnapshotObservation(metadata), false);
    expect(toCodex!.status).toBe(200);
    expect(await toCodex!.json()).toMatchObject({
      success: true,
      sessionConfig: 'saved',
      inPlaceCrossRuntime: true,
      runtime: 'codex',
      runtimeSource: 'managed-provider',
      agentDefault: 'saved',
    });
    expect(metadata.providerExecutionIdentity).toMatchObject({ providerId: 'codex-sub', model: 'codex-live' });
    expect(metadata.reasoningEffort).toBe('default');
    expect(mocks.commit).toHaveBeenCalledWith('a', selection('codex-sub', 'codex-live'), 'default');

    // Now hop straight back to Builtin Alpha in the very same session.
    const toAlpha = await choose(selection('alpha', 'two'), imSnapshotObservation(metadata), false);
    expect(toAlpha!.status).toBe(200);
    expect(await toAlpha!.json()).toMatchObject({
      success: true,
      sessionConfig: 'saved',
      inPlaceCrossRuntime: true,
      runtime: 'builtin',
      agentDefault: 'saved',
    });
    expect(metadata.providerRoute).toMatchObject({ providerId: 'alpha', model: 'two' });
    expect(metadata.sdkSessionId).toBe('sdk-legacy-1');
  });

  it.each([true, false])('preserves the trusted peer kind for /model without a current session (group=%s)', async imGroup => {
    const response = await handleImModelRoute('/api/im/model-options', new Request('http://localhost/api/im/model-options', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'a', imGroup, selection: agySelection('gemini-4-neon') }),
    }));
    expect(response!.status).toBe(200);
    const { birth } = await response!.json();
    expect(birth).toMatchObject({
      runtime: 'antigravity',
      origin: { kind: 'agent-channel', surface: 'channel_message', imGroup },
    });
    expect(birth).not.toHaveProperty('sdkSessionId');
    expect(birth).not.toHaveProperty('permissionMode');
  });

  it('builds a clean Antigravity birth for a brand-new IM chat even when Agent default is builtin', async () => {
    const response = await handleImModelRoute('/api/im/model-options', new Request('http://localhost/api/im/model-options', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'a', selection: agySelection('gemini-4-neon') }),
    }));
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({
      success: true,
      birth: {
        agentDir: '/workspace',
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        model: 'gemini-4-neon',
        seedMaxPermission: true,
      },
    });
  });

  it('rejects same-millisecond Session edits using execution observation including activeTarget', async () => {
    const observation = imSnapshotObservation(metadata);
    metadata.activeTarget = { executor: 'agy-acp', providerId: 'antigravity-cli', modelId: 'gemini-4-neon', runtimeSource: 'system-cli' };
    const response = await choose(selection(), observation);
    expect(response!.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.updateActiveTarget).not.toHaveBeenCalled();
  });

  it('does not reject transcript/activity-only changes or JSON property order', () => {
    const observation = imSnapshotObservation(metadata);
    metadata.lastActiveAt = 'later';
    metadata.title = 'new title';
    metadata.providerRoute = { model: 'one', providerId: 'alpha', kind: 'provider' };
    expect(imSnapshotObservation(metadata)).toBe(observation);
    expect(observation).not.toContain('isolated-test-key');
  });

  it('rechecks observation in the metadata writer lock for both same-executor and cross-executor switches', async () => {
    mocks.update.mockImplementation(async (_id, _patch, predicate) => predicate({ ...metadata, permissionMode: 'auto' }) ? metadata : null);
    const sameRes = await choose();
    expect(sameRes!.status).toBe(409);
    expect(mocks.apply).not.toHaveBeenCalled();

    mocks.updateActiveTarget.mockResolvedValueOnce({ httpStatus: 409, body: { success: false, error: 'conflict' } });
    const crossRes = await choose(agySelection('gemini-4-neon'));
    expect(crossRes!.status).toBe(409);
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('rejects a stale Session binding and removed/unavailable model', async () => {
    mocks.context.mockReturnValue({ sessionId: 'other' });
    expect((await choose())!.status).toBe(409);
    mocks.context.mockReturnValue({ sessionId: 's' });
    mocks.availability.mockReturnValue('missing credentials');
    expect((await choose())!.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('reports partial Runtime failure after the snapshot commit without writing defaults', async () => {
    mocks.apply.mockRejectedValue(new Error('Runtime gone'));
    const response = await choose();
    expect(await response!.json()).toMatchObject({ success: false, sessionConfig: 'saved', runtimeApply: 'failed' });
    expect(metadata.model).toBe('two');
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('reports separate default-write failure and a busy Runtime pending next turn', async () => {
    mocks.apply.mockResolvedValue({ success: true, status: 'pending-next-turn' });
    mocks.commit.mockResolvedValue({ success: false, error: 'default disk failure' });
    expect(await (await choose())!.json()).toMatchObject({ success: false, sessionConfig: 'saved', runtimeApply: 'pending-next-turn', agentDefault: 'failed' });
    expect(metadata.model).toBe('two');
  });

  it('resets unsupported Managed Codex effort from the real catalog', async () => {
    metadata.runtime = 'codex';
    metadata.runtimeSource = 'managed-provider';
    metadata.providerId = 'codex-sub';
    metadata.model = 'old';
    metadata.providerRoute = undefined;
    metadata.providerExecutionIdentity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'old' });
    await choose(selection('codex-sub', 'codex-live'));
    expect(metadata.reasoningEffort).toBe('default');
    expect(mocks.commit).toHaveBeenCalledWith('a', selection('codex-sub', 'codex-live'), 'default');
  });

  it('refuses unproven legacy metadata without promoting it from current defaults', async () => {
    metadata.configSnapshotAt = undefined;
    expect((await choose())!.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('Team AI Session-only model surface', () => {
  it('persists and applies the selected model without updating Agent defaults', async () => {
    const response = await handleImModelRoute('/api/im/session-model-selection', new Request('http://localhost/api/im/session-model-selection', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'a', sessionId: 's', snapshotObservation: imSnapshotObservation(metadata), selection: selection(), allowNewSession: true }),
    }));
    expect(await response!.json()).toMatchObject({ success: true, sessionConfig: 'saved' });
    expect(metadata.model).toBe('two');
    expect(metadata.permissionMode).toBe('plan');
    expect(mocks.apply).toHaveBeenCalled();
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('hot-switches cross-runtime in place while preserving Session tool choices and never touching Agent defaults', async () => {
    const response = await handleImModelRoute('/api/im/session-model-selection', new Request('http://localhost/api/im/session-model-selection', {
      method: 'POST',
      body: JSON.stringify({ agentId: 'a', sessionId: 's', snapshotObservation: imSnapshotObservation(metadata), selection: selection('codex-sub', 'codex-live'), allowNewSession: false }),
    }));
    expect(response!.status).toBe(200);
    expect(await response!.json()).toMatchObject({ success: true, sessionConfig: 'saved', inPlaceCrossRuntime: true, runtime: 'codex', runtimeSource: 'managed-provider' });
    expect(metadata.mcpEnabledServers).toEqual(['mcp-a']);
    expect(metadata.enabledPluginIds).toEqual(['plugin-a']);
    expect(mocks.commit).not.toHaveBeenCalled();
  });
});

it('serves the real Session model catalogue through Global production composition', async () => {
  const serve = composeSidecarRequestHandler(resolveSidecarComposition('global', false), async request => (await handleImModelRoute(new URL(request.url).pathname, request))!);
  const response = await serve(new Request('http://localhost/api/im/model-options?agentId=a&sessionId=s'));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ runtime: 'builtin', reasoningEffort: 'high', reasoningEffortChoices: expect.arrayContaining(['high']) });
  expect(mocks.commit).not.toHaveBeenCalled();
});

describe('Team AI peer-config base', () => {
  it('matches a Managed Codex profile to its model through the runtime-backed identity', async () => {
    const identity = createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'codex-live' });
    const context = await modelContext('a', undefined, { runtime: 'codex', runtimeSource: 'managed-provider', providerExecutionIdentity: identity, model: 'codex-live' });
    expect(context.options.find(option => option.isCurrent)?.selection).toEqual(selection('codex-sub', 'codex-live'));
  });

  it('resolves the Provider endpoint of the peer config, not the Agent default', async () => {
    const context = await modelContext('a', undefined, { runtime: 'builtin', providerId: 'beta', model: 'two' });
    expect(mocks.env).toHaveBeenCalledWith('beta', expect.anything());
    expect(context.currentEnv).toMatchObject({ providerId: 'beta' });
    expect(context.options.find(option => option.isCurrent)?.selection).toEqual(selection('beta', 'two'));
  });
});
