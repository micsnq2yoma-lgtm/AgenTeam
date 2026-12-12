import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import TeamSoulPanel, { resolveTeamSoulPath } from './TeamSoulPanel';

const mocks = vi.hoisted(() => ({
  checkPaths: vi.fn(),
  readClaudeMd: vi.fn(),
  writeClaudeMd: vi.fn(),
  readPreview: vi.fn(),
  saveFile: vi.fn(),
  readLocalPreview: vi.fn(),
  openPathExternal: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  loadProjects: vi.fn(),
  patchProject: vi.fn(),
  listEmployees: vi.fn(),
  writeWorkspaceTextFile: vi.fn(),
}));

vi.mock('@/config/services/projectService', () => ({
  loadProjects: mocks.loadProjects,
  patchProject: mocks.patchProject,
}));

vi.mock('@/config/services/employeeService', () => ({
  listEmployees: mocks.listEmployees,
}));

vi.mock('@/features/team-templates/templateProvisioner', () => ({
  writeWorkspaceTextFile: mocks.writeWorkspaceTextFile,
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({
  useWorkspaceFileService: () => ({
    checkPaths: mocks.checkPaths,
    readClaudeMd: mocks.readClaudeMd,
    writeClaudeMd: mocks.writeClaudeMd,
    readPreview: mocks.readPreview,
    saveFile: mocks.saveFile,
    readLocalPreview: mocks.readLocalPreview,
    openPathExternal: mocks.openPathExternal,
  }),
}));

vi.mock('@tauri-apps/api/path', () => ({
  homeDir: async () => '/Users/demo',
  join: async (...parts: string[]) => parts.join('/'),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
    info: vi.fn(),
  }),
}));

vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-preview">{children}</div>,
}));

