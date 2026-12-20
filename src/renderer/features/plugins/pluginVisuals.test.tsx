import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  AGENTEAM_SYSTEM_PLUGIN_ID,
  OFFICIAL_BROWSER_PLUGIN_ID,
  OFFICIAL_CUSE_PLUGIN_ID,
  OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
  OFFICIAL_MAIL_PLUGIN_ID,
  OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID,
  OFFICIAL_OFFICE_PLUGIN_ID,
  OFFICIAL_PLAUD_PLUGIN_ID,
} from '../../../shared/unifiedPlugin';
import {
  OfficialPluginIcon,
  PluginAvatar,
  resolveCommunityBrandLogo,
} from './pluginVisuals';

describe('pluginVisuals', () => {
  it('renders Scheme 1 Family Stamp icons for AgenTeam official plugins and omits the corner stamp on Core', () => {
    const { container: coreContainer } = render(
      <OfficialPluginIcon pluginId={AGENTEAM_SYSTEM_PLUGIN_ID} size="sm" />,
    );
    expect(coreContainer.querySelector('[data-official-plugin-icon="agenteam"]')).toBeInTheDocument();
    expect(coreContainer.querySelector('.app-icon-agenteam-brand-mark')).toBeInTheDocument();
    expect(coreContainer.querySelector('[data-official-stamp]')).not.toBeInTheDocument();

    const standaloneIds = [
      OFFICIAL_MAIL_PLUGIN_ID,
      OFFICIAL_BROWSER_PLUGIN_ID,
      OFFICIAL_CUSE_PLUGIN_ID,
      OFFICIAL_OFFICE_PLUGIN_ID,
      OFFICIAL_MEDIA_DOWNLOADER_PLUGIN_ID,
      OFFICIAL_INDUSTRY_BRIEF_PLUGIN_ID,
      OFFICIAL_PLAUD_PLUGIN_ID,
    ];
    for (const id of standaloneIds) {
      const { container } = render(<OfficialPluginIcon pluginId={id} size="lg" />);
      expect(container.querySelector(`[data-official-plugin-icon="${id}"]`), id).toBeInTheDocument();
      const tile = container.querySelector('[data-official-plugin-icon]');
      expect(tile).toHaveClass('bg-[var(--paper-elevated)]', 'border-[var(--line)]');
      expect(tile).not.toHaveClass('bg-gradient-to-br');
      expect(container.querySelector('[data-official-stamp]'), id).toHaveClass('h-5', 'w-5');
      expect([...tile!.classList].some(name => name.startsWith('shadow-'))).toBe(false);
      expect(container.querySelector('.app-icon-agenteam-mini-stamp'), id).toBeInTheDocument();
    }

    const { container: plaudContainer } = render(
      <OfficialPluginIcon pluginId={OFFICIAL_PLAUD_PLUGIN_ID} size="sm" />,
    );
    expect(plaudContainer.querySelector('[data-plaud-text-tile="PL"]')).toBeInTheDocument();
    expect(plaudContainer.innerHTML).not.toContain('favicon.svg');
  });

  it('renders the official family stamp for literature and public official Hub plugins', () => {
    const emptyCapabilities = {
      skills: [],
      commands: [],
      mcpServers: [],
      cliTools: [],
      hooks: [],
    };

    const { container: literatureContainer } = render(
      <PluginAvatar
        plugin={{
          id: 'skill:literature',
          name: 'literature',
          origin: 'organization',
          capabilities: { ...emptyCapabilities, skills: ['literature'] },
        }}
        size="lg"
      />,
    );
    expect(
      literatureContainer.querySelector('[data-official-plugin-icon="skill:literature"]'),
    ).toBeInTheDocument();
    expect(literatureContainer.querySelector('[data-official-stamp]')).toBeInTheDocument();
    expect(literatureContainer.querySelector('.app-icon-book')).toBeInTheDocument();
    expect(literatureContainer.querySelector('[data-community-brand-logo]')).not.toBeInTheDocument();

    const { container: publicHubContainer } = render(
      <PluginAvatar
        plugin={{
          id: 'skill:public-hub-skill',
          name: 'Public Hub Skill',
          origin: 'custom',
          developerMeta: { wrapperKind: 'single-skill', hubVisibility: 'public' },
          capabilities: emptyCapabilities,
        }}
      />,
    );
    expect(
      publicHubContainer.querySelector('[data-official-plugin-icon="skill:public-hub-skill"]'),
    ).toBeInTheDocument();
    expect(publicHubContainer.querySelector('[data-official-stamp]')).toBeInTheDocument();

    const { container: teamHubContainer } = render(
      <PluginAvatar
        plugin={{
          id: 'skill:eentmzk-pbs',
          name: '麻醉科排班系统',
          origin: 'organization',
          developerMeta: { wrapperKind: 'single-skill', hubVisibility: 'team' },
          capabilities: emptyCapabilities,
        }}
      />,
    );
    expect(
      teamHubContainer.querySelector('[data-official-plugin-icon]'),
    ).not.toBeInTheDocument();
  });

  it('resolves official brand logos for marketplace and common self-installed community plugins', () => {
    const cases = [
      { id: 'mcp:plugin-slack', name: 'Slack', mcpServers: ['plugin-slack'] },
      { id: 'mcp:plugin-google-gmail', name: 'Gmail', mcpServers: ['plugin-google-gmail'] },
      { id: 'mcp:plugin-google-drive', name: 'Google Drive', mcpServers: ['plugin-google-drive'] },
      { id: 'mcp:plugin-google-calendar', name: 'Google Calendar', mcpServers: ['plugin-google-calendar'] },
      { id: 'mcp:github', name: 'GitHub', mcpServers: ['github'] },
      { id: 'skill:playwright-runner', name: 'Playwright', mcpServers: [] },
      { id: 'mcp:figma-mcp', name: 'Figma', mcpServers: ['figma-mcp'] },
      { id: 'feishu', name: '飞书', mcpServers: ['feishu-mcp'] },
    ];

    for (const item of cases) {
      const resolved = resolveCommunityBrandLogo({
        id: item.id,
        name: item.name,
        capabilities: {
          skills: [],
          commands: [],
          mcpServers: item.mcpServers,
          cliTools: [],
          hooks: [],
        },
      });
      expect(resolved?.url, item.id).toBeTruthy();

      const { container } = render(
        <PluginAvatar
          plugin={{
            id: item.id,
            name: item.name,
            origin: 'marketplace',
            capabilities: {
              skills: [],
              commands: [],
              mcpServers: item.mcpServers,
              cliTools: [],
              hooks: [],
            },
          }}
        />,
      );
      expect(container.querySelector('[data-community-brand-logo]'), item.id).toBeInTheDocument();
    }
  });
});
