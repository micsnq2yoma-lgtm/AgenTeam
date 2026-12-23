import { describe, expect, it } from 'vitest';
import {
  coerceExternalRuntimeModel,
  isRetiredExternalRuntimeModelKey,
  pickPreferredCatalogModelForRuntime,
  resolveExternalRuntimeFallbackModel,
} from './runtime-config';
import {
  resolveAntigravityStartModel,
  resolveAntigravityStartModelPlan,
} from '../antigravity';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '../../../shared/config-types';

describe('external runtime default model fallback & retired placeholder guard', () => {
  it('identifies and drops retired MODEL_PLACEHOLDER_M533 on antigravity', () => {
    expect(isRetiredExternalRuntimeModelKey('MODEL_PLACEHOLDER_M533', 'antigravity')).toBe(true);
    expect(isRetiredExternalRuntimeModelKey('model_placeholder_m533', 'antigravity')).toBe(true);
    expect(isRetiredExternalRuntimeModelKey('gemini-4-neon', 'antigravity')).toBe(false);
    expect(isRetiredExternalRuntimeModelKey('MODEL_PLACEHOLDER_M533', 'codex')).toBe(false);

    expect(
      coerceExternalRuntimeModel('MODEL_PLACEHOLDER_M533', 'antigravity', 'test', 's-1'),
    ).toBeUndefined();
    expect(
      coerceExternalRuntimeModel('gemini-4-neon', 'antigravity', 'test', 's-1'),
    ).toBe('gemini-4-neon');
  });

  it('resolves antigravity model in strict fallback order: explicit -> team -> global -> catalog', () => {
    const catalog = [
      { value: 'MODEL_PLACEHOLDER_M533', displayName: 'Retired' },
      { value: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5' },
      { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon' },
    ];

    // 1. Explicit wins when valid
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: 'claude-opus-5-5',
        agent: { runtime: 'antigravity', runtimeConfig: { model: 'gemini-4-neon' } },
        globalConfig: {
          defaultModelSelection: { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: 'gemini-4-carbon' },
        },
        catalogModels: catalog,
      }),
    ).toEqual({ model: 'claude-opus-5-5', source: 'explicit' });

    // 2. Empty or retired explicit falls back to team/agent default (same runtime)
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: 'MODEL_PLACEHOLDER_M533',
        agent: { runtime: 'antigravity', runtimeConfig: { model: 'gemini-4-neon' } },
        globalConfig: {
          defaultModelSelection: { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: 'gemini-4-carbon' },
        },
        catalogModels: catalog,
      }),
    ).toEqual({ model: 'gemini-4-neon', source: 'team-default' });

    // 3. Different-runtime agent default is ignored; falls back to global default (same runtime)
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: undefined,
        agent: { runtime: 'builtin', model: 'deepseek-chat', runtimeConfig: { model: 'gpt-5' } },
        globalConfig: {
          defaultModelSelection: { providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: 'gemini-4-carbon' },
        },
        catalogModels: catalog,
      }),
    ).toEqual({ model: 'gemini-4-carbon', source: 'global-default' });

    // 4. Absent team & global defaults -> falls back to catalog preferred model (gemini-4-neon)
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: undefined,
        agent: { runtime: 'antigravity', runtimeConfig: {} },
        globalConfig: {
          defaultModelSelection: { providerId: 'deepseek', model: 'deepseek-chat' },
        },
        catalogModels: catalog,
      }),
    ).toEqual({ model: 'gemini-4-neon', source: 'catalog-default' });
  });

  it('supports codex (system-cli & managed-provider) and claude-code fallback chains', () => {
    // System Codex -> global default
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'codex',
        runtimeSource: 'system-cli',
        explicitModel: '',
        globalConfig: {
          defaultModelSelection: { providerId: SYSTEM_CODEX_PROVIDER_ID, model: 'gpt-5.4' },
        },
      }),
    ).toEqual({ model: 'gpt-5.4', source: 'global-default' });

    // Managed Codex -> providerPrimaryModels fallback
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        explicitModel: undefined,
        globalConfig: {
          providerPrimaryModels: { [CODEX_SUBSCRIPTION_PROVIDER_ID]: 'gpt-5.3-codex' },
        },
      }),
    ).toEqual({ model: 'gpt-5.3-codex', source: 'global-default' });

    // Managed Codex -> team agent model
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        explicitModel: undefined,
        agent: { providerId: CODEX_SUBSCRIPTION_PROVIDER_ID, model: 'gpt-5.4' },
        globalConfig: {
          providerPrimaryModels: { [CODEX_SUBSCRIPTION_PROVIDER_ID]: 'gpt-5.3-codex' },
        },
      }),
    ).toEqual({ model: 'gpt-5.4', source: 'team-default' });

    // Claude Code -> global default
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'claude-code',
        runtimeSource: 'system-cli',
        explicitModel: undefined,
        globalConfig: {
          defaultModelSelection: { providerId: CLAUDE_CODE_CLI_PROVIDER_ID, model: 'sonnet' },
        },
      }),
    ).toEqual({ model: 'sonnet', source: 'global-default' });

    // Catalog isDefault wins on codex
    expect(
      pickPreferredCatalogModelForRuntime(
        [
          { value: 'gpt-5.2', isDefault: false },
          { value: 'gpt-5.4', isDefault: true },
        ],
        'codex',
      ),
    ).toBe('gpt-5.4');
  });

  it('treats any MODEL_PLACEHOLDER_* absent from catalog as retired while keeping live placeholders', () => {
    const liveCatalog = [
      { value: 'MODEL_PLACEHOLDER_M18', displayName: 'Gemini 4 Carbon' },
      { value: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon' },
    ];

    expect(
      isRetiredExternalRuntimeModelKey('MODEL_PLACEHOLDER_M777', 'antigravity', liveCatalog),
    ).toBe(true);
    expect(
      isRetiredExternalRuntimeModelKey('MODEL_PLACEHOLDER_M18', 'antigravity', liveCatalog),
    ).toBe(false);

    // Explicit stale placeholder absent from catalog falls back to catalog preferred model
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: 'MODEL_PLACEHOLDER_M777',
        catalogModels: liveCatalog,
      }),
    ).toEqual({ model: 'gemini-4-neon', source: 'catalog-default' });

    // Live placeholder present in catalog is preserved
    expect(
      resolveExternalRuntimeFallbackModel({
        runtime: 'antigravity',
        runtimeSource: 'system-cli',
        explicitModel: 'MODEL_PLACEHOLDER_M18',
        catalogModels: liveCatalog,
      }),
    ).toEqual({ model: 'MODEL_PLACEHOLDER_M18', source: 'explicit' });
  });

  it('guards Antigravity ACP startSession against retired MODEL_PLACEHOLDER_M533 defaults and builds ordered fallback plan', () => {
    // Empty requested model + retired ACP default -> force-select preferred live model with ordered fallbacks
    expect(
      resolveAntigravityStartModelPlan(undefined, {
        defaultModel: 'MODEL_PLACEHOLDER_M533',
        configFamilies: ['claude-sonnet-5-5', 'gemini-4-neon'],
      }),
    ).toEqual({
      candidates: ['gemini-4-neon', 'claude-sonnet-5-5'],
      isAutoFallback: true,
    });

    // Auto-resolved fallback model that was retired upstream is dropped in favor of live ACP catalog candidates
    expect(
      resolveAntigravityStartModelPlan('deprecated-model-x', {
        defaultModel: 'MODEL_PLACEHOLDER_M533',
        configFamilies: ['claude-opus-5-5', 'gemini-4-neon'],
        requestedIsFallback: true,
      }),
    ).toEqual({
      candidates: ['gemini-4-neon', 'claude-opus-5-5'],
      isAutoFallback: true,
    });

    expect(resolveAntigravityStartModelPlan('claude-opus-5-5', {
      requestedIsFallback: false,
      configFamilies: ['gemini-4-neon'],
    })).toEqual({ candidates: ['claude-opus-5-5'], isAutoFallback: false });

    // Retired requested model -> force-select preferred live model
    expect(
      resolveAntigravityStartModel('MODEL_PLACEHOLDER_M533', {
        defaultModel: 'MODEL_PLACEHOLDER_M533',
        availableModels: ['claude-opus-5-5-high', 'gemini-4-neon-medium'],
      }),
    ).toBe('gemini-4-neon');

    // Stale unknown placeholder not in catalog -> force-select first non-placeholder
    expect(
      resolveAntigravityStartModel(undefined, {
        defaultModel: 'MODEL_PLACEHOLDER_M999',
        configFamilies: ['claude-sonnet-5-5'],
      }),
    ).toBe('claude-sonnet-5-5');

    // Valid ACP default with no explicit override -> keep as-is (undefined, no extra RPC)
    expect(
      resolveAntigravityStartModel(undefined, {
        defaultModel: 'gemini-4-neon',
        configFamilies: ['gemini-4-neon', 'claude-sonnet-5-5'],
      }),
    ).toBeUndefined();

    // Valid explicit model -> return requested model with isAutoFallback: false
    expect(
      resolveAntigravityStartModelPlan('claude-opus-5-5', {
        defaultModel: 'gemini-4-neon',
        configFamilies: ['gemini-4-neon', 'claude-opus-5-5'],
      }),
    ).toEqual({
      candidates: ['claude-opus-5-5'],
      isAutoFallback: false,
    });
  });
});
