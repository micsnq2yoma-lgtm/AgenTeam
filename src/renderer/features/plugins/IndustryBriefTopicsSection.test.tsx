import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import type { Task } from '../../../shared/types/task';
import {
  IndustryBriefTopicsSection,
  briefScheduleLabel,
  briefTopicName,
} from './IndustryBriefTopicsSection';

const mocks = vi.hoisted(() => ({
  taskList: vi.fn(),
  taskRun: vi.fn(),
  taskRerun: vi.fn(),
  taskUpdateStatus: vi.fn(),
  taskDelete: vi.fn(),
  toastError: vi.fn(),
  copyPlainText: vi.fn(),
}));

vi.mock('@/api/taskCenter', () => ({
  taskList: (...args: unknown[]) => mocks.taskList(...args),
  taskRun: (...args: unknown[]) => mocks.taskRun(...args),
  taskRerun: (...args: unknown[]) => mocks.taskRerun(...args),
  taskUpdateStatus: (...args: unknown[]) => mocks.taskUpdateStatus(...args),
  taskDelete: (...args: unknown[]) => mocks.taskDelete(...args),
}));

vi.mock('@/utils/clipboard', () => ({
  copyPlainText: (...args: unknown[]) => mocks.copyPlainText(...args),
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: mocks.toastError, warning: vi.fn(), info: vi.fn() }),
}));

function task(overrides: Partial<Task>): Task {
  return {
    id: 't1',
    name: '行业简报 · 具身智能',
    executor: 'agent',
    workspaceId: 'w',
    executionMode: 'recurring',
    cronExpression: '30 8 * * *',
    sessionIds: [],
    status: 'running',
    tags: ['industry-brief'],
    createdAt: 1,
    updatedAt: 1,
    statusHistory: [],
    dispatchOrigin: 'direct',
    ...overrides,
  } as Task;
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.taskRun.mockResolvedValue({});
  mocks.taskRerun.mockResolvedValue({});
  mocks.taskUpdateStatus.mockResolvedValue({});
  mocks.taskDelete.mockResolvedValue(undefined);
});

describe('IndustryBriefTopicsSection helpers', () => {
  const t = (key: string, o?: Record<string, unknown>) => `${key}:${JSON.stringify(o ?? {})}`;

  it('strips the Skill name prefix', () => {
    expect(briefTopicName({ name: '行业简报 · 具身智能' })).toBe('具身智能');
    expect(briefTopicName({ name: '自定义' })).toBe('自定义');
  });

  it('labels daily crons by time of day and falls back to the raw schedule', () => {
    expect(briefScheduleLabel({ cronExpression: '5 7 * * *' }, t)).toContain('"time":"07:05"');
    expect(briefScheduleLabel({ cronExpression: '0 9 * * 1-5' }, t)).toBe('0 9 * * 1-5');
    expect(briefScheduleLabel({ intervalMinutes: 60 }, t)).toContain('"minutes":60');
  });
});

