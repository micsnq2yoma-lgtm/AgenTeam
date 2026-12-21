import { describe, expect, it } from 'vitest';
import type { Provider } from '@/config/types';
import {
  antigravityEffortChoicesForModel,
  buildExecutionTargetFromModelSelection,
  filterVisibleProvidersForModelMenu,
  isAntigravityQuotaExhaustedError,
  mergeAntigravityCatalogModels,
  normalizeAntigravityRuntimeModels,
  resolveAntigravityEffortForSwitch,
} from './antigravityCatalog';

const POC4_COLD_MODELS = [
  { value: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (Extra)' },
  { value: 'gemini-4-hydrogen-low', displayName: 'Gemini 4 Hydrogen (Low)' },
  { value: 'gemini-4-hydrogen-medium', displayName: 'Gemini 4 Hydrogen (Medium)' },
  { value: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)' },
  { value: 'gemini-4-hydrogen-xhigh', displayName: 'Gemini 4 Hydrogen (Extra)' },
  { value: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)' },
  { value: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)' },
  { value: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)' },
  { value: 'claude-opus-5-5-low', displayName: 'Claude Opus 5.5 (Low)' },
  { value: 'claude-opus-5-5-medium', displayName: 'Claude Opus 5.5 (Medium)' },
  { value: 'claude-opus-5-5-high', displayName: 'Claude Opus 5.5 (High)' },
  { value: 'claude-sonnet-5-5-low', displayName: 'Claude Sonnet 5.5 (Low)' },
  { value: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)' },
  { value: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)' },
  { value: 'gemini-pro-orchestrator-neon', displayName: 'Gemini Pro Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator' },
  { value: 'gemini-pro-orchestrator-argon', displayName: 'Gemini Pro Orchestrator (Argon)' },
];

describe('antigravityCatalog helpers', () => {
  it('folds all 20 PoC-4 cold slugs into 8 canonical families with exact 4/3/0 reasoning tiers', () => {
    const families = normalizeAntigravityRuntimeModels(POC4_COLD_MODELS);
    expect(families.map((m) => m.value)).toEqual([
      'gemini-4-neon',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
    ]);
    expect(antigravityEffortChoicesForModel(families, 'gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(antigravityEffortChoicesForModel(families, 'gemini-4-hydrogen')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(antigravityEffortChoicesForModel(families, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
    expect(antigravityEffortChoicesForModel(families, 'claude-opus-5-5')).toEqual(['low', 'medium', 'high']);
    expect(antigravityEffortChoicesForModel(families, 'claude-sonnet-5-5')).toEqual(['low', 'medium', 'high']);
    // 0-tier Orchestrator families return null so the UI hides the reasoning effort selector
    expect(antigravityEffortChoicesForModel(families, 'gemini-pro-orchestrator-neon')).toBeNull();
    expect(antigravityEffortChoicesForModel(families, 'gemini-pro-orchestrator')).toBeNull();
    expect(antigravityEffortChoicesForModel(families, 'gemini-pro-orchestrator-argon')).toBeNull();
  });

  it('downgrades xhigh to high for 3-tier families and resets to default for 0-tier Orchestrator', () => {
    const families = normalizeAntigravityRuntimeModels(POC4_COLD_MODELS);
    expect(resolveAntigravityEffortForSwitch({
      model: 'gemini-4-carbon',
      currentEffort: 'xhigh',
      models: families,
    })).toBe('high');
    expect(resolveAntigravityEffortForSwitch({
      model: 'gemini-pro-orchestrator',
      currentEffort: 'high',
      models: families,
    })).toBe('default');
  });

  it('always strips antigravity-sub from model menu providers', () => {
    const providers = [
      { id: 'anthropic-sub', name: 'Anthropic' },
      { id: 'antigravity-sub', name: 'Antigravity Proxy' },
      { id: 'codex-sub', name: 'Codex' },
    ] as Provider[];
    expect(filterVisibleProvidersForModelMenu(providers).map((p) => p.id)).toEqual([
      'anthropic-sub',
      'codex-sub',
    ]);
  });

  it('builds canonical ExecutionTarget across claude-sdk, agy-acp, and managed-codex', () => {
    expect(buildExecutionTargetFromModelSelection({
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon-high',
      reasoningEffort: 'xhigh',
    })).toEqual({
      executor: 'agy-acp',
      providerId: 'antigravity-cli',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      runtimeSource: 'system-cli',
    });

    expect(buildExecutionTargetFromModelSelection({
      providerId: 'codex-sub',
      model: 'gpt-6.1',
      reasoningEffort: 'default',
    })).toEqual({
      executor: 'managed-codex',
      providerId: 'codex-sub',
      modelId: 'gpt-6.1',
      runtimeSource: 'managed-provider',
    });

    expect(buildExecutionTargetFromModelSelection({
      providerId: 'anthropic-sub',
      model: 'claude-sonnet-4-6',
    })).toEqual({
      executor: 'claude-sdk',
      providerId: 'anthropic-sub',
      modelId: 'claude-sonnet-4-6',
    });
  });

  it('recognizes Antigravity 429 / quota exhaustion errors accurately', () => {
    expect(isAntigravityQuotaExhaustedError('HTTP 429 RESOURCE_EXHAUSTED', true)).toBe(true);
    expect(isAntigravityQuotaExhaustedError('Antigravity quota exceeded (429)', false)).toBe(true);
    expect(isAntigravityQuotaExhaustedError('Network timeout', true)).toBe(false);
    expect(isAntigravityQuotaExhaustedError('HTTP 429 rate limit exceeded', false)).toBe(false);
  });

  it('merges hot catalog with cold fallback so non-current and restart-empty families retain real efforts while Orchestrator stays null', () => {
    const coldFallback = normalizeAntigravityRuntimeModels(POC4_COLD_MODELS);
    const hotCatalog = [
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        isCurrent: true,
        supportedReasoningEfforts: [],
      },
      { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
      { value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      { value: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
    ];

    const merged = mergeAntigravityCatalogModels(hotCatalog, coldFallback);
    expect(antigravityEffortChoicesForModel(merged, 'gemini-4-neon')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(antigravityEffortChoicesForModel(merged, 'gemini-4-carbon')).toEqual(['low', 'medium', 'high']);
    expect(antigravityEffortChoicesForModel(merged, 'claude-opus-5-5')).toEqual(['low', 'medium', 'high']);
    expect(antigravityEffortChoicesForModel(merged, 'gemini-pro-orchestrator-neon')).toBeNull();
  });
});
