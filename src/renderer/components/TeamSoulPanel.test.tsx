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
  homeDir: async () => '/Users/boss',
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
    mocks.readLocalPreview.mockResolvedValue({ content: '# Global Owner Profile', name: 'USER.md', size: 22 });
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
    render(<TeamSoulPanel agentDir="/Users/boss/.agenteam/projects/alpha" />);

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

  it('opens the L0 global owner profile USER.md from the top bar', async () => {
    render(<TeamSoulPanel agentDir="/Users/boss/.agenteam/projects/alpha" />);
    await screen.findByText('# Legacy Team Guide');

    fireEvent.click(screen.getByRole('button', { name: '老板画像 USER.md' }));
    expect(await screen.findByText('# Global Owner Profile')).toBeInTheDocument();
    expect(mocks.readLocalPreview).toHaveBeenCalledWith({ fullPath: '/Users/boss/.agenteam/profile/USER.md' });
  });
});
