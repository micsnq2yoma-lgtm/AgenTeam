import { useTranslation } from 'react-i18next';
import type { Capsule } from '@/api/employeeCapsules';

export function EmployeeCapsule({ capsule, onSession, onMatter }: {
  capsule?: Capsule;
  onSession: () => void;
  onMatter: (id: string) => void;
}) {
  const { t } = useTranslation('app');
  if (!capsule) return null;
  const { status, matterId, count } = capsule;
  const tone = status === 'needs_you' ? 'px-1.5 bg-[var(--accent-warm-subtle)] text-[var(--ink)]'
    : status === 'error' ? 'px-1.5 bg-[var(--paper-inset)] text-[var(--error)]'
    : 'text-[var(--ink-muted)]';
  return (
    <button
      type="button"
      data-capsule-status={status}
      className={`global-sidebar-capsule inline-flex shrink-0 items-center gap-1 rounded-full text-xs font-medium hover:text-[var(--accent)] ${tone}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => matterId ? onMatter(matterId) : onSession()}
    >
      {t(`globalSidebar.capsule.${status}`, { count })}
    </button>
  );
}
