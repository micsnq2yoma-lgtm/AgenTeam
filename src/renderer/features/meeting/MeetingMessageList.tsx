import { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  ExternalIcon,
  LoaderIcon,
  QuoteIcon,
  SuccessIcon,
  TrashIcon,
  WarningIcon,
} from '@/components/icons';
import type { AttachmentPreviewItem } from '@/components/AttachmentPreviewList';
import { MeetingImages } from './MeetingImages';
import Markdown from '@/components/Markdown';
import { copyPlainText } from '@/utils/clipboard';

import {
  parseLeadingSystemReminder,
  MEETING_CONTEXT_TAG,
} from '../../../shared/systemReminder';
import type {
  MeetingDispatchRecord,
  MeetingMessageMeta,
} from '../../../shared/types/meeting';
import emperorHeadAvatar from './assets/emperor-head.png';
import eunuchHeadAvatar from './assets/eunuch-head.png';
import ministerHeadAvatar from '@/assets/brand/minister-head.png';

export interface MeetingTimelineMessage {
  attachments?: AttachmentPreviewItem[];
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  clientRequestId?: string;
  optimisticStatus?: 'sending' | 'confirmed' | 'failed';
  meetingMeta?: MeetingMessageMeta;
}

export interface MeetingQuoteTarget {
  messageId: string;
  senderName: string;
  content: string;
  preview: string;
}

export interface MeetingThinkingSpeaker {
  id: string;
  name: string;
  teamName?: string;
}

export interface MeetingMentionSpeakerInfo {
  speakerName: string;
  teamName?: string;
  employeeId?: string;
  sourceSessionId?: string;
  isEunuch?: boolean;
}

export interface MeetingMessageListProps {
  messages: readonly MeetingTimelineMessage[];
  /** Session IDs currently reporting `running` activity from Rust SessionActivityRegistry. */
  runningSessionIds?: ReadonlySet<string>;
  /** True when the meeting assistant (公公) is currently streaming / thinking without final text yet. */
  eunuchThinking?: boolean;
  /** Dispatched ministers/members currently thinking in this meeting round. */
  thinkingSpeakers?: readonly MeetingThinkingSpeaker[];
  /** Measured height of the floating MeetingComposer overlay; converted to bottom scroll clearance. */
  bottomPaddingPx?: number | null;
  onOpenSession?: (sessionId: string) => void;
  onQuoteMessage?: (quote: MeetingQuoteTarget) => void;
  onDeleteFailedMessage?: (messageId: string) => void;
  onMentionSpeaker?: (speaker: MeetingMentionSpeakerInfo) => void;
  /** Optional reference clock for deterministic time-divider formatting in tests. */
  now?: Date;
}

const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;
const SAME_SPEAKER_GROUP_GAP_MS = 2 * 60 * 1000;
const SPEAKER_AVATAR_TONE_COUNT = 6;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseValidDate(iso?: string): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate()
  );
}

export const MEETING_MESSAGE_MIN_BOTTOM_PADDING_PX = 144;

export function resolveMeetingMessageBottomPaddingPx(composerHeight?: number | null): number {
  const measured = typeof composerHeight === 'number' && Number.isFinite(composerHeight) && composerHeight > 0
    ? composerHeight
    : MEETING_MESSAGE_MIN_BOTTOM_PADDING_PX;
  return Math.max(MEETING_MESSAGE_MIN_BOTTOM_PADDING_PX, Math.ceil(measured));
}

