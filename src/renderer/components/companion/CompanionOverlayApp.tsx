import React, { useEffect, useState } from 'react';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isTauriEnvironment } from '@/utils/browserMock';
import {
  companionStatusLabel,
  EVENT_COMPANION_STATE,
  parseInitialCompanionSnapshot,
  type CompanionVisualSnapshot,
} from './types';
import { V1CompanionMascot } from './V1CompanionMascot';

export interface CompanionOverlayAppProps {
  /** Optional initial state for unit tests or offline visual previews. */
  initialSnapshot?: CompanionVisualSnapshot;
  /** Explicit theme override for previews/tests; defaults to system preference. */
  darkOverride?: boolean;
}

function detectSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function resolveInitialSnapshot(initialSnapshot?: CompanionVisualSnapshot): CompanionVisualSnapshot {
  if (initialSnapshot !== undefined) {
    return initialSnapshot;
  }
  if (typeof window === 'undefined') {
    return parseInitialCompanionSnapshot('');
  }
  return parseInitialCompanionSnapshot(window.location.search);
}

/**
 * Lightweight, permanently click-through (`pointer-events-none`) V1 desktop
 * companion view. Subscribes strictly read-only to `companion-overlay:state`
 * and intentionally exposes zero interactive controls, zero emit calls, and
 * zero hover buttons; all stop/takeover actions route exclusively through Host
 * Tray, Main UI, or session-scoped Global Emergency Hotkey.
 */
export const CompanionOverlayApp: React.FC<CompanionOverlayAppProps> = ({
  initialSnapshot,
  darkOverride,
}) => {
  const [liveSnapshot, setLiveSnapshot] = useState<CompanionVisualSnapshot | null>(null);
  const [systemDark, setSystemDark] = useState<boolean>(detectSystemDark);

  useEffect(() => {
    if (darkOverride !== undefined || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [darkOverride]);

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const controller = new AbortController();
    void listenWithCleanup<CompanionVisualSnapshot>(
      EVENT_COMPANION_STATE,
      (event) => {
        if (event.payload && typeof event.payload.mode === 'string') {
          setLiveSnapshot(event.payload);
        }
      },
      controller.signal,
    );
    return () => controller.abort();
  }, []);

  const snapshot = liveSnapshot ?? resolveInitialSnapshot(initialSnapshot);

  if (snapshot.mode === 'hidden') {
    return null;
  }

  const isDark = darkOverride ?? systemDark;
  const label = companionStatusLabel(snapshot.mode, snapshot.phase);
  const dotClass =
    snapshot.phase === 'emergency_stopped'
      ? 'bg-rose-500'
      : snapshot.mode === 'paused'
        ? 'bg-amber-500'
        : snapshot.mode === 'dodging'
          ? 'bg-sky-500'
          : snapshot.mode === 'working'
            ? 'bg-[#E3876A] animate-pulse motion-reduce:animate-none'
            : 'bg-emerald-500';

  return (
    <div
      data-companion-overlay
      data-companion-mode={snapshot.mode}
      data-companion-phase={snapshot.phase ?? snapshot.mode}
      data-click-through="true"
      data-theme={isDark ? 'dark' : 'light'}
      className="pointer-events-none flex h-screen w-screen select-none flex-col items-center justify-center overflow-hidden bg-transparent p-2 transition-opacity duration-200 motion-reduce:transition-none"
    >
      <div
        className={`pointer-events-none relative flex w-full max-w-[208px] flex-col items-center rounded-2xl border-2 px-2 pb-2.5 pt-1 shadow-sm transition-colors motion-reduce:transition-none ${
          isDark
            ? 'border-[#5B544E] bg-[#24211F]/95 text-[#EDE6DE]'
            : 'border-[#1F1B18] bg-[#FBF8F3]/95 text-[#1F1B18]'
        }`}
      >
        <V1CompanionMascot mode={snapshot.mode} dark={isDark} className="h-auto w-full" />
        <div
          data-companion-status-pill
          className={`pointer-events-none mt-1 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-sans text-xs font-semibold leading-5 ${
            isDark
              ? 'border-[#5B544E] bg-[#2E2A27] text-[#EDE6DE]'
              : 'border-[#1F1B18] bg-white text-[#1F1B18]'
          }`}
        >
          <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
          <span className="truncate">{label}</span>
        </div>
      </div>
    </div>
  );
};

export default CompanionOverlayApp;
