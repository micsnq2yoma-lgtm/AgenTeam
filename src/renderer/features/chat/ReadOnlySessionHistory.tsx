import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import Markdown from '@/components/Markdown';
import { useToast } from '@/components/Toast';
import { getSessionDetails, type SessionMessage } from '@/api/sessionClient';
import { exportSessionAsMarkdown, extractAssistantText } from '@/utils/sessionExport';

/** Rust's refusal for a Session whose frozen Runtime binding cannot execute. */
const INCOMPATIBLE_BINDING_PREFIX = 'RUNTIME_BINDING_INCOMPATIBLE:';

export function isIncompatibleRuntimeBindingError(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.includes(INCOMPATIBLE_BINDING_PREFIX);
}

type HistoryState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'loaded'; messages: readonly SessionMessage[] };

/**
 * Read-only history for a Session that Rust refuses to start (for example a
 * retired Integrated DSH Session). There is no Session Sidecar by definition,
 * so the persisted transcript is read through the Global Sidecar — the same
 * read path Markdown export uses. Nothing here writes Session state.
 */
export default function ReadOnlySessionHistory({
  sessionId,
  onNewSession,
}: {
  sessionId: string;
  onNewSession: () => void;
}) {
  const { t } = useTranslation('chat');
  const toast = useToast();
  const [history, setHistory] = useState<HistoryState>({ kind: 'loading' });
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setHistory({ kind: 'loading' });
    void getSessionDetails(sessionId).then((data) => {
      if (cancelled) return;
      setHistory(data ? { kind: 'loaded', messages: data.messages } : { kind: 'failed' });
    });
    return () => { cancelled = true; };
  }, [sessionId]);

  const handleExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const result = await exportSessionAsMarkdown(sessionId);
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
    } finally {
      setExporting(false);
    }
  }, [exporting, sessionId, toast]);

  return (
    <div className="flex h-full flex-col bg-[var(--paper)]">
      <div className="border-b border-[var(--line)] bg-[var(--paper-elevated)] px-6 py-4">
        <h2 className="text-sm font-medium text-[var(--ink)]">{t('readOnlyHistory.title')}</h2>
        <p className="mt-1 text-xs text-[var(--ink-muted)]">{t('readOnlyHistory.description')}</p>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={onNewSession}
            className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)]"
          >
            {t('readOnlyHistory.newSession')}
          </button>
          <button
            type="button"
            onClick={() => { void handleExport(); }}
            disabled={exporting || history.kind !== 'loaded' || history.messages.length === 0}
            className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
          >
            {t('readOnlyHistory.export')}
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-6 py-4">
        {history.kind === 'loading' && (
          <p className="text-sm text-[var(--ink-muted)]">{t('readOnlyHistory.loading')}</p>
        )}
        {history.kind === 'failed' && (
          <p className="text-sm text-[var(--ink-muted)]">{t('readOnlyHistory.loadFailed')}</p>
        )}
        {history.kind === 'loaded' && history.messages.length === 0 && (
          <p className="text-sm text-[var(--ink-muted)]">{t('readOnlyHistory.empty')}</p>
        )}
        {history.kind === 'loaded' && history.messages.length > 0 && (
          <ol className="mx-auto flex max-w-3xl flex-col gap-4">
            {history.messages.map((message) => {
              const text = message.role === 'assistant'
                ? extractAssistantText(message.content)
                : message.content;
              return (
                <li key={message.id} data-role={message.role}>
                  <p className="mb-1 text-xs font-medium text-[var(--ink-muted)]">
                    {message.role === 'user' ? t('readOnlyHistory.user') : t('readOnlyHistory.assistant')}
                  </p>
                  <div className="text-sm text-[var(--ink)]">
                    <Markdown preserveNewlines={message.role === 'user'}>{text}</Markdown>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </div>
  );
}
