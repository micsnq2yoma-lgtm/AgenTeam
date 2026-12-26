import { AGENT_MENTIONS_TAG } from "../../shared/agentMentions";
import { SESSION_REFERENCES_TAG } from "../../shared/sessionMentions";
import AsyncQuestionCard from '@/components/AsyncQuestionCard';
import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertIcon,
  ChevronDownIcon,
  CopyIcon,
  CheckIcon,
  UndoIcon,
  GitBranchIcon,
  DownloadIcon,
  FlagIcon,
  QuoteIcon,
  TrashIcon,
} from '@/components/icons';
import { useTranslation } from 'react-i18next';

import { track } from '@/analytics';
import AttachmentPreviewList from '@/components/AttachmentPreviewList';
import BlockGroup from '@/components/BlockGroup';
import { TurnProcessHeader, TurnProcessSegment } from '@/components/TurnProcessSection';
import { projectCitationMarkdown, type CitationSources } from '@/utils/runtimeCitations';
import Markdown from '@/components/Markdown';
import { useToastOptional } from '@/components/Toast';
import WidgetRenderer from '@/components/tools/WidgetRenderer';
import { parseWidgetTags, hasWidgetTags } from '@/components/tools/widgetTagParser';
import Tip from '@/components/Tip';
import { hasRunningSubagentCall } from '@/components/tools/subagentActivity';
import ToolAttachmentGallery from '@/components/tools/ToolAttachmentGallery';
import { TurnArtifactCards } from '@/components/TurnArtifactCards';
import { PeerReviewDecisionCard } from '@/features/peer-review/PeerReviewDecisionCard';
import { TurnFileEditSummary } from '@/components/TurnFileEditSummary';
import ImDeliveryReceiptBadge from '@/components/ImDeliveryReceiptBadge';
import type { ImDeliveryReceipt } from '@/hooks/useImDeliveryReceipts';
import { useNotifyRowLayoutChanged } from '@/context/ChatRowLayoutContext';
import { buildReplyMarkdown, downloadMarkdown, localDateStr } from '@/utils/markdownExport';
import { formatDuration, formatTokens } from '@/utils/formatTokens';
import { sanitizeAssistantChannelText, sanitizeAssistantStreamingText } from '../../shared/silentReply';
import { userTimelineDisplay, silentRun, silentReplyDisplay, visibleAssistantBlocks } from '@/utils/chatTimelineRows';
import { groupContentBlocksForDisplay, isToolContentBlock } from '@/utils/contentBlockDisplay';
import { copyPlainText } from '@/utils/clipboard';
import { parseChannelPrefixedLabel } from '@/utils/taskCenterUtils';
import { useImagePreview } from '@/context/ImagePreviewContext';
import type { ContentBlock, Message as MessageType } from '@/types/chat';
import { getSourceLabel } from '../../shared/types/im';
import {
  channelConnection,
  FLOATING_BALL_CONTEXT_TAG,
  PROVIDER_HANDOFF_TAG,
  GOAL_CONTEXT_TAG,
  GOAL_CONTINUATION_TAG,
  SESSION_EVENT_TAG,
  SPACE_ISSUE_CONTEXT_TAG,
  TASK_COMMENT_TAG,
} from '../../shared/systemReminder';
import {
  QUOTED_MESSAGE_TAG,
} from '../../shared/quotedMessage';

interface MessageProps {
  message: MessageType;
  citationSources?: CitationSources;
  isLoading?: boolean;
  getQueryElapsedSeconds?: () => number;
  onRewind?: (messageId: string) => void;
  onRetry?: (assistantMessageId: string) => void;
  onFork?: (assistantMessageId: string) => void;
  onQuote?: (message: MessageType) => void;
  onPromoteToMatter?: (message: MessageType) => void;
  onJumpToMessage?: (messageId: string) => void;
  onDeleteFailedMessage?: (messageId: string) => void;
  imDeliveryReceipts?: readonly ImDeliveryReceipt[];
  onRetryImDelivery?: (messageId: string, channelId: string) => void | Promise<void>;
  /** Slot rendered after the BlockGroup containing ExitPlanMode tool */
  exitPlanModeSlot?: ReactNode;
  initialUserCollapsed?: boolean;
}

/**
 * Format timestamp to "YYYY-MM-DD HH:mm:ss"
 */
function formatTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function getTurnMetaLabel(message: MessageType, t: (key: string, options?: Record<string, unknown>) => string): string | null {
  const parts: string[] = [];
  const completed = message.completedAt ? new Date(message.completedAt) : null;
  const hasCompletionTime = completed !== null && Number.isFinite(completed.getTime());
  if (hasCompletionTime) {
    const pad = (n: number) => String(n).padStart(2, '0');
    const time = `${pad(completed.getMonth() + 1)}-${pad(completed.getDate())} ${pad(completed.getHours())}:${pad(completed.getMinutes())}`;
    parts.push(t('message.turnCompletedAt', { time }));
  }
  if (typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs > 0) {
    parts.push(t(hasCompletionTime ? 'message.duration' : 'message.turnDuration', { duration: formatDuration(message.durationMs) }));
  }

  const usage = message.usage;
  if (usage) {
    if (usage.inputTokens == null || usage.outputTokens == null) {
      parts.push('NA tokens');
    } else {
      const totalTokens = usage.inputTokens + usage.outputTokens;
      parts.push(`${hasCompletionTime ? formatTokens(totalTokens).replace('K', 'k') : formatTokens(totalTokens)} tokens`);
    }
  }

  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * Compare immutable row identity and the optional render slots/actions.
 */
function areMessagesEqual(prev: MessageProps, next: MessageProps): boolean {
  // Different loading state -> must re-render
  if (prev.isLoading !== next.isLoading || prev.citationSources !== next.citationSources) return false;
  // NOTE: isStreaming was removed from props — rewind button visibility is now
  // controlled via CSS ([data-streaming] selector on the scroll container).
  // This eliminates mass re-renders of ALL N history messages when streaming
  // state changes (~30px × N ≈ 1500+px layout-recalc in long sessions).
  // exitPlanModeSlot — useMemo in MessageList keeps reference stable during streaming
  if (prev.exitPlanModeSlot !== next.exitPlanModeSlot) return false;
  // initialUserCollapsed is consumed only by the initial state of a user row.
  // Once mounted, DOM measurement and explicit user expansion own the state.
  // Callback identities are stable, but optional action presence is row data:
  // Codex rewind/fork availability changes after terminal anchor persistence and
  // across the shared busy/idle operation gate.
  if (Boolean(prev.onRewind) !== Boolean(next.onRewind)) return false;
  if (Boolean(prev.onFork) !== Boolean(next.onFork)) return false;
  if (Boolean(prev.onRetry) !== Boolean(next.onRetry)) return false;
  if (Boolean(prev.onQuote) !== Boolean(next.onQuote)) return false;
  if (Boolean(prev.onPromoteToMatter) !== Boolean(next.onPromoteToMatter)) return false;
  if (Boolean(prev.onJumpToMessage) !== Boolean(next.onJumpToMessage)) return false;
  if (Boolean(prev.onDeleteFailedMessage) !== Boolean(next.onDeleteFailedMessage)) return false;
  if (prev.imDeliveryReceipts !== next.imDeliveryReceipts) return false;
  if (Boolean(prev.onRetryImDelivery) !== Boolean(next.onRetryImDelivery)) return false;

  // Message updates are immutable. Comparing the complete row identity covers
  // attachments and other visible metadata while unchanged history stays cheap.
  return prev.message === next.message;
}

/**
 * Parse SDK local command output tags from user message content.
 * SDK wraps local command output (like /cost, /context) in <local-command-stdout> tags.
 * Returns { isLocalCommand: true, content: string } if found, otherwise { isLocalCommand: false }.
 */
function parseLocalCommandOutput(content: string): { isLocalCommand: boolean; content: string } {
  const match = content.match(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/);
  if (match) {
    return { isLocalCommand: true, content: match[1].trim() };
  }
  return { isLocalCommand: false, content };
}

/**
 * Format local command output for better readability.
 * SDK outputs like /cost already have proper newlines, but contain $ signs
 * that trigger LaTeX math mode in our Markdown renderer (KaTeX).
 * This function escapes $ to prevent unintended math rendering.
 */
function formatLocalCommandOutput(content: string): string {
  // Escape $ signs that trigger LaTeX math mode
  // Example: "$0.0576" -> "\$0.0576"
  return content.replace(/\$/g, '\\$');
}

/**
 * Extract plain text from assistant message content for clipboard copy.
 * Only includes text blocks (excludes thinking/tool content).
 */
function extractAssistantText(content: MessageType['content']): string {
  if (typeof content === 'string') return sanitizeAssistantChannelText(content);
  return visibleAssistantBlocks(content)
    .filter((b): b is ContentBlock & { type: 'text' } => b.type === 'text')
    .map(b => b.text || '')
    .join('\n\n');
}

/**
 * Action bar for assistant messages: copy + retry.
 * Always visible (not hover), left-aligned icon buttons.
 */
function AssistantActions({
  message,
  onRetry,
  onFork,
  onQuote,
  onPromoteToMatter,
  citationSources,
  imDeliveryReceipts,
  onRetryImDelivery,
}: {
  message: MessageType;
  citationSources?: CitationSources;
  onRetry?: (id: string) => void;
  onFork?: (id: string) => void;
  onQuote?: (message: MessageType) => void;
  onPromoteToMatter?: (message: MessageType) => void;
  imDeliveryReceipts?: readonly ImDeliveryReceipt[];
  onRetryImDelivery?: (channelId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation('app');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const exportingRef = useRef(false);
  const toast = useToastOptional();

  useEffect(() => {
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, []);

  const text = extractAssistantText(message.content);
  const presentedText = () => projectCitationMarkdown(text, { sources: citationSources, unavailableLabel: t('markdown.citationUnavailable') });
  const turnMetaLabel = getTurnMetaLabel(message, t);

  const handleExport = async () => {
    // In-flight guard against double-click → duplicate download + toast.
    if (!text.trim() || exportingRef.current) return;
    exportingRef.current = true;
    try {
      track('message_export', {});
      const fileName = t('message.replyFileName', { date: localDateStr() });
      toast?.success(await downloadMarkdown(fileName, buildReplyMarkdown(presentedText())));
    } finally {
      exportingRef.current = false;
    }
  };

  return (
    <div className="group/actions flex min-h-8 opacity-75 transition-opacity hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none w-full items-center gap-1 -ml-2 pt-1">
      <Tip label={copied ? t('message.actions.copied') : t('message.actions.copy')}>
        <button type="button"
          aria-label={t('message.actions.copy')}
          onClick={async () => {
            try {
              await copyPlainText(presentedText());
              track('message_copy', {});
              setCopied(true);
              if (timerRef.current) clearTimeout(timerRef.current);
              timerRef.current = setTimeout(() => setCopied(false), 1500);
            } catch (error) {
              console.warn('[Message] Failed to copy assistant message:', error);
              toast?.error(t('fileActions.copyFailed'));
            }
          }}
          className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
          {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        </button>
      </Tip>
      {onQuote && (
        <Tip label={t('message.actions.quote')}>
          <button type="button"
            data-quote-btn
            aria-label={t('message.actions.quote')}
            onClick={() => onQuote(message)}
            className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
            <QuoteIcon className="size-3.5" />
          </button>
        </Tip>
      )}
      {onPromoteToMatter && (
        <Tip label={t('task:matter.promoteFromMessage', { defaultValue: '转为项目事项' })}>
          <button type="button"
            data-promote-matter-btn
            aria-label={t('task:matter.promoteFromMessage', { defaultValue: '转为项目事项' })}
            onClick={() => onPromoteToMatter(message)}
            className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
            <FlagIcon className="size-3.5" />
          </button>
        </Tip>
      )}
      <Tip label={t('message.actions.exportMarkdown')}>
        <button type="button"
          aria-label={t('message.actions.exportMarkdown')}
          onClick={handleExport}
          className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
          <DownloadIcon className="size-3.5" />
        </button>
      </Tip>
      {onRetry && (
        <Tip label={t('message.actions.retry')}>
          <button type="button"
            aria-label={t('message.actions.retry')}
            onClick={() => onRetry(message.id)}
            className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
            <UndoIcon className="size-3.5" />
          </button>
        </Tip>
      )}
      {onFork && (message.sdkUuid || message.runtimeTurnAnchor) && (
        <Tip label={t('message.actions.fork')}>
          <button type="button"
            aria-label={t('message.actions.fork')}
            onClick={() => onFork(message.id)}
            className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
            <GitBranchIcon className="size-3.5" />
          </button>
        </Tip>
      )}
      <TurnFileEditSummary content={message.content} />
      <ImDeliveryReceiptBadge
        receipts={imDeliveryReceipts}
        onRetry={onRetryImDelivery}
        className="ml-1"
      />
      {turnMetaLabel && (
        <span
          className="ml-2 min-w-0 flex-1 truncate text-xs text-[var(--ink-muted)]/60 opacity-0 transition-opacity duration-150 group-hover/actions:opacity-100 group-focus-within/actions:opacity-100"
          title={turnMetaLabel}
        >
          {turnMetaLabel}
        </span>
      )}
    </div>
  );
}

function channelDot(source: string | undefined, body: string) {
  const platform = source && source !== 'desktop' ? source : channelConnection(body)?.platform;
  switch (platform?.toLowerCase().replace(/^openclaw:/, '').replace(/^openclaw-/, '').replace(/_(private|group)$/, '')) {
    case 'weixin':
    case 'wechat': return 'weixin';
    case 'feishu':
    case 'lark': return 'feishu';
    case 'wecom':
    case 'workwx': return 'wecom';
    default: return 'other';
  }
}

function systemTagLabel(kind: string, t: (key: string) => string): string | null {
  if (kind === 'CHANNEL_CONTEXT') return t('message.systemTags.channelMessage');
  if (kind === 'HEARTBEAT') return t('message.systemTags.heartbeat');
  if (kind === AGENT_MENTIONS_TAG) return t('message.systemTags.agentMentions');
  if (kind === SESSION_REFERENCES_TAG) return t('message.systemTags.sessionReferences');
  if (kind === 'CRON_TASK') return t('message.systemTags.cronTask');
  if (kind === FLOATING_BALL_CONTEXT_TAG) return t('message.systemTags.floatingContext');
  if (kind === SPACE_ISSUE_CONTEXT_TAG) return t('message.systemTags.spaceIssue');
  if (kind === TASK_COMMENT_TAG) return t('message.systemTags.taskComment');
  if (kind === PROVIDER_HANDOFF_TAG) return t('message.systemTags.providerHandoff');
  if (kind === GOAL_CONTINUATION_TAG || kind === GOAL_CONTEXT_TAG) return t('message.systemTags.goalMode');
  return null;
}

function renderWidgetSegments(text: string, isLoading: boolean, unclosedNotice: string, citationSources?: CitationSources): ReactNode {
  const segments = parseWidgetTags(text);
  return segments.map((seg, si) => {
    if (seg.type === 'text') {
      return (
        <div key={`t-${si}`} className="flex justify-start w-full py-1 select-none">
          <div className="ai-message-content w-full max-w-none text-[var(--ink)] select-text">
            <Markdown citationSources={citationSources}>{seg.content}</Markdown>
          </div>
        </div>
      );
    }

    if (!seg.isComplete && !isLoading) {
      return (
        <div key={`w-${si}`} className="w-full" data-testid="unclosed-widget-source">
          <p className="text-sm text-[var(--ink-muted)]">{unclosedNotice}</p>
          <pre className="whitespace-pre-wrap break-words select-text"><code>{seg.raw}</code></pre>
        </div>
      );
    }

    return (
      <div key={`w-${si}`} className="w-full">
        <WidgetRenderer
          widgetCode={seg.code}
          // Parser incompleteness means "more bytes may arrive" only while the turn is live.
          isStreaming={isLoading && !seg.isComplete}
          title={seg.title || 'widget'}
        />
      </div>
    );
  });
}

function attachmentItems(message: MessageType) {
  return message.attachments?.map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    size: attachment.size,
    isImage: attachment.isImage ?? attachment.mimeType.startsWith('image/'),
    previewUrl: attachment.previewUrl,
    footnoteLines: [attachment.relativePath ?? attachment.savedPath].filter(
      (line): line is string => Boolean(line)
    )
  })) ?? [];
}

function SilentProcess({ count, turns, children }: { count: number; turns?: number; children: ReactNode }) {
  const { t } = useTranslation('app');
  const [expanded, setExpanded] = useState(false);
  const notify = useNotifyRowLayoutChanged();
  return (
    <div>
      <button
        type="button"
        aria-expanded={expanded}
        className="inline-flex items-center gap-1 rounded-md py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
        onClick={() => {
          notify(expanded ? 'process-row-collapse' : 'process-row-expand');
          setExpanded(!expanded);
        }}
      >
        {turns ? t('message.silentRun', { turns, ops: count }) : t('message.silentProcess', { count })}
        <ChevronDownIcon className={expanded ? 'h-3 w-3 rotate-180' : 'h-3 w-3'} />
      </button>
      {expanded && children}
    </div>
  );
}

/**
 * Message component with memo optimization.
 * History messages won't re-render when streaming message updates.
 */
const Message = memo(function Message({
  message,
  citationSources,
  isLoading = false,
  getQueryElapsedSeconds,
  onRewind,
  onRetry,
  onFork,
  onQuote,
  onPromoteToMatter,
  onJumpToMessage,
  onDeleteFailedMessage,
  imDeliveryReceipts,
  onRetryImDelivery,
  exitPlanModeSlot,
  initialUserCollapsed = false,
}: MessageProps) {
  const { t } = useTranslation('app');
  const { openPreview } = useImagePreview();
  const toast = useToastOptional();
  const notifyRowLayoutChanged = useNotifyRowLayoutChanged();
  const [copied, setCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [turnProcessExpanded, setTurnProcessExpanded] = useState(false);
  // User message collapse: default collapsed, expand on click (no re-collapse)
  const [userExpanded, setUserExpanded] = useState(false);
  const userContentRef = useRef<HTMLDivElement>(null);
  const [userOverflows, setUserOverflows] = useState(() => initialUserCollapsed);

  // Actions join the terminal commit. Delaying their mount introduces a second
  // height change after the loading footer has already disappeared.
  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // Collapse threshold: 50vh at mount time (no resize reactivity needed — memo prevents re-render)
  const USER_COLLAPSE_HEIGHT = useMemo(() => typeof window !== 'undefined' ? window.innerHeight * 0.5 : 400, []);
  // Measure content height after DOM commit to determine if collapse is needed.
  // Uses rAF to avoid synchronous setState in effect body (react-hooks/set-state-in-effect).
  useEffect(() => {
    if (message.role !== 'user' || userExpanded || userOverflows) return;
    const rafId = requestAnimationFrame(() => {
      const el = userContentRef.current;
      if (el && el.scrollHeight > USER_COLLAPSE_HEIGHT) {
        notifyRowLayoutChanged('user-message-collapse-measured');
        setUserOverflows(true);
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [message.role, userExpanded, userOverflows, USER_COLLAPSE_HEIGHT, notifyRowLayoutChanged]);

  const handleRetryImDelivery = useMemo(
    () =>
      onRetryImDelivery
        ? (channelId: string) => onRetryImDelivery(message.id, channelId)
        : undefined,
    [onRetryImDelivery, message.id],
  );

  if (message.peerReviewCard) return <PeerReviewDecisionCard payload={message.peerReviewCard} />;

  if (message.role === 'user') {
    const display = userTimelineDisplay(message);
    if (!display) return null;
    const { reminder, sessionSendRequest, quotedMessage, hasAttachments, userContent } = display;

    // Detect system injection type from <system-reminder><TAG> wrapper (whitelist)
    const isSessionRequest = reminder.kind === SESSION_EVENT_TAG && Boolean(sessionSendRequest);
    const parsedSessionSource = isSessionRequest && sessionSendRequest?.sourceLabel
      ? parseChannelPrefixedLabel(sessionSendRequest.sourceLabel)
      : null;
    let systemTag: string | null = null;
    if (reminder.kind && reminder.kind !== QUOTED_MESSAGE_TAG && !isSessionRequest) {
      systemTag = systemTagLabel(reminder.kind, t);
    }

    // Check if this is a local command output (like /cost, /context)
    const parsed = parseLocalCommandOutput(userContent);

    // Local command output - render as system info block (left-aligned)
    if (parsed.isLocalCommand) {
      const formattedContent = formatLocalCommandOutput(parsed.content);
      return (
        <div className="flex justify-start w-full py-2 select-none">
          <div className="w-full max-w-none rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)]/50 p-4">
            <div className="text-xs font-medium text-[var(--ink-muted)] mb-2">{t('message.systemInfo')}</div>
            <div className="text-sm text-[var(--ink)] select-text">
              <Markdown>{formattedContent}</Markdown>
            </div>
          </div>
        </div>
      );
    }

    const hasText = userContent.trim().length > 0;
    const imSource = message.metadata?.source;
    const isImMessage = imSource && imSource !== 'desktop';

    return (
      <div className="flex justify-end select-none"
           data-role="user" data-message-id={message.id}>
        <div className="flex w-full flex-col items-end">
          {/* IM source indicator */}
          {isImMessage && (
            <div className="mr-2 mb-1 flex items-center gap-1 text-xs text-[var(--ink-muted)]">
              {imSource?.includes('group') && <span>👥</span>}
              <span>via {getSourceLabel(imSource)}</span>
            </div>
          )}
          {/* 用户与 AI 正文都由 Markdown 默认变体承载 16px/1.7；article 的
              text-base 只负责气泡内非 Markdown prose fallback。 */}
          <div className="group/user-actions flex w-fit max-w-[85%] flex-col items-end">
            <article className={`user-message-bubble relative w-fit max-w-full rounded-2xl px-4 py-3 text-base select-text${message.deliveryStatus === 'failed' ? ' ring-1 ring-[var(--error)]/40' : ''}`}>
              {/* System injection tag badge */}
              {(systemTag || isSessionRequest) && (
                <div className="mb-2 -mt-0.5">
                  {reminder.kind === 'CHANNEL_CONTEXT' ? (
                    <span className="channel-badge text-xs font-medium">
                      <span aria-hidden="true" data-platform={channelDot(imSource, reminder.body)} />
                      {systemTag}
                    </span>
                  ) : isSessionRequest ? (
                    <span
                      data-session-request-badge="true"
                      className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-md bg-[var(--user-bubble-accent-bg)] px-1.5 py-0.5 text-xs font-medium text-[var(--user-bubble-accent-ink)]"
                    >
                      {parsedSessionSource?.brand?.icon ? (
                        <>
                          <span>{t('message.systemTags.sessionRequest')}</span>
                          <span aria-hidden="true">·</span>
                          <img
                            src={parsedSessionSource.brand.icon}
                            alt={parsedSessionSource.brand.label}
                            title={parsedSessionSource.brand.label}
                            draggable={false}
                            data-session-request-channel={parsedSessionSource.channelToken}
                            className="h-3.5 w-3.5 shrink-0 rounded-[3px] object-contain"
                          />
                          <span>{parsedSessionSource.label}</span>
                        </>
                      ) : (
                        <span>
                          {parsedSessionSource
                            ? `${t('message.systemTags.sessionRequest')} · ${parsedSessionSource.label}`
                            : t('message.systemTags.sessionRequest')}
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="inline-block rounded-md bg-[var(--user-bubble-accent-bg)] px-1.5 py-0.5 text-xs font-medium text-[var(--user-bubble-accent-ink)]">
                      {systemTag}
                    </span>
                  )}
                </div>
              )}
              {/* Quoted message reference block */}
              {quotedMessage && (() => {
                const quoteAuthorLabel =
                  quotedMessage.author
                  || (quotedMessage.role === 'assistant'
                    ? t('message.quote.assistant')
                    : t('message.quote.self'));
                const quotePreviewText = quotedMessage.hasImage
                  ? quotedMessage.preview
                    ? `${t('message.quote.imagePlaceholder')} ${quotedMessage.preview}`
                    : t('message.quote.imagePlaceholder')
                  : quotedMessage.preview;
                return (
                  <button
                    type="button"
                    data-quoted-message-block
                    data-quoted-message-id={quotedMessage.messageId}
                    title={t('message.quote.jumpToSource')}
                    onClick={() => onJumpToMessage?.(quotedMessage.messageId)}
                    className="message-quote group/quote mb-2 flex max-w-full cursor-pointer gap-2.5 bg-transparent p-0 text-left text-xs leading-4.5"
                  >
                    <span className="my-0.75 w-0.5 shrink-0 bg-[var(--quote-rule)] transition-colors group-hover/quote:bg-[var(--quote-rule-hover)]" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-[var(--quote-author)]">
                        {quoteAuthorLabel}
                      </span>
                      {quotePreviewText && (
                        <span className="line-clamp-2 wrap-anywhere text-[var(--quote-excerpt)] transition-colors group-hover/quote:text-[var(--quote-author)]">
                          {quotePreviewText}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })()}
              {/* Collapsible content wrapper: max 50vh when collapsed */}
              <div
                ref={userContentRef}
                className={!userExpanded && userOverflows ? 'overflow-hidden' : ''}
                style={!userExpanded && userOverflows ? { maxHeight: `${USER_COLLAPSE_HEIGHT}px` } : undefined}
              >
                {hasAttachments && (
                  <div className={hasText ? 'mb-2' : ''}>
                    <AttachmentPreviewList
                      attachments={attachmentItems(message)}
                      compact
                      cardClassName="border-[var(--user-bubble-line)]"
                      onPreview={openPreview}
                    />
                  </div>
                )}
                {hasText && (
                  <div className="user-message-content text-[var(--user-bubble-ink)]">
                    <Markdown preserveNewlines allowSetextHeadings={false}>{userContent}</Markdown>
                  </div>
                )}
              </div>
              {/* Expand button with gradient fade — gradient overlaps bottom of content */}
              {!userExpanded && userOverflows && (
                <div className="relative z-10 -mx-4 -mb-4 -mt-14">
                  <div className="pointer-events-none h-14 bg-gradient-to-t from-[var(--user-bubble-bg)] to-[var(--user-bubble-bg-a0)]" />
                  <button
                    type="button"
                    onClick={() => {
                      notifyRowLayoutChanged('user-message-expand');
                      setUserExpanded(true);
                    }}
                    className="flex w-full items-center justify-center gap-1 rounded-b-2xl bg-[var(--user-bubble-bg)] py-1.5 text-sm font-medium text-[var(--user-bubble-ink-muted)] transition-colors hover:text-[var(--user-bubble-ink)]"
                  >
                    <ChevronDownIcon className="size-3.5" />
                    {t('message.expand')}
                  </button>
                </div>
              )}
            </article>
            {imDeliveryReceipts && imDeliveryReceipts.length > 0 && (
              <ImDeliveryReceiptBadge
                receipts={imDeliveryReceipts}
                onRetry={handleRetryImDelivery}
                className="mr-2 mt-1"
              />
            )}
            {/* 操作栏：失败态常显「发送失败 + 一键删除轻红胶囊 + 时间/复制」；常规态随气泡局部 hover 或键盘 focus 淡入 */}
            <div
              className={`mr-2 mt-1 flex flex-wrap items-center justify-end gap-2 ${
                message.deliveryStatus === 'failed'
                  ? 'opacity-100'
                  : 'opacity-0 transition-opacity duration-[var(--duration-normal)] motion-reduce:transition-none group-hover/user-actions:opacity-100 group-focus-within/user-actions:opacity-100'
              }`}
            >
              {message.deliveryStatus === 'failed' && (
                <div className="inline-flex items-center gap-1.5" data-failed-message-controls={message.id}>
                  <span
                    className="inline-flex items-center gap-1 text-xs font-medium text-[var(--error)]"
                    data-send-failed-label
                  >
                    <AlertIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>{t('app:tabProvider.sendFailed')}</span>
                  </span>
                  {onDeleteFailedMessage && (
                    <button
                      type="button"
                      data-delete-failed-message={message.id}
                      aria-label={t('message.actions.deleteFailed')}
                      title={t('message.actions.deleteFailed')}
                      onClick={() => onDeleteFailedMessage(message.id)}
                      className="failed-message-delete-pill inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--error)]"
                    >
                      <TrashIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{t('message.actions.delete')}</span>
                    </button>
                  )}
                </div>
              )}
              <span className="mr-1 text-xs text-[var(--ink-muted)]">{formatTimestamp(message.timestamp)}</span>
              {onRewind && !message.deliveryStatus && (
                <span data-rewind-btn>
                  <Tip label={t('message.actions.rewind')}>
                    <button type="button"
                      aria-label={t('message.actions.rewind')}
                      onClick={() => onRewind(message.id)}
                      className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
                      <UndoIcon className="size-3.5" />
                    </button>
                  </Tip>
                </span>
              )}
              {onQuote && !message.deliveryStatus && (
                <Tip label={t('message.actions.quote')}>
                  <button type="button"
                    data-quote-btn
                    aria-label={t('message.actions.quote')}
                    onClick={() => onQuote(message)}
                    className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
                    <QuoteIcon className="size-3.5" />
                  </button>
                </Tip>
              )}
              {onPromoteToMatter && !message.deliveryStatus && (
                <Tip label={t('task:matter.promoteFromMessage', { defaultValue: '转为项目事项' })}>
                  <button type="button"
                    data-promote-matter-btn
                    aria-label={t('task:matter.promoteFromMessage', { defaultValue: '转为项目事项' })}
                    onClick={() => onPromoteToMatter(message)}
                    className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
                    <FlagIcon className="size-3.5" />
                  </button>
                </Tip>
              )}
              <Tip label={copied ? t('message.actions.copied') : t('message.actions.copy')}>
                <button type="button"
                  aria-label={t('message.actions.copy')}
                  onClick={async () => {
                    try {
                      await copyPlainText(userContent);
                      setCopied(true);
                      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
                      copiedTimerRef.current = setTimeout(() => setCopied(false), 1500);
                    } catch (error) {
                      console.warn('[Message] Failed to copy user message:', error);
                      toast?.error(t('fileActions.copyFailed'));
                    }
                  }}
                  className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]">
                  {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                </button>
              </Tip>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Keep the canonical transcript intact for replay and subsequent streaming deltas.
  const run = silentRun(message);
  if (run) {
    return (
      <SilentProcess count={run.ops} turns={run.turns.length}>
        {run.turns.map(turn => (
          <Message key={turn.id} message={turn} citationSources={citationSources} />
        ))}
      </SilentProcess>
    );
  }

  const silent = silentReplyDisplay(message, isLoading);
  if (silent === 'hidden') return null;
  const attachments = message.attachments?.length
    ? <AttachmentPreviewList attachments={attachmentItems(message)} compact onPreview={openPreview} />
    : null;
  if (typeof message.content === 'string' && !silent) {
    const text = isLoading
      ? sanitizeAssistantStreamingText(message.content)
      : sanitizeAssistantChannelText(message.content);
    const hasWidgets = hasWidgetTags(text);
    return (
      <div className="flex justify-start w-full py-2 select-none" data-role="assistant" data-message-id={message.id}>
        <div className="min-w-0 w-full max-w-none">
          {hasWidgets ? (
            <div className="w-full space-y-3">
              {renderWidgetSegments(text, isLoading, t('message.widgetUnclosed'), citationSources)}
            </div>
          ) : (
            /* ai-message-content 标记 host prose 上下文；具体 16px/1.7、零字距和
               各语义块节奏由 Markdown 默认变体统一拥有。三个 assistant 分支
               （string/blocks/widget-segment）与文档预览共用这一条路径。 */
            <div data-chat-block={message.id} className="ai-message-content text-[var(--ink)] select-text">
              {/* Tail-fade only while text is the actively-streaming edge — `streamingTextActive`
                  clears on the text block's content-block-stop, so it doesn't linger during a
                  slow gap before the next block (string-content path). */}
              <Markdown citationSources={citationSources} streaming={isLoading && !!message.streamingTextActive}>{text}</Markdown>
            </div>
          )}
          {!isLoading ? (
            <AssistantActions
              citationSources={citationSources}
              message={message}
              onRetry={onRetry}
              onFork={onFork}
              onQuote={onQuote}
              onPromoteToMatter={onPromoteToMatter}
              imDeliveryReceipts={imDeliveryReceipts}
              onRetryImDelivery={handleRetryImDelivery}
            />
          ) : (
            imDeliveryReceipts && imDeliveryReceipts.length > 0 && (
              <div className="pt-1">
                <ImDeliveryReceiptBadge
                  receipts={imDeliveryReceipts}
                  onRetry={handleRetryImDelivery}
                />
              </div>
            )
          )}
        </div>
      </div>
    );
  }

  const blocks = typeof message.content === 'string' ? [] : message.content;
  const visibleBlocks = silent
    ? blocks.flatMap((block): ContentBlock[] => {
        if (block.type !== 'text') return [block];
        return block.asyncQuestions ? [{ ...block, text: '' }] : [];
      })
    : visibleAssistantBlocks(blocks, isLoading);
  const groupedBlocks = groupContentBlocksForDisplay(visibleBlocks);

  // Determine which BlockGroup is the first and latest active section
  const firstBlockGroupIndex = groupedBlocks.findIndex((item) => Array.isArray(item));
  const lastBlockGroupIndex = groupedBlocks.findLastIndex((item) => Array.isArray(item));
  const allProcessBlocks = firstBlockGroupIndex === -1
    ? []
    : groupedBlocks.flatMap((item) => (Array.isArray(item) ? item : []));
  const hasTrailingVisibleText =
    lastBlockGroupIndex !== -1 &&
    groupedBlocks
      .slice(lastBlockGroupIndex + 1)
      .some((item) => !Array.isArray(item) && item.type === 'text' && Boolean(item.text?.trim()));

  // Check if there are any incomplete blocks (still streaming)
  const hasIncompleteBlocks = blocks.some((block) => {
    if (block.type === 'thinking') {
      return !block.isComplete;
    }
    if (block.type === 'server_tool_use') {
      // Provider tools own their own completion bit. An empty Provider result is
      // still a valid terminal result and must not keep the message streaming.
      return Boolean(block.tool?.isLoading);
    }
    if (block.type === 'tool_use') {
      // Local tools can predate the explicit loading bit, so retain the legacy
      // result fallback for history compatibility.
      const subagentRunning = hasRunningSubagentCall(block.tool);
      return Boolean(block.tool?.isLoading) || subagentRunning || !block.tool?.result;
    }
    return false;
  });

  const isAssistantStreaming = isLoading && hasIncompleteBlocks;

  // Find the LAST BlockGroup containing ExitPlanMode for slot placement.
  // Only the last one gets the slot — avoids duplicates when reject → re-plan
  // produces multiple ExitPlanMode tool calls in the same message.
  const exitPlanModeGroupIndex = exitPlanModeSlot
    ? groupedBlocks.findLastIndex(item =>
        Array.isArray(item) && item.some(
          block => (block.type === 'tool_use' || block.type === 'server_tool_use')
            && block.tool?.name === 'ExitPlanMode'
        )
      )
    : -1;

  return (
    <div className="flex justify-start select-none" data-role="assistant" data-message-id={message.id}>
      <div className="min-w-0 w-full">
        <article className="min-w-0 w-full py-2 leading-[1.7]">
          <div className="space-y-3">
            {attachments}
            {groupedBlocks.map((item, index) => {
              // Single text block — may contain <widget> tags for inline rendering
              if (!Array.isArray(item)) {
                if (item.type === 'text' && item.asyncQuestions) {
                  return <div key={index} className="w-full">
                    {item.text && <Markdown citationSources={citationSources}>{item.text}</Markdown>}
                    <AsyncQuestionCard questions={item.asyncQuestions} />
                  </div>;
                }
                if (item.type === 'text' && item.text) {
                  // Check for <widget> tags in the text
                  if (hasWidgetTags(item.text)) {
                    return (
                      <div key={index} className="w-full space-y-3">
                        {renderWidgetSegments(item.text, isLoading, t('message.widgetUnclosed'), citationSources)}
                      </div>
                    );
                  }
                  // Plain text — no widget tags. The tail-fade applies only to the
                  // actively-streaming edge: last block of a still-loading message AND
                  // `streamingTextActive` (set on text deltas, cleared on the text block's
                  // content-block-stop). The flag is the key guard — once the model finishes
                  // this text (moved to next tool/thinking, or a slow gap), the fade clears
                  // even though the turn is still loading. Without it the last chars linger faded.
                  return (
                    <div
                      key={index}
                      className="flex justify-start w-full py-1 select-none"
                    >
                      <div data-chat-block={item.id} className="ai-message-content min-w-0 w-full max-w-none text-[var(--ink)] select-text">
                        <Markdown citationSources={citationSources} streaming={isLoading && index === groupedBlocks.length - 1 && !!message.streamingTextActive}>{item.text}</Markdown>
                      </div>
                    </div>
                  );
                }
                return null;
              }

              // Group of thinking/tool blocks
              const isLatestActiveSection = index === lastBlockGroupIndex;
              // Hoist rich-media attachments OUT of the collapsible tool window
              // (BlockGroup → ProcessRow) into the message flow, so generated
              // audio / image render as standalone, always-visible cards in the
              // conversation rather than buried inside the folded tool body
              // (PRD 0.2.30 bug). Sub-agent (Task) attachments live on
              // subagentCalls and are rendered inside TaskTool — not here — so
              // pulling top-level `tool.attachments` never double-renders them.
              //
              // #293 — only ARTIFACT media (deliverables: generated images/audio)
              // is hoisted into the flow. PROCESS media (Playwright / computer-use
              // screenshots — the AI's "eyes") stays inside the folded tool row
              // (rendered by ProcessRow), so a 30-screenshot browse run doesn't
              // flood the conversation. Missing field = artifact (old data).
              const groupAttachments = item.flatMap((b) =>
                (b.type === 'tool_use' || b.type === 'server_tool_use')
                  ? (b.tool?.attachments ?? []).filter((a) => a.presentation !== 'process')
                  : []
              );
              const toolCount = silent ? item.filter(isToolContentBlock).length : 0;
              const showTurnHeader = !silent && index === firstBlockGroupIndex && allProcessBlocks.length > 0;
              return (
                <Fragment key={`group-${index}`}>
                  {silent ? (
                    toolCount > 0 ? (
                      <SilentProcess count={toolCount}>
                        <BlockGroup
                          blocks={item}
                          messageId={message.id}
                          isLatestActiveSection={isLatestActiveSection}
                          isStreaming={isAssistantStreaming}
                        />
                      </SilentProcess>
                    ) : (
                      <BlockGroup
                        blocks={item}
                        messageId={message.id}
                        isLatestActiveSection={isLatestActiveSection}
                        isStreaming={isAssistantStreaming}
                      />
                    )
                  ) : (
                    <div className="turn-process-section">
                      {showTurnHeader && (
                        <TurnProcessHeader
                          allProcessBlocks={allProcessBlocks}
                          messageDurationMs={message.durationMs}
                          transcriptState={message.transcriptState}
                          isStreaming={isAssistantStreaming}
                          isTurnLoading={isLoading}
                          hasTrailingVisibleText={hasTrailingVisibleText}
                          getQueryElapsedSeconds={getQueryElapsedSeconds}
                          expanded={turnProcessExpanded}
                          onToggle={() => {
                            const nextExpanded = !turnProcessExpanded;
                            notifyRowLayoutChanged(nextExpanded ? 'process-row-expand' : 'process-row-collapse');
                            setTurnProcessExpanded(nextExpanded);
                          }}
                        />
                      )}
                      <TurnProcessSegment
                        blocks={item}
                        messageId={message.id}
                        expanded={turnProcessExpanded}
                        isLatestActiveSection={isLatestActiveSection}
                        isStreaming={isAssistantStreaming}
                      />
                    </div>
                  )}
                  {groupAttachments.length > 0 && (
                    <ToolAttachmentGallery attachments={groupAttachments} />
                  )}
                  {index === exitPlanModeGroupIndex && exitPlanModeSlot}
                </Fragment>
              );
            })}
          </div>
        </article>
        {!isLoading && !silent && (
          <TurnArtifactCards
            content={message.content}
            onLayoutChange={(expanded) => {
              notifyRowLayoutChanged(expanded ? 'process-row-expand' : 'process-row-collapse');
            }}
          />
        )}
        {!isLoading && !silent ? (
          <AssistantActions
            citationSources={citationSources}
            message={message}
            onRetry={onRetry}
            onFork={onFork}
            onQuote={onQuote}
            onPromoteToMatter={onPromoteToMatter}
            imDeliveryReceipts={imDeliveryReceipts}
            onRetryImDelivery={handleRetryImDelivery}
          />
        ) : (
          imDeliveryReceipts && imDeliveryReceipts.length > 0 && (
            <div className="pt-1">
              <ImDeliveryReceiptBadge
                receipts={imDeliveryReceipts}
                onRetry={handleRetryImDelivery}
              />
            </div>
          )
        )}
      </div>
    </div>
  );
}, areMessagesEqual);

export default Message;
