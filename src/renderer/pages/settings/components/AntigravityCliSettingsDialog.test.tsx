import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { ToastProvider } from '@/components/Toast';
import type { AppConfig } from '@/config/types';
import { ANTIGRAVITY_CLI_PROVIDER_ID } from '../../../../shared/executionTarget';
import { AntigravityCliSettingsDialog } from './AntigravityCliSettingsDialog';

type DialogConfig = Pick<
  AppConfig,
  | 'defaultProviderId'
  | 'defaultModelSelection'
  | 'providerPrimaryModels'
  | 'providerDefaultReasoningEfforts'
>;

const baseConfig: DialogConfig = {
  defaultProviderId: 'anthropic-sub',
  providerPrimaryModels: {},
  providerDefaultReasoningEfforts: {},
};

const readyCatalog = {
  readiness: 'ready' as const,
  version: '1.6.0',
  models: [
    {
      value: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      isDefault: true,
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'medium' },
        { reasoningEffort: 'high' },
      ],
    },
    {
      value: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      supportedReasoningEfforts: [
        { reasoningEffort: 'low' },
        { reasoningEffort: 'high' },
      ],
    },
  ],
};

describe('AntigravityCliSettingsDialog', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('allows selecting default model, reasoning effort, and syncing global default selection', () => {
    const updateConfig = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <ToastProvider>
        <AntigravityCliSettingsDialog
          catalog={readyCatalog}
          config={baseConfig}
          updateConfig={updateConfig}
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );

    // Select a different default model
    fireEvent.click(screen.getByRole('radio', { name: 'Gemini 4 Carbon' }));
    expect(updateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerPrimaryModels: expect.objectContaining({
          [ANTIGRAVITY_CLI_PROVIDER_ID]: 'gemini-4-carbon',
        }),
      }),
    );

    // Rerender with updated persisted model and toggle "设为默认供应商" ON
    const nextConfig: DialogConfig = {
      ...baseConfig,
      providerPrimaryModels: { [ANTIGRAVITY_CLI_PROVIDER_ID]: 'gemini-4-carbon' },
    };
    rerender(
      <ToastProvider>
        <AntigravityCliSettingsDialog
          catalog={readyCatalog}
          config={nextConfig}
          updateConfig={updateConfig}
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('switch', { name: '设为默认供应商' }));
    expect(updateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        defaultProviderId: ANTIGRAVITY_CLI_PROVIDER_ID,
        defaultModelSelection: {
          providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
          model: 'gemini-4-carbon',
        },
      }),
    );

    // Rerender as global default and select reasoning effort -> syncs both provider effort and defaultModelSelection
    const globalDefaultConfig: DialogConfig = {
      ...nextConfig,
      defaultProviderId: ANTIGRAVITY_CLI_PROVIDER_ID,
      defaultModelSelection: {
        providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
        model: 'gemini-4-carbon',
      },
    };
    rerender(
      <ToastProvider>
        <AntigravityCliSettingsDialog
          catalog={readyCatalog}
          config={globalDefaultConfig}
          updateConfig={updateConfig}
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('radio', { name: 'High' }));
    expect(updateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerDefaultReasoningEfforts: expect.objectContaining({
          [ANTIGRAVITY_CLI_PROVIDER_ID]: 'high',
        }),
        defaultModelSelection: {
          providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
          model: 'gemini-4-carbon',
          reasoningEffort: 'high',
        },
      }),
    );
  });

  it('renders clean empty state with refresh button when catalog has no models', () => {
    const onRefresh = vi.fn();
    render(
      <ToastProvider>
        <AntigravityCliSettingsDialog
          catalog={{ readiness: 'not_installed', models: [] }}
          config={baseConfig}
          updateConfig={vi.fn().mockResolvedValue(undefined)}
          onRefresh={onRefresh}
          onClose={vi.fn()}
        />
      </ToastProvider>,
    );

    expect(screen.getByText('未安装')).toBeVisible();
    const refreshBtns = screen.getAllByRole('button', { name: '刷新状态' });
    fireEvent.click(refreshBtns[refreshBtns.length - 1]);
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
