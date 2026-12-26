import { useTranslation } from 'react-i18next';
import { BackgroundProgressIcon } from '@/components/icons';
import type { Capsule } from '@/api/employeeCapsules';
import { isSupportedLocale } from '../../../shared/i18n';

/**
 * Shared right-tail minimum width for sidebar session rows (both timestamp
 * cells and employee status capsules) so leading running spinners and trailing
 * text edges stay aligned across all --text-xs font-size presets.
 */
export function getSidebarTailMinWidthClass(locale: string): string {
  return locale === 'zh-CN' ? 'min-w-[3.25em]' : 'min-w-[4.75em]';
}

export function SidebarSessionSpinner() {
  return (
    <span
      data-session-spinner
      aria-hidden="true"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[0_1px_1.5px_rgba(0,0,0,0.05)]"
    >
      <BackgroundProgressIcon size={14} className="animate-spin motion-reduce:animate-none" />
    </span>
  );
}

export function EmployeeCapsule({ capsule, hasRunningBackgroundTag = false, onSession, onMatter }: {
  capsule?: Capsule;
  hasRunningBackgroundTag?: boolean;
  onSession: () => void;
  onMatter: (id: string) => void;
}) {
  const { t, i18n } = useTranslation('app');
  if (!capsule) return null;
  const { status, matterId, count } = capsule;
  const label = t(`globalSidebar.capsule.${status}`, { count });
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const tailMinWidth = getSidebarTailMinWidthClass(locale);
  const isPriority = status === 'needs_you' || status === 'error';
  const textTone = status === 'needs_you'
    ? 'text-[var(--ink)]'
    : status === 'error'
      ? 'text-[var(--error)]'
      : 'text-[var(--ink-muted)]';
  const pillTone = status === 'needs_you'
    ? 'inline-block max-w-full rounded-full px-1.5 bg-[var(--accent-warm-subtle)]'
    : status === 'error'
      ? 'inline-block max-w-full rounded-full px-1.5 bg-[var(--paper-inset)]'
      : '';
  return (
    <button
      type="button"
      data-capsule-status={status}
      title={label}
      className={`global-sidebar-capsule inline-flex overflow-hidden items-center justify-end gap-1 ${status === 'working' ? 'rounded-md' : 'rounded-full'} text-xs font-medium hover:text-[var(--accent)] ${tailMinWidth} ${isPriority ? 'max-w-[76px]' : 'max-w-[116px]'} ${textTone}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => matterId ? onMatter(matterId) : onSession()}
    >
      {status === 'working' && !hasRunningBackgroundTag && (
        <SidebarSessionSpinner />
      )}
      <span className={`truncate ${pillTone}`.trim()}>{label}</span>
    </button>
  );
}
