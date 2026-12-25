// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Provider } from '@/config/types';
import { resolveProviderDefaultReasoningEffort } from '@/../shared/reasoningEffort';
import { i18n } from '@/i18n';

import { ProviderDefaultsSection } from './ProviderDefaultsSection';

const provider = {
  id: 'deepseek',
  name: 'DeepSeek',
  vendor: 'DeepSeek',
  cloudProvider: '模型官方',
  type: 'api',
  primaryModel: 'deepseek-chat',
  isBuiltin: true,
  config: { baseUrl: 'https://api.deepseek.com/anthropic' },
  models: [
    { model: 'deepseek-chat', modelName: 'DeepSeek Chat' },
    { model: 'deepseek-reasoner', modelName: 'DeepSeek Reasoner' },
  ],
} as Provider;

function renderSection(overrides: Partial<React.ComponentProps<typeof ProviderDefaultsSection>> = {}) {
  const props = {
    provider,
    isDefaultProvider: false,
    defaultModel: 'deepseek-chat',
    defaultEffort: undefined,
    onDefaultProviderChange: vi.fn(),
    onDefaultModelChange: vi.fn(),
    onDefaultEffortChange: vi.fn(),
    ...overrides,
  };
  render(<ProviderDefaultsSection {...props} />);
  return props;
}

describe('ProviderDefaultsSection', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('offers the Codex subscription model catalog efforts instead of builtin levels', () => {
    const codex = {
      ...provider,
      id: 'codex-sub',
      name: 'Codex (订阅)',
      type: 'subscription',
      execution: { kind: 'runtime-backed', runtime: 'codex', source: 'managed-provider' },
      config: {},
      models: [
        { model: 'gpt-5.5', modelName: 'GPT-5.5', supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: '' }, { reasoningEffort: 'medium', description: '' }, { reasoningEffort: 'high', description: '' }, { reasoningEffort: 'xhigh', description: '' },
        ] },
      ],
    } as unknown as Provider;
    const props = renderSection({ provider: codex, defaultModel: 'gpt-5.5' });
    expect(screen.getByRole('radio', { name: 'XHigh' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Max' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'XHigh' }));
    expect(props.onDefaultEffortChange).toHaveBeenCalledWith('xhigh');
  });

  it('shows the current defaults and reports each change', () => {
    const props = renderSection();
    expect(screen.getByText('自定义默认设置')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'DeepSeek Chat' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '跟随服务商' })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('switch', { name: '设为默认供应商' }));
    expect(props.onDefaultProviderChange).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('radio', { name: 'DeepSeek Reasoner' }));
    expect(props.onDefaultModelChange).toHaveBeenCalledWith('deepseek-reasoner');

    fireEvent.click(screen.getByRole('radio', { name: 'High' }));
    expect(props.onDefaultEffortChange).toHaveBeenCalledWith('high');
  });

  it('marks a saved effort and an existing default provider', () => {
    renderSection({ isDefaultProvider: true, defaultEffort: 'medium' });
    expect(screen.getByRole('switch', { name: '设为默认供应商' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Medium' })).toHaveAttribute('aria-checked', 'true');
  });

  it('completely hides the reasoning effort selector when the selected org model sets hideReasoningEffort', () => {
    const orgProvider = {
      ...provider,
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      isBuiltin: false,
      models: [
        {
          model: 'org-hidden',
          modelName: '内部推理模型',
          modelSeries: 'deepseek',
          supportsThinking: true,
          hideReasoningEffort: true,
          supportedReasoningEfforts: [],
        },
      ],
    } as Provider;
    renderSection({ provider: orgProvider, defaultModel: 'org-hidden', defaultEffort: 'high' });
    expect(screen.queryByRole('radiogroup', { name: '默认思考强度' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'High' })).not.toBeInTheDocument();
  });

  it('shows only Hub-allowlisted reasoning efforts for restricted org models', () => {
    const orgProvider = {
      ...provider,
      id: 'org:eentmzk',
      name: 'EENT 麻醉科',
      isBuiltin: false,
      models: [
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
    } as Provider;
    renderSection({ provider: orgProvider, defaultModel: 'org-restricted', defaultEffort: 'medium' });
    expect(screen.getByRole('radio', { name: 'Low' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Medium' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'High' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Max' })).not.toBeInTheDocument();
  });
});

describe('resolveProviderDefaultReasoningEffort', () => {
  it('returns the saved effort and treats default/absent as following the provider', () => {
    const efforts = { deepseek: 'high', zhipu: 'default', blank: ' ' };
    expect(resolveProviderDefaultReasoningEffort(efforts, 'deepseek')).toBe('high');
    expect(resolveProviderDefaultReasoningEffort(efforts, 'zhipu')).toBeUndefined();
    expect(resolveProviderDefaultReasoningEffort(efforts, 'blank')).toBeUndefined();
    expect(resolveProviderDefaultReasoningEffort(efforts, 'missing')).toBeUndefined();
    expect(resolveProviderDefaultReasoningEffort(undefined, 'deepseek')).toBeUndefined();
    expect(resolveProviderDefaultReasoningEffort(efforts, undefined)).toBeUndefined();
  });
});
