import { useTranslation } from 'react-i18next';
import { BackgroundProgressIcon } from '@/components/icons';
import type { Capsule } from '@/api/employeeCapsules';
import { isSupportedLocale } from '../../../shared/i18n';

export function SidebarSessionSpinner() {
  return (
    <span
      data-session-spinner
      aria-hidden="true"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[0_1px_1.5px_rgba(0,0,0,0.05)]"
    >
      <BackgroundProgressIcon size={13} className="animate-spin motion-reduce:animate-none" />
    </span>
  );
}

export function EmployeeCapsule({ capsule, onSession, onMatter }: {
  capsule?: Capsule;
  onSession: () => void;
  onMatter: (id: string) => void;
}) {
  const { t, i18n } = useTranslation('app');
  if (!capsule) return null;
  const { status, matterId, count } = capsule;
  const label = t(`globalSidebar.capsule.${status}`, { count });
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const short = status === 'waiting_agents'
    ? t(locale === 'zh-CN' && count >= 10 ? 'globalSidebar.shortStatus.compact' : 'globalSidebar.shortStatus.waiting_agents', { count })
    : status === 'waiting_external' ? t('globalSidebar.shortStatus.waiting_external') : label;
  const textTone = status === 'needs_you'
    ? 'text-[var(--ink)]'
    : status === 'error'
      ? 'text-[var(--error)]'
      : 'text-[var(--ink-muted)]';
  const pillTone = status === 'needs_you'
    ? 'sidebar-status-pill rounded-full bg-[var(--accent-warm-subtle)]'
    : status === 'error'
      ? 'sidebar-status-pill rounded-full bg-[var(--paper-inset)]'
      : '';
  return (
    <button
      type="button"
      data-capsule-status={status}
      title={label}
      aria-label={label}
      className={`global-sidebar-capsule font-medium hover:text-[var(--accent)] ${textTone}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => matterId ? onMatter(matterId) : onSession()}
    >
      <span className={pillTone}><span className="sidebar-status-text">{short}</span></span>
    </button>
  );
}
