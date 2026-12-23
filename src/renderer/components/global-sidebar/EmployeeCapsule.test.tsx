import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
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
    expect(button).toHaveAttribute('data-capsule-status', status);
    expect(button).toHaveAttribute('title', label);
    expect(button).toHaveClass('min-w-0');
    expect(button).not.toHaveClass('shrink-0');
    expect(button).not.toHaveClass('mr-8');
    expect(button.querySelector('span.truncate')).toHaveTextContent(label);
    const isPriority = status === 'error' || status === 'needs_you';
    expect(button).toHaveClass(isPriority ? 'max-w-[76px]' : 'max-w-[116px]');
    expect(button.querySelector('[data-session-spinner]')).toBeNull();
    expect(button.classList.contains('px-1.5')).toBe(isPriority);
    fireEvent.click(screen.getByRole('button', { name: label }));
    if (matterId) expect(onMatter).toHaveBeenCalledWith(matterId);
  }
  expect(onSession).toHaveBeenCalledTimes(3);
  expect(onMatter).toHaveBeenCalledTimes(3);
});
