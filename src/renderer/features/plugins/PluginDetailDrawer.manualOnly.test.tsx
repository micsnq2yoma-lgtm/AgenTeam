// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedPluginView } from '../../../shared/unifiedPlugin';
import { PluginDetailDrawer } from './PluginDetailDrawer';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        'plugins.hub.status.ready': '已就绪',
        'plugins.hub.drawer.close': '关闭',
        'plugins.hub.drawer.manualOnly': '仅手动唤起',
        'plugins.hub.drawer.manualOnlyBadge': '仅手动',
        'plugins.hub.drawer.advancedComponents': '高级组件',
        'plugins.hub.drawer.uninstall': '卸载插件',
      };
      if (key === 'plugins.hub.drawer.manualOnlyAria') {
        return `切换 ${String(params?.name ?? '')} 仅手动唤起`;
      }
      if (key === 'plugins.hub.togglePluginAria') {
        return `切换 ${String(params?.name ?? '')}`;
      }
      return map[key] ?? key;
    },
  }),
}));

vi.mock('@/hooks/useCloseLayer', () => ({
  useCloseLayer: () => {},
}));

afterEach(() => {
  cleanup();
});

function makePlugin(overrides: Partial<UnifiedPluginView> = {}): UnifiedPluginView {
  return {
    id: 'skill:deploy-prod',
    name: 'deploy-prod',
    description: 'Deploy production artifacts',
    category: 'custom',
    origin: 'custom',
    enabled: true,
    effectiveEnabled: true,
    disableModelInvocation: false,
    protected: false,
    capabilities: {
      skills: ['deploy-prod'],
      commands: [],
      mcpServers: [],
      cliTools: [],
      hooks: [],
    },
    status: 'ready',
    developerMeta: {
      wrapperKind: 'single-skill',
      installPath: '/tmp/skills/deploy-prod',
    },
    ...overrides,
  };
}

describe('PluginDetailDrawer manual-only (disableModelInvocation) switch', () => {
  it('renders the minimal manual-only toggle for single-skill plugins and invokes callback on click', () => {
    const onToggleDisableModelInvocation = vi.fn();
    const plugin = makePlugin({ disableModelInvocation: false });

    render(
      <PluginDetailDrawer
        plugin={plugin}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleDisableModelInvocation={onToggleDisableModelInvocation}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(screen.getByText('仅手动唤起')).toBeTruthy();
    expect(document.querySelector('[data-plugin-manual-only-badge]')).toBeNull();

    const toggle = screen.getByRole('switch', { name: '切换 deploy-prod 仅手动唤起' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    expect(onToggleDisableModelInvocation).toHaveBeenCalledTimes(1);
    expect(onToggleDisableModelInvocation).toHaveBeenCalledWith(plugin, true);
  });

  it('shows the minimal manual-only badge and checked switch when disableModelInvocation is true', () => {
    const plugin = makePlugin({ disableModelInvocation: true });

    render(
      <PluginDetailDrawer
        plugin={plugin}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleDisableModelInvocation={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    const badge = document.querySelector('[data-plugin-manual-only-badge]');
    expect(badge?.textContent).toBe('仅手动');
    const toggle = screen.getByRole('switch', { name: '切换 deploy-prod 仅手动唤起' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('does not render the manual-only toggle for non-skill plugins', () => {
    const mcpPlugin = makePlugin({
      id: 'mcp:github',
      name: 'GitHub MCP',
      developerMeta: { wrapperKind: 'mcp-service' },
    });

    render(
      <PluginDetailDrawer
        plugin={mcpPlugin}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleDisableModelInvocation={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-skill-manual-only-row]')).toBeNull();
  });

  it('does not render the manual-only override toggle for project-local single-skill plugins (B2)', () => {
    const projectSkill = makePlugin({
      id: 'skill:repo-only',
      name: 'repo-only',
      origin: 'project-local',
      developerMeta: {
        wrapperKind: 'single-skill',
        installPath: '/repo/.claude/skills/repo-only',
      },
    });

    render(
      <PluginDetailDrawer
        plugin={projectSkill}
        workspaces={[]}
        mcpServers={[]}
        onClose={vi.fn()}
        onToggleGlobal={vi.fn()}
        onToggleDisableModelInvocation={vi.fn()}
        onToggleFeature={vi.fn()}
        onConfigureFeature={vi.fn()}
        onSetWorkspaceOverride={vi.fn()}
      />,
    );

    expect(document.querySelector('[data-skill-manual-only-row]')).toBeNull();
  });
});
