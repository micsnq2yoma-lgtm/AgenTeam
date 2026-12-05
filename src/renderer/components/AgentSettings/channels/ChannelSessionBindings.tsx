import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActiveSessionData } from '@/hooks/useAgentStatuses';
import { usePassiveSessionMetadata } from '@/hooks/useTaskCenterData';
import { getFullSessionDisplayText } from '@/utils/sessionDisplay';

type Detach = (peer: ActiveSessionData) => Promise<void>;

function formatPeerSource(
  peer: ActiveSessionData,
  labels: { privateLabel: string; groupLabel: string },
): string {
  const kind = peer.sourceType === 'group' ? labels.groupLabel : labels.privateLabel;
  const displayName = peer.sourceDisplayName?.trim();
  const sourceId = peer.sourceId?.trim();
  if (displayName && displayName !== sourceId) {
    return `${kind} · ${displayName}`;
  }
  if (peer.sourceType === 'group' && sourceId) {
    return `${kind} · ${sourceId}`;
  }
  return kind;
}

function BindingRow({
  peer,
  detach,
  variant,
}: {
  peer: ActiveSessionData;
  detach?: Detach;
  variant: 'compact' | 'card';
}) {
  const { t } = useTranslation('settings');
  const [pending, setPending] = useState(false);
  const metadata = usePassiveSessionMetadata(peer.workspacePath, peer.sessionId);
  const title = metadata ? getFullSessionDisplayText(metadata) : t('agentSettings.channelDetail.untitledSession');
  const sourceLabel = formatPeerSource(peer, {
    privateLabel: t('agentSettings.channelDetail.sourcePrivate'),
    groupLabel: t('agentSettings.channelDetail.sourceGroup'),
  });

  if (variant === 'card') {
    return (
      <li className="flex items-center justify-between gap-3 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-inset)]/40 px-3 py-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 text-sm">
            <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
              {sourceLabel}
            </span>
            <span className="min-w-0 truncate font-medium text-[var(--ink)]">{title}</span>
          </div>
          <div className="flex items-center gap-1.5 text-xs text-[var(--ink-subtle)]">
            <code className="break-all font-mono text-[var(--ink-muted)]">{peer.sessionId}</code>
          </div>
        </div>
        {detach && (
          <button
            type="button"
            disabled={pending}
            className="shrink-0 rounded-md border border-[var(--line)] px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--error)]/40 hover:bg-[var(--error-bg)] hover:text-[var(--error)] disabled:opacity-50"
            onClick={async (e) => {
              e.stopPropagation();
              setPending(true);
              try {
                await detach(peer);
              } finally {
                setPending(false);
              }
            }}
          >
            {t('agentSettings.channelDetail.detachSession')}
          </button>
        )}
      </li>
    );
  }

  return (
    <li className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 break-all">
      <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1 py-0.5 text-xs text-[var(--ink-muted)]">
        {sourceLabel}
      </span>
      <span className="text-[var(--ink)]">{title}</span>
      <span aria-hidden="true" className="text-[var(--ink-subtle)]">·</span>
      <code className="font-mono text-[var(--ink-subtle)]">{peer.sessionId}</code>
      {detach && (
        <button
          type="button"
          disabled={pending}
          className="ml-1 underline hover:text-[var(--error)] disabled:opacity-50"
          onClick={async (e) => {
            e.stopPropagation();
            setPending(true);
            try {
              await detach(peer);
            } finally {
              setPending(false);
            }
          }}
        >
          {t('agentSettings.channelDetail.detachSession')}
        </button>
      )}
    </li>
  );
}

export function ChannelSessionBindings({
  peers,
  detach,
  variant = 'compact',
}: {
  peers?: ActiveSessionData[];
  detach?: Detach;
  variant?: 'compact' | 'card';
}) {
  const { t } = useTranslation('settings');
  if (!peers?.length) return null;

  if (variant === 'card') {
    return (
      <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-medium text-[var(--ink)]">
            {t('agentSettings.channelDetail.boundSessions')}
          </h3>
          <span className="text-xs text-[var(--ink-subtle)]">
            {t('agentSettings.channelDetail.sessionCount', { count: peers.length })}
          </span>
        </div>
        <ul className="space-y-2">
          {peers.map(peer => (
            <BindingRow key={peer.sessionKey} peer={peer} detach={detach} variant="card" />
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="mt-1.5 space-y-1 text-xs text-[var(--ink-muted)]">
      <div>{t('agentSettings.channelDetail.boundSessions')}</div>
      <ul className="space-y-1">
        {peers.map(peer => (
          <BindingRow key={peer.sessionKey} peer={peer} detach={detach} variant="compact" />
        ))}
      </ul>
    </div>
  );
}
