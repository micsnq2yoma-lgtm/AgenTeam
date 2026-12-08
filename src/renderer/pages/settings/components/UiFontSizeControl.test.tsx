import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { UiFontSizeControl } from './UiFontSizeControl';

describe('UiFontSizeControl', () => {
  it('renders all 4 font size tiers with aria-pressed and emits the chosen tier', () => {
    const onChange = vi.fn();
    render(<UiFontSizeControl value="large" onChange={onChange} />);

    expect(screen.getByText('界面字号')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual([
      '小',
      '标准',
      '大',
      '特大',
    ]);
    expect(screen.getByRole('button', { name: '大' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '小' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '标准' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '特大' })).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(screen.getByRole('button', { name: '特大' }));
    expect(onChange).toHaveBeenCalledWith('xl');

    fireEvent.click(screen.getByRole('button', { name: '小' }));
    expect(onChange).toHaveBeenCalledWith('sm');
  });
});
