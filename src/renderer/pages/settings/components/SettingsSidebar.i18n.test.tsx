import { render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import type { SettingsSection } from '../settingsSections';
import { SettingsSidebar } from './SettingsSidebar';

function SidebarProbe({ developerUnlocked = false }: { developerUnlocked?: boolean }) {
  const [section, setSection] = useState<SettingsSection>('general');
  return (
    <SettingsSidebar
      activeSection={section}
      setActiveSection={setSection}
      showDevTools
      developerUnlocked={developerUnlocked}
      onShowLogs={() => {}}
    />
  );
}

describe('SettingsSidebar i18n', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US');
  });

  it('renders navigation labels from the settings namespace', () => {
    render(<SidebarProbe />);

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'General' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Models' })).toBeInTheDocument();
    // Team skin switching moved to the Team Overview header; keep top-level Settings free of it.
    expect(screen.queryByRole('button', { name: 'Team look' })).not.toBeInTheDocument();
    // Channel bots and Mail accounts moved to Plugins Hub; keep top-level Settings free of them.
    expect(screen.queryByRole('button', { name: 'Channel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mail accounts' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'AgenTeam account' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Network Proxy' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'External Calls' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Skills' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Plugins' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tools' })).not.toBeInTheDocument();
    expect(screen.getByTitle('View Rust logs')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Developer' })).not.toBeInTheDocument();
  });

  it('keeps the product-defined settings order', () => {
    render(<SidebarProbe />);

    const labels = within(screen.getByRole('navigation'))
      .getAllByRole('button')
      .map(button => button.textContent);
    expect(labels).toEqual([
      'Models',
      'General',
      'Usage',
      'Network Proxy',
      'Device Network',
      'External Calls',
      'Shortcut keys',
      'Version',
    ]);
  });

  it('adds Developer directly below About only after the About gesture unlocks it', () => {
    render(<SidebarProbe developerUnlocked />);

    const labels = within(screen.getByRole('navigation'))
      .getAllByRole('button')
      .map(button => button.textContent);
    expect(labels.slice(-2)).toEqual(['Version', 'Developer']);
  });
});
