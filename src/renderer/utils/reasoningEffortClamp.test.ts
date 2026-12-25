import { describe, expect, it } from 'vitest';

import {
  clampEffortForProviderModel,
  resolveClampedReasoningEffortForModel,
  shouldResetEffortForProtocol,
} from './reasoningEffortClamp';

const base = {
  reasoningEffort: 'high',
  inputUsesExternalRuntimeControls: false,
  managedProviderRuntimeActive: false,
  runtime: 'builtin',
  apiProtocol: 'anthropic' as const,
  providerId: 'anthropic-sub',
  model: 'claude-x',
  baseUrl: undefined,
};

describe('shouldResetEffortForProtocol', () => {
  it('keeps a level the protocol supports and never resets "default"', () => {
    expect(shouldResetEffortForProtocol(base)).toBe(false);
    expect(shouldResetEffortForProtocol({ ...base, reasoningEffort: 'default' })).toBe(false);
  });

  it('resets an OpenAI-only level left over on an Anthropic-protocol provider (the original reason for the clamp)', () => {
    expect(shouldResetEffortForProtocol({ ...base, reasoningEffort: 'minimal' })).toBe(true);
  });

  it('does not judge Managed Codex against the OpenAI vocabulary: catalog-only levels like ultra survive', () => {
    const managed = { ...base, runtime: 'codex', managedProviderRuntimeActive: true, apiProtocol: 'openai' as const, providerId: 'codex-sub' };
    for (const level of ['ultra', 'max', 'xhigh', 'future-tier']) {
      expect(shouldResetEffortForProtocol({ ...managed, reasoningEffort: level })).toBe(false);
    }
  });

  it('would have reset ultra for the same OpenAI-protocol provider when it is not Managed Codex', () => {
    expect(shouldResetEffortForProtocol({ ...base, apiProtocol: 'openai', providerId: 'some-openai', reasoningEffort: 'ultra' })).toBe(true);
  });

  it('leaves external CLI runtimes to their own controls', () => {
    expect(shouldResetEffortForProtocol({ ...base, runtime: 'claude-code', inputUsesExternalRuntimeControls: true, reasoningEffort: 'ultra' })).toBe(false);
  });

  it('strips stale reasoningEffort when org model sets hideReasoningEffort=true', () => {
    expect(
      resolveClampedReasoningEffortForModel({
        ...base,
        providerId: 'org:eentmzk',
        model: 'org-hidden',
        reasoningEffort: 'high',
        modelEntity: {
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      }),
    ).toBe('default');
  });

  it('clamps disallowed reasoningEffort to defaultReasoningEffort or first allowlisted tier for org models', () => {
    expect(
      resolveClampedReasoningEffortForModel({
        ...base,
        providerId: 'org:eentmzk',
        model: 'org-restricted',
        reasoningEffort: 'high',
        modelEntity: {
          supportsThinking: true,
          hideReasoningEffort: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
          ],
          defaultReasoningEffort: 'medium',
        },
      }),
    ).toBe('medium');

    expect(
      resolveClampedReasoningEffortForModel({
        ...base,
        providerId: 'org:eentmzk',
        model: 'org-restricted-no-default',
        reasoningEffort: 'high',
        modelEntity: {
          supportsThinking: true,
          hideReasoningEffort: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
          ],
        },
      }),
    ).toBe('low');

    expect(
      resolveClampedReasoningEffortForModel({
        ...base,
        providerId: 'org:eentmzk',
        model: 'org-restricted',
        reasoningEffort: 'low',
        modelEntity: {
          supportsThinking: true,
          hideReasoningEffort: false,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
          ],
          defaultReasoningEffort: 'medium',
        },
      }),
    ).toBeUndefined();
  });

  it('clampEffortForProviderModel strips stale effort on org hide models and clamps restricted org models', () => {
    const orgProvider = {
      id: 'org:eentmzk',
      apiProtocol: 'anthropic' as const,
      primaryModel: 'org-hidden',
      config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
      models: [
        {
          model: 'org-hidden',
          modelName: '临床推理大模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
        {
          model: 'org-restricted',
          modelName: '医院临床助手',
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
    };

    expect(
      clampEffortForProviderModel({
        effort: 'high',
        provider: orgProvider,
        model: 'org-hidden',
      }),
    ).toBe('default');

    expect(
      clampEffortForProviderModel({
        effort: 'high',
        provider: orgProvider,
        model: 'org-restricted',
      }),
    ).toBe('medium');

    expect(
      clampEffortForProviderModel({
        effort: 'low',
        provider: orgProvider,
        model: 'org-restricted',
      }),
    ).toBe('low');
  });
});