describe('TeamSoulPanel', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
    mocks.checkPaths.mockResolvedValue({
      results: {
        'CLAUDE.md': { exists: true, type: 'file' },
        '.claude/rules/02-SOUL.md': { exists: true, type: 'file' },
        '.claude/rules/04-MEMORY.md': { exists: true, type: 'file' },
      },
    });
    mocks.readClaudeMd.mockResolvedValue({ exists: true, path: 'CLAUDE.md', content: '# Legacy Team Guide' });
    mocks.readPreview.mockImplementation(async ({ path }: { path: string }) => ({
      content: `# Content of ${path}`,
      name: path,
      size: 20,
    }));
    mocks.writeClaudeMd.mockResolvedValue(undefined);
    mocks.saveFile.mockResolvedValue(undefined);
    mocks.readLocalPreview.mockResolvedValue({ content: '# Global User Profile', name: 'USER.md', size: 21 });
    mocks.loadProjects.mockResolvedValue([]);
    mocks.patchProject.mockResolvedValue(null);
    mocks.listEmployees.mockResolvedValue([]);
    mocks.writeWorkspaceTextFile.mockResolvedValue(undefined);
  });

  it('resolves legacy CLAUDE.md / 02-SOUL.md / 04-MEMORY.md paths when modern paths are absent', () => {
    const legacy = {
      'CLAUDE.md': { exists: true, type: 'file' },
      '.claude/rules/02-SOUL.md': { exists: true, type: 'file' },
      '.claude/rules/04-MEMORY.md': { exists: true, type: 'file' },
    };
    expect(resolveTeamSoulPath('team', legacy)).toBe('CLAUDE.md');
    expect(resolveTeamSoulPath('soul', legacy)).toBe('.claude/rules/02-SOUL.md');
    expect(resolveTeamSoulPath('memory', legacy)).toBe('.claude/rules/04-MEMORY.md');

    const modern = {
      'TEAM.md': { exists: true, type: 'file' },
      'SOUL.md': { exists: true, type: 'file' },
      'MEMORY.md': { exists: true, type: 'file' },
    };
    expect(resolveTeamSoulPath('team', modern)).toBe('TEAM.md');
    expect(resolveTeamSoulPath('soul', modern)).toBe('SOUL.md');
    expect(resolveTeamSoulPath('memory', modern)).toBe('MEMORY.md');
  });

  it('edits and saves TEAM.md (writing back CLAUDE.md when compatible) and switches to SOUL.md / MEMORY.md', async () => {
    render(<TeamSoulPanel agentDir="/Users/demo/.agenteam/projects/alpha" />);

    expect(await screen.findByText('# Legacy Team Guide')).toBeInTheDocument();
    expect(document.querySelector('[data-team-soul-path]')?.textContent).toBe('CLAUDE.md');

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = screen.getByRole('textbox', { name: 'CLAUDE.md' });
    fireEvent.change(editor, { target: { value: '# Updated Team Guide' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() => expect(mocks.writeClaudeMd).toHaveBeenCalledWith({ content: '# Updated Team Guide' }));

    fireEvent.click(screen.getByRole('tab', { name: 'SOUL.md' }));
    expect(await screen.findByText('# Content of .claude/rules/02-SOUL.md')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'MEMORY.md' }));
    expect(await screen.findByText('# Content of .claude/rules/04-MEMORY.md')).toBeInTheDocument();
  });

  it('opens the L0 global user profile USER.md from the top bar', async () => {
    render(<TeamSoulPanel agentDir="/Users/demo/.agenteam/projects/alpha" />);
    await screen.findByText('# Legacy Team Guide');

    fireEvent.click(screen.getByRole('button', { name: '用户画像 USER.md' }));
    expect(await screen.findByText('# Global User Profile')).toBeInTheDocument();
    expect(mocks.readLocalPreview).toHaveBeenCalledWith({ fullPath: '/Users/demo/.agenteam/profile/USER.md' });
  });

  it('places Sync default prompts to the left of USER.md, auto-detects advisory-team + coding mode, and refreshes TEAM.md immediately', async () => {
    mocks.loadProjects.mockResolvedValue([
      {
        id: 'proj-adv',
        name: 'advisory',
        path: '/Users/demo/.agenteam/projects/alpha',
        providerId: null,
        permissionMode: null,
        agentId: 'agent-adv',
        templateId: 'advisory-team',
        workingDirectories: [{ id: 'wd-1', path: 'C:/repos/AgenTeam' }],
      },
    ]);
    mocks.listEmployees.mockResolvedValue([
      {
        id: 'emp-lead',
        teamAgentId: 'agent-adv',
        name: '顾问负责人',
        roleTitle: '负责人',
        activeSessionId: 's1',
        archivedSessionIds: [],
        createdAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:00:00Z',
      },
    ]);

    render(<TeamSoulPanel agentDir="/Users/demo/.agenteam/projects/alpha" />);
    await screen.findByText('# Legacy Team Guide');

    const syncBtn = screen.getByRole('button', { name: '更新默认提示词' });
    const profileBtn = screen.getByRole('button', { name: '用户画像 USER.md' });
    expect(
      Boolean(syncBtn.compareDocumentPosition(profileBtn) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Enter edit mode first to verify confirming sync exits edit mode and refreshes content.
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByRole('textbox', { name: 'CLAUDE.md' })).toBeInTheDocument();

    fireEvent.click(syncBtn);
    expect(await screen.findByRole('dialog', { name: '更新默认提示词' })).toBeInTheDocument();
    expect(screen.getByText('已自动识别')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '顾问团队' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '研发模式' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('保留工作目录')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('默认提示词已更新'));
    expect(screen.queryByRole('dialog', { name: '更新默认提示词' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(document.querySelector('[data-team-soul-path]')?.textContent).toBe('TEAM.md');
    expect(screen.getByTestId('markdown-preview').textContent).toContain('C:/repos/AgenTeam');

    const writtenPaths = mocks.writeWorkspaceTextFile.mock.calls.map((call) => call[1]);
    expect(writtenPaths).toEqual(['TEAM.md', 'CLAUDE.md', 'employees/emp-lead/IDENTITY.md']);
  });

  it('requires manual template selection for legacy teams without templateId and supports en-US locale', async () => {
    await i18n.changeLanguage('en-US');
    mocks.loadProjects.mockResolvedValue([
      {
        id: 'proj-legacy',
        name: 'legacy',
        path: '/Users/demo/.agenteam/projects/alpha',
        providerId: null,
        permissionMode: null,
        agentId: 'agent-legacy',
      },
    ]);
    mocks.listEmployees.mockResolvedValue([]);

    render(<TeamSoulPanel agentDir="/Users/demo/.agenteam/projects/alpha" />);
    await screen.findByText('# Legacy Team Guide');

    fireEvent.click(screen.getByRole('button', { name: 'Sync default prompts' }));
    expect(await screen.findByRole('dialog', { name: 'Sync default prompts' })).toBeInTheDocument();

    const confirmBtn = screen.getByRole('button', { name: 'Sync now' });
    expect(confirmBtn).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'General' })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByRole('radio', { name: 'Project Execution Team' }));
    expect(confirmBtn).not.toBeDisabled();

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Default prompts synced'));
    expect(mocks.patchProject).toHaveBeenCalledWith('proj-legacy', {
      templateId: 'project-execution',
      templateSource: 'builtin',
    });
  });

  it('refreshes TEAM.md and exits the USER.md view when syncing while viewing the global user profile', async () => {
    mocks.loadProjects.mockResolvedValue([
      {
        id: 'proj-exec',
        name: 'exec',
        path: '/Users/demo/.agenteam/projects/alpha',
        providerId: null,
        permissionMode: null,
        agentId: 'agent-exec',
        templateId: 'project-execution',
      },
    ]);
    mocks.listEmployees.mockResolvedValue([]);

    render(<TeamSoulPanel agentDir="/Users/demo/.agenteam/projects/alpha" />);
    await screen.findByText('# Legacy Team Guide');

    // Open USER.md profile viewer first.
    fireEvent.click(screen.getByRole('button', { name: '用户画像 USER.md' }));
    expect(await screen.findByText('# Global User Profile')).toBeInTheDocument();

    // Trigger default prompt sync from the top bar while USER.md view is open.
    fireEvent.click(screen.getByRole('button', { name: '更新默认提示词' }));
    expect(await screen.findByRole('dialog', { name: '更新默认提示词' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认更新' }));

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('默认提示词已更新'));
    // Returns from USER.md view and displays the freshly synced TEAM.md content (not stale '# Legacy Team Guide').
    expect(document.querySelector('[data-team-soul-path]')?.textContent).toBe('TEAM.md');
    expect(screen.getByTestId('markdown-preview').textContent).toContain('TEAM.md');
    expect(screen.getByTestId('markdown-preview').textContent).not.toContain('# Legacy Team Guide');
  });
});
