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
  const tone = status === 'needs_you' ? 'bg-[var(--accent-warm-subtle)] text-[var(--ink)]'
    : status === 'error' ? 'bg-[var(--paper-inset)] text-[var(--error)]'
    : 'bg-[var(--paper-inset)] text-[var(--ink-muted)]';
  return (
    <button
      type="button"
      className={`mr-8 shrink-0 rounded-full px-1.5 text-xs font-medium hover:text-[var(--accent)] ${tone}`}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={() => matterId ? onMatter(matterId) : onSession()}
    >
      {t(`globalSidebar.capsule.${status}`, { count })}
    </button>
  );
}
