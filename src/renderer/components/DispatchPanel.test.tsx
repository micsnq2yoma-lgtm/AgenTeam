import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { isSessionVisible } from '@/utils/sessionVisibility';
import { i18n } from '@/i18n';
import { DispatchPanel } from './DispatchPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));

beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const status = {
  enabled: true, paused: false, active: 1, queueLength: 2, metered: null,
  pools: [{ name: 'Codex', state: 'limited' }],
  assistants: [{ id: 'temp', title: '检查文档', pending: true, running: true, pinned: false }],
};
function mount(data = status, settings = false) {
  vi.mocked(invoke).mockResolvedValue(data);
  return render(<DispatchPanel teamId="team" settings={settings} />);
}

it('keeps one compact row, separating pause from stop and temporary records from staff', async () => {
  mount();
  const row = await screen.findByRole('button', { name: /自动调度/ });
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(row).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(row);
  expect(document.body.textContent).not.toMatch(/熔断|探针|信号量|HalfOpen/);
  expect(screen.getByText(/待处理/)).toBeVisible();
  expect(isSessionVisible({ id: 'temp', sessionKind: 'ephemeral', hidden: true, ephemeral: true },
    { showAutomationSessions: true, archivedEmployeeSessionIds: new Set() })).toBe(false);
  fireEvent.click(screen.getByText(/暂停新派单/));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_pause', { paused: true });
  await waitFor(() => expect(screen.getByText(/停止正在做的事/)).toBeEnabled());
  expect(invoke).not.toHaveBeenCalledWith('cmd_dispatch_stop', expect.anything());
});

it('leaves metered access off until opted in and exposes only enforceable limits', async () => {
  mount(status, true);
  const paid = await screen.findByRole('checkbox', { name: /按量付费/ });
  expect(paid).not.toBeChecked();
  fireEvent.click(paid);
  expect(screen.getByLabelText('单任务最大回合数')).toHaveValue(1);
  expect(screen.getByLabelText('每日最大派单数')).toBeVisible();
  expect(screen.getByLabelText('并发上限')).toBeVisible();
  expect(document.body.textContent).not.toMatch(/金额|元|¥/);
});

it('permits explicit device pause and resume without guessing a team policy on older hosts', async () => {
  vi.mocked(invoke).mockRejectedValueOnce(new Error('not supported')).mockResolvedValue(undefined);
  render(<DispatchPanel teamId="team" settings />);
  fireEvent.click(await screen.findByText(/暂停新派单/));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_pause', { paused: true });
  await waitFor(() => expect(screen.getByText(/恢复新派单/)).toBeEnabled());
  fireEvent.click(screen.getByText(/恢复新派单/));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_pause', { paused: false });
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('requires confirmation to stop and scopes pin and stop to the team and assistant', async () => {
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /自动调度/ }));
  fireEvent.click(screen.getByText('置顶保留'));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_pin', { teamId: 'team', id: 'temp', pinned: true });
  await waitFor(() => expect(screen.getByText('停止正在做的事')).toBeEnabled());
  fireEvent.click(screen.getByText('停止正在做的事'));
  expect(invoke).not.toHaveBeenCalledWith('cmd_dispatch_stop', expect.anything());
  fireEvent.click(screen.getByText('确认停止'));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_stop', { teamId: 'team', id: 'temp' });
  await waitFor(() => expect(screen.queryByText('确认停止')).toBeNull());
});

it('requires an explicit save for an existing team and never replaces device policy', async () => {
  mount({ ...status, enabled: false }, true);
  const toggle = await screen.findByRole('checkbox', { name: '自动调度' });
  expect(toggle).not.toBeChecked();
  fireEvent.click(toggle);
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('保存调度设置'));
  expect(invoke).toHaveBeenCalledWith('cmd_dispatch_team_policy', { teamId: 'team', enabled: true, metered: null });
  await waitFor(() => expect(screen.getByText('保存调度设置')).toBeEnabled());
});
