import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { formatSidebarTime } from './formatSidebarTime';
import { EmployeeCapsule } from './EmployeeCapsule';

it('renders a single actionable employee status or nothing', async () => {
  await i18n.changeLanguage('zh-CN');
  const onSession = vi.fn();
  const onMatter = vi.fn();
  const props = { onSession, onMatter };
  const view = render(<EmployeeCapsule {...props} />);
  expect(screen.queryByRole('button')).toBeNull();
  for (const [status, label, matterId] of [
    ['needs_you', '等你', 'm'], ['error', '出错', null], ['working', '工作中', null],
    ['waiting_agents', '等 2 个子任务', 'm'], ['waiting_external', '等外部', 'm'],
    ['needs_you', '等你', null],
  ] as const) {
    view.rerender(<EmployeeCapsule {...props} capsule={{ status, matterId, count: 2 }} />);
    const button = screen.getByRole('button', { name: label });
    const inner = button.querySelector('span');
    expect(button).toHaveAttribute('data-capsule-status', status);
    expect(button).toHaveAttribute('title', label);
    expect(inner).not.toHaveClass('truncate');
    expect(button).not.toHaveClass('shrink-0');
    expect(button).not.toHaveClass('mr-8');
    expect(inner).toHaveTextContent(status === 'waiting_agents' ? '等 2 个' : label);
    expect(button.querySelector('[data-session-spinner]')).toBeNull();
    expect(inner?.classList.contains('sidebar-status-pill')).toBe(status === 'needs_you' || status === 'error');
    fireEvent.click(screen.getByRole('button', { name: label }));
    if (matterId) expect(onMatter).toHaveBeenCalledWith(matterId);
  }
  expect(onSession).toHaveBeenCalledTimes(3);
  expect(onMatter).toHaveBeenCalledTimes(3);

  await i18n.changeLanguage('en-US');
  view.rerender(<EmployeeCapsule {...props} capsule={{ status: 'working', matterId: null, count: 0 }} />);
  expect(screen.getByRole('button', { name: 'Working' })).not.toHaveClass('overflow-hidden');
  view.rerender(<EmployeeCapsule {...props} capsule={{ status: 'waiting_agents', matterId: null, count: 12 }} />);
  expect(screen.getByTitle('Waiting on 12 subtasks')).toHaveTextContent('Waiting 12');
  await i18n.changeLanguage('zh-CN');
});

it('formats compact sidebar times by local calendar day', () => {
  const now = new Date(2026, 11, 26, 10);
  for (const [day, zh, en] of [[26, '07:46', '7:46 AM'], [25, '昨天', 'Yesterday'], [20, '6天前', '6d ago'], [18, '12/18', 'Dec 18']] as const) {
    const iso = new Date(2026, 11, day, 7, 46).toISOString();
    expect(formatSidebarTime(iso, now, 'zh-CN')).toBe(zh);
    expect(formatSidebarTime(iso, now, 'en-US')).toBe(en);
  }
});

it('compacts two-digit subtask counts without losing the accessible label', () => {
  render(<EmployeeCapsule onSession={vi.fn()} onMatter={vi.fn()} capsule={{ status: 'waiting_agents', matterId: null, count: 12 }} />);
  const button = screen.getByRole('button', { name: '等 12 个子任务' });
  expect(button).toHaveAttribute('title', '等 12 个子任务');
  expect(button).toHaveTextContent('等12个');
});

it('preserves double-digit hours and handles short dates and invalid input', () => {
  const now = new Date(2026, 2, 20, 18);
  for (const [hour, label] of [[0, '12:05 AM'], [10, '10:05 AM'], [11, '11:05 AM'], [12, '12:05 PM']] as const) {
    expect(formatSidebarTime(new Date(2026, 2, 20, hour, 5).toISOString(), now, 'en-US')).toBe(label);
  }
  expect(formatSidebarTime(new Date(2026, 2, 5).toISOString(), now, 'zh-CN')).toBe('3/5');
  expect(formatSidebarTime('', now, 'zh-CN')).toBe('');
  expect(formatSidebarTime('invalid', now, 'en-US')).toBe('');
});
