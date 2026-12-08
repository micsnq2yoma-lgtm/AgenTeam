import { useTranslation } from 'react-i18next';

import {
  ArrowUpRightIcon,
  CloseIcon,
  PinIcon,
  PinOffIcon,
} from '@/components/icons';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import Tip from '@/components/Tip';

export interface PopoutTitleBarProps {
  teamName?: string;
  projectIcon?: string;
  sessionTitle: string;
  alwaysOnTop: boolean;
  onFocusMain: () => void;
  onToggleAlwaysOnTop: () => void;
  onClose: () => void;
}

/**
 * Style B warm-paper titlebar for standalone session popout windows.
 * Uses semantic sidebar surface tokens so light, dark, and preset themes stay cohesive.
 */
export default function PopoutTitleBar({
  teamName,
  projectIcon,
  sessionTitle,
  alwaysOnTop,
  onFocusMain,
  onToggleAlwaysOnTop,
  onClose,
}: PopoutTitleBarProps) {
  const { t } = useTranslation('chat');
  const displayTeam = teamName?.trim() || '';
  const displayTitle = sessionTitle.trim() || t('shell.currentChatFallback');

  return (
    <header
      data-tauri-drag-region
      data-popout-titlebar
      className="flex h-[38px] shrink-0 select-none items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--global-sidebar-bg)] pl-3 pr-2 text-[var(--ink)]"
    >
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-1.5 text-sm"
      >
        <span className="flex shrink-0 items-center" data-tauri-drag-region>
          <WorkspaceIcon icon={projectIcon} size={15} />
        </span>
        {displayTeam && (
          <>
            <span
              data-tauri-drag-region
              data-popout-team-name
              className="max-w-[42%] shrink-0 truncate text-[var(--ink-muted)]"
            >
              {displayTeam}
            </span>
            <span
              data-tauri-drag-region
              aria-hidden="true"
              className="shrink-0 text-[var(--ink-subtle)]"
            >
              /
            </span>
          </>
        )}
        <span
          data-tauri-drag-region
          data-popout-session-title
          className="min-w-0 truncate font-semibold text-[var(--ink)]"
        >
          {displayTitle}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-0.5" data-popout-titlebar-actions>
        <Tip label={t('popout.focusMain')} align="end">
          <button
            type="button"
            onClick={onFocusMain}
            aria-label={t('popout.focusMain')}
            data-popout-action="focus-main"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            <ArrowUpRightIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>

        <Tip
          label={alwaysOnTop ? t('popout.unpinWindow') : t('popout.pinWindow')}
          align="end"
        >
          <button
            type="button"
            onClick={onToggleAlwaysOnTop}
            aria-pressed={alwaysOnTop}
            aria-label={alwaysOnTop ? t('popout.unpinWindow') : t('popout.pinWindow')}
            data-popout-action="toggle-pin"
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
              alwaysOnTop
                ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
            }`}
          >
            {alwaysOnTop ? (
              <PinOffIcon className="h-3.5 w-3.5" />
            ) : (
              <PinIcon className="h-3.5 w-3.5" />
            )}
          </button>
        </Tip>

        <Tip label={t('popout.closeWindow')} align="end">
          <button
            type="button"
            onClick={onClose}
            aria-label={t('popout.closeWindow')}
            data-popout-action="close"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--error)] hover:text-[var(--button-primary-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
      </div>
    </header>
  );
}
