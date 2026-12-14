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
});
