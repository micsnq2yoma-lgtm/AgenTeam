import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import Popover from './Popover';

describe('Popover positioning readiness', () => {
  it('keeps unpositioned content hidden and notifies focus owner only after placement', async () => {
    const anchor = document.createElement('button');
    document.body.append(anchor);
    const ready = vi.fn(); const anchorRef = { current: anchor };
    const { rerender, unmount } = render(<Popover open anchorRef={anchorRef} onClose={vi.fn()} onPositioned={ready}><input aria-label="popup field" /></Popover>);
    const input = screen.getByLabelText('popup field');
    expect(input.parentElement).toHaveStyle({ opacity: '0', pointerEvents: 'none' });
    expect(ready).not.toHaveBeenCalled();
    await waitFor(() => expect(input).toBeVisible());
    expect(ready).toHaveBeenCalledOnce();
    rerender(<Popover open anchorRef={anchorRef} onClose={vi.fn()} onPositioned={ready}><input aria-label="popup field" /></Popover>);
    expect(ready).toHaveBeenCalledOnce();
    unmount(); anchor.remove();
  });

  it('omits default overflowY:auto when unstyled so child rounded shadows are not clipped, while preserving it for styled popovers and explicit overrides', () => {
    const anchor = document.createElement('button');
    document.body.append(anchor);
    const anchorRef = { current: anchor };

    const { rerender, unmount } = render(
      <Popover open anchorRef={anchorRef} onClose={vi.fn()} unstyled>
        <div data-testid="card">unstyled card</div>
      </Popover>,
    );
    expect(screen.getByTestId('card').parentElement?.style.overflowY).toBe('');

    rerender(
      <Popover open anchorRef={anchorRef} onClose={vi.fn()} unstyled style={{ overflowY: 'auto' }}>
        <div data-testid="card">explicit override</div>
      </Popover>,
    );
    expect(screen.getByTestId('card').parentElement?.style.overflowY).toBe('auto');

    rerender(
      <Popover open anchorRef={anchorRef} onClose={vi.fn()}>
        <div data-testid="card">styled card</div>
      </Popover>,
    );
    expect(screen.getByTestId('card').parentElement?.style.overflowY).toBe('auto');

    unmount();
    anchor.remove();
  });
});
