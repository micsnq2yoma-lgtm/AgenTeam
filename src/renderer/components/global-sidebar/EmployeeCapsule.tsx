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
  const label = t(`globalSidebar.capsule.${status}`, { count });
  const isPriority = status === 'needs_you' || status === 'error';
  const tone = status === 'needs_you' ? 'px-1.5 bg-[var(--accent-warm-subtle)] text-[var(--ink)]'
    : status === 'error' ? 'px-1.5 bg-[var(--paper-inset)] text-[var(--error)]'
    : 'text-[var(--ink-muted)]';
  return (
    <button
      type="button"
      data-capsule-status={status}
      title={label}
      className={`global-sidebar-capsule inline-flex min-w-0 overflow-hidden items-center gap-1 rounded-full text-xs font-medium hover:text-[var(--accent)] ${isPriority ? 'max-w-[76px]' : 'max-w-[116px]'} ${tone}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => matterId ? onMatter(matterId) : onSession()}
    >
      <span className="truncate">{label}</span>
    </button>
  );
}
