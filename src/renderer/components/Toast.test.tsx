import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';

import { ToastProvider, useToast, type ToastType } from './Toast';

function Trigger({ type }: { type: ToastType }) {
  const toast = useToast();
  return <button type="button" onClick={() => toast[type]('Notice')}>Show</button>;
}

it.each(['success', 'info', 'warning', 'error'] as const)('uses a neutral dismissible card for %s', type => {
  render(<ToastProvider><Trigger type={type} /></ToastProvider>);
  fireEvent.click(screen.getByText('Show'));
  const card = screen.getByRole('status');
  expect(card).toHaveClass('rounded-xl', 'bg-[var(--toast-bg)]', 'border-[var(--toast-line)]', 'text-[var(--toast-ink)]');
  expect(card).not.toHaveClass('backdrop-blur-sm');
  expect(card.querySelector('svg')).toHaveClass('size-4.5', 'text-[var(--toast-' + type + ')]');
  expect(within(card).getByText('Notice').className).not.toContain('var(');
  const close = within(card).getByRole('button');
  expect(close).toHaveClass('size-6', 'text-[var(--toast-close)]', 'hover:text-[var(--toast-ink)]');
  fireEvent.click(close);
  expect(card).not.toBeInTheDocument();
});
