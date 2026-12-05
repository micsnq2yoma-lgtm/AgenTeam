import { useTranslation } from 'react-i18next';
import { CloseIcon, DocumentIcon, FolderIcon } from '@/components/icons';
import type { ParsedFileMention } from '../fileMentions';

interface FileMentionChipsProps {
  mentions: readonly ParsedFileMention[];
  onRemove: (mention: ParsedFileMention) => void;
}

/**
 * Compact strip of typed file/folder reference badges shown above the textarea
 * whenever the input contains `@file` or `@folder` references. Gives clear
 * visual separation (distinct icon, color, border, tooltip, and one-click remove)
 * while the textarea text remains the single source of truth.
 */
export function FileMentionChips({ mentions, onRemove }: FileMentionChipsProps) {
  const { t } = useTranslation('chat');
  if (mentions.length === 0) return null;

  return (
    <div
      data-testid="chat-input-file-mention-chips"
      className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5"
      aria-label={t('input.referencesListAria')}
    >
      {mentions.map((mention) => {
        const isFolder = mention.kind === 'folder';
        const kindLabel = isFolder
          ? t('input.folderReferenceLabel')
          : t('input.fileReferenceLabel');
        const fullTitle = mention.lineRange
          ? `${kindLabel}: ${mention.path}${mention.lineRange}`
          : `${kindLabel}: ${mention.path}`;

        return (
          <span
            key={`${mention.start}:${mention.end}:${mention.raw}`}
            data-mention-kind={mention.kind}
            title={fullTitle}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${
              isFolder
                ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                : 'border-[var(--accent)]/30 bg-[var(--accent)]/8 text-[var(--accent)]'
            }`}
          >
            {isFolder ? (
              <FolderIcon className="size-3.5 shrink-0" />
            ) : (
              <DocumentIcon className="size-3.5 shrink-0" />
            )}
            <span className="max-w-56 truncate">{mention.label}</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove(mention);
              }}
              aria-label={t('input.removeReference', { name: mention.label })}
              title={t('input.removeReference', { name: mention.label })}
              className={`-mr-0.5 flex size-4 shrink-0 items-center justify-center rounded transition-colors ${
                isFolder
                  ? 'hover:bg-amber-500/20'
                  : 'hover:bg-[var(--accent)]/15'
              }`}
            >
              <CloseIcon className="size-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
}
