import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ScrollToBottomButton from './ScrollToBottomButton';

describe('ScrollToBottomButton', () => {
  it('stays hidden from the accessible tree and non-clickable when visible=false', () => {
    const onClick = vi.fn();
    const { container } = render(
      <ScrollToBottomButton visible={false} bottomOffsetPx={188} onClick={onClick} />,
    );

    expect(screen.queryByRole('button')).toBeNull();
    const rawButton = container.querySelector<HTMLButtonElement>('[data-scroll-to-bottom-button]');
    expect(rawButton).not.toBeNull();
    expect(rawButton).toBeDisabled();
    expect(rawButton).toHaveAttribute('tabindex', '-1');
    expect(rawButton).toHaveAttribute('aria-hidden', 'true');
    fireEvent.click(rawButton!);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('becomes focusable and invokes onClick when visible=true', () => {
    const onClick = vi.fn();
    render(
      <ScrollToBottomButton visible bottomOffsetPx={188} onClick={onClick} />,
    );

    const button = screen.getByRole('button', { name: /回到底部|Scroll to bottom/i });
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('tabindex', '0');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('shows a static streaming indicator dot without infinite animation when isStreaming=true', () => {
    const { container } = render(
      <ScrollToBottomButton visible isStreaming bottomOffsetPx={188} onClick={vi.fn()} />,
    );

    const dot = container.querySelector('[data-scroll-to-bottom-streaming-dot]');
    expect(dot).not.toBeNull();
    expect(dot?.className).not.toContain('animate-ping');
    expect(dot?.className).not.toContain('animate-pulse');
  });
});
