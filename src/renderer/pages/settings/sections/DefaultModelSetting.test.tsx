// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Provider } from '@/config/types';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  providers: [] as Provider[],
  toastError: vi.fn(),
}));

vi.mock('@/hooks/useAvailableProviders', () => ({
  useAvailableProviders: () => mocks.providers,
}));

vi.mock('@/hooks/useAntigravityCatalog', () => ({
  useAntigravityCatalog: () => ({
    readiness: 'not_installed',
    loading: false,
    models: [],
    error: null,
  }),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    error: mocks.toastError,
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

import { DefaultModelSetting } from './DefaultModelSetting';

const orgHiddenProvider: Provider = {
  id: 'org:eentmzk',
  name: 'EENT 麻醉科',
  vendor: 'DeepSeek',
  cloudProvider: '组织',
  type: 'api',
  isBuiltin: false,
  apiProtocol: 'anthropic',
  primaryModel: 'org-hidden',
  config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
  models: [
    {
      model: 'org-hidden',
      modelName: '内部推理模型',
      modelSeries: 'deepseek',
      supportsThinking: true,
      hideReasoningEffort: true,
      supportedReasoningEfforts: [],
    },
    {
      model: 'org-restricted',
      modelName: '临床推理模型',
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

const regularDeepSeekProvider: Provider = {
  id: 'deepseek',
  name: 'DeepSeek',
  vendor: 'DeepSeek',
  cloudProvider: '模型官方',
  type: 'api',
  isBuiltin: true,
  apiProtocol: 'anthropic',
  primaryModel: 'deepseek-chat',
  config: { baseUrl: 'https://api.deepseek.com/anthropic' },
  models: [
    { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
  ],
};

describe('DefaultModelSetting', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
    mocks.providers = [orgHiddenProvider, regularDeepSeekProvider];
    mocks.toastError.mockReset();
  });

  it('suppresses stale effort badge and hides reasoning column for hidden org model even in a mixed catalog', () => {
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <DefaultModelSetting
        selection={{
          providerId: 'org:eentmzk',
          model: 'org-hidden',
          reasoningEffort: 'high',
        }}
        runtime="builtin"
        updateConfig={updateConfig}
      />,
    );

    // Must not render stale High badge on the trigger button
    expect(document.querySelector('[data-default-effort]')).toBeNull();

    // Open picker while hidden org model is selected: right reasoning column must be completely absent
    const trigger = screen.getByRole('button', { name: '默认模型' });
    fireEvent.click(trigger);
    expect(document.querySelector('[data-reasoning-column]')).toBeNull();

    // Switching to regular DeepSeek model restores the reasoning column
    fireEvent.click(screen.getByRole('button', { name: 'DeepSeek' }));
    fireEvent.click(screen.getByText('DeepSeek Chat'));
    expect(document.querySelector('[data-reasoning-column]')).not.toBeNull();
  });

  it('clamps stale effort badge for a restricted org model allowlist', () => {
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    render(
      <DefaultModelSetting
        selection={{
          providerId: 'org:eentmzk',
          model: 'org-restricted',
          reasoningEffort: 'high',
        }}
        runtime="builtin"
        updateConfig={updateConfig}
      />,
    );

    const badge = document.querySelector('[data-default-effort]');
    expect(badge?.getAttribute('data-default-effort')).toBe('medium');
  });
});