export function formatMeetingTimestamp(iso: string): string {
  const date = parseValidDate(iso);
  if (!date) return '';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

export function formatMeetingInlineTime(iso?: string): string {
  const date = parseValidDate(iso);
  if (!date) return '';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function formatMeetingTimeDivider(iso?: string, referenceDate?: Date): string {
  const date = parseValidDate(iso);
  if (!date) return '';
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const ref = referenceDate ?? date;
  if (isSameCalendarDay(date, ref)) {
    return hhmm;
  }
  const yesterday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1);
  if (isSameCalendarDay(date, yesterday)) {
    return `昨天 ${hhmm}`;
  }
  if (date.getFullYear() === ref.getFullYear()) {
    return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
  }
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
}

export function shouldShowTimeDivider(prevIso?: string, currIso?: string): boolean {
  const curr = parseValidDate(currIso);
  if (!curr) return false;
  const prev = parseValidDate(prevIso);
  if (!prev) return true;
  if (!isSameCalendarDay(prev, curr)) return true;
  return Math.abs(curr.getTime() - prev.getTime()) >= TIME_DIVIDER_GAP_MS;
}

function getMessageSpeakerIdentity(msg: MeetingTimelineMessage): string {
  if (msg.role === 'user') return 'user:emperor';
  if (msg.meetingMeta?.kind === 'agent-reply') {
    const idPart = msg.meetingMeta.sourceSessionId || msg.meetingMeta.employeeId || msg.meetingMeta.speakerName;
    const teamPart = msg.meetingMeta.teamName || '';
    return `agent:${idPart}:${teamPart}`;
  }
  return 'assistant:eunuch';
}

export function shouldGroupWithPrevious(
  prev: MeetingTimelineMessage | undefined,
  curr: MeetingTimelineMessage,
  hasTimeDivider: boolean,
): boolean {
  if (!prev || hasTimeDivider) return false;
  if (prev.role !== curr.role) return false;
  if (getMessageSpeakerIdentity(prev) !== getMessageSpeakerIdentity(curr)) return false;
  const prevDate = parseValidDate(prev.timestamp);
  const currDate = parseValidDate(curr.timestamp);
  if (!prevDate || !currDate) return false;
  const diffMs = currDate.getTime() - prevDate.getTime();
  return diffMs >= 0 && diffMs <= SAME_SPEAKER_GROUP_GAP_MS;
}

export function pickSpeakerAvatarTone(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % SPEAKER_AVATAR_TONE_COUNT;
  return `meeting-avatar--tone-${index}`;
}

export function buildMeetingQuotePreview(raw: string, maxChars = 120): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

function MeetingMessageActionButtons({
  messageId,
  senderName,
  content,
  onQuoteMessage,
}: {
  messageId: string;
  senderName: string;
  content: string;
  onQuoteMessage?: (quote: MeetingQuoteTarget) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await copyPlainText(content);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      console.warn('[MeetingMessageList] Failed to copy message:', error);
    }
  }, [content]);

  return (
    <>
      {onQuoteMessage && (
        <button
          type="button"
          aria-label="引用"
          title="引用"
          onClick={() =>
            onQuoteMessage({
              messageId,
              senderName,
              content,
              preview: buildMeetingQuotePreview(content),
            })
          }
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
          data-testid="meeting-quote-button"
        >
          <QuoteIcon className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        type="button"
        aria-label={copied ? '已复制' : '复制'}
        title={copied ? '已复制' : '复制'}
        onClick={() => void handleCopy()}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        data-testid="meeting-copy-button"
        data-copied={copied ? 'true' : 'false'}
      >
        {copied ? <CheckIcon className="h-3.5 w-3.5 text-[var(--accent)]" /> : <CopyIcon className="h-3.5 w-3.5" />}
      </button>
    </>
  );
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
  bottomPaddingPx = null,
  onOpenSession,
  onQuoteMessage,
  onDeleteFailedMessage,
  onMentionSpeaker,
  now,
}: MeetingMessageListProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const bottomPadding = resolveMeetingMessageBottomPaddingPx(bottomPaddingPx);
  const [mountNow] = useState<Date>(() => new Date());
  const effectiveNow = now ?? mountNow;

  const visibleMessages = messages.filter((msg) => {
    if (msg.role === 'user') {
      const parsed = parseLeadingSystemReminder(msg.content);
      if (parsed.hasReminder && parsed.kind === MEETING_CONTEXT_TAG && !parsed.visibleText) {
        return false;
      }
      return true;
    }
    // Hide assistant messages that only contained thinking/tool blocks with no final text yet
    return Boolean(msg.attachments?.length) || stripThinkingTags(msg.content).length > 0;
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

  const scrollToBottomIfStuck = useCallback(() => {
    if (!stickToBottomRef.current) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  // Follow initial load and appended messages only while the user is stuck to
  // the bottom; scrolling up to read history must never be yanked back down.
  useEffect(() => {
    scrollToBottomIfStuck();
  }, [scrollToBottomIfStuck, visibleMessages.length, activeThinkingList.length, lastMessageLength]);

  // Keep the last message fully visible when the floating composer grows
  // (multiline input, mention chips, quote bar), but never yank a user who
  // deliberately scrolled up to read history.
  useEffect(() => {
    scrollToBottomIfStuck();
  }, [bottomPadding, scrollToBottomIfStuck]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  }, []);

  if (visibleMessages.length === 0 && activeThinkingList.length === 0) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center text-sm text-[var(--ink-muted)]"
        style={{ paddingBottom: bottomPadding }}
        data-testid="meeting-empty-state"
      >
        <span className="font-medium text-[var(--ink-secondary)]">智能体会议</span>
        <span className="text-xs text-[var(--ink-muted)]">
          输入 @ 或点击大臣、公公选人
        </span>
      </div>
    );
  }

  return (
    <div
      ref={scrollRef}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-5"
      style={{ paddingBottom: `${bottomPadding}px` }}
      onScroll={handleScroll}
      data-bottom-padding={bottomPadding}
      data-testid="meeting-message-list"
    >
      <div
        className="mx-auto flex w-full max-w-3xl flex-col px-3"
        data-testid="meeting-message-list-inner"
      >

        {visibleMessages.map((msg, index) => {
          const prevMsg = index > 0 ? visibleMessages[index - 1] : undefined;
          const showDivider = shouldShowTimeDivider(prevMsg?.timestamp, msg.timestamp);
          const dividerLabel = showDivider ? formatMeetingTimeDivider(msg.timestamp, effectiveNow) : '';
          const isGrouped = shouldGroupWithPrevious(prevMsg, msg, showDivider);
          const fullTimestamp = formatMeetingTimestamp(msg.timestamp);
          const inlineTime = formatMeetingInlineTime(msg.timestamp);
          const rowSpacingClass = index === 0 || showDivider ? '' : isGrouped ? 'mt-1.5' : 'mt-4';
          const dividerSpacingClass = index === 0 ? 'mb-3 flex justify-center' : 'my-3 flex justify-center';

          if (msg.role === 'user') {
            const parsed = parseLeadingSystemReminder(msg.content);
            const displayText = parsed.hasReminder ? parsed.visibleText : msg.content;
            const dispatches = msg.meetingMeta?.kind === 'user-message' ? msg.meetingMeta.dispatches : [];
            const optimisticStatus = msg.optimisticStatus ?? 'confirmed';

            return (
              <div key={msg.clientRequestId ?? (msg.meetingMeta?.kind === 'user-message' ? msg.meetingMeta.clientRequestId : msg.id)} className={rowSpacingClass}>
                {showDivider && dividerLabel && (
                  <div className={dividerSpacingClass} data-testid="meeting-time-divider">
                    <span className="meeting-time-pill">{dividerLabel}</span>
                  </div>
                )}
                <div
                  className="group flex flex-col items-end"
                  data-testid="meeting-user-message"
                  data-optimistic-status={optimisticStatus}
                  data-grouped={isGrouped ? 'true' : 'false'}
                >
                  <div className="flex w-full max-w-[85%] items-start justify-end gap-2.5">
                    <div className="flex min-w-0 flex-col items-end">
                      <div
                        className={`user-message-bubble meeting-bubble-right ${isGrouped ? '' : 'has-tail'} px-4 py-2.5 text-sm leading-relaxed ${
                          optimisticStatus === 'failed' ? 'ring-1 ring-[var(--error)]/40' : ''
                        }`}
                      >
                        {!!msg.attachments?.length && <MeetingImages attachments={msg.attachments} />}
                        <div className="whitespace-pre-wrap break-words">{displayText}</div>
                      </div>

                      <div
                        className="mt-1 flex flex-wrap items-center justify-end gap-1.5 text-xs text-[var(--ink-subtle)]"
                        data-testid="meeting-user-footer"
                      >
                        {optimisticStatus === 'failed' && (
                          <div className="inline-flex items-center gap-1.5" data-failed-message-controls={msg.id}>
                            <span
                              className="inline-flex items-center gap-1 font-medium text-[var(--error)]"
                              data-testid="meeting-user-send-failed"
                            >
                              <AlertIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span>发送失败</span>
                            </span>
                            {onDeleteFailedMessage && (
                              <button
                                type="button"
                                data-delete-failed-message={msg.id}
                                data-testid="meeting-delete-failed-message"
                                aria-label="删除发送失败的消息"
                                title="删除发送失败的消息"
                                onClick={() => onDeleteFailedMessage(msg.id)}
                                className="failed-message-delete-pill inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--error)]"
                              >
                                <TrashIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                                <span>删除</span>
                              </button>
                            )}
                          </div>
                        )}
                        {inlineTime && (
                          <span
                            className="tabular-nums"
                            title={fullTimestamp}
                            data-testid="meeting-user-timestamp"
                          >
                            {inlineTime}
                          </span>
                        )}
                        {optimisticStatus === 'sending' && (
                          <span
                            className="inline-flex items-center gap-1 text-[var(--ink-muted)]"
                            data-testid="meeting-user-sending"
                          >
                            <LoaderIcon className="h-3 w-3 animate-spin" />
                            <span>发送中…</span>
                          </span>
                        )}
                        <div
                          className={`inline-flex items-center gap-0.5 transition-opacity duration-150 ${
                            optimisticStatus === 'failed'
                              ? 'opacity-100'
                              : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
                          }`}
                        >
                          <MeetingMessageActionButtons
                            messageId={msg.id}
                            senderName="我"
                            content={displayText || '[图片]'}
                            onQuoteMessage={onQuoteMessage}
                          />
                        </div>
                      </div>

                      {dispatches.length > 0 && (
                        <div
                          className="mt-1.5 flex flex-wrap justify-end gap-1.5"
                          data-testid="meeting-dispatch-badges"
                        >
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

                    {isGrouped ? (
                      <div className="w-[38px] shrink-0" aria-hidden="true" data-testid="meeting-avatar-spacer" />
                    ) : (
                      <div
                        className="meeting-avatar meeting-avatar--emperor"
                        title="皇上（你）"
                        data-testid="meeting-user-avatar"
                      >
                        <img src={emperorHeadAvatar} alt="皇上" />
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          }

          const cleanContent = stripThinkingTags(msg.content);

          if (msg.meetingMeta?.kind === 'agent-reply') {
            const meta = msg.meetingMeta;
            const isError = meta.status === 'error';
            const avatarTone = pickSpeakerAvatarTone(meta.teamName || meta.speakerName);

            return (
              <div key={msg.id} className={rowSpacingClass}>
                {showDivider && dividerLabel && (
                  <div className={dividerSpacingClass} data-testid="meeting-time-divider">
                    <span className="meeting-time-pill">{dividerLabel}</span>
                  </div>
                )}
                <div
                  className="group flex items-start gap-2.5"
                  data-testid="meeting-agent-reply"
                  data-grouped={isGrouped ? 'true' : 'false'}
                >
                  {isGrouped ? (
                    <div className="w-[38px] shrink-0" aria-hidden="true" data-testid="meeting-avatar-spacer" />
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        onMentionSpeaker?.({
                          speakerName: meta.speakerName,
                          teamName: meta.teamName,
                          employeeId: meta.employeeId,
                          sourceSessionId: meta.sourceSessionId,
                          isEunuch: false,
                        })
                      }
                      className={`meeting-avatar ${avatarTone}`}
                      title={`点击 @ ${meta.speakerName}`}
                      aria-label={`点击 @ ${meta.speakerName}`}
                      data-testid="meeting-speaker-avatar"
                    >
                      <img src={ministerHeadAvatar} alt={meta.speakerName} />
                    </button>
                  )}

                  <div className="flex min-w-0 max-w-[85%] flex-1 flex-col items-start">
                    {!isGrouped && (
                      <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-semibold text-[var(--ink)]">{meta.speakerName}</span>
                        {meta.teamName && (
                          <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                            {meta.teamName}
                          </span>
                        )}
                        {isError && (
                          <span className="rounded-full bg-red-500/10 px-2 py-0.5 text-xs text-red-600 dark:text-red-400">
                            状态异常
                          </span>
                        )}
                        {inlineTime && (
                          <span
                            className="tabular-nums text-[var(--ink-subtle)]"
                            title={fullTimestamp}
                            data-testid="meeting-reply-timestamp"
                          >
                            {inlineTime}
                          </span>
                        )}
                        {meta.sourceSessionId && onOpenSession && (
                          <button
                            type="button"
                            onClick={() => onOpenSession(meta.sourceSessionId!)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                            data-testid="meeting-jump-session"
                          >
                            <span>查看会话</span>
                            <ExternalIcon className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    )}

                    <div
                      className={`meeting-bubble-left ${isGrouped ? '' : 'has-tail'} ${
                        isError
                          ? 'meeting-bubble-left--error'
                          : 'border-[var(--line)] bg-[var(--paper-elevated)]'
                      } max-w-full border px-4 py-2.5 text-sm leading-relaxed text-[var(--ink)]`}
                    >
                      <div className="min-w-0">
                        {!!msg.attachments?.length && <MeetingImages attachments={msg.attachments} />}
                        {cleanContent && <Markdown compact>{cleanContent}</Markdown>}
                      </div>
                    </div>

                    <div
                      className="mt-1 flex items-center gap-0.5 text-xs text-[var(--ink-subtle)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
                      data-testid="meeting-reply-footer"
                    >
                      <MeetingMessageActionButtons
                        messageId={msg.id}
                        senderName={meta.speakerName}
                        content={cleanContent || '[图片]'}
                        onQuoteMessage={onQuoteMessage}
                      />
                    </div>
                  </div>
                </div>
              </div>
            );
          }

          // Default assistant reply: 公公（会议助理）
          return (
            <div key={msg.id} className={rowSpacingClass}>
              {showDivider && dividerLabel && (
                <div className={dividerSpacingClass} data-testid="meeting-time-divider">
                  <span className="meeting-time-pill">{dividerLabel}</span>
                </div>
              )}
              <div
                className="group flex items-start gap-2.5"
                data-testid="meeting-assistant-reply"
                data-grouped={isGrouped ? 'true' : 'false'}
              >
                {isGrouped ? (
                  <div className="w-[38px] shrink-0" aria-hidden="true" data-testid="meeting-avatar-spacer" />
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      onMentionSpeaker?.({
                        speakerName: '公公（会议助理）',
                        isEunuch: true,
                      })
                    }
                    className="meeting-avatar meeting-avatar--eunuch"
                    title="点击 @ 公公（会议助理）"
                    aria-label="点击 @ 公公（会议助理）"
                    data-testid="meeting-speaker-avatar"
                  >
                    <img src={eunuchHeadAvatar} alt="公公（会议助理）" />
                  </button>
                )}

                <div className="flex min-w-0 max-w-[85%] flex-1 flex-col items-start">
                  {!isGrouped && (
                    <div className="mb-1 flex items-center gap-2 text-xs">
                      <span className="font-semibold text-[var(--accent)]">公公（会议助理）</span>
                      <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs text-[var(--accent)]">
                        会议助理
                      </span>
                      {inlineTime && (
                        <span
                          className="tabular-nums text-[var(--ink-subtle)]"
                          title={fullTimestamp}
                          data-testid="meeting-reply-timestamp"
                        >
                          {inlineTime}
                        </span>
                      )}
                    </div>
                  )}

                  <div
                    className={`meeting-bubble-left ${isGrouped ? '' : 'has-tail'} max-w-full border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-2.5 text-sm leading-relaxed text-[var(--ink)]`}
                  >
                    <div className="min-w-0">
                      {!!msg.attachments?.length && <MeetingImages attachments={msg.attachments} />}
                      {cleanContent && <Markdown compact>{cleanContent}</Markdown>}
                    </div>
                  </div>

                  <div
                    className="mt-1 flex items-center gap-0.5 text-xs text-[var(--ink-subtle)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100"
                    data-testid="meeting-reply-footer"
                  >
                    <MeetingMessageActionButtons
                      messageId={msg.id}
                      senderName="公公（会议助理）"
                      content={cleanContent || '[图片]'}
                      onQuoteMessage={onQuoteMessage}
                    />
                  </div>
                </div>
              </div>
            </div>
          );
        })}

        {activeThinkingList.map((speaker, idx) => {
          const isEunuch = speaker.id === 'eunuch';
          const avatarSrc = isEunuch ? eunuchHeadAvatar : ministerHeadAvatar;
          const avatarTone = isEunuch
            ? 'meeting-avatar--eunuch'
            : pickSpeakerAvatarTone(speaker.teamName || speaker.name);

          return (
            <div
              key={speaker.id}
              className={`flex items-start gap-2.5 ${visibleMessages.length > 0 || idx > 0 ? 'mt-4' : ''}`}
              data-testid="meeting-thinking-bubble"
              data-thinking-speaker={speaker.id}
            >
              <div className={`meeting-avatar ${avatarTone}`} data-testid="meeting-thinking-avatar">
                <img src={avatarSrc} alt={speaker.name} />
              </div>
              <div className="flex flex-col items-start">
                <div className="mb-1 flex items-center gap-2 text-xs">
                  <span className={`font-semibold ${isEunuch ? 'text-[var(--accent)]' : 'text-[var(--ink)]'}`}>
                    {speaker.name}
                  </span>
                  {speaker.teamName && (
                    <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                      {speaker.teamName}
                    </span>
                  )}
                  <span className="rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs text-[var(--accent)]">
                    思考中
                  </span>
                </div>
                <div className="meeting-thinking-bubble" aria-label={`${speaker.name} 正在思考`}>
                  <span className="meeting-thinking-dot" />
                  <span className="meeting-thinking-dot" />
                  <span className="meeting-thinking-dot" />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
