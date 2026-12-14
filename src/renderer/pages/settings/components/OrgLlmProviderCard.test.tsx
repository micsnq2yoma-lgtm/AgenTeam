import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import type { Provider } from '@/config/types';
import { OrgLlmProviderCard } from './OrgLlmProviderCard';

function orgProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'org:eentmzk',
    name: 'EENT 麻醉科',
    vendor: 'DeepSeek',
    cloudProvider: '组织',
    type: 'api',
    primaryModel: 'deepseek-chat',
    isBuiltin: false,
    config: { baseUrl: 'http://127.0.0.1:43123/api/hub/llm/eentmzk' },
    authType: 'api_key',
    apiProtocol: 'anthropic',
    models: [
      { model: 'deepseek-chat', modelName: 'DeepSeek Chat', modelSeries: 'deepseek' },
    ],
    managedBy: 'hub-org-llm',
    orgSlug: 'eentmzk',
    orgQuota: {
      day: '2026-12-08',
      currency: 'CNY',
      memberDailyUsedPct: 12.4,
      teamDailyUsedPct: 4,
      exhausted: false,
      exhaustedScope: null,
    },
    ...overrides,
  };
}

describe('OrgLlmProviderCard', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders the minimal read-only card: title, quota pill, models and one usage line', () => {
    const { container } = render(<OrgLlmProviderCard provider={orgProvider()} />);

    expect(screen.getByText('EENT 麻醉科')).toBeVisible();
    expect(screen.getByText('组织配额')).toBeVisible();
    expect(screen.getByText('DeepSeek Chat')).toBeVisible();
    expect(screen.getByText('今日已用 12%')).toBeVisible();
    expect(container.querySelector('[data-org-quota-state="available"]')).not.toBeNull();
    // No API-key input and no manage affordance on a read-only organization card.
    expect(container.querySelector('input')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
    const card = container.querySelector('[data-org-llm-provider="org:eentmzk"]') as HTMLElement;
    expect(card.className).not.toContain('justify-between');
  });

  it('shows the warning state when the organization quota is exhausted', () => {
    const { container } = render(
      <OrgLlmProviderCard
        provider={orgProvider({
          orgQuota: {
            day: '2026-12-08',
            currency: 'CNY',
            memberDailyUsedPct: 100,
            teamDailyUsedPct: 80,
            exhausted: true,
            exhaustedScope: 'member_daily',
          },
        })}
      />,
    );

    expect(screen.getByText('今日额度已用完')).toBeVisible();
    expect(container.querySelector('[data-org-quota-state="exhausted"]')).not.toBeNull();
  });

  it('renders multiple models on a single truncated line with count badge and shows — when quota pct is missing', () => {
    const { container } = render(
      <OrgLlmProviderCard
        provider={orgProvider({
          models: [
            { model: 'deepseek-flash', modelName: 'DeepSeek V4.1 Flash 1214', modelSeries: 'deepseek' },
            { model: 'deepseek-v4-pro', modelName: 'DeepSeek V4 Pro', modelSeries: 'deepseek' },
          ],
          orgQuota: undefined,
        })}
      />,
    );

    const summary = screen.getByText('DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(summary).toHaveAttribute('title', 'DeepSeek V4.1 Flash 1214, DeepSeek V4 Pro');
    expect(summary.className).toContain('truncate');
    expect(screen.getByText('2 模型')).toBeVisible();
    expect(screen.getByText('—')).toBeVisible();
    expect(screen.queryByText('今日已用 0%')).not.toBeInTheDocument();
    expect(container.querySelector('button')).toBeNull();
  });
});
