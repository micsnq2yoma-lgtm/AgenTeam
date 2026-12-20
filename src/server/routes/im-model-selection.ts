import type { AgentConfig } from '../../shared/types/agent';
import type { Provider } from '../../shared/config-types';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../shared/config-types';
import { resolveAgentConfigMutation, mutationForAgentModelSelection, type AgentModelSelection } from '../../shared/agentConfigMutation';
import { createRuntimeBackedProviderIdentity } from '../../shared/providerExecution';
import { createConcreteProviderRoute } from '../../shared/providerRoute';
import { ALWAYS_HIDDEN_PROVIDER_IDS, projectProvidersForRuntime, isProviderModelCompatibleWithRuntime, resolveProviderSwitchIntegratedRuntime, platformHiddenProviderIds } from '../../shared/runtimeProviderProjection';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { createHash } from 'node:crypto';
import { coerceReasoningEffortSettingForRuntime, reasoningEffortAfterModelChange, reasoningEffortChoices, type ModelReasoningCapabilities } from '../../shared/reasoningEffort';
import { antigravityFamiliesToRuntimeModels, foldAntigravityModels, splitAntigravityModelSlug } from '../../shared/antigravityModels';
import { ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_CLI_PROVIDER_ID, SYSTEM_CODEX_PROVIDER_ID, executionTargetFromLegacyMetadata, legacyMetadataFromExecutionTarget, nativeThreadMapFromLegacyMetadata, type ExecutionTarget } from '../../shared/executionTarget';
import type { RuntimeModelInfo, RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { getSessionEngine, queryRuntimeModels, updateSessionActiveTargetAtSelector } from '../session-engine';
import { getSessionMetadata, updateSessionMetadata } from '../SessionStore';
import { findProjectAgentByWorkspacePath, getAllEffectiveProviders, getProviderSelectionError, loadConfig, loadProjects, resolveProviderEnv } from '../utils/admin-config';
import { snapshotForImSession } from '../utils/session-snapshot';
import { resolveWorkspaceConfig } from '../utils/admin-config';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { buildSessionSnapshotPatchUpdates } from '../utils/session-snapshot-patch';
import { commitAgentModelSelection } from '../admin-api';
import { broadcast } from '../sse';
import type { SessionMetadata } from '../types/session';

export type ImModelSelection = AgentModelSelection;
export type ImModelOption = { selection: ImModelSelection; group: string; name: string; isCurrent: boolean; requiresNewSession: boolean; capabilities?: ModelReasoningCapabilities };
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }); }
export function sameSelection(a: ImModelSelection, b: ImModelSelection) {
  return a.kind === b.kind && a.model === b.model && (a.kind === 'product-provider' && b.kind === 'product-provider' ? a.providerId === b.providerId : a.kind === 'external-cli' && b.kind === 'external-cli' && a.runtime === b.runtime && a.runtimeSource === b.runtimeSource);
}

/** Normalize official Antigravity models into folded family entries (handling both hot ACP and cold `agy models`). */
function normalizeAntigravityModelsForIm(rawModels: readonly RuntimeModelInfo[]): RuntimeModelInfo[] {
  if (!rawModels.length) return [];
  const hasFoldedCapabilities = rawModels.some(
    model => model.isCurrent || (model.supportedReasoningEfforts && model.supportedReasoningEfforts.length > 0),
  );
  const hasColdEffortSlugs = rawModels.some(
    model => splitAntigravityModelSlug(model.value).effort !== undefined,
  );
  if (hasFoldedCapabilities && !hasColdEffortSlugs) {
    return [...rawModels];
  }
  const families = foldAntigravityModels(
    rawModels.map(model => ({ slug: model.value, displayName: model.displayName })),
  );
  const folded = antigravityFamiliesToRuntimeModels(families);
  const currentByFamily = new Map<string, RuntimeModelInfo>();
  for (const model of rawModels) {
    if (model.isCurrent) {
      currentByFamily.set(splitAntigravityModelSlug(model.value).familyId, model);
    }
  }
  return folded.map(model => {
    const hot = currentByFamily.get(model.value);
    if (!hot) return model;
    return {
      ...model,
      isCurrent: true,
      ...(hot.supportedReasoningEfforts ? { supportedReasoningEfforts: hot.supportedReasoningEfforts } : {}),
      ...(hot.currentReasoningEffort ? { currentReasoningEffort: hot.currentReasoningEffort } : {}),
      ...(hot.defaultReasoningEffort ? { defaultReasoningEffort: hot.defaultReasoningEffort } : {}),
    };
  });
}

