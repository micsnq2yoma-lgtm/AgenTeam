import { describe, expect, it } from 'vitest';
import { resolveAgentConfigMutation, mutationForAgentModelSelection } from './agentConfigMutation';
import { agentUsesManagedCodexProvider, createRuntimeBackedProviderIdentity } from './providerExecution';
import { resolveAgentRuntimeSelection } from './types/runtime';
import type { AgentConfig } from './types/agent';

const agent: AgentConfig = { id: 'a', name: 'test', enabled: false, permissionMode: 'auto', runtime: 'codex', channels: [], runtimeConfig: { model: 'model-b', permissionMode: 'full-auto', envPolicy: { proxy: 'terminal' } } };

describe('Agent execution edits at the config writer', () => {
  it('keeps following the global default across a managed model round trip', () => {
    let current: AgentConfig = { ...agent, runtime: undefined, runtimeConfig: undefined, providerId: 'deepseek' };
    for (const intent of [
      { runtimeBackedProviderSelection: createRuntimeBackedProviderIdentity({ providerId: 'codex-sub', model: 'gpt-example' }) },
      { providerId: 'deepseek', model: 'deepseek-example' },
    ]) {
      current = { ...current, ...resolveAgentConfigMutation(current, intent) };
      expect(resolveAgentRuntimeSelection(current, 'claude-agent-sdk')).toBe('builtin');
    }
  });
  it('reads an already saved DSH + Codex subscription workspace and keeps its managed settings on a base switch', () => {
    // Persisted before the retirement; the type no longer admits the DSH ids.
    const current = {
      ...agent, providerId: 'codex-sub', runtime: 'dsh', runtimePreference: { family: 'integrated', id: 'dsh' },
      permissionMode: 'plan', runtimeConfig: { reasoningEffort: 'high', envPolicy: { proxy: 'terminal' } },
    } as unknown as AgentConfig;
    expect(resolveAgentRuntimeSelection(current)).toBe('builtin');
    expect(agentUsesManagedCodexProvider(current)).toBe(true);
    const next = { ...current, ...resolveAgentConfigMutation(current, { runtime: 'builtin' }) };
    expect(resolveAgentRuntimeSelection(next)).toBe('builtin');
    expect(next.runtimeConfig).toEqual(current.runtimeConfig);
    expect(next.permissionMode).toBe('plan');
  });
  it('changes only the requested field against latest state', () => {
    const patch = resolveAgentConfigMutation(agent, { runtimeConfigPatch: { reasoningEffort: 'high' } });
    expect(patch).toEqual({ runtimeConfig: { ...agent.runtimeConfig, reasoningEffort: 'high' } });
    expect(patch).not.toHaveProperty('runtimeConfigPatch');
  });
  it('scrubs runtime-specific values while retaining current environment policy', () => {
    const patch = resolveAgentConfigMutation(agent, { runtime: 'claude-code' });
    expect(patch.runtime).toBe('claude-code');
    expect(patch.runtimeConfig).toEqual({ envPolicy: { proxy: 'terminal' } });
  });
  it('keeps explicit full replacements distinct from field patches', () => {
    expect(resolveAgentConfigMutation(agent, { runtimeConfig: {} })).toEqual({ runtimeConfig: {} });
  });
  it('resolves managed provider selection using the latest environment and product permission', () => {
    const patch = resolveAgentConfigMutation(agent, {
      runtimeBackedProviderSelection: { kind: 'runtime-backed-provider', providerId: 'codex-sub', model: 'model-c', runtime: 'codex', runtimeSource: 'managed-provider' },
      permissionMode: 'fullAgency',
    });
    expect(patch).toMatchObject({ providerId: 'codex-sub', runtime: 'builtin', permissionMode: 'fullAgency', model: 'model-c', runtimeConfig: { envPolicy: { proxy: 'terminal' } } });
    expect(patch.runtimeConfig).not.toHaveProperty('model');
  });
});

describe('IM model default intents against fresh Agent records', () => {
  it('preserves the latest CLI environment and permission while patching only model/effort', () => {
    const mutation = mutationForAgentModelSelection(agent, { kind: 'external-cli', runtime: 'codex', runtimeSource: 'system-cli', model: 'next' }, 'low');
    expect(resolveAgentConfigMutation(agent, mutation)).toEqual({ runtimeConfig: { ...agent.runtimeConfig, model: 'next', reasoningEffort: 'low' } });
  });
  it('refuses to copy native CLI models into another Agent default Runtime', () => {
    expect(() => mutationForAgentModelSelection({ ...agent, runtime: 'builtin' }, { kind: 'external-cli', runtime: 'codex', runtimeSource: 'system-cli', model: 'next' })).toThrow('Runtime');
  });
});
