import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import type { ActiveSessionData } from '@/hooks/useAgentStatuses';
import { usePassiveSessionMetadata, usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import type { SessionMetadata } from '@/api/sessionClient';
import { filterBindableChannelSessions } from '../../../../shared/bindableSessions';
import { getFullSessionDisplayText } from '@/utils/sessionDisplay';

type Detach = (peer: ActiveSessionData) => Promise<void>;
type Rebind = (peer: ActiveSessionData, targetSessionId: string) => Promise<void>;
type DefaultSessionChange = (sessionId: string | undefined) => Promise<void>;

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

function getOptionLabel(session: SessionMetadata, fallback: string): string {
  const display = getFullSessionDisplayText(session).trim();
  return display || fallback;
}

function BindingRow({
  peer,
  detach,
  rebind,
  availableSessions,
  variant,
}: {
  peer: ActiveSessionData;
  detach?: Detach;
  rebind?: Rebind;
  availableSessions?: readonly SessionMetadata[];
  variant: 'compact' | 'card';
}) {
  const { t } = useTranslation('settings');
  const [pending, setPending] = useState(false);
  const metadata = usePassiveSessionMetadata(peer.workspacePath, peer.sessionId);
  const untitled = t('agentSettings.channelDetail.untitledSession');
  const title = metadata ? getFullSessionDisplayText(metadata) : untitled;
  const sourceLabel = formatPeerSource(peer, {
    privateLabel: t('agentSettings.channelDetail.sourcePrivate'),
    groupLabel: t('agentSettings.channelDetail.sourceGroup'),
  });

  const showSelector = Boolean(rebind && availableSessions && availableSessions.length > 0);
  const options = useMemo<SelectOption[]>(() => {
    if (!availableSessions) return [];
    const items: SelectOption[] = availableSessions.map(session => ({
      value: session.id,
      label: getOptionLabel(session, untitled),
    }));
    if (!items.some(item => item.value === peer.sessionId)) {
      items.unshift({ value: peer.sessionId, label: title });
    }
    return items;
  }, [availableSessions, peer.sessionId, title, untitled]);

  const handleSelectChange = async (nextSessionId: string) => {
    if (!rebind || !nextSessionId || nextSessionId === peer.sessionId) return;
    setPending(true);
    try {
      await rebind(peer, nextSessionId);
    } finally {
      setPending(false);
    }
  };

  if (variant === 'card') {
    return (
      <li className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-inset)]/40 px-3 py-2">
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
        <div className="flex shrink-0 items-center gap-2" onClick={e => e.stopPropagation()}>
          {showSelector && (
            <CustomSelect
              compact
              showFullLabels
              popoverMinWidth={220}
              className="w-48"
              ariaLabel={t('agentSettings.channelDetail.switchSessionAria')}
              value={peer.sessionId}
              options={options}
              disabled={pending}
              onChange={next => { void handleSelectChange(next); }}
            />
          )}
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
        </div>
      </li>
    );
  }

  return (
    <li className="flex flex-wrap items-center gap-x-1.5 gap-y-1 break-all">
      <span className="shrink-0 rounded bg-[var(--paper-inset)] px-1 py-0.5 text-xs text-[var(--ink-muted)]">
        {sourceLabel}
      </span>
      {showSelector ? (
        <div onClick={e => e.stopPropagation()}>
          <CustomSelect
            compact
            showFullLabels
            popoverMinWidth={200}
            className="w-44"
            ariaLabel={t('agentSettings.channelDetail.switchSessionAria')}
            value={peer.sessionId}
            options={options}
            disabled={pending}
            onChange={next => { void handleSelectChange(next); }}
          />
        </div>
      ) : (
        <span className="text-[var(--ink)]">{title}</span>
      )}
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

export function DefaultSessionSelector({
  value,
  sessions,
  disabled,
  compact = false,
  onChange,
}: {
  value?: string;
  sessions: readonly SessionMetadata[];
  disabled?: boolean;
  compact?: boolean;
  onChange: DefaultSessionChange;
}) {
  const { t } = useTranslation('settings');
  const [pending, setPending] = useState(false);
  const untitled = t('agentSettings.channelDetail.untitledSession');
  const newSessionLabel = t('agentSettings.channelDetail.defaultSessionNew');
  const normalizedValue = value ?? '';

  const options = useMemo<SelectOption[]>(() => {
    const items: SelectOption[] = [
      { value: '', label: newSessionLabel },
      ...sessions.map(session => ({
        value: session.id,
        label: getOptionLabel(session, untitled),
      })),
    ];
    if (normalizedValue && !items.some(item => item.value === normalizedValue)) {
      items.push({ value: normalizedValue, label: normalizedValue.slice(0, 8) });
    }
    return items;
  }, [sessions, normalizedValue, newSessionLabel, untitled]);

  const handleChange = async (next: string) => {
    setPending(true);
    try {
      await onChange(next ? next : undefined);
    } finally {
      setPending(false);
    }
  };

  if (compact) {
    return (
      <div
        className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--ink-muted)]"
        onClick={e => e.stopPropagation()}
      >
        <span className="shrink-0">{t('agentSettings.channelDetail.defaultSession')}</span>
        <CustomSelect
          compact
          showFullLabels
          popoverMinWidth={200}
          className="w-44"
          ariaLabel={t('agentSettings.channelDetail.defaultSession')}
          value={normalizedValue}
          options={options}
          disabled={disabled || pending}
          onChange={next => { void handleChange(next); }}
        />
      </div>
    );
  }

  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm font-medium text-[var(--ink)]">
        {t('agentSettings.channelDetail.defaultSession')}
      </span>
      <CustomSelect
        size="sm"
        showFullLabels
        popoverMinWidth={220}
        className="w-56"
        ariaLabel={t('agentSettings.channelDetail.defaultSession')}
        value={normalizedValue}
        options={options}
        disabled={disabled || pending}
        onChange={next => { void handleChange(next); }}
      />
    </div>
  );
}

