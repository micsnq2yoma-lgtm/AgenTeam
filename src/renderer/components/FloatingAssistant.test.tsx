import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import FloatingAssistant from './FloatingAssistant';
import { ImagePreviewProvider } from '@/context/ImagePreviewContext';
import { dispatchHelperRequest } from '@/utils/dispatchHelperRequest';
import type { Provider } from '@/config/types';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../shared/executionTarget';

const mockOnModelChange = vi.fn();

const mockProviders: Provider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    cloudProvider: 'DeepSeek',
    type: 'api',
    config: {},
    isBuiltin: false,
    primaryModel: 'deepseek-chat',
    models: [{ model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' }],
  },
];

vi.mock('@/config/useConfigData', () => ({
  useConfigData: () => ({
    providers: mockProviders,
    apiKeys: { deepseek: 'sk-test' },
    providerVerifyStatus: {},
    projects: [],
    config: {},
  }),
}));

vi.mock('@/config/useConfigActions', () => ({
  useConfigActions: () => ({
    addProject: vi.fn(),
    patchProject: vi.fn(),
  }),
}));

vi.mock('@/hooks/useHelperAgentModelDefaults', () => ({
  useHelperAgentModelDefaults: () => ({
    initialProviderId: 'deepseek',
    initialModel: 'deepseek-chat',
    onModelChange: mockOnModelChange,
  }),
}));

vi.mock('@/hooks/useRuntimeDetections', () => ({
  useRuntimeDetections: () => ({
    detections: {
      antigravity: { installed: true, version: '1.6.0' },
      'claude-code': { installed: false },
      codex: { installed: false },
    },
    retry: vi.fn(),
  }),
}));

vi.mock('@/hooks/useAntigravityCatalog', () => ({
  useAntigravityCatalog: () => ({
    readiness: 'ready',
    models: [
      { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true },
      { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
    ],
    version: '1.6.0',
    loading: false,
    error: false,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/utils/dispatchHelperRequest', () => ({
  dispatchHelperRequest: vi.fn(),
}));

describe('FloatingAssistant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens on trigger click, supports Antigravity model selection, and dispatches helper request', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ImagePreviewProvider>
        <FloatingAssistant onNavigateToProviders={vi.fn()} />
      </ImagePreviewProvider>,
    );

    const trigger = container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.querySelector('img')).not.toBeNull();

    await user.click(trigger);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    // Open model picker and select Antigravity -> Gemini 4 Neon
    const pickerTrigger = screen.getByRole('button', { name: 'DeepSeek Chat' });
    await user.click(pickerTrigger);
    await user.click(screen.getByRole('button', { name: 'Antigravity' }));
    await user.click(screen.getByTitle('Gemini 4 Neon'));

    expect(mockOnModelChange).toHaveBeenCalledWith(ANTIGRAVITY_CLI_PROVIDER_ID, 'gemini-4-neon');

    const textbox = screen.getByRole('textbox');
    await user.type(textbox, 'Check provider routing');
    await user.keyboard('{Enter}');

    expect(dispatchHelperRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'Check provider routing',
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        model: 'gemini-4-neon',
      }),
    );
    // Panel collapses after dispatch
    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
  });

  it('closes panel on Escape key', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ImagePreviewProvider>
        <FloatingAssistant />
      </ImagePreviewProvider>,
    );

    await user.click(container.querySelector('[data-floating-assistant-trigger]') as HTMLButtonElement);
    expect(container.querySelector('[data-floating-assistant-panel]')).not.toBeNull();

    await user.keyboard('{Escape}');
    expect(container.querySelector('[data-floating-assistant-panel]')).toBeNull();
  });
});
