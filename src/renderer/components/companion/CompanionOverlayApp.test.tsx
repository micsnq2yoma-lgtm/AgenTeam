import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isTauri: false,
  listener: null as ((event: { payload: unknown }) => void) | null,
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: () => mocks.isTauri,
}));

vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: vi.fn((_event: string, cb: (event: { payload: unknown }) => void) => {
    mocks.listener = cb;
    return Promise.resolve({ isRegistered: () => true });
  }),
}));

import { CompanionOverlayApp } from './CompanionOverlayApp';
import {
  DEFAULT_COMPANION_SNAPSHOT,
  EVENT_COMPANION_STATE,
  isCompanionOverlayRoute,
  parseInitialCompanionSnapshot,
  type CompanionVisualSnapshot,
} from './types';
import { listenWithCleanup } from '@/utils/tauriListen';

afterEach(() => {
  mocks.isTauri = false;
  mocks.listener = null;
  window.history.replaceState({}, '', '/');
  vi.clearAllMocks();
});

describe('CompanionOverlayApp (ISS-038 V1 permanently click-through overlay)', () => {
  it('stays hidden by default until explicitly enabled by host state', () => {
    const { container } = render(<CompanionOverlayApp />);
    expect(DEFAULT_COMPANION_SNAPSHOT.mode).toBe('hidden');
    expect(container.querySelector('[data-companion-overlay]')).toBeNull();
  });

  it('recognizes the dedicated companionOverlay query route', () => {
    expect(isCompanionOverlayRoute('?companionOverlay=1')).toBe(true);
    expect(isCompanionOverlayRoute('?companionOverlay=0')).toBe(false);
    expect(isCompanionOverlayRoute('')).toBe(false);
  });

  it('enforces permanent click-through with zero interactive buttons or hover stop controls', () => {
    const snapshot: CompanionVisualSnapshot = {
      mode: 'working',
      generation: 1,
      layoutVersion: 1,
      updatedAtMs: 1_700_000_000_000,
    };
    const { container } = render(<CompanionOverlayApp initialSnapshot={snapshot} />);

    const root = container.querySelector('[data-companion-overlay]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root).toHaveClass('pointer-events-none', 'select-none');
    expect(root).toHaveAttribute('data-click-through', 'true');
    expect(root).toHaveAttribute('data-companion-mode', 'working');

    // Single stop authority lives in Host Tray / Main UI / Global Hotkey, never in the overlay.
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByText('接管')).toBeNull();
    expect(screen.getByText('工作中')).toBeInTheDocument();

    // Respects prefers-reduced-motion on animated working indicator & arms.
    expect(container.innerHTML).toContain('motion-reduce:animate-none');
    expect(container.innerHTML).toContain('motion-reduce:transition-none');
  });

  it('renders unified paused posture (5A) without eye-cover or sensitive field leakage', () => {
    const snapshot: CompanionVisualSnapshot = {
      mode: 'paused',
      generation: 2,
      layoutVersion: 4,
      updatedAtMs: 1_700_000_001_000,
    };
    const { container } = render(<CompanionOverlayApp initialSnapshot={snapshot} darkOverride />);

    const root = container.querySelector('[data-companion-overlay]') as HTMLElement;
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(root).toHaveAttribute('data-companion-mode', 'paused');
    expect(container.querySelector('[data-v1-pause-indicator]')).not.toBeNull();
    expect(screen.getByText('已暂停 · 等待接管')).toBeInTheDocument();
    expect(screen.queryByText(/密码/)).toBeNull();
  });

  it('switches modes reactively from read-only Tauri state events', () => {
    mocks.isTauri = true;
    const { container } = render(
      <CompanionOverlayApp
        initialSnapshot={{
          mode: 'idle',
          generation: 1,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_000_000,
        }}
      />,
    );

    expect(listenWithCleanup).toHaveBeenCalledWith(
      EVENT_COMPANION_STATE,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(screen.getByText('待命中')).toBeInTheDocument();

    act(() => {
      mocks.listener?.({
        payload: {
          mode: 'dodging',
          generation: 1,
          layoutVersion: 2,
          updatedAtMs: 1_700_000_002_000,
        },
      });
    });

    expect(container.querySelector('[data-v1-mascot-mode="dodging"]')).not.toBeNull();
    expect(screen.getByText('避让中')).toBeInTheDocument();
  });

  it('renders five-state live phases (observing, acting, handover, emergency_stopped, hidden)', () => {
    mocks.isTauri = true;
    const { container } = render(
      <CompanionOverlayApp
        initialSnapshot={{
          mode: 'working',
          phase: 'observing',
          generation: 1,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_000_000,
        }}
      />,
    );

    expect(screen.getByText('观察中')).toBeInTheDocument();
    expect(container.querySelector('[data-companion-overlay]')).toHaveAttribute(
      'data-companion-phase',
      'observing',
    );

    act(() => {
      mocks.listener?.({
        payload: {
          mode: 'working',
          phase: 'acting',
          generation: 1,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_001_000,
        },
      });
    });
    expect(screen.getByText('操作中')).toBeInTheDocument();

    act(() => {
      mocks.listener?.({
        payload: {
          mode: 'paused',
          phase: 'handover',
          generation: 1,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_002_000,
        },
      });
    });
    expect(screen.getByText('等待接管')).toBeInTheDocument();

    act(() => {
      mocks.listener?.({
        payload: {
          mode: 'paused',
          phase: 'emergency_stopped',
          generation: 2,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_003_000,
        },
      });
    });
    expect(screen.getByText('已急停')).toBeInTheDocument();

    act(() => {
      mocks.listener?.({
        payload: {
          mode: 'hidden',
          phase: 'hidden',
          generation: 2,
          layoutVersion: 1,
          updatedAtMs: 1_700_000_004_000,
        },
      });
    });
    expect(container.querySelector('[data-companion-overlay]')).toBeNull();
  });

  it('renders frame-0 synchronously from whitelisted URL query params without requiring emit permission (P0-2)', () => {
    expect(
      parseInitialCompanionSnapshot('?companionOverlay=1&mode=working&phase=observing'),
    ).toMatchObject({ mode: 'working', phase: 'observing' });

    expect(
      parseInitialCompanionSnapshot('?companionOverlay=1&mode=paused&phase=emergency_stopped'),
    ).toMatchObject({ mode: 'paused', phase: 'emergency_stopped' });

    // Unknown/injected params must safely fall back to hidden with zero free-text leakage.
    expect(
      parseInitialCompanionSnapshot('?companionOverlay=1&mode=<script>&phase=secret-title'),
    ).toEqual(DEFAULT_COMPANION_SNAPSHOT);

    window.history.replaceState({}, '', '/index.html?companionOverlay=1&mode=working&phase=observing');
    mocks.isTauri = true;
    const { container } = render(<CompanionOverlayApp />);

    expect(container.querySelector('[data-companion-overlay]')).toHaveAttribute(
      'data-companion-phase',
      'observing',
    );
    expect(screen.getByText('观察中')).toBeInTheDocument();
    expect(listenWithCleanup).toHaveBeenCalledWith(
      EVENT_COMPANION_STATE,
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });
});
