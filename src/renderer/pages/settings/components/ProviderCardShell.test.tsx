import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { Provider } from '@/config/types';
import { PRESET_PROVIDERS, XAI_SUBSCRIPTION_PROVIDER_ID, ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID } from '../../../../shared/config-types';
import { AntigravityCliProviderCard } from './AntigravityCliProviderCard';
import { OrgLlmProviderCard } from './OrgLlmProviderCard';
import {
  ProviderCardShell,
  ProviderErrorDetailButton,
  normalizeProviderDisplayName,
} from './ProviderCardShell';

function makeOrgProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    vendor: 'DeepSeek',
    cloudProvider: '组织',
    type: 'api',
    primaryModel: 'deepseek-flash',
    isBuiltin: false,
    config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
    authType: 'api_key',
    apiProtocol: 'anthropic',
    models: [
      { model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' },
      { model: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro', modelSeries: 'deepseek' },
    ],
    managedBy: 'hub-org-llm',
    orgSlug: 'eentmzk',
    orgQuota: {
      day: '2026-12-13',
      currency: 'CNY',
      memberDailyUsedPct: 12.4,
      teamDailyUsedPct: 4,
      exhausted: false,
      exhaustedScope: null,
    },
    ...overrides,
  };
}

describe('ProviderCardShell & unified card contract (ISS-020 AAAA)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('uses unified fixed height, rounded-lg, text-lg heading, and 4 fixed slots on AntigravityCliProviderCard', () => {
    const { container } = render(
      <AntigravityCliProviderCard
        catalog={{
          readiness: 'ready',
          version: '1.5.30',
          models: [
            { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
          ],
        }}
        onRefresh={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    const card = container.querySelector('[data-provider-card="antigravity-cli"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.className).toContain('h-[var(--provider-card-h)]');
    expect(card.className).toContain('rounded-lg');
    expect(card.className).not.toContain('rounded-xl');
    expect(card.className).not.toContain('justify-between');
    expect(card.children).toHaveLength(4);

    const heading = screen.getByRole('heading', { level: 3, name: 'Antigravity CLI' });
    expect(heading.className).toContain('text-lg');
    expect(heading.className).toContain('truncate');
    expect(screen.getByText('2 模型')).toBeVisible();
  });

  it('collapses multiple org models into a single truncated line with hover title, shows — when quota pct missing, and keeps zero buttons', () => {
    const { container } = render(
      <OrgLlmProviderCard
        provider={makeOrgProvider({
          orgQuota: undefined,
        })}
      />,
    );

    const card = container.querySelector('[data-org-llm-provider="org:eentmzk"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.className).toContain('h-[var(--provider-card-h)]');
    expect(card.className).toContain('rounded-lg');
    expect(card.className).not.toContain('justify-between');
    expect(card.children).toHaveLength(4);
    expect(container.querySelector('button')).toBeNull();
    expect(container.querySelector('input')).toBeNull();

    const modelSummary = screen.getByText('DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(modelSummary).toHaveAttribute('title', 'DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(modelSummary.className).toContain('truncate');
    expect(screen.getByText('2 模型')).toBeVisible();
    expect(screen.getByText('—')).toBeVisible();
    expect(screen.queryByText('今日已用 0%')).not.toBeInTheDocument();
  });

  it('normalizes preset subscription provider parentheses to half-width (D4-A)', () => {
    const grok = PRESET_PROVIDERS.find((p) => p.id === XAI_SUBSCRIPTION_PROVIDER_ID);
    const antigravity = PRESET_PROVIDERS.find((p) => p.id === ANTIGRAVITY_SUBSCRIPTION_PROVIDER_ID);
    expect(grok?.name).toBe('Grok (订阅)');
    expect(antigravity?.name).toBe('Antigravity (订阅)');
    expect(normalizeProviderDisplayName('Grok（订阅）')).toBe('Grok (订阅)');
    expect(normalizeProviderDisplayName('Antigravity（订阅）')).toBe('Antigravity (订阅)');
  });

  it('opens shared Popover with full diagnostic detail without expanding the card', async () => {
    render(
      <ProviderCardShell
        dataProviderCard="test-api"
        icon={<span data-testid="icon" />}
        statusTone="error"
        statusLabel="验证失败"
        title="Test API"
        badge="OpenAI 协议"
        modelsSummary="Model A, Model B"
        modelCount={2}
        modelCountLabel="2 模型"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="truncate text-xs">Key input</span>
            <ProviderErrorDetailButton summary="连接失败" detail="ECONNREFUSED 127.0.0.1:7890" />
          </div>
        }
      />,
    );

    const trigger = screen.getByRole('button', { name: '错误详情' });
    expect(trigger.className).toContain('size-8');
    fireEvent.click(trigger);
    expect(await screen.findByText('连接失败')).toBeVisible();
    expect(screen.getByText('ECONNREFUSED 127.0.0.1:7890')).toBeVisible();
  });
});
