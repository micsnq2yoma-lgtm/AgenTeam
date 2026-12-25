import { describe, expect, it } from 'vitest';

import { CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider } from '@/config/types';
import {
  CODEX_EFFORT_LEVELS,
  OPENAI_EFFORT_LEVELS,
  REASONING_EFFORT_DEFAULT,
  SDK_EFFORT_LEVELS,
} from '../../shared/reasoningEffort';
import type { RuntimeModelInfo } from '../../shared/types/runtime';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
  resolveSelectedModelEffortConfig,
} from './modelPickerEffort';

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    cloudProvider: 'deepseek',
    type: 'api',
    isBuiltin: true,
    apiProtocol: 'anthropic',
    primaryModel: 'deepseek-flash',
    config: { baseUrl: 'https://api.deepseek.com/anthropic' },
    models: [
      { model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' },
    ],
    ...overrides,
  };
}

describe('modelPickerEffort', () => {
  it('resolves DeepSeek builtin providers identically to SimpleChatInput across protocols', () => {
    const deepseekAnthropic = makeProvider({
      id: 'org:eentmzk',
      name: 'EENT DeepSeek',
      apiProtocol: 'anthropic',
      models: [{ model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' }],
    });
    const deepseekOpenAi = makeProvider({
      id: 'deepseek-openai',
      name: 'DeepSeek OpenAI',
      apiProtocol: 'openai',
      config: { baseUrl: 'https://api.deepseek.com/v1' },
      models: [{ model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' }],
    });

    expect(
      resolveProviderModelEffortConfig(deepseekAnthropic, deepseekAnthropic.models[0]).effortChoices,
    ).toEqual(SDK_EFFORT_LEVELS);
    expect(
      resolveProviderModelEffortConfig(deepseekOpenAi, deepseekOpenAi.models[0]).effortChoices,
    ).toEqual(OPENAI_EFFORT_LEVELS);
  });

  it('returns null effortChoices for providers/models that do not support reasoning effort', () => {
    const xaiProvider = makeProvider({
      id: 'xai-sub',
      name: 'xAI',
      apiProtocol: 'openai',
      config: { baseUrl: 'https://api.x.ai/v1' },
      models: [{ model: 'grok-2-vision', modelName: 'Grok 2 Vision', modelSeries: 'grok' }],
    });

    expect(
      resolveProviderModelEffortConfig(xaiProvider, xaiProvider.models[0]).effortChoices,
    ).toBeNull();
  });

  it('uses runtime-reported efforts and descriptions for managed Codex subscription providers', () => {
    const codexSub = makeProvider({
      id: CODEX_SUBSCRIPTION_PROVIDER_ID,
      name: 'Codex Subscription',
      vendor: 'OpenAI',
      apiProtocol: 'openai',
      models: [
        {
          model: 'gpt-5.3-codex',
          modelName: 'GPT-5.3-Codex',
          modelSeries: 'codex',
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' },
            { reasoningEffort: 'high', description: 'Thorough' },
            { reasoningEffort: 'xhigh', description: 'Deepest' },
          ],
        },
      ],
    });

    const resolved = resolveProviderModelEffortConfig(codexSub, codexSub.models[0]);
    expect(resolved.effortChoices).toEqual(['low', 'high', 'xhigh']);
    expect(resolved.defaultReasoningEffort).toBe('high');
    expect(resolved.effortDescriptions.xhigh).toBe('Deepest');
  });

  it('resolves Antigravity, Claude Code, and System Codex runtime models consistently', () => {
    const agyModels: RuntimeModelInfo[] = [
      {
        value: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'medium' },
          { reasoningEffort: 'high' },
          { reasoningEffort: 'xhigh' },
        ],
      },
      {
        value: 'gemini-2-flash-lite',
        displayName: 'Gemini 2 Flash Lite',
      },
    ];

    expect(resolveRuntimeModelEffortConfig('antigravity', agyModels[0], agyModels)).toMatchObject({
      effortChoices: ['low', 'medium', 'high', 'xhigh'],
      defaultReasoningEffort: 'high',
    });
    expect(resolveRuntimeModelEffortConfig('antigravity', agyModels[1], agyModels).effortChoices).toBeNull();

    expect(
      resolveRuntimeModelEffortConfig('claude-code', { value: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' })
        .effortChoices,
    ).toEqual(SDK_EFFORT_LEVELS);

    expect(
      resolveRuntimeModelEffortConfig('codex', { value: 'gpt-5.3-codex', displayName: 'GPT-5.3-Codex' })
        .effortChoices,
    ).toEqual(CODEX_EFFORT_LEVELS);
  });

  it('resolves selected model config and reconciles incompatible effort values smoothly', () => {
    const deepseek = makeProvider();
    const resolved = resolveSelectedModelEffortConfig({
      runtime: 'builtin',
      providerId: deepseek.id,
      model: 'deepseek-flash',
      availableProviders: [deepseek],
    });
    expect(resolved.effortChoices).toEqual(SDK_EFFORT_LEVELS);

    // Compatible effort is kept
    expect(reconcileReasoningEffortForChoices('max', SDK_EFFORT_LEVELS)).toBe('max');
    // Incompatible effort falls back to model default when valid, else 'default'
    expect(
      reconcileReasoningEffortForChoices('max', CODEX_EFFORT_LEVELS, { defaultReasoningEffort: 'high' }),
    ).toBe('high');
    expect(reconcileReasoningEffortForChoices('max', CODEX_EFFORT_LEVELS)).toBe(REASONING_EFFORT_DEFAULT);
    // Unsupported model resets to emptyValue
    expect(reconcileReasoningEffortForChoices('high', null)).toBe(REASONING_EFFORT_DEFAULT);
    expect(reconcileReasoningEffortForChoices('high', null, { emptyValue: '' })).toBe('');
  });
});

it('honors a negative Hub thinking capability over model defaults', () => {
  const provider = makeProvider({ id: 'org:lab' });
  const model = { ...provider.models[0], supportsThinking: false };
  expect(resolveProviderModelEffortConfig(provider, model).effortChoices).toBeNull();
});

it('hides reasoning effort completely when hideReasoningEffort is true on an org model', () => {
  const provider = makeProvider({
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    models: [
      {
        model: 'deepseek-reasoner',
        modelName: 'DeepSeek Reasoner',
        modelSeries: 'deepseek',
        supportsThinking: true,
        hideReasoningEffort: true,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: 'high',
      },
    ],
  });
  const resolved = resolveProviderModelEffortConfig(provider, provider.models[0]);
  expect(resolved.effortChoices).toBeNull();
  expect(resolved.defaultReasoningEffort).toBeUndefined();
  expect(
    reconcileReasoningEffortForChoices('high', resolved.effortChoices, {
      defaultReasoningEffort: resolved.defaultReasoningEffort,
    }),
  ).toBe(REASONING_EFFORT_DEFAULT);
});

it('restricts org model effort choices to Hub allowlist and clamps stale effort to default or first allowed tier', () => {
  const provider = makeProvider({
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    models: [
      {
        model: 'claude-sonnet',
        modelName: 'Claude Sonnet',
        modelSeries: 'claude',
        supportsThinking: true,
        hideReasoningEffort: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'medium' },
        ],
        defaultReasoningEffort: 'medium',
      },
    ],
  });
  const resolved = resolveProviderModelEffortConfig(provider, provider.models[0]);
  expect(resolved.effortChoices).toEqual(['low', 'medium']);
  expect(resolved.defaultReasoningEffort).toBe('medium');
  expect(
    reconcileReasoningEffortForChoices('high', resolved.effortChoices, {
      defaultReasoningEffort: resolved.defaultReasoningEffort,
    }),
  ).toBe('medium');
});

it('falls back to the first allowlisted tier when Hub sends an out-of-allowlist defaultReasoningEffort', () => {
  const provider = makeProvider({
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    models: [
      {
        model: 'claude-sonnet',
        modelName: 'Claude Sonnet',
        modelSeries: 'claude',
        supportsThinking: true,
        hideReasoningEffort: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low' },
          { reasoningEffort: 'medium' },
        ],
        defaultReasoningEffort: 'xhigh',
      },
    ],
  });
  const resolved = resolveProviderModelEffortConfig(provider, provider.models[0]);
  expect(resolved.effortChoices).toEqual(['low', 'medium']);
  expect(resolved.defaultReasoningEffort).toBe('low');
});
