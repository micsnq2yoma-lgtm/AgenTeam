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
    const inner = button.querySelector('span.truncate');
    expect(button).toHaveAttribute('data-capsule-status', status);
    expect(button).toHaveAttribute('title', label);
    expect(button).toHaveClass('min-w-[3.25em]', 'justify-end');
    expect(button).not.toHaveClass('shrink-0');
    expect(button).not.toHaveClass('mr-8');
    expect(inner).toHaveTextContent(label);
    const isPriority = status === 'error' || status === 'needs_you';
    expect(button).toHaveClass(isPriority ? 'max-w-[76px]' : 'max-w-[116px]');
    const spinner = button.querySelector('[data-session-spinner]');
    if (status === 'working') {
      expect(spinner).toBeInTheDocument();
      const progress = spinner?.querySelector('svg.app-icon-background-progress');
      expect(progress).toHaveClass('animate-spin', 'motion-reduce:animate-none');
      expect(progress).toHaveAttribute('width', '14');
      expect(spinner).toHaveClass('h-5', 'w-5', 'shrink-0', 'items-center', 'justify-center', 'bg-[var(--paper-elevated)]');
      expect(spinner).toHaveAttribute('aria-hidden', 'true');
    } else {
      expect(spinner).toBeNull();
    }
    // Priority capsules keep pill padding/background snug on the inner span so min-w never stretches the colored pill.
    expect(button).not.toHaveClass('px-1.5');
    expect(inner?.classList.contains('px-1.5')).toBe(isPriority);
    expect(inner?.classList.contains('rounded-full')).toBe(isPriority);
    fireEvent.click(screen.getByRole('button', { name: label }));
    if (matterId) expect(onMatter).toHaveBeenCalledWith(matterId);
  }
  expect(onSession).toHaveBeenCalledTimes(3);
  expect(onMatter).toHaveBeenCalledTimes(3);

  await i18n.changeLanguage('en-US');
  view.rerender(<EmployeeCapsule {...props} capsule={{ status: 'working', matterId: null, count: 0 }} />);
  expect(screen.getByRole('button', { name: 'Working' })).toHaveClass('min-w-[4.75em]', 'justify-end');
  expect(screen.getByRole('button', { name: 'Working' }).querySelector('[data-session-spinner]')).toBeInTheDocument();
  view.rerender(<EmployeeCapsule {...props} capsule={{ status: 'working', matterId: null, count: 0 }} hasRunningBackgroundTag />);
  expect(screen.getByRole('button', { name: 'Working' }).querySelector('[data-session-spinner]')).toBeNull();
  await i18n.changeLanguage('zh-CN');
});
