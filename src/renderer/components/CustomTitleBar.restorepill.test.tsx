// Behavior test for the "恢复标签页" pill (Issue #309). The pill is opt-in
// tab restore surfaced in the title bar only after a non-clean exit. We
// mock the Tauri-heavy deps (effects bail when isTauri() is false) and assert
// the pill's visibility gate + click wiring.
import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    isTauri: vi.fn(() => false),
}));

vi.mock('@/api/tauriClient', () => ({ isTauri: () => mocks.isTauri() }));
vi.mock('@tauri-apps/api/window', () => ({
    getCurrentWindow: () => ({
        close: vi.fn(),
        isFullscreen: vi.fn().mockResolvedValue(false),
        isMaximized: vi.fn().mockResolvedValue(false),
        maximize: vi.fn(),
        minimize: vi.fn(),
        unmaximize: vi.fn(),
    }),
}));

import { i18n } from '@/i18n';
import CustomTitleBar from './CustomTitleBar';

function renderBar(over: Partial<React.ComponentProps<typeof CustomTitleBar>> = {}) {
    const onRestoreSession = vi.fn();
    const onDismissRestore = vi.fn();
    const result = render(
        <CustomTitleBar
            onRestoreSession={onRestoreSession}
            onDismissRestore={onDismissRestore}
            {...over}
        >
            <div data-testid="tabbar" />
        </CustomTitleBar>,
    );
    return { ...result, onRestoreSession, onDismissRestore };
}

describe('CustomTitleBar — 恢复标签页 pill (Issue #309)', () => {
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');

    const setNavigatorPlatform = (platform: string) => {
        Object.defineProperty(navigator, 'platform', {
            configurable: true,
            value: platform,
        });
    };

    beforeEach(async () => {
        mocks.isTauri.mockReturnValue(false);
        await i18n.changeLanguage('zh-CN');
    });

    afterEach(() => {
        if (originalPlatformDescriptor) {
            Object.defineProperty(navigator, 'platform', originalPlatformDescriptor);
        }
    });

    it('is hidden when restoreCount is 0 (clean quit → no nag)', () => {
        renderBar({ restoreCount: 0 });
        expect(screen.queryByText('恢复上次标签页')).toBeNull();
    });

    it('uses seamless paper-elevated surface without a bottom divider or gray bar', () => {
        const { container } = renderBar();
        const titlebar = container.querySelector('.custom-titlebar');

        expect(titlebar).toHaveClass('bg-[var(--paper-elevated)]', 'pl-2');
        expect(titlebar).toHaveAttribute('data-titlebar-variant', 'seamless-24');
        expect(titlebar).toHaveAttribute('data-tauri-drag-region');
        expect(titlebar).not.toHaveClass('bg-[var(--global-sidebar-bg)]', 'bg-[var(--paper)]', 'border-b', 'border-[var(--line)]');
        expect(titlebar).not.toHaveClass('bg-gradient-to-b', 'from-[var(--paper)]', 'to-[var(--paper-inset)]/30');
    });

    it('renders 24px breathing drag band and low-contrast 34x24 window controls on Windows', () => {
        setNavigatorPlatform('Win32');
        const { container } = renderBar({ restoreCount: 1 });
        const titlebar = container.querySelector('.custom-titlebar')!;
        const controls = container.querySelector('[data-window-controls="windows"]')!;
        const minBtn = controls.querySelector('[data-window-control="minimize"]')!;
        const maxBtn = controls.querySelector('[data-window-control="maximize"]')!;
        const closeBtn = controls.querySelector('[data-window-control="close"]')!;

        expect(titlebar).toHaveClass('h-6', 'bg-[var(--paper-elevated)]');
        expect(titlebar).not.toHaveClass('h-11');
        expect(controls).toBeInTheDocument();
        expect(minBtn).toHaveClass('global-titlebar-win-btn', 'w-[34px]', 'h-full');
        expect(maxBtn).toHaveClass('global-titlebar-win-btn', 'w-[34px]', 'h-full');
        expect(closeBtn).toHaveClass('global-titlebar-win-btn', 'global-titlebar-win-btn-close', 'w-[34px]', 'h-full');
        // Restore pill shrinks to h-5 inside the 24px bar so it never clips
        const restorePill = screen.getByText('恢复上次标签页').closest('div')!;
        expect(restorePill).toHaveClass('h-5');
    });

    it('preserves 44px macOS traffic-light reservation without Windows window controls', () => {
        setNavigatorPlatform('MacIntel');
        const { container } = renderBar();
        const titlebar = container.querySelector('.custom-titlebar')!;

        expect(titlebar).toHaveClass('h-11', 'bg-[var(--paper-elevated)]');
        expect(titlebar).not.toHaveClass('h-6');
        expect(container.querySelector('[data-window-controls="windows"]')).toBeNull();
    });

    it('shows the pill and the count badge when there are restorable tabs', () => {
        renderBar({ restoreCount: 3 });
        expect(screen.getByText('恢复上次标签页')).toBeTruthy();
        expect(screen.getByText('3')).toBeTruthy();
    });

    it('omits the count badge for a single tab', () => {
        renderBar({ restoreCount: 1 });
        expect(screen.getByText('恢复上次标签页')).toBeTruthy();
        expect(screen.queryByText('1')).toBeNull();
    });

    it('restores on body click, dismisses on ✕ click', () => {
        const { onRestoreSession, onDismissRestore } = renderBar({ restoreCount: 2 });

        fireEvent.click(screen.getByText('恢复上次标签页'));
        expect(onRestoreSession).toHaveBeenCalledTimes(1);
        expect(onDismissRestore).not.toHaveBeenCalled();

        fireEvent.click(screen.getByTitle('忽略'));
        expect(onDismissRestore).toHaveBeenCalledTimes(1);
        expect(onRestoreSession).toHaveBeenCalledTimes(1);
    });

    it('keeps explicit draggable regions around and between titlebar actions', () => {
        const { container } = renderBar({ restoreCount: 0 });
        const tauriDragRegions = Array.from(container.querySelectorAll('[data-tauri-drag-region]'));
        const tabbarHost = screen.getByTestId('tabbar').parentElement;

        expect(tauriDragRegions.length).toBeGreaterThanOrEqual(2);
        expect(tauriDragRegions.some((node) => (node as HTMLElement).style.width === '30px')).toBe(true);
        expect(tauriDragRegions.some((node) => (node as HTMLElement).className.includes('w-1'))).toBe(true);
        expect(container.querySelector('[data-agenteam-titlebar-drag-region]')).toBeNull();
        expect(tabbarHost?.className).toContain('flex-1');
    });

    it('does not duplicate global product navigation in the titlebar', async () => {
        mocks.isTauri.mockReturnValue(true);
        await i18n.changeLanguage('en-US');

        renderBar();

        expect(screen.queryByRole('button', { name: 'AI Helper' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Team' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Tasks' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
    });
});
