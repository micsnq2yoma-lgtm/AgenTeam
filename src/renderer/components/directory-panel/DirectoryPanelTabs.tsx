import { useLiterature } from '@/features/literature/LiteratureHost';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

const TABS = ['workspace', 'library', 'team'] as const;
export type DirectoryPanelTab = (typeof TABS)[number];

export function DirectoryPanelTabs({
  value,
  onChange,
}: {
  value: DirectoryPanelTab;
  onChange: (tab: DirectoryPanelTab) => void;
}) {
  const { t } = useTranslation('chat');
  const available = useLiterature()?.available;
  const tabs = TABS.filter(tab => tab !== 'library' || available);
  const listRef = useRef<HTMLDivElement>(null);

  return (
    <div className="shrink-0 px-3 pt-2">
      <div
        ref={listRef}
        role="tablist"
        aria-label={t('workspaceFiles.directory.tabs.label')}
        className="flex gap-0.5 rounded-[var(--radius-md)] bg-[var(--paper-inset)] p-0.5"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          const next = tabs[(tabs.indexOf(value) + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length];
          onChange(next);
          listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[tabs.indexOf(next)]?.focus();
        }}
      >
        {tabs.map((tab) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={value === tab}
            tabIndex={value === tab ? 0 : -1}
            onClick={() => onChange(tab)}
            className={`compact-action min-w-0 flex-1 px-2 text-sm font-medium transition-colors ${
              value === tab
                ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]'
            }`}
          >
            <span className="truncate">{t(`workspaceFiles.directory.tabs.${available && tab === 'workspace' ? 'files' : tab}`)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
