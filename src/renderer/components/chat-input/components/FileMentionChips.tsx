import { useTranslation } from 'react-i18next';
import { CloseIcon, DocumentIcon, FolderIcon, HelperIcon } from '@/components/icons';
import type { ParsedFileMention } from '../fileMentions';
import type { ParsedInputSessionMention } from '../sessionMentionsInput';

interface FileMentionChipsProps {
  mentions: readonly ParsedFileMention[];
  onRemove: (mention: ParsedFileMention) => void;
  agentMentions?: readonly ParsedInputSessionMention[];
  onRemoveAgent?: (mention: ParsedInputSessionMention) => void;
}

/**
 * Compact strip of typed Agent, file, and folder reference badges shown above
 * the textarea whenever the input contains `@Agent` or `@file`/`@folder`
 * references. Gives clear visual separation (distinct icon, color, border,
 * tooltip, and one-click remove) while keeping text editing smooth.
 */
export function FileMentionChips({
  mentions,
  onRemove,
  agentMentions = [],
  onRemoveAgent,
}: FileMentionChipsProps) {
  const { t } = useTranslation('chat');
  if (mentions.length === 0 && agentMentions.length === 0) return null;

  return (
    <div
      data-testid="chat-input-file-mention-chips"
      className="flex flex-wrap items-center gap-1.5 px-4 pt-2.5"
      aria-label={t('input.referencesListAria')}
    >
      {agentMentions.map((mention) => {
        const fullTitle = mention.teamName
          ? `${mention.teamName} · ${mention.name}`
          : `${t('input.agentReferenceLabel')}: ${mention.name}`;
        return (
          <span
            key={`agent:${mention.start}:${mention.end}:${mention.sessionId}`}
            data-mention-kind="agent"
            data-session-mention={mention.sessionId}
            title={fullTitle}
            className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--accent)]/30 bg-[var(--accent)]/10 px-2 py-0.5 text-xs font-medium text-[var(--accent)] transition-colors"
          >
            <HelperIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="max-w-56 truncate">{mention.name}</span>
            {onRemoveAgent && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onRemoveAgent(mention);
                }}
                aria-label={t('input.removeReference', { name: mention.name })}
                title={t('input.removeReference', { name: mention.name })}
                className="-mr-0.5 flex size-4 shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--accent)]/15"
              >
                <CloseIcon className="size-3" />
              </button>
            )}
          </span>
        );
      })}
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
