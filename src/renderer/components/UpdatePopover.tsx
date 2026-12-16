import { useEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { CloseIcon, LoaderIcon } from '@/components/icons';
import Markdown from '@/components/Markdown';
import type { UpdateChannel, UpdaterPhase } from '@/hooks/useUpdater';

export interface UpdatePopoverProps {
  open: boolean;
  phase: UpdaterPhase;
  version: string;
  runningVersion?: string;
  channel?: UpdateChannel;
  notes?: string | null;
  progress?: number | null;
  anchorRef?: RefObject<HTMLElement | null>;
  onDownloadAvailable?: () => void;
  onRestartAndUpdate?: () => void;
  onSkipVersion?: (version: string) => void;
  onDismissForSession?: (version: string) => void;
  onClose: () => void;
}

export default function UpdatePopover({
  open,
  phase,
  version,
  runningVersion,
  channel = 'stable',
  notes,
  progress = null,
  anchorRef,
  onDownloadAvailable,
  onRestartAndUpdate,
  onSkipVersion,
  onDismissForSession,
  onClose,
}: UpdatePopoverProps) {
  const { t } = useTranslation('app');
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };

    document.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleMouseDown);
    };
  }, [anchorRef, onClose, open]);

  if (!open) return null;

  const trimmedNotes = notes?.trim() ?? '';
  const hasNotes = trimmedNotes.length > 0;
  const isDownloading = phase === 'downloading';
  const isReady = phase === 'ready';
  const isInstalling = phase === 'installing' || phase === 'authorizing';

  const handlePrimaryClick = () => {
    if (isDownloading || isInstalling) return;
    if (isReady) {
      onRestartAndUpdate?.();
      return;
    }
    onDownloadAvailable?.();
  };

  const primaryLabel = isInstalling
    ? t('updatePopover.installing')
    : isDownloading
      ? t('updatePopover.downloading')
      : isReady
        ? t('updatePopover.restartUpdate')
        : t('updatePopover.downloadAndUpdate');

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('updatePopover.dialogLabel')}
      data-no-drag
      className="absolute right-0 top-full z-50 mt-2 w-[360px] max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] text-left text-[var(--ink)] shadow-lg"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--line-subtle)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-semibold text-[var(--ink)]">
            {`v${version}`}
          </span>
          {channel === 'beta' && (
            <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
              Beta
            </span>
          )}
          {runningVersion && runningVersion !== version && (
            <span className="shrink-0 rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
              {`v${runningVersion} → v${version}`}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('updatePopover.close')}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
          data-no-drag
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Release Notes Body (only rendered when notes are non-empty) */}
      {hasNotes && (
        <div className="max-h-[240px] overflow-y-auto px-4 py-3 text-sm text-[var(--ink)]">
          <Markdown compact>{trimmedNotes}</Markdown>
        </div>
      )}

      {/* Download Progress */}
      {isDownloading && (
        <div className={`px-4 ${hasNotes ? 'pb-3 pt-1' : 'py-3'} space-y-1.5`}>
          <div className="flex items-center justify-between text-xs text-[var(--ink-secondary)]">
            <span className="flex items-center gap-1.5">
              <LoaderIcon className="h-3.5 w-3.5 animate-spin text-[var(--success)]" />
              {progress != null
                ? t('updatePopover.downloadingPercent', { percent: progress })
                : t('updatePopover.downloading')}
            </span>
          </div>
          {progress != null && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--paper-inset)]">
              <div
                className="h-full rounded-full bg-[var(--success)] transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(0, progress))}%` }}
              />
            </div>
          )}
        </div>
      )}

      {/* Footer */}
      <div className="flex items-center justify-between gap-2 border-t border-[var(--line-subtle)] px-4 py-3">
        <button
          type="button"
          disabled={isInstalling}
          onClick={() => {
            onSkipVersion?.(version);
            onClose();
          }}
          className="rounded-md px-1.5 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
          data-no-drag
        >
          {t('updatePopover.skipVersion')}
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isInstalling}
            onClick={() => {
              onDismissForSession?.(version);
              onClose();
            }}
            className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--paper-inset)] disabled:opacity-50"
            data-no-drag
          >
            {t('updatePopover.later')}
          </button>
          <button
            type="button"
            disabled={isDownloading || isInstalling}
            onClick={handlePrimaryClick}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--success)] px-3 py-1.5 text-xs font-medium text-[var(--on-success)] transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-80"
            data-no-drag
          >
            {(isDownloading || isInstalling) && (
              <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            )}
            <span>{primaryLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
