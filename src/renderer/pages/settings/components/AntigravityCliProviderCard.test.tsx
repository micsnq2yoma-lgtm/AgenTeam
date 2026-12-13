import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { AntigravityCliProviderCard } from './AntigravityCliProviderCard';

describe('AntigravityCliProviderCard', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('renders minimal not_installed state with status badge and Install button only', () => {
    const onAction = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{ readiness: 'not_installed', models: [] }}
        onRefresh={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText('Antigravity CLI')).toBeVisible();
    expect(screen.getByText('未安装')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '安装' }));
    expect(onAction).toHaveBeenCalledWith('install');
  });

  it('renders warning needs-update badge and Update button for protocol_outdated', () => {
    const onAction = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{ readiness: 'protocol_outdated', models: [], version: '0.1.0' }}
        onRefresh={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText('需更新')).toBeVisible();
    expect(screen.getByText('0.1.0')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '更新' }));
    expect(onAction).toHaveBeenCalledWith('update');
  });

  it('renders not-signed-in badge and primary Login button for auth_required', () => {
    const onAction = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{ readiness: 'auth_required', models: [] }}
        onRefresh={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText('未登录')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(onAction).toHaveBeenCalledWith('login');
  });

  it('renders an unavailable badge without a Login action when the catalogue cannot be read', () => {
    const onAction = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{ readiness: 'unavailable', models: [], version: '1.5.28' }}
        onRefresh={vi.fn()}
        onAction={onAction}
      />,
    );
    expect(screen.getByText('模型列表不可用')).toBeVisible();
    expect(screen.queryByRole('button', { name: '登录' })).not.toBeInTheDocument();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('renders ready state with folded family names and refresh trigger', () => {
    const onRefresh = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{
          readiness: 'ready',
          version: '1.2.0',
          models: [
            { value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
            { value: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon' },
          ],
        }}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByText('已就绪')).toBeVisible();
    expect(screen.getByText('Gemini 4 Neon, Gemini 4 Carbon')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('renders settings gear button when onOpenSettings is provided', () => {
    const onOpenSettings = vi.fn();
    render(
      <AntigravityCliProviderCard
        catalog={{
          readiness: 'ready',
          version: '1.2.0',
          models: [{ value: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
        }}
        onRefresh={vi.fn()}
        onOpenSettings={onOpenSettings}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity CLI 设置' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it('uses natural content height without justify-between and SettingsPage provider groups use adaptive grid', () => {
    const { container } = render(
      <AntigravityCliProviderCard
        catalog={{ readiness: 'ready', version: '1.2.0', models: [] }}
        onRefresh={vi.fn()}
      />,
    );
    const card = container.querySelector('[data-provider-card="antigravity-cli"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.className).not.toContain('justify-between');

    const settingsSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/pages/settings/SettingsPage.tsx'),
      'utf8',
    );
    const adaptiveGridMatches = settingsSource.match(
      /grid grid-cols-\[repeat\(auto-fill,minmax\(290px,1fr\)\)\] items-start gap-3/g,
    );
    expect(adaptiveGridMatches).toHaveLength(3);
    expect(settingsSource).not.toContain(
      'grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3',
    );
  });

  it('keeps the proxy-settings action button outside the line-clamp-2 verify error span', () => {
    const settingsSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/pages/settings/SettingsPage.tsx'),
      'utf8',
    );
    const verifyStart = settingsSource.indexOf('const renderVerifyError =');
    expect(verifyStart).toBeGreaterThan(-1);
    const verifyBlock = settingsSource.slice(verifyStart, verifyStart + 1200);

    const clampSpanMatch = verifyBlock.match(
      /<span[^>]*line-clamp-2[^>]*>([\s\S]*?)<\/span>/,
    );
    expect(clampSpanMatch).not.toBeNull();
    expect(clampSpanMatch![1]).not.toContain('configureProxy');
    expect(clampSpanMatch![1]).not.toContain('<button');

    const proxyActionIdx = verifyBlock.indexOf("errObj.action === 'proxy-settings'");
    const clampSpanEndIdx =
      verifyBlock.indexOf(clampSpanMatch![0]) + clampSpanMatch![0].length;
    expect(proxyActionIdx).toBeGreaterThan(clampSpanEndIdx);
    expect(verifyBlock.slice(proxyActionIdx, proxyActionIdx + 360)).toContain(
      'shrink-0 whitespace-nowrap',
    );
  });
});
