// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import {
  ANTIGRAVITY_PERMISSION_MODES,
  BUILTIN_PERMISSION_MODES,
  CC_PERMISSION_MODES,
  CODEX_PERMISSION_MODES,
} from '../../shared/types/runtime';
import { PERMISSION_MODES } from '../../shared/config-types';
import { PermissionModeIcon, PermissionModeMenuContent } from './PermissionModeMenu';

describe('PermissionModeIcon', () => {
  it('distinguishes builtin auto (ask -> HandIcon) from antigravity auto (auto -> ShieldCheckIcon)', () => {
    const { container: builtinContainer } = render(
      <PermissionModeIcon value="auto" runtime="builtin" className="h-3.5 w-3.5" />,
    );
    expect(builtinContainer.querySelector('svg.app-icon-hand')).not.toBeNull();
    expect(builtinContainer.querySelector('svg.app-icon-shield-check')).toBeNull();

    const { container: agyContainer } = render(
      <PermissionModeIcon value="auto" runtime="antigravity" className="h-3.5 w-3.5" />,
    );
    expect(agyContainer.querySelector('svg.app-icon-shield-check')).not.toBeNull();
    expect(agyContainer.querySelector('svg.app-icon-hand')).toBeNull();
  });

  it.each([
    ['antigravity', 'plan', 'clipboard-list'],
    ['antigravity', 'accept-edits', 'hand'],
    ['antigravity', 'auto', 'shield-check'],
    ['antigravity', 'dangerously-skip-permissions', 'zap'],
    ['antigravity', 'default', 'hand'],
    ['builtin', 'plan', 'clipboard-list'],
    ['builtin', 'auto', 'hand'],
    ['builtin', 'smartAuto', 'shield-check'],
    ['builtin', 'fullAgency', 'zap'],
    ['builtin', 'custom', 'wrench'],
    ['codex', 'suggest', 'clipboard-list'],
    ['codex', 'auto-edit', 'hand'],
    ['codex', 'full-auto', 'shield-check'],
    ['codex', 'no-restrictions', 'zap'],
    ['claude-code', 'plan', 'clipboard-list'],
    ['claude-code', 'acceptEdits', 'hand'],
    ['claude-code', 'auto', 'shield-check'],
    ['claude-code', 'bypassPermissions', 'zap'],
    ['claude-code', 'dontAsk', 'ban'],
  ] as const)('maps %s / %s to app-icon-%s', (runtime, value, expectedGlyph) => {
    const { container } = render(
      <PermissionModeIcon value={value} runtime={runtime} className="h-4 w-4" />,
    );
    const svg = container.querySelector(`svg.app-icon-${expectedGlyph}`);
    expect(svg).not.toBeNull();
    expect(Number(svg?.getAttribute('stroke-width'))).toBeCloseTo(1.35);
  });
});

describe('PermissionModeMenuContent (Option 3 monochrome linear style & monotonic order)', () => {
  it('orders Antigravity, Builtin, Codex, and Claude Code visible modes identically in 4 monotonic tiers', () => {
    expect(ANTIGRAVITY_PERMISSION_MODES.filter(m => !m.hidden).map(m => m.value)).toEqual([
      'plan',
      'accept-edits',
      'auto',
      'dangerously-skip-permissions',
    ]);
    expect(BUILTIN_PERMISSION_MODES.filter(m => !m.hidden).map(m => m.value)).toEqual([
      'plan',
      'auto',
      'smartAuto',
      'fullAgency',
    ]);
    expect(PERMISSION_MODES.map(m => m.value)).toEqual([
      'plan',
      'auto',
      'smartAuto',
      'fullAgency',
    ]);
    expect(CODEX_PERMISSION_MODES.filter(m => !m.hidden).map(m => m.value)).toEqual([
      'suggest',
      'auto-edit',
      'full-auto',
      'no-restrictions',
    ]);
    expect(CC_PERMISSION_MODES.filter(m => !m.hidden).map(m => m.value)).toEqual([
      'plan',
      'acceptEdits',
      'auto',
      'bypassPermissions',
    ]);
  });

  it('renders monochrome icon trays, highlights the selected row with accent + check, and invokes onSelect', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const visibleItems = ANTIGRAVITY_PERMISSION_MODES.filter(m => !m.hidden);

    render(
      <PermissionModeMenuContent
        items={visibleItems}
        selectedValue="auto"
        runtime="antigravity"
        header="执行模式"
        onSelect={onSelect}
      />,
    );

    const buttons = screen.getAllByRole('button');
    expect(buttons.map(btn => btn.querySelector('.text-sm')?.textContent)).toEqual([
      '规划模式',
      '请求批准',
      '智能批准',
      '完全自主',
    ]);

    expect(buttons[0].querySelector('svg.app-icon-clipboard-list')).not.toBeNull();
    expect(buttons[1].querySelector('svg.app-icon-hand')).not.toBeNull();
    expect(buttons[2].querySelector('svg.app-icon-shield-check')).not.toBeNull();
    expect(buttons[3].querySelector('svg.app-icon-zap')).not.toBeNull();

    // Selected row uses subtle accent highlight, elevated tray, and trailing CheckIcon
    expect(buttons[2]).toHaveAttribute('aria-current', 'true');
    expect(buttons[2]).toHaveClass('bg-[var(--accent)]/10');
    expect(buttons[2].querySelector('[data-permission-mode-icon-tray="selected"]'))
      .toHaveClass('h-[26px]', 'w-[26px]', 'rounded-md', 'bg-[var(--paper-elevated)]', 'text-[var(--accent)]');
    expect(buttons[2].querySelector('svg.app-icon-check')).not.toBeNull();

    // Unselected row uses neutral monochrome tray without trailing CheckIcon
    expect(buttons[0]).not.toHaveAttribute('aria-current');
    expect(buttons[0].querySelector('[data-permission-mode-icon-tray="default"]'))
      .toHaveClass('h-[26px]', 'w-[26px]', 'rounded-md', 'bg-[var(--paper)]', 'text-[var(--ink-muted)]');
    expect(buttons[0].querySelector('svg.app-icon-check')).toBeNull();

    await user.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith('plan');
  });
});
