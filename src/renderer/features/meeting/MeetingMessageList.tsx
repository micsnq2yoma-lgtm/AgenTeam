import { memo, useEffect, useRef } from 'react';
import {
  AlertIcon,
  ClockIcon,
  ExternalIcon,
  LoaderIcon,
  SuccessIcon,
  WarningIcon,
} from '@/components/icons';
import Markdown from '@/components/Markdown';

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

export interface MeetingThinkingSpeaker {
  id: string;
  name: string;
  teamName?: string;
}

export interface MeetingMessageListProps {
  messages: readonly MeetingTimelineMessage[];
  /** Session IDs currently reporting `running` activity from Rust SessionActivityRegistry. */
  runningSessionIds?: ReadonlySet<string>;
  /** True when the meeting assistant (公公) is currently streaming / thinking without final text yet. */
  eunuchThinking?: boolean;
  /** Dispatched ministers/members currently thinking in this meeting round. */
  thinkingSpeakers?: readonly MeetingThinkingSpeaker[];
  onOpenSession?: (sessionId: string) => void;
}

function formatShortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** Strip both paired and unclosed <thinking> blocks defensively so meeting chat only shows final prose. */
function stripThinkingTags(raw: string): string {
  return raw
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<thinking>[\s\S]*$/i, '')
    .trim();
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
  eunuchThinking = false,
  thinkingSpeakers = [],
  onOpenSession,
}: MeetingMessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const visibleMessages = messages.filter((msg) => {
    if (msg.role === 'user') {
      const parsed = parseLeadingSystemReminder(msg.content);
      if (parsed.hasReminder && parsed.kind === MEETING_CONTEXT_TAG && !parsed.visibleText) {
        return false;
      }
      return true;
    }
    // Hide assistant messages that only contained thinking/tool blocks with no final text yet
    return stripThinkingTags(msg.content).length > 0;
  });

  const activeThinkingList: MeetingThinkingSpeaker[] = [];
  if (eunuchThinking) {
    activeThinkingList.push({ id: 'eunuch', name: '公公（会议助理）' });
  }
  for (const speaker of thinkingSpeakers) {
    if (!activeThinkingList.some((item) => item.id === speaker.id)) {
      activeThinkingList.push(speaker);
    }
  }

  const lastMessageLength = visibleMessages.at(-1)?.content.length ?? 0;

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [visibleMessages.length, activeThinkingList.length, lastMessageLength]);

  if (visibleMessages.length === 0 && activeThinkingList.length === 0) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-sm text-[var(--ink-muted)]"
        data-testid="meeting-empty-state"
      >
        <span className="font-medium text-[var(--ink-secondary)]">智能体会议</span>
        <span className="text-xs text-[var(--ink-muted)]">
          点击大殿大臣或右侧成员即可 @，或使用下方快捷按钮发起议事
        </span>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-6 pb-4 pt-5"
      data-testid="meeting-message-list"
    >
      {visibleMessages.map((msg) => {
        if (msg.role === 'user') {
          const parsed = parseLeadingSystemReminder(msg.content);
          const displayText = parsed.hasReminder ? parsed.visibleText : msg.content;
          const dispatches =
            msg.meetingMeta?.kind === 'user-message' ? msg.meetingMeta.dispatches : [];

          return (
            <div key={msg.id} className="flex flex-col items-end gap-1.5" data-testid="meeting-user-message">
              <div className="user-message-bubble max-w-[78%] whitespace-pre-wrap rounded-2xl rounded-tr-sm px-3.5 py-2.5 text-sm leading-relaxed">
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
        const speakerName = agentMeta ? agentMeta.speakerName : '公公（会议助理）';
        const teamName = agentMeta?.teamName;
        const sourceSessionId = agentMeta?.sourceSessionId;
        const isError = agentMeta?.status === 'error';
        const cleanContent = stripThinkingTags(msg.content);

        return (
          <div
            key={msg.id}
            className="flex max-w-[82%] flex-col items-start gap-1.5"
            data-testid={isAgentReply ? 'meeting-agent-reply' : 'meeting-assistant-reply'}
          >
            <div className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
              <span className="font-semibold text-[var(--accent)]">{speakerName}</span>
              {teamName && (
                <span className="rounded-full border border-[var(--line)] bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]">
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
              className={`rounded-xl border px-3.5 py-2.5 text-sm leading-relaxed ${
                isError
                  ? 'border-red-500/30 bg-red-500/5 text-red-600 dark:text-red-400'
                  : 'border-[var(--line)] bg-[var(--paper-elevated)] text-[var(--ink)]'
              }`}
            >
              <Markdown compact>{cleanContent}</Markdown>
            </div>
          </div>
        );
      })}

      {activeThinkingList.map((speaker) => (
        <div
          key={`thinking-${speaker.id}`}
          className="flex max-w-[82%] flex-col items-start gap-1.5"
          data-testid="meeting-thinking-bubble"
          data-thinking-speaker={speaker.id}
        >
          <div className="flex items-center gap-2 text-xs">
            <span className="font-semibold text-[var(--accent)]">{speaker.name}</span>
            {speaker.teamName && (
              <span className="rounded-full border border-[var(--line)] bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-secondary)]">
                {speaker.teamName}
              </span>
            )}
            <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-semibold text-[var(--accent)]">
              思考中
            </span>
          </div>
          <div className="meeting-thinking-bubble" aria-label="思考中">
            <span className="meeting-thinking-dot" />
            <span className="meeting-thinking-dot" />
            <span className="meeting-thinking-dot" />
          </div>
        </div>
      ))}
    </div>
  );
});
