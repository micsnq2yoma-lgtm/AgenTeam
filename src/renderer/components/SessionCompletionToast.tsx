import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import type { SessionMetadata } from '@/api/sessionClient';
import { ArrowRightIcon, CloseIcon, SuccessIcon } from '@/components/icons';
import { isProjectActiveForUser, type Project } from '@/config/types';
import { getSnapshot, subscribePassive } from '@/hooks/taskCenterStore';
import { useDeletedEmployeeSessions, useEmployees } from '@/hooks/useEmployees';
import {
  getSessionActivitySnapshot,
  subscribeSessionActivity,
  useSessionActivity,
} from '@/hooks/useSessionActivity';
import { completedTransitions, resolveCompletionToastTarget } from '@/utils/sessionCompletionToast';
import { getSessionDisplayText } from '@/utils/sessionDisplay';
import { resolveTeamDisplayName } from '../../shared/projectDisplayName';

/** Mirrors the countdown and exit durations of `.session-completion-toast` in index.css. */
const TOAST_DURATION_MS = 4_000;
const TOAST_EXIT_MS = 160;
const MAX_TOASTS = 2;
const EDGE_GAP_PX = 16;
/** Chat header (48px) plus a small gap. */
const CHAT_TOP_PX = 54;

interface CompletionToast {
  key: number;
  session: SessionMetadata;
  project: Project;
  teamName: string;
  name: string;
}

const getSessions = () => getSnapshot().sessions;

function ToastItem({ toast, onOpen, onRemove }: {
  toast: CompletionToast;
  onOpen: (toast: CompletionToast) => void;
  onRemove: (key: number) => void;
}) {
  const { t } = useTranslation(['app', 'common']);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const remainingMs = useRef(TOAST_DURATION_MS);
  const paused = hovered || focused;

  useEffect(() => {
    if (paused || leaving) return;
    const startedAt = performance.now();
    const timer = setTimeout(() => setLeaving(true), remainingMs.current);
    return () => {
      clearTimeout(timer);
      remainingMs.current = Math.max(0, remainingMs.current - (performance.now() - startedAt));
    };
  }, [leaving, paused]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => onRemove(toast.key), TOAST_EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving, onRemove, toast.key]);

  const label = `${toast.teamName} · ${toast.name}`;
  return (
    <div
      data-session-completion-toast={toast.session.id}
      data-paused={paused || undefined}
      data-leaving={leaving || undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      className="session-completion-toast pointer-events-auto relative flex h-10 max-w-full items-center gap-2 overflow-hidden rounded-xl [--theme-radius-xl:var(--radius-card)] border border-[var(--toast-line)] bg-[var(--toast-bg)] pl-3 pr-2 text-sm text-[var(--toast-ink)] [box-shadow:var(--toast-shadow)]"
    >
      <SuccessIcon className="size-4.5 shrink-0 [--app-icon-tint:0] text-[var(--toast-success)]" />
      <span className="min-w-0 truncate" title={label}>
        {toast.teamName} · <b className="font-semibold">{toast.name}</b>
      </span>
      <span className="shrink-0">{t('app:sessionCompletionToast.done')}</span>
      <button
        type="button"
        onClick={() => onOpen(toast)}
        className="ml-1 inline-flex h-6.5 shrink-0 items-center gap-0.5 rounded-[6px] pl-2 pr-1.5 font-semibold text-[var(--accent-text)] transition-colors duration-[var(--duration-switch)] hover:bg-[var(--toast-hover)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]"
      >
        {t('app:sessionCompletionToast.view')}
        <ArrowRightIcon className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label={t('common:actions.close')}
        onClick={() => setLeaving(true)}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--toast-close)] transition-colors duration-[var(--duration-switch)] hover:bg-[var(--toast-hover)] hover:text-[var(--toast-ink)] focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]"
      >
        <CloseIcon className="size-3.5" />
      </button>
      <span aria-hidden="true" className="session-completion-toast-countdown" />
    </div>
  );
}

