import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { i18n } from '@/i18n';
import type { ProjectItem } from '../../../shared/types/projectManagement';
import { ProjectKanbanView } from './ProjectKanbanView';

function makeItem(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'item-1',
    title: '事项',
    teamName: '当前团队',
    status: 'waiting_user',
    startDate: '2026-12-01',
    dueDate: '2099-12-30',
    reminderEnabled: true,
    remindAfterHours: 24,
    progressPercent: 0,
    updates: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('ProjectKanbanView layout contract (DEF-015)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('lets grid rows grow with card content instead of clamping the grid item min-size', () => {
    const items: ProjectItem[] = [
      makeItem({ id: 'wait-1' }),
      makeItem({ id: 'wait-2' }),
      makeItem({ id: 'wait-3' }),
      makeItem({ id: 'wait-4' }),
      makeItem({ id: 'progress-1', status: 'in_progress' }),
      makeItem({ id: 'paused-1', status: 'paused' }),
      makeItem({ id: 'done-1', status: 'done' }),
    ];
    const { container } = render(
      <ProjectKanbanView
        items={items}
        selectedItemId={null}
        onSelectItem={vi.fn()}
        onChangeStatus={vi.fn()}
      />,
    );

    const board = container.querySelector('[data-project-kanban-view]') as HTMLElement;
    expect(board).not.toBeNull();
    // Board itself remains the single scroll container for all breakpoints.
    for (const cls of ['grid', 'min-h-0', 'flex-1', 'overflow-auto', 'grid-cols-1', 'md:grid-cols-2', 'xl:grid-cols-4']) {
      expect(board.className).toContain(cls);
    }

    const columns = Array.from(container.querySelectorAll<HTMLElement>('[data-kanban-column]'));
    expect(columns).toHaveLength(4);
    for (const column of columns) {
      // A definite min-height on a grid item overrides its automatic (content-based)
      // minimum size, letting grid rows shrink below the cards and paint over the row
      // below (DEF-015). The height floor must live inside the column, not on the item.
      expect(column.className).not.toMatch(/(?:^|\s)min-h-\[/);
      expect(column.className).not.toMatch(/(?:^|\s)(?:h|max-h)-\[/);
      const body = column.querySelector<HTMLElement>('[data-kanban-column-body]');
      expect(body).not.toBeNull();
      expect(body?.className).toContain('min-h-[240px]');
      // flex-auto (flex: 1 1 auto) keeps the card content in the column's intrinsic
      // height; flex-1 (flex: 1 1 0%) collapses the basis to 0 and reintroduces DEF-015.
      expect(body?.className).toContain('flex-auto');
      expect(body?.className).not.toMatch(/(?:^|\s)flex-1(?:\s|$)/);
    }

    // All four cards stay in the waiting column and none are clipped or overlapped by CSS.
    const waiting = container.querySelector('[data-kanban-column="waiting"]') as HTMLElement;
    const cards = waiting.querySelectorAll<HTMLElement>('[data-kanban-card]');
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(card.className).not.toMatch(/absolute|fixed|(?<![a-z])-m[tb]-/);
    }
  });
});
