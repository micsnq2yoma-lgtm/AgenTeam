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
    ['antigravity', 'dangerously-skip-permissions', 'infinity'],
    ['antigravity', 'default', 'hand'],
    ['builtin', 'plan', 'clipboard-list'],
    ['builtin', 'auto', 'hand'],
    ['builtin', 'smartAuto', 'shield-check'],
    ['builtin', 'fullAgency', 'infinity'],
    ['builtin', 'custom', 'wrench'],
    ['codex', 'suggest', 'clipboard-list'],
    ['codex', 'auto-edit', 'hand'],
    ['codex', 'full-auto', 'shield-check'],
    ['codex', 'no-restrictions', 'infinity'],
    ['claude-code', 'plan', 'clipboard-list'],
    ['claude-code', 'acceptEdits', 'hand'],
    ['claude-code', 'auto', 'shield-check'],
    ['claude-code', 'bypassPermissions', 'infinity'],
    ['claude-code', 'dontAsk', 'ban'],
  ] as const)('maps %s / %s to app-icon-%s', (runtime, value, expectedGlyph) => {
    const { container } = render(
      <PermissionModeIcon value={value} runtime={runtime} className="h-4 w-4" />,
    );
    const svg = container.querySelector(`svg.app-icon-${expectedGlyph}`);
    expect(svg).not.toBeNull();
    expect(Number(svg?.getAttribute('stroke-width'))).toBeCloseTo(expectedGlyph === 'infinity' ? 2 : 1.35);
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

  it('renders 34px warm-paper badges with inverted cinnabar selected state, single-line descriptions, and selection updates', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const visibleItems = ANTIGRAVITY_PERMISSION_MODES.filter(m => !m.hidden);
    const renderMenu = (selectedValue: string) => (
      <PermissionModeMenuContent
        items={visibleItems}
        selectedValue={selectedValue}
        runtime="antigravity"
        header="执行模式"
        onSelect={onSelect}
      />
    );

    const { rerender } = render(renderMenu('auto'));

    const buttons = screen.getAllByRole('button');
    expect(buttons.map(btn => btn.querySelector('.text-sm')?.textContent)).toEqual([
      '规划模式',
      '请求批准',
      '智能批准',
      '完全自主',
    ]);
    expect(buttons.map(btn => btn.querySelector('.text-xs')?.textContent)).toEqual([
      '先出方案，确认后再执行',
      '文件直改，终端命令需确认',
      '常规放行，高危操作前询问',
      '全程免审，自主读写与执行',
    ]);
    for (const button of buttons) {
      expect(button.querySelector('.text-sm')).toHaveClass('font-semibold');
      expect(button.querySelector('.text-xs')).toHaveClass('truncate', 'whitespace-nowrap');
    }

    expect(buttons[0].querySelector('svg.app-icon-clipboard-list')).not.toBeNull();
    expect(buttons[1].querySelector('svg.app-icon-hand')).not.toBeNull();
    expect(buttons[2].querySelector('svg.app-icon-shield-check')).not.toBeNull();
    expect(buttons[3].querySelector('svg.app-icon-infinity')).not.toBeNull();
    for (const button of buttons) {
      expect(button.querySelector('svg[class*="app-icon"]')).toHaveClass('h-[18px]', 'w-[18px]');
    }

    // Selected row uses an inset rounded highlight; badge flips to solid accent with a white icon.
    expect(buttons[2]).toHaveAttribute('aria-current', 'true');
    expect(buttons[2]).toHaveClass('rounded-[10px]', 'bg-[var(--accent)]/10');
    expect(buttons[2].querySelector('[data-permission-mode-icon-tray="selected"]'))
      .toHaveClass(
        'h-[34px]',
        'w-[34px]',
        'rounded-[10px]',
        'bg-[var(--accent)]',
        'text-[var(--on-accent)]',
        'shadow-[var(--theme-shadow-sm)]',
      );
    expect(buttons[2].querySelector('svg.app-icon-check')).not.toBeNull();
    expect(buttons[2].querySelector('.text-sm')).toHaveClass('text-[var(--accent)]');

    // Unselected row uses the shared warm-paper badge with ink-secondary icon and no check.
    expect(buttons[0]).not.toHaveAttribute('aria-current');
    expect(buttons[0].querySelector('[data-permission-mode-icon-tray="default"]'))
      .toHaveClass(
        'h-[34px]',
        'w-[34px]',
        'rounded-[10px]',
        'bg-[color-mix(in_srgb,var(--paper-inset)_45%,var(--paper-elevated))]',
        'text-[var(--ink-secondary)]',
      );
    expect(buttons[0].querySelector('svg.app-icon-check')).toBeNull();

    await user.click(buttons[0]);
    expect(onSelect).toHaveBeenCalledWith('plan');

    rerender(renderMenu('dangerously-skip-permissions'));
    expect(buttons[3]).toHaveAttribute('aria-current', 'true');
    expect(buttons[3].querySelector('[data-permission-mode-icon-tray="selected"]')).not.toBeNull();
    expect(buttons[2]).not.toHaveAttribute('aria-current');
    expect(buttons[2].querySelector('[data-permission-mode-icon-tray="default"]')).not.toBeNull();
    expect(buttons[3].querySelector('svg.app-icon-check')).not.toBeNull();
    expect(buttons[2].querySelector('svg.app-icon-check')).toBeNull();
  });
});
