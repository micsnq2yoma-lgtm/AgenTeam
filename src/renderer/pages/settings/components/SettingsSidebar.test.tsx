import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { VALID_SECTIONS } from '../settingsSections';
import { SettingsSidebar } from './SettingsSidebar';

describe('SettingsSidebar', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('does not include the removed mail-accounts entry', () => {
    render(
      <SettingsSidebar
        activeSection="general"
        setActiveSection={vi.fn()}
        onShowLogs={vi.fn()}
      />,
    );

    expect(screen.queryByRole('button', { name: '邮箱账号' })).not.toBeInTheDocument();
    expect(VALID_SECTIONS as string[]).not.toContain('mail-accounts');
    expect(screen.queryByRole('button', { name: '快捷按键' })).not.toBeInTheDocument();
    expect(VALID_SECTIONS as string[]).not.toContain('shortcuts');
  });

  it('uses unified 1B inset active styling (8px radius, semibold, no left accent bar)', () => {
    render(
      <SettingsSidebar
        activeSection="general"
        setActiveSection={vi.fn()}
        onShowLogs={vi.fn()}
      />,
    );

    const activeBtn = screen.getByRole('button', { name: String(i18n.t('settings:sidebar.nav.general')) });
    expect(activeBtn).toHaveAttribute('aria-current', 'page');
    expect(activeBtn).toHaveClass('settings-nav-active', 'rounded-md', 'bg-[var(--paper-inset)]', 'font-semibold', 'text-[var(--ink)]');
    expect(activeBtn).not.toHaveClass('rounded-lg');

    const inactiveBtn = screen.getByRole('button', { name: String(i18n.t('settings:sidebar.nav.about')) });
    expect(inactiveBtn).not.toHaveAttribute('aria-current');
    expect(inactiveBtn).toHaveClass('rounded-md', 'font-medium', 'text-[var(--ink-muted)]');
    expect(inactiveBtn).not.toHaveClass('rounded-lg');

    const indexCss = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
    expect(indexCss).not.toContain('.settings-nav-active::before');
    expect(indexCss).toContain('--radius-md: var(--theme-radius-md);');

    // Every built-in theme maps md radius to the 8px 1B selected-row radius.
    const themesDir = resolve(process.cwd(), 'src/renderer/theme/themes');
    const themeCssFiles = readdirSync(themesDir).filter((file) => file.endsWith('.css'));
    expect(themeCssFiles.length).toBeGreaterThan(0);
    for (const themeFile of themeCssFiles) {
      const themeCss = readFileSync(resolve(themesDir, themeFile), 'utf8');
      expect(themeCss, themeFile).toContain('--theme-radius-md: 8px;');
    }
  });
});
