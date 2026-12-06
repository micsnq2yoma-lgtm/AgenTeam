// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import SessionTagBadge from './SessionTagBadge';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('SessionTagBadge', () => {
  it('shows an IM platform as its logo tile, named for assistive tech and hover', () => {
    render(<SessionTagBadge tag={{ type: 'im', platform: '飞书', icon: '/feishu.jpeg' }} />);
    const tile = screen.getByRole('img', { name: '飞书' });
    expect(tile).toHaveAttribute('title', '飞书');
    expect(tile).toHaveClass('h-5', 'w-5', 'rounded-md');
    expect(tile.querySelector('img')).toHaveAttribute('src', '/feishu.jpeg');
    expect(tile.textContent).toBe('');
  });

  it.each([
    [{ type: 'im', platform: 'Matrix' }, 'Matrix', 'message-circle'],
    [{ type: 'cron' }, 'sessionTags.cron', 'clock'],
    [{ type: 'background' }, 'sessionTags.background', 'layers'],
    [{ type: 'floatingBall' }, 'sessionTags.floatingBall', 'paw'],
  ] as const)('uses a product glyph for %o', (tag, name, glyph) => {
    render(<SessionTagBadge tag={tag} />);
    const tile = screen.getByRole('img', { name });
    expect(tile.querySelector('img')).toBeNull();
    expect(tile.querySelector(`svg.app-icon-${glyph}`)).not.toBeNull();
  });
});