function runtimeForSelection(selection: ImModelSelection): RuntimeType {
  if (selection.kind === 'external-cli') return selection.runtime as RuntimeType;
  if (selection.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) return 'codex';
  if (selection.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) return 'antigravity';
  return 'builtin';
}

function selectionToExecutionTarget(selection: ImModelSelection, effort?: string): ExecutionTarget {
  const reasoningEffort = typeof effort === 'string' && effort.trim().length > 0 ? effort.trim() : undefined;
  if (selection.kind === 'external-cli') {
    if (selection.runtime === 'antigravity') {
      return {
        executor: 'agy-acp',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        modelId: splitAntigravityModelSlug(selection.model).familyId,
        runtimeSource: (selection.runtimeSource as RuntimeSource) || 'system-cli',
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    }
    if (selection.runtime === 'codex') {
      const isManaged = selection.runtimeSource === 'managed-provider';
      return {
        executor: isManaged ? 'managed-codex' : 'system-codex',
        providerId: isManaged ? CODEX_SUBSCRIPTION_PROVIDER_ID : SYSTEM_CODEX_PROVIDER_ID,
        modelId: selection.model,
        runtimeSource: isManaged ? 'managed-provider' : 'system-cli',
        ...(reasoningEffort ? { reasoningEffort } : {}),
      };
    }
    return {
      executor: 'claude-code',
      providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
      modelId: selection.model,
      runtimeSource: (selection.runtimeSource as RuntimeSource) || 'system-cli',
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  if (selection.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return {
      executor: 'managed-codex',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      modelId: selection.model,
      runtimeSource: 'managed-provider',
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  if (selection.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return {
      executor: 'agy-acp',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      modelId: splitAntigravityModelSlug(selection.model).familyId,
      runtimeSource: 'system-cli',
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }
  return {
    executor: 'claude-sdk',
    providerId: selection.providerId,
    modelId: selection.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

function canCommitAgentDefaultSelection(agent: AgentConfig, selection: ImModelSelection): boolean {
  try {
    mutationForAgentModelSelection(agent, selection);
    return true;
  } catch {
    return false;
  }
}

/** The Agent, its workspace and config, without compiling any birth template. */
export function agentContext(agentId: string) {
  const config = loadConfig();
  const projects = loadProjects().filter(p => p.agentId === agentId);
  if (projects.length !== 1 || !projects[0].path) throw new Error('Agent workspace is unavailable or ambiguous');
  const workspacePath = projects[0].path;
  const agent = findProjectAgentByWorkspacePath(workspacePath) as AgentConfig | undefined;
  if (!agent || agent.id !== agentId) throw new Error('Agent is unavailable');
  return { config, workspacePath, agent };
}

function resolveCurrentTarget(current: Partial<SessionMetadata>): ExecutionTarget {
  return current.activeTarget ?? executionTargetFromLegacyMetadata(current);
}

/** Reads persisted authority without binding the Global Host to a Product Session.
 *  `base` lists options relative to a Team AI peer config instead of a Session. */
export async function modelContext(agentId: string, sessionId?: string, base?: Partial<SessionMetadata>) {
  const { config, workspacePath, agent } = agentContext(agentId);
  const metadata = sessionId ? getSessionMetadata(sessionId) : null;
  if (sessionId && (!metadata || !workspacePathsEqual(metadata.agentDir, workspacePath))) throw new Error('Session workspace does not match Agent');
  if (metadata && !metadata.configSnapshotAt) throw new Error('Legacy Session must be frozen before model selection');
  const current: Partial<SessionMetadata> = metadata ?? base ?? snapshotForImSession(agent, { managedCodexProviderReady: isManagedCodexProviderReady(config), runtimePolicy: { defaultIntegratedRuntime: config.defaultIntegratedRuntime } });
  const currentTarget = resolveCurrentTarget(current);
  // Effort choices and Provider compatibility depend on the endpoint of this Session or peer config.
  const currentEnv = metadata ? resolveWorkspaceConfig(workspacePath, metadata, { includeMcp: false }).providerEnv
    : resolveProviderEnv(current.providerId ?? agent.providerId ?? 'anthropic-sub', config);
  const runtime = current.runtime ?? 'builtin';
  const currentProviderId = current.activeTarget?.providerId ?? current.providerExecutionIdentity?.providerId ?? current.providerId;
  const currentModelId = currentTarget.modelId || current.model || '';
  const currentAgyFamilyId = currentTarget.executor === 'agy-acp' && currentModelId
    ? splitAntigravityModelSlug(currentModelId).familyId
    : '';
  const options: ImModelOption[] = [];

  // 1. Unified Product Providers (Claude / API / Managed Codex). `antigravity-sub` stays permanently hidden.
  const hiddenProviderIds = new Set<string>([
    ...platformHiddenProviderIds(process.platform),
    ...ALWAYS_HIDDEN_PROVIDER_IDS,
  ]);
  const managedModels = isManagedCodexProviderReady(config)
    ? await queryRuntimeModels('codex', { runtimeSource: 'managed-provider' }).catch(() => undefined)
    : undefined;
  const providers = projectProvidersForRuntime(
    getAllEffectiveProviders(config, managedModels as RuntimeModelInfo[] | undefined)
      .filter(provider => !hiddenProviderIds.has(provider.id)) as unknown as Provider[],
    runtime,
  );
  for (const provider of providers) {
    if (getProviderSelectionError(provider as unknown as ReturnType<typeof getAllEffectiveProviders>[number], config)) continue;
    for (const model of provider.models) {
      if (!isProviderModelCompatibleWithRuntime(runtime, provider, model.model)) continue;
      const isManagedCodex = provider.id === CODEX_SUBSCRIPTION_PROVIDER_ID;
      const isCurrent = isManagedCodex
        ? currentTarget.executor === 'managed-codex' && currentModelId === model.model
        : currentTarget.executor === 'claude-sdk' && currentProviderId === provider.id && currentModelId === model.model;
      options.push({
        selection: { kind: 'product-provider', providerId: provider.id, model: model.model },
        group: provider.name,
        name: model.modelName,
        isCurrent,
        requiresNewSession: false,
        capabilities: model,
      });
    }
  }

  // 2. Official Antigravity CLI (`agy`) folded family catalog (best-effort; omitted cleanly when unavailable).
  const rawAgyModels = await queryRuntimeModels('antigravity', { runtimeSource: 'system-cli' }).catch(() => []);
  const agyModels = normalizeAntigravityModelsForIm(rawAgyModels as RuntimeModelInfo[]);
  for (const model of agyModels) {
    const isCurrent = currentTarget.executor === 'agy-acp'
      && (currentAgyFamilyId === model.value || (!!model.isCurrent && !currentAgyFamilyId));
    options.push({
      selection: { kind: 'external-cli', runtime: 'antigravity', runtimeSource: 'system-cli', model: model.value },
      group: 'Antigravity',
      name: model.displayName,
      isCurrent,
      requiresNewSession: false,
      capabilities: model,
    });
  }

  // 3. Current non-Antigravity external CLI (System Codex / Claude Code) when active on this session/peer.
  if (currentTarget.executor === 'system-codex' || currentTarget.executor === 'claude-code') {
    const cliRuntime: RuntimeType = currentTarget.executor === 'system-codex' ? 'codex' : 'claude-code';
    const cliModels = await queryRuntimeModels(cliRuntime, { runtimeSource: 'system-cli' }).catch(() => []);
    for (const model of cliModels as RuntimeModelInfo[]) {
      options.push({
        selection: { kind: 'external-cli', runtime: cliRuntime, runtimeSource: 'system-cli', model: model.value },
        group: cliRuntime === 'codex' ? 'Codex CLI' : 'Claude Code',
        name: model.displayName,
        isCurrent: currentModelId === model.value,
        requiresNewSession: false,
        capabilities: model,
      });
    }
  }

  return { config, workspacePath, agent, metadata, current, options, currentEnv: metadata || base ? currentEnv : undefined };
}

/** Observe desired execution fields, excluding transcript/activity and credentials. */
export function imSnapshotObservation(metadata: SessionMetadata): string {
  const fields = ['configSnapshotAt', 'activeTarget', 'runtime', 'runtimeSource', 'runtimeBinding', 'runtimeBindingCompatibility',
    'providerId', 'providerRoute', 'providerExecutionIdentity', 'providerEnvJson', 'model', 'reasoningEffort',
    'permissionMode', 'mcpEnabledServers', 'enabledPluginIds', 'enabledOfficialToolIds'];
  function stable(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
    return value;
  }
  const projection = Object.fromEntries(fields.map(key => [key, (metadata as unknown as Record<string, unknown>)[key]]));
  return createHash('sha256').update(JSON.stringify(stable(projection))).digest('hex');
}

export function sessionEffortChoices(context: Awaited<ReturnType<typeof modelContext>>): readonly string[] | null {
  const current = context.current;
  const currentTarget = current.activeTarget ?? executionTargetFromLegacyMetadata(current);
  const capabilities = context.options.find(option => option.isCurrent)?.capabilities;
  if (currentTarget.executor === 'managed-codex' || currentTarget.executor === 'agy-acp') {
    return capabilities?.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? [];
  }
  return reasoningEffortChoices(current.runtime ?? 'builtin', context.currentEnv?.apiProtocol, current.providerId, current.model, context.currentEnv?.baseUrl);
}

export function birthForSelection(context: Awaited<ReturnType<typeof modelContext>>, selection: ImModelSelection) {
  let targetAgent: AgentConfig;
  if (selection.kind === 'external-cli' && !canCommitAgentDefaultSelection(context.agent, selection)) {
    targetAgent = {
      ...context.agent,
      runtime: selection.runtime as RuntimeType,
      runtimeConfig: {
        ...context.agent.runtimeConfig,
        source: selection.runtimeSource as RuntimeSource,
        model: selection.model,
      },
    };
  } else {
    const mutation = mutationForAgentModelSelection(context.agent, selection);
    targetAgent = { ...context.agent, ...resolveAgentConfigMutation(context.agent, mutation) };
  }
  // A model choice uses this Product Session's execution owner, not a later
  // default CLI Runtime. Reuse the desktop Provider-switch birth policy.
  const targetProvider = selection.kind === 'product-provider'
    ? getAllEffectiveProviders(context.config).find(provider => provider.id === selection.providerId) : undefined;
  if (selection.kind === 'product-provider' && !targetProvider) throw new Error('Selected provider is unavailable');
  const targetRuntime = selection.kind === 'product-provider' && selection.providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID && targetProvider
    ? resolveProviderSwitchIntegratedRuntime({ targetProvider: targetProvider as unknown as Provider,
      currentSessionRuntime: context.current.runtime ?? 'builtin', agentRuntimePreference: context.agent.runtimePreference,
      legacyAgentRuntime: context.agent.runtime, legacyAgentRuntimeSource: context.agent.runtimeConfig?.source, legacyAgentProviderId: context.agent.providerId })
    : selection.kind === 'product-provider' ? 'codex' : selection.runtime as RuntimeType;
  const runtimeSourceOverride = selection.kind === 'product-provider' && selection.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
    ? 'managed-provider' as const
    : selection.kind === 'external-cli'
      ? (selection.runtimeSource as RuntimeSource)
      : undefined;
  const birth = snapshotForImSession(targetAgent, {
    runtimeOverride: targetRuntime,
    runtimeSourceOverride,
    managedCodexProviderReady: isManagedCodexProviderReady(context.config),
  });
  return { agentDir: context.workspacePath, runtime: birth.runtime, runtimeSource: birth.runtimeSource, seedMaxPermission: true, providerExecutionIdentity: birth.providerExecutionIdentity, providerId: birth.providerId, model: birth.model, reasoningEffort: birth.reasoningEffort, mcpEnabledServers: birth.mcpEnabledServers, enabledPluginIds: birth.enabledPluginIds, enabledOfficialToolIds: birth.enabledOfficialToolIds, origin: { kind: 'agent-channel', surface: 'channel_message' } };
}

export async function handleImModelRoute(path: string, request: Request): Promise<Response | null> {
  const sessionOnly = path === '/api/im/session-model-selection';
  if (sessionOnly) path = '/api/im/model-selection';
  if (path !== '/api/im/model-options' && path !== '/api/im/model-selection') return null;
  try {
    if (path === '/api/im/model-options' && request.method === 'GET') {
      const url = new URL(request.url);
      const context = await modelContext(url.searchParams.get('agentId') ?? '', url.searchParams.get('sessionId') ?? undefined);
      const currentTarget = context.current.activeTarget ?? executionTargetFromLegacyMetadata(context.current);
      return json({
        success: true,
        sessionId: context.metadata?.id ?? null,
        configSnapshotAt: context.metadata?.configSnapshotAt ?? null,
        snapshotObservation: context.metadata ? imSnapshotObservation(context.metadata) : null,
        currentModel: currentTarget.modelId || context.current.model || '(默认)',
        activeTarget: currentTarget,
        runtime: context.current.runtime,
        runtimeSource: context.current.runtimeSource,
        model: currentTarget.modelId || context.current.model,
        reasoningEffort: currentTarget.reasoningEffort ?? context.current.reasoningEffort,
        reasoningEffortChoices: sessionEffortChoices(context),
        mcpEnabledServers: context.current.mcpEnabledServers ?? [],
        enabledPluginIds: context.current.enabledPluginIds ?? [],
        enabledOfficialToolIds: context.current.enabledOfficialToolIds ?? [],
        options: context.options,
      });
    }
    if (path === '/api/im/model-options' && request.method === 'POST') {
      const body = await request.json() as { agentId: string; selection: ImModelSelection; imGroup?: boolean };
      const context = await modelContext(body.agentId);
      const option = context.options.find(o => sameSelection(o.selection, body.selection));
      if (!option) return json({ success: false, error: 'Model is unavailable' }, 409);
      const birth = birthForSelection(context, option.selection);
      // Legacy callers supplied no peer kind. Never infer private from absence.
      if (typeof body.imGroup === 'boolean') {
        return json({ success: true, birth: { ...birth, origin: { ...birth.origin, imGroup: body.imGroup } } });
      }
      return json({ success: true, birth });
    }
    if (path === '/api/im/model-selection' && request.method === 'POST') {
      const body = await request.json() as { agentId: string; sessionId: string; configSnapshotAt: string; snapshotObservation: string; selection: ImModelSelection; allowNewSession?: boolean };
      const engine = getSessionEngine();
      if (engine.getCurrentSessionContext().sessionId !== body.sessionId) return json({ success: false, error: 'Session binding changed' }, 409);
      const context = await modelContext(body.agentId, body.sessionId);
      const metadata = context.metadata!;
      if (imSnapshotObservation(metadata) !== body.snapshotObservation) return json({ success: false, error: '模型菜单已失效，请重新发送 /model' }, 409);
      const option = context.options.find(o => sameSelection(o.selection, body.selection));
      if (!option) return json({ success: false, error: '模型不可用，请重新发送 /model' }, 409);
      const selection = option.selection;
      const currentTarget = metadata.activeTarget ?? executionTargetFromLegacyMetadata(metadata);
      const nextRuntime = runtimeForSelection(selection);
      const effort = coerceReasoningEffortSettingForRuntime(
        reasoningEffortAfterModelChange(metadata.reasoningEffort, option.capabilities),
        nextRuntime,
      );
      const nextTarget = selectionToExecutionTarget(selection, effort);
      const isCrossExecutor = currentTarget.executor !== nextTarget.executor;

      if (isCrossExecutor) {
        // Cross-executor in-place hot switch: keep ProductSession identity, sidecar port,
        // IM SessionRouter binding and existing native thread cursors intact.
        const preservedNativeSessions = {
          ...nativeThreadMapFromLegacyMetadata(metadata),
          ...(metadata.nativeSessions ?? {}),
        };
        const nowIso = new Date().toISOString();
        const extraPatch: Partial<SessionMetadata> = nextTarget.executor === 'claude-sdk'
          ? {
              configSnapshotAt: nowIso,
              providerRoute: createConcreteProviderRoute(nextTarget.providerId, nextTarget.modelId),
              providerExecutionIdentity: undefined,
              providerEnvJson: undefined,
            }
          : nextTarget.executor === 'managed-codex'
            ? {
                configSnapshotAt: nowIso,
                providerRoute: undefined,
                providerExecutionIdentity: createRuntimeBackedProviderIdentity({
                  providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
                  model: nextTarget.modelId,
                }),
                providerEnvJson: undefined,
              }
            : {
                configSnapshotAt: nowIso,
                providerRoute: undefined,
                providerExecutionIdentity: undefined,
                providerEnvJson: undefined,
              };
        const targetResult = await updateSessionActiveTargetAtSelector({
          sessionId: metadata.id,
          target: nextTarget,
          nativeSessions: preservedNativeSessions,
          ...(metadata.turnSeq !== undefined ? { turnSeq: metadata.turnSeq } : {}),
          extraPatch,
          predicate: current => engine.getCurrentSessionContext().sessionId === body.sessionId
            && imSnapshotObservation(current) === body.snapshotObservation,
        });
        if (targetResult.httpStatus !== 200 || !targetResult.body.success) {
          return json({
            success: false,
            error: targetResult.body.success ? 'Session configuration changed' : targetResult.body.error,
            sessionConfig: 'failed',
          }, targetResult.httpStatus === 404 ? 409 : targetResult.httpStatus);
        }
        broadcast('chat:session-config-changed', { sessionId: metadata.id });
        const legacyProjection = legacyMetadataFromExecutionTarget(nextTarget, preservedNativeSessions);
        if (sessionOnly) {
          return json({
            success: true,
            sessionConfig: 'saved',
            runtimeApply: 'applied',
            inPlaceCrossRuntime: true,
            activeTarget: nextTarget,
            runtime: legacyProjection.runtime,
            runtimeSource: legacyProjection.runtimeSource ?? null,
          });
        }
        if (!canCommitAgentDefaultSelection(context.agent, selection)) {
          return json({
            success: true,
            sessionConfig: 'saved',
            runtimeApply: 'applied',
            inPlaceCrossRuntime: true,
            activeTarget: nextTarget,
            runtime: legacyProjection.runtime,
            runtimeSource: legacyProjection.runtimeSource ?? null,
            agentDefault: 'unchanged',
          });
        }
        let defaults;
        try { defaults = await commitAgentModelSelection(body.agentId, selection, effort); }
        catch { defaults = { success: false, error: '当前会话已修改，Agent 默认模型保存失败' }; }
        return json({
          success: defaults.success,
          sessionConfig: 'saved',
          runtimeApply: 'applied',
          inPlaceCrossRuntime: true,
          activeTarget: nextTarget,
          runtime: legacyProjection.runtime,
          runtimeSource: legacyProjection.runtimeSource ?? null,
          agentDefault: defaults.success ? 'saved' : 'failed',
          error: defaults.error,
          reloadPatch: defaults.success ? (defaults.data as { reloadPatch?: unknown })?.reloadPatch : undefined,
        });
      }

      const payload = selection.kind === 'external-cli' ? { model: selection.model, reasoningEffort: effort }
        : selection.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
          ? { providerExecutionIdentity: createRuntimeBackedProviderIdentity({ providerId: CODEX_SUBSCRIPTION_PROVIDER_ID, model: selection.model }), model: selection.model, reasoningEffort: effort }
          : { providerRoute: createConcreteProviderRoute(selection.providerId, selection.model), model: selection.model, reasoningEffort: effort, providerEnvJson: metadata.providerId === selection.providerId ? metadata.providerEnvJson : null };
      const updates: Partial<SessionMetadata> = {
        ...buildSessionSnapshotPatchUpdates({ existing: metadata, payload, nowIso: new Date().toISOString() }),
        activeTarget: nextTarget,
      };
      const updated = await updateSessionMetadata(metadata.id, updates, current => engine.getCurrentSessionContext().sessionId === body.sessionId && imSnapshotObservation(current) === body.snapshotObservation);
      if (!updated) return json({ success: false, error: 'Session configuration changed', sessionConfig: 'failed' }, 409);
      broadcast('chat:session-config-changed', { sessionId: updated.id });
      if (engine.getCurrentSessionContext().sessionId !== body.sessionId) return json({ success: false, sessionConfig: 'saved', runtimeApply: 'failed', error: '会话已切换，原会话模型已保存，请查看 /status' }, 409);
      let applied;
      try { applied = await engine.applyModelSelection({ model: selection.model, providerEnv: selection.kind === 'product-provider' && selection.providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID ? (metadata.providerId === selection.providerId ? context.currentEnv : resolveProviderEnv(selection.providerId, context.config)) : undefined, reasoningEffort: effort });
      } catch { return json({ success: false, sessionConfig: 'saved', runtimeApply: 'failed', error: '会话模型已保存，运行时应用失败；请查看 /status 后重试' }, 500); }
      if (!applied.success) return json({ success: false, sessionConfig: 'saved', runtimeApply: 'failed', error: applied.error }, 500);
      if (sessionOnly) {
        return json({
          success: true,
          sessionConfig: 'saved',
          runtimeApply: applied.status ?? 'applied',
          activeTarget: nextTarget,
          runtime: updated.runtime ?? nextRuntime,
          runtimeSource: updated.runtimeSource ?? nextTarget.runtimeSource ?? null,
        });
      }
      if (!canCommitAgentDefaultSelection(context.agent, selection)) {
        return json({
          success: true,
          sessionConfig: 'saved',
          runtimeApply: applied.status ?? 'applied',
          activeTarget: nextTarget,
          runtime: updated.runtime ?? nextRuntime,
          runtimeSource: updated.runtimeSource ?? nextTarget.runtimeSource ?? null,
          agentDefault: 'unchanged',
        });
      }
      let defaults;
      try { defaults = await commitAgentModelSelection(body.agentId, selection, effort); }
      catch { defaults = { success: false, error: '当前会话已修改，Agent 默认模型保存失败' }; }
      return json({
        success: defaults.success,
        sessionConfig: 'saved',
        runtimeApply: applied.status ?? 'applied',
        activeTarget: nextTarget,
        runtime: updated.runtime ?? nextRuntime,
        runtimeSource: updated.runtimeSource ?? nextTarget.runtimeSource ?? null,
        agentDefault: defaults.success ? 'saved' : 'failed',
        error: defaults.error,
        reloadPatch: defaults.success ? (defaults.data as { reloadPatch?: unknown })?.reloadPatch : undefined,
      });
    }
    return json({ success: false, error: 'Method not allowed' }, 405);
  } catch { return json({ success: false, error: '无法读取或更新模型配置，请检查 Agent 与会话状态' }, 409); }
}
