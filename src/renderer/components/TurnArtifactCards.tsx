import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { FileIcon } from '@/components/file-icon';
import { ChevronRightIcon } from '@/components/icons';
import { useFileAction } from '@/context/FileActionContext';
import type { Message } from '@/types/chat';
import { isHtmlFile } from '@/utils/htmlPreviewSandbox';
import { isUserFacingTurnArtifact } from '@/utils/turnArtifactFilter';
import { deriveTurnFileEdits, type TurnFileEditItem } from '@/utils/turnFileEdits';
import { resolveFileActionTarget } from '@/utils/workspaceFileLinks';

const COLLAPSED_COUNT = 4;

function basenameOf(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() || path;
}

function typeLabel(name: string): string {
  if (isHtmlFile(name)) return 'HTML';
  if (/\.(?:md|markdown|mdx)$/i.test(name)) return 'Markdown';
  const extension = /[^.]\.([^.]+)$/.exec(name)?.[1];
  return extension ? extension.toUpperCase() : '';
}

/** Files a person reads come before the source files behind them. */
function readingOrder(name: string): number {
  if (isHtmlFile(name)) return 0;
  return typeLabel(name) === 'Markdown' ? 1 : 2;
}

export function TurnArtifactCards({
  content,
  onLayoutChange,
}: {
  content: Message['content'];
  onLayoutChange?: (expanded: boolean) => void;
}) {
  const { t } = useTranslation('app');
  const fileAction = useFileAction();
  const workspacePath = fileAction?.workspacePath;
  const [expanded, setExpanded] = useState(false);
  const files = useMemo(
    () => (deriveTurnFileEdits(content, workspacePath)?.files ?? [])
      .filter((file) => file.status !== 'deleted' && isUserFacingTurnArtifact(file.displayPath))
      .map((file) => ({ file, name: basenameOf(file.displayPath) }))
      .sort((left, right) => readingOrder(left.name) - readingOrder(right.name)),
    [content, workspacePath],
  );

  if (!fileAction || files.length === 0) return null;

  const hiddenCount = files.length - COLLAPSED_COUNT;
  const visible = expanded ? files : files.slice(0, COLLAPSED_COUNT);
  const open = (file: TurnFileEditItem) => fileAction.openFileTarget(
    resolveFileActionTarget(file.displayPath, fileAction.workspacePath) ?? file.actionTarget,
    { displayPath: file.displayPath },
  );

  return (
    <section
      data-testid="turn-artifacts"
      aria-label={t('message.turnArtifacts.title')}
      className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(min(100%,220px),1fr))] gap-2"
    >
      {visible.map(({ file, name }) => {
        const type = typeLabel(name);
        return (
          <button
            key={file.identityPath}
            type="button"
            title={file.displayPath}
            onClick={() => open(file)}
            className="group/artifact flex min-w-0 items-center gap-2.5 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2 text-left transition-colors hover:bg-[var(--hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-border)]/30"
          >
            <FileIcon name={name} size="regular" className="shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-[var(--ink)]">{name}</span>
              {type && <span className="block truncate text-xs text-[var(--ink-muted)]">{type}</span>}
            </span>
            {isHtmlFile(name) && (
              <span className="shrink-0 rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent-text)]">
                {t('message.turnArtifacts.view')}
              </span>
            )}
            <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
          </button>
        );
      })}
      {hiddenCount > 0 && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => {
            onLayoutChange?.(!expanded);
            setExpanded(!expanded);
          }}
          className="col-span-full justify-self-start rounded-[var(--radius-md)] px-2 py-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
        >
          {expanded
            ? t('message.turnArtifacts.collapse')
            : t('message.turnArtifacts.expand', { count: hiddenCount })}
        </button>
      )}
    </section>
  );
}
