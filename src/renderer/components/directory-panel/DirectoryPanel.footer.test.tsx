import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { TreeListItem, VisibleTreeRow } from '../workspace-tree/treeTypes';
import DirectoryPanel from './DirectoryPanel';

const mocks = vi.hoisted(() => ({
  files: {
    isAvailable: true,
    dirTree: vi.fn(),
    gitBranch: vi.fn().mockResolvedValue({ branch: null }),
    readPreview: vi.fn(),
  },
}));

vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => mocks.files }));
vi.mock('@/context/TabContext', () => ({ useTabApi: () => ({}) }));
vi.mock('@/context/ImagePreviewContext', () => ({ useImagePreview: () => ({ openPreview: vi.fn() }) }));
vi.mock('@/hooks/useWorkspaceChangeSignal', () => ({ useWorkspaceChangeSignal: () => 0 }));
vi.mock('@/components/Toast', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));
vi.mock('../workspace-tree/WorkspaceTreeViewport', () => ({
  WorkspaceTreeViewport: ({ items, onRowClick }: {
    items: TreeListItem[];
    onRowClick: (row: VisibleTreeRow, event: React.MouseEvent) => void;
  }) => (
    <div data-testid="workspace-tree-viewport">
      {items.map((item) =>
        item.kind === 'node' ? (
          <button key={item.row.path} type="button" onClick={(event) => onRowClick(item.row, event)}>
            {item.row.data.name}
          </button>
        ) : null,
      )}
    </div>
  ),
}));

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('DirectoryPanel without bottom Agent Capabilities footer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.files.dirTree.mockResolvedValue({
      root: '/workspace',
      summary: { totalFiles: 1, totalDirs: 0 },
      truncated: false,
      tree: {
        id: 'root',
        name: 'workspace',
        path: '',
        type: 'dir',
        children: [{ id: 'report', name: 'report.html', path: 'report.html', type: 'file' }],
      },
    });
  });

  it('workspace overlay keeps the shadow and hit testing on the rounded card', async () => {
    const { container } = render(<DirectoryPanel agentDir="/workspace" isOverlay />);
    await screen.findByRole('button', { name: 'report.html' });
    for (const token of ['pointer-events-auto', 'shadow-lg', 'rounded-[14px]', 'border', 'bg-[var(--workspace-panel-bg)]']) {
      expect(container.firstElementChild!.classList.contains(token), token).toBe(true);
    }
  });

  it('encloses the workspace card and joins the toolbar rule to both edges', async () => {
    const { container } = render(<DirectoryPanel agentDir="/workspace" />);
    await screen.findByRole('button', { name: 'report.html' });
    const panel = container.firstElementChild!;
    for (const token of ['border', 'border-[var(--line)]', 'rounded-[14px]', 'overflow-hidden', 'bg-[var(--workspace-panel-bg)]']) {
      expect(panel.classList.contains(token), token).toBe(true);
    }
    const rule = panel.firstElementChild!.nextElementSibling!;
    expect(rule.classList.contains('border-b')).toBe(true);
    expect(rule.className).not.toMatch(/\bmx-/);
  });

  it('omits bottom Agent Capabilities section and divider while keeping file tree and top team settings button', async () => {
    const onOpenConfig = vi.fn();
    const { container } = render(
      <DirectoryPanel
        agentDir="/workspace"
        onOpenConfig={onOpenConfig}
      />,
    );

    // File tree renders completely.
    expect(await screen.findByRole('button', { name: 'report.html' })).toBeTruthy();

    // Top toolbar "团队设置" button stays intact and fires onOpenConfig.
    const teamSettingsBtn = screen.getByRole('button', { name: /团队设置/ });
    fireEvent.click(teamSettingsBtn);
    expect(onOpenConfig).toHaveBeenCalledTimes(1);

    // Bottom "Agent 能力" section, its "设置" button, and the vertical drag divider are removed.
    expect(screen.queryByText(/Agent\s*能力|Agent Capabilities/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^设置$|^Settings$/i })).toBeNull();
    expect(container.querySelector('.cursor-row-resize')).toBeNull();
  });
});