describe('IndustryBriefTopicsSection', () => {
  it('lists tagged topic Tasks and hides finished ones', async () => {
    mocks.taskList.mockResolvedValue([
      task({ id: 'a', name: '行业简报 · 具身智能', createdAt: 1 }),
      task({ id: 'b', name: '行业简报 · 新能源', status: 'stopped', createdAt: 2 }),
      task({ id: 'c', name: '行业简报 · 已归档', status: 'archived', createdAt: 3 }),
    ]);
    render(<IndustryBriefTopicsSection />);

    expect(await screen.findByText('具身智能')).toBeInTheDocument();
    expect(screen.getByText('新能源')).toBeInTheDocument();
    expect(screen.queryByText('已归档')).not.toBeInTheDocument();
    expect(mocks.taskList).toHaveBeenCalledWith({ tag: 'industry-brief' });
    expect(mocks.taskList).toHaveBeenCalledTimes(1);
  });

  it('stops a running topic, reruns stopped/blocked topics, and runs todo topics through Task authority', async () => {
    mocks.taskList.mockResolvedValue([
      task({ id: 'a', name: '行业简报 · 具身智能', status: 'running', createdAt: 1 }),
      task({ id: 'b', name: '行业简报 · 新能源', status: 'stopped', createdAt: 2 }),
      task({ id: 'c', name: '行业简报 · 半导体', status: 'blocked', createdAt: 3 }),
      task({ id: 'd', name: '行业简报 · 商业航天', status: 'todo', createdAt: 4 }),
    ]);
    render(<IndustryBriefTopicsSection />);
    const switches = await screen.findAllByRole('switch');
    expect(switches.map((s) => s.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false', 'false']);

    fireEvent.click(switches[0]);
    await waitFor(() => expect(mocks.taskUpdateStatus).toHaveBeenCalledWith({ id: 'a', status: 'stopped' }));

    fireEvent.click(screen.getAllByRole('switch')[1]);
    await waitFor(() => expect(mocks.taskRerun).toHaveBeenCalledWith('b'));
    expect(mocks.taskRun).not.toHaveBeenCalledWith('b');

    fireEvent.click(screen.getAllByRole('switch')[2]);
    await waitFor(() => expect(mocks.taskRerun).toHaveBeenCalledWith('c'));

    fireEvent.click(screen.getAllByRole('switch')[3]);
    await waitFor(() => expect(mocks.taskRun).toHaveBeenCalledWith('d'));
  });

  it('surfaces a friendly localized error without raw CLI hints when toggling fails', async () => {
    mocks.taskList.mockResolvedValue([
      task({ id: 'b', name: '行业简报 · 新能源', status: 'stopped' }),
    ]);
    mocks.taskRerun.mockRejectedValueOnce(
      new Error(
        "task is in state 'stopped'; inspect it before choosing 'agenteam task start 30ad2253-8218-4781-b0cb-4a7a234bf5d8' or 'agenteam task rerun 30ad2253-8218-4781-b0cb-4a7a234bf5d8'",
      ),
    );
    render(<IndustryBriefTopicsSection />);
    const toggleSwitch = await screen.findByRole('switch');
    fireEvent.click(toggleSwitch);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    const shown = String(mocks.toastError.mock.calls[0][0]);
    expect(shown).not.toContain('agenteam task');
    expect(shown).not.toContain('30ad2253-8218-4781-b0cb-4a7a234bf5d8');
  });

  it('deletes only after confirmation', async () => {
    mocks.taskList.mockResolvedValue([task({ id: 'a' })]);
    render(<IndustryBriefTopicsSection />);
    const row = (await screen.findByText('具身智能')).closest('li') as HTMLElement;
    fireEvent.click(within(row).getByRole('button', { name: /具身智能/ }));
    expect(mocks.taskDelete).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: '删除' }));
    await waitFor(() => expect(mocks.taskDelete).toHaveBeenCalledWith('a'));
  });

  it('offers a copyable creation prompt even with no topics', async () => {
    mocks.taskList.mockResolvedValue([]);
    mocks.copyPlainText.mockResolvedValue(undefined);
    render(<IndustryBriefTopicsSection />);
    await waitFor(() => expect(mocks.taskList).toHaveBeenCalled());
    const prompt = screen.getByText(/帮我创建行业简报/);
    fireEvent.click(screen.getByRole('button', { name: '复制提示词' }));
    await waitFor(() => expect(mocks.copyPlainText).toHaveBeenCalledWith(prompt.textContent));
    await waitFor(() => expect(screen.getByRole('button', { name: '复制提示词' })).toHaveAttribute('title', '已复制'));
  });

  it('reports a list failure without crashing', async () => {
    mocks.taskList.mockRejectedValue(new Error('offline'));
    render(<IndustryBriefTopicsSection />);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('offline')));
  });
});