/**
 * Foreground notice for results delivered to the user in a session they are not
 * viewing. Reads the shared stores itself so activity changes never re-render App.
 */
export function SessionCompletionToastHost({ activeTabId, activeSessionId, projects, onOpenSession }: {
  activeTabId: string | null;
  activeSessionId: string | null;
  projects: readonly Project[];
  onOpenSession: (session: SessionMetadata, project: Project) => unknown;
}) {
  const activity = useSessionActivity();
  const sessions = useSyncExternalStore(subscribePassive, getSessions, getSessions);
  const employees = useEmployees();
  const deletedSessionIds = useDeletedEmployeeSessions();
  const [toasts, setToasts] = useState<readonly CompletionToast[]>([]);
  const nextKey = useRef(0);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState({ top: EDGE_GAP_PX, right: EDGE_GAP_PX, maxWidth: 0 });

  const createToast = useEffectEvent((sessionId: string): CompletionToast | null => {
    if (sessionId === activeSessionId) return null;
    const target = resolveCompletionToastTarget(sessionId, {
      sessions,
      projects: projects.filter(isProjectActiveForUser),
      employees,
      deletedSessionIds,
    });
    if (!target) return null;
    return {
      key: nextKey.current++,
      session: target.session,
      project: target.project,
      teamName: resolveTeamDisplayName({ project: target.project }),
      name: target.employee?.name?.trim() || getSessionDisplayText(target.session),
    };
  });

  useEffect(() => {
    let previous = getSessionActivitySnapshot();
    return subscribeSessionActivity(() => {
      const next = getSessionActivitySnapshot();
      const finished = completedTransitions(previous, next);
      previous = next;
      const foreground = document.visibilityState === 'visible' && document.hasFocus();
      const added = foreground
        ? finished.map(createToast).filter((toast) => toast !== null).reverse()
        : [];
      setToasts((current) => {
        const kept = current.filter(({ session }) =>
          next.get(session.id) === 'completed' && !finished.includes(session.id));
        if (added.length === 0 && kept.length === current.length) return current;
        return [...added, ...kept].slice(0, MAX_TOASTS);
      });
    });
  }, []);

  const visibleToasts = toasts.filter(({ session }) =>
    session.id !== activeSessionId && activity.get(session.id) === 'completed');
  const visible = visibleToasts.length > 0;
  useLayoutEffect(() => {
    const container = hostRef.current?.parentElement;
    if (!visible || !container) return;
    // Anchor to the conversation column so the toast clears the workspace panel.
    const conversation = container.querySelector<HTMLElement>(':scope > :not(.invisible) [data-chat-conversation]');
    const measure = () => {
      const outer = container.getBoundingClientRect();
      const inner = conversation?.getBoundingClientRect() ?? outer;
      setPosition({
        top: inner.top - outer.top + (conversation ? CHAT_TOP_PX : EDGE_GAP_PX),
        right: outer.right - inner.right + EDGE_GAP_PX,
        maxWidth: Math.max(0, inner.width - EDGE_GAP_PX * 2),
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (conversation) observer.observe(conversation);
    return () => observer.disconnect();
  }, [activeSessionId, activeTabId, visible]);

  const remove = useCallback((key: number) => {
    setToasts((current) => current.filter((toast) => toast.key !== key));
  }, []);
  const open = useCallback((toast: CompletionToast) => {
    remove(toast.key);
    void onOpenSession(toast.session, toast.project);
  }, [onOpenSession, remove]);

  return (
    <div
      ref={hostRef}
      role="status"
      aria-live="polite"
      className="pointer-events-none absolute z-[60] flex flex-col items-end gap-2"
      style={position}
    >
      {visibleToasts.map((toast) => <ToastItem key={toast.key} toast={toast} onOpen={open} onRemove={remove} />)}
    </div>
  );
}
