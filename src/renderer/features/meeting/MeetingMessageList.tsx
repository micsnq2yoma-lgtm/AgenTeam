import { memo } from 'react';
import {
  AlertIcon,
  ClockIcon,
  ExternalIcon,
  HelperIcon,
  LoaderIcon,
  SuccessIcon,
  UserIcon,
  WarningIcon,
} from '@/components/icons';

import {
  parseLeadingSystemReminder,
  MEETING_CONTEXT_TAG,
} from '../../../shared/systemReminder';
import type {
  MeetingDispatchRecord,
  MeetingMessageMeta,
} from '../../../shared/types/meeting';

export interface MeetingTimelineMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  meetingMeta?: MeetingMessageMeta;
}

export interface MeetingMessageListProps {
  messages: readonly MeetingTimelineMessage[];
  /** Session IDs currently reporting `running` activity from Rust SessionActivityRegistry. */
  runningSessionIds?: ReadonlySet<string>;
  onOpenSession?: (sessionId: string) => void;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function resolveDispatchBadge(
  dispatch: MeetingDispatchRecord,
  runningSessionIds?: ReadonlySet<string>,
): { label: string; toneClass: string; icon: 'queued' | 'running' | 'replied' | 'failed' | 'unconfirmed' } {
  if (dispatch.status === 'replied') {
    return {
      label: '已回复',
      toneClass: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
      icon: 'replied',
    };
  }
  if (dispatch.status === 'failed') {
    return {
      label: '失败',
      toneClass: 'border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400',
      icon: 'failed',
    };
  }
  if (dispatch.status === 'unconfirmed') {
    return {
      label: '未确认送达',
      toneClass: 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
      icon: 'unconfirmed',
    };
  }
  if (dispatch.targetSessionId && runningSessionIds?.has(dispatch.targetSessionId)) {
    return {
      label: '处理中',
      toneClass: 'border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-400',
      icon: 'running',
    };
  }
  return {
    label: '排队中',
    toneClass: 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--ink-muted)]',
    icon: 'queued',
  };
}

function StatusIcon({ kind }: { kind: 'queued' | 'running' | 'replied' | 'failed' | 'unconfirmed' }) {
  switch (kind) {
    case 'running':
      return <LoaderIcon className="h-3 w-3 animate-spin" />;
    case 'replied':
      return <SuccessIcon className="h-3 w-3" />;
    case 'failed':
      return <AlertIcon className="h-3 w-3" />;
    case 'unconfirmed':
      return <WarningIcon className="h-3 w-3" />;
    default:
      return <ClockIcon className="h-3 w-3" />;
  }
}

export const MeetingMessageList = memo(function MeetingMessageList({
  messages,
  runningSessionIds,
  onOpenSession,
}: MeetingMessageListProps) {
  const visibleMessages = messages.filter((msg) => {
    if (msg.role !== 'user') return true;
    const parsed = parseLeadingSystemReminder(msg.content);
    if (parsed.hasReminder && parsed.kind === MEETING_CONTEXT_TAG && !parsed.visibleText) {
      return false;
    }
    return true;
  });

  if (visibleMessages.length === 0) {
    return (
      <div
        className="flex flex-1 items-center justify-center text-sm text-[var(--ink-muted)]"
        data-testid="meeting-empty-state"
      >
        智能体会议
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4" data-testid="meeting-message-list">
      {visibleMessages.map((msg) => {
        if (msg.role === 'user') {
          const parsed = parseLeadingSystemReminder(msg.content);
          const displayText = parsed.hasReminder ? parsed.visibleText : msg.content;
          const dispatches =
            msg.meetingMeta?.kind === 'user-message' ? msg.meetingMeta.dispatches : [];

          return (
            <div key={msg.id} className="flex flex-col items-end gap-1.5" data-testid="meeting-user-message">
              <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
                <span>{formatShortTime(msg.timestamp)}</span>
                <span className="inline-flex items-center gap-1 font-medium text-[var(--ink)]">
                  <UserIcon className="h-3.5 w-3.5" />
                  我
                </span>
              </div>
              <div className="max-w-[78%] whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-[var(--accent)] px-4 py-2.5 text-sm text-[var(--on-accent)]">
                {displayText}
              </div>
              {dispatches.length > 0 && (
                <div className="flex max-w-[82%] flex-wrap justify-end gap-1.5" data-testid="meeting-dispatch-badges">
                  {dispatches.map((dispatch) => {
                    const badge = resolveDispatchBadge(dispatch, runningSessionIds);
                    const clickable = Boolean(dispatch.targetSessionId && onOpenSession);
                    return (
                      <button
                        key={dispatch.requestEventId}
                        type="button"
                        disabled={!clickable}
                        title={dispatch.errorMessage || dispatch.displayName}
                        onClick={() => {
                          if (dispatch.targetSessionId && onOpenSession) {
                            onOpenSession(dispatch.targetSessionId);
                          }
                        }}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-opacity ${badge.toneClass} ${clickable ? 'cursor-pointer hover:opacity-80' : 'cursor-default'}`}
                      >
                        <StatusIcon kind={badge.icon} />
                        <span className="font-medium">{dispatch.displayName}</span>
                        <span>· {badge.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        }

        const agentMeta = msg.meetingMeta?.kind === 'agent-reply' ? msg.meetingMeta : null;
        const isAgentReply = agentMeta !== null;
        const speakerName = agentMeta ? agentMeta.speakerName : '会议助理';
        const teamName = agentMeta?.teamName;
        const sourceSessionId = agentMeta?.sourceSessionId;
        const isError = agentMeta?.status === 'error';

        return (
          <div
            key={msg.id}
            className="flex flex-col items-start gap-1.5"
            data-testid={isAgentReply ? 'meeting-agent-reply' : 'meeting-assistant-reply'}
          >
            <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
              <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--paper-inset)] text-[var(--ink)]">
                <HelperIcon className="h-3.5 w-3.5" />
              </span>
              <span className="font-medium text-[var(--ink)]">{speakerName}</span>
              {teamName && (
                <span className="rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                  {teamName}
                </span>
              )}
              <span>{formatShortTime(msg.timestamp)}</span>
              {sourceSessionId && onOpenSession && (
                <button
                  type="button"
                  onClick={() => onOpenSession(sourceSessionId)}
                  className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                  data-testid="meeting-jump-session"
                >
                  <span>查看会话</span>
                  <ExternalIcon className="h-3 w-3" />
                </button>
              )}
            </div>
            <div
              className={`max-w-[82%] whitespace-pre-wrap rounded-2xl rounded-tl-sm border px-4 py-2.5 text-sm ${
                isError
                  ? 'border-red-500/30 bg-red-500/5 text-red-600 dark:text-red-400'
                  : 'border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink)]'
              }`}
            >
              {msg.content}
            </div>
          </div>
        );
      })}
    </div>
  );
});