export function ChannelSessionBindings({
  peers,
  detach,
  rebind,
  availableSessions,
  defaultSessionId,
  onDefaultSessionChange,
  variant = 'compact',
}: {
  peers?: ActiveSessionData[];
  detach?: Detach;
  rebind?: Rebind;
  availableSessions?: readonly SessionMetadata[];
  defaultSessionId?: string;
  onDefaultSessionChange?: DefaultSessionChange;
  variant?: 'compact' | 'card';
}) {
  const { t } = useTranslation('settings');
  const hasPeers = Boolean(peers?.length);
  const showDefaultSelector = Boolean(onDefaultSessionChange && availableSessions);

  if (!hasPeers && !showDefaultSelector) return null;

  if (variant === 'card') {
    return (
      <div className="space-y-4 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
        {showDefaultSelector && availableSessions && onDefaultSessionChange && (
          <DefaultSessionSelector
            value={defaultSessionId}
            sessions={availableSessions}
            onChange={onDefaultSessionChange}
          />
        )}
        {hasPeers && peers && (
          <div className={showDefaultSelector ? 'border-t border-[var(--line-subtle)] pt-3' : undefined}>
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
                <BindingRow
                  key={peer.sessionKey}
                  peer={peer}
                  detach={detach}
                  rebind={rebind}
                  availableSessions={availableSessions}
                  variant="card"
                />
              ))}
            </ul>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {hasPeers && peers && (
        <div className="mt-1.5 space-y-1 text-xs text-[var(--ink-muted)]">
          <div>{t('agentSettings.channelDetail.boundSessions')}</div>
          <ul className="space-y-1">
            {peers.map(peer => (
              <BindingRow
                key={peer.sessionKey}
                peer={peer}
                detach={detach}
                rebind={rebind}
                availableSessions={availableSessions}
                variant="compact"
              />
            ))}
          </ul>
        </div>
      )}
      {!hasPeers && showDefaultSelector && availableSessions && onDefaultSessionChange && (
        <DefaultSessionSelector
          compact
          value={defaultSessionId}
          sessions={availableSessions}
          onChange={onDefaultSessionChange}
        />
      )}
    </>
  );
}

/**
 * Subscribes to passive workspace sessions only when a workspacePath is present,
 * keeping channel views without a resolved workspace free of unnecessary store subscriptions.
 */
export function WorkspaceChannelSessionBindings({
  workspacePath,
  peers,
  detach,
  rebind,
  defaultSessionId,
  onDefaultSessionChange,
  variant = 'compact',
}: {
  workspacePath: string;
  peers?: ActiveSessionData[];
  detach?: Detach;
  rebind?: Rebind;
  defaultSessionId?: string;
  onDefaultSessionChange?: DefaultSessionChange;
  variant?: 'compact' | 'card';
}) {
  const workspacePaths = useMemo(() => [workspacePath], [workspacePath]);
  const taskCenterData = usePassiveWorkspaceSessions(workspacePaths);
  const bindableSessions = useMemo(
    () => filterBindableChannelSessions(taskCenterData.sessions, workspacePath),
    [taskCenterData.sessions, workspacePath],
  );

  return (
    <ChannelSessionBindings
      variant={variant}
      peers={peers}
      detach={detach}
      rebind={rebind}
      availableSessions={bindableSessions}
      defaultSessionId={defaultSessionId}
      onDefaultSessionChange={onDefaultSessionChange}
    />
  );
}
