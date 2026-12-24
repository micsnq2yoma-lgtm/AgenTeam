import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertIcon,
  BrainIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ImageIcon,
  StopCircleIcon,
  XCircleIcon,
} from '@/components/icons';
import AnimatedBrandMark from '@/components/AnimatedBrandMark';
import Markdown from '@/components/Markdown';
import Tip from '@/components/Tip';
import { useToastOptional } from '@/components/Toast';
import ToolUse from '@/components/ToolUse';
import ToolAttachmentGallery from '@/components/tools/ToolAttachmentGallery';
import ProcessBlockErrorBoundary from '@/components/ProcessBlockErrorBoundary';
import { useNotifyRowLayoutChanged } from '@/context/ChatRowLayoutContext';
import { useMessageListCanPresent } from '@/context/MessageListPresentationContext';
import { track } from '@/analytics';
import { copyPlainText } from '@/utils/clipboard';
import { buildThinkingMarkdown, downloadMarkdown, localDateStr } from '@/utils/markdownExport';
import { formatElapsedSeconds } from '@/utils/formatTokens';
import {
  formatDuration,
  getToolBadgeConfig,
  getToolLabel,
  getToolMainLabel,
  getToolSummaryNode,
  isSubagentContainerTool,
} from '@/components/tools/toolBadgeConfig';
import {
  getSubagentContainerDurationMs,
  getSubagentContainerLifecycleStatus,
  isBackgroundSubagentTool,
} from '@/components/tools/subagentActivity';
import {
  computeProcessDurationSec,
  extractProcessErrorReason,
  getEarliestProcessStartMs,
  isProcessBlockError,
  isProcessBlockPending,
  isProcessBlockRunning,
  isProcessBlockStopped,
} from '@/utils/turnProcessSummary';
import type { ContentBlock, Message as MessageType } from '@/types/chat';

const noTurnElapsedSeconds = () => 0;

interface TurnProcessHeaderProps {
  allProcessBlocks: readonly ContentBlock[];
  messageDurationMs?: number;
  transcriptState?: MessageType['transcriptState'];
  isStreaming: boolean;
  isTurnLoading?: boolean;
  hasTrailingVisibleText?: boolean;
  getQueryElapsedSeconds?: () => number;
  expanded: boolean;
  onToggle: () => void;
}

export const TurnProcessHeader = memo(function TurnProcessHeader({
  allProcessBlocks,
  messageDurationMs,
  transcriptState,
  isStreaming,
  isTurnLoading,
  hasTrailingVisibleText = false,
  getQueryElapsedSeconds,
  expanded,
  onToggle,
}: TurnProcessHeaderProps) {
  const { t } = useTranslation('app');
  const { t: tChat } = useTranslation('chat');
  const canPresent = useMessageListCanPresent();
  const [fallbackElapsedSec, setFallbackElapsedSec] = useState(0);
  const [peakLiveSec, setPeakLiveSec] = useState(0);
  const startTimeRef = useRef<number | null>(null);

  const isTurnActive = isTurnLoading ?? isStreaming;
  const hasPending = allProcessBlocks.some(isProcessBlockPending);
  const activeBlock = useMemo(() => {
    if (!isStreaming || hasPending) return null;
    for (let i = allProcessBlocks.length - 1; i >= 0; i -= 1) {
      if (isProcessBlockRunning(allProcessBlocks[i], isStreaming, i === allProcessBlocks.length - 1)) {
        return allProcessBlocks[i];
      }
    }
    return null;
  }, [allProcessBlocks, hasPending, isStreaming]);

  const isWorking = !hasPending && (Boolean(activeBlock) || (isTurnActive && !hasTrailingVisibleText));
  const isStopped = !isTurnActive && (transcriptState === 'interrupted' || allProcessBlocks.some(isProcessBlockStopped));
  const earliestStartMs = useMemo(() => getEarliestProcessStartMs(allProcessBlocks), [allProcessBlocks]);

  const subscribeQueryClock = useCallback(
    (onStoreChange: () => void) => {
      if (!isWorking || !canPresent || !getQueryElapsedSeconds) return () => {};
      const id = setInterval(onStoreChange, 1000);
      return () => clearInterval(id);
    },
    [isWorking, canPresent, getQueryElapsedSeconds],
  );
  const queryElapsedSec = useSyncExternalStore(
    subscribeQueryClock,
    getQueryElapsedSeconds ?? noTurnElapsedSeconds,
    getQueryElapsedSeconds ?? noTurnElapsedSeconds,
  );

  useEffect(() => {
    if (!isWorking || !canPresent || getQueryElapsedSeconds) {
      if (!isWorking) startTimeRef.current = null;
      return;
    }
    if (startTimeRef.current === null) {
      startTimeRef.current = earliestStartMs ?? Date.now();
    }
    const update = () => {
      const origin = earliestStartMs ?? startTimeRef.current;
      if (origin === null) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - origin) / 1000));
      setFallbackElapsedSec(elapsed);
    };
    const rafId = requestAnimationFrame(update);
    const timer = setInterval(update, 1000);
    return () => {
      cancelAnimationFrame(rafId);
      clearInterval(timer);
    };
  }, [isWorking, canPresent, earliestStartMs, getQueryElapsedSeconds]);

  const completedSec = useMemo(
    () => computeProcessDurationSec(messageDurationMs, allProcessBlocks),
    [messageDurationMs, allProcessBlocks],
  );

  // Track the highest live elapsed seconds observed for this turn instance so:
  // 1) Switching from working -> trailing text streaming never jumps backward
  //    from the live turn clock (e.g. 16s) to partial thinking sum (e.g. 4s);
  // 2) External runtimes that finish without message.durationMs or thinking
  //    durations still display the final settled duration instead of dropping
  //    back to "completed N steps";
  // 3) Historical non-streaming messages (no live clock / never active) keep
  //    peakLiveSec === 0 and rely purely on completedSec.
  const observedLiveSec = getQueryElapsedSeconds
    ? queryElapsedSec
    : (isWorking || isTurnActive ? fallbackElapsedSec : 0);
  if (observedLiveSec > peakLiveSec) {
    setPeakLiveSec(observedLiveSec);
  }
  const monotonicLiveSec = Math.max(peakLiveSec, observedLiveSec);

  const liveElapsedSec = getQueryElapsedSeconds
    ? Math.max(monotonicLiveSec, completedSec)
    : Math.max(fallbackElapsedSec, peakLiveSec);
  const settledSec = Math.max(completedSec, monotonicLiveSec);

  const activeActionText = useMemo(() => {
    if (!isWorking) return '';
    if (!activeBlock || activeBlock.type === 'thinking') {
      return t('blockGroup.turnActionThinking');
    }
    if ((activeBlock.type === 'tool_use' || activeBlock.type === 'server_tool_use') && activeBlock.tool) {
      const main = getToolMainLabel(activeBlock.tool, tChat);
      const full = getToolLabel(activeBlock.tool, tChat);
      const combined = full && full !== main ? `${main} ${full}` : main;
      return t('blockGroup.turnActionActive', { action: combined });
    }
    return '';
  }, [activeBlock, isWorking, t, tChat]);

  let summaryText: string;
  if (isWorking) {
    summaryText = liveElapsedSec > 0
      ? t('blockGroup.turnWorkingWithDuration', { duration: formatElapsedSeconds(liveElapsedSec) })
      : t('blockGroup.turnWorking');
  } else if (hasPending) {
    const base = settledSec > 0
      ? t('blockGroup.turnWorkedWithDuration', { duration: formatElapsedSeconds(settledSec) })
      : t('blockGroup.turnCompletedSteps', { count: allProcessBlocks.length });
    summaryText = `${base} · ${t('blockGroup.turnWaitingConfirm')}`;
  } else if (isStopped) {
    summaryText = settledSec > 0
      ? t('blockGroup.turnStoppedWithDuration', { duration: formatElapsedSeconds(settledSec) })
      : t('blockGroup.turnStopped');
  } else if (settledSec > 0) {
    summaryText = t('blockGroup.turnWorkedWithDuration', { duration: formatElapsedSeconds(settledSec) });
  } else {
    summaryText = t('blockGroup.turnCompletedSteps', { count: allProcessBlocks.length });
  }

  return (
    <button
      type="button"
      data-testid="turn-process-trigger"
      aria-expanded={expanded}
      onClick={onToggle}
      className="turn-process-head group/head inline-flex min-h-8 max-w-full items-center gap-2 rounded-lg text-left text-sm text-[var(--ink-muted)] transition-colors duration-[var(--duration-fast)] hover:text-[var(--ink)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-warm)] cursor-pointer select-none"
    >
      <AnimatedBrandMark size="sm" animated={isWorking && canPresent} className="mr-0.5" />
      <span className="shrink-0 tabular-nums">{summaryText}</span>
      {isWorking && activeActionText && (
        <>
          <span aria-hidden="true">·</span>
          <span className="turn-process-live min-w-0 truncate">{activeActionText}</span>
        </>
      )}
      <ChevronRightIcon
        className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none group-hover/head:text-[var(--ink)] ${expanded ? 'rotate-90' : ''}`}
      />
    </button>
  );
});

interface SurfacedErrorRowProps {
  block: ContentBlock;
  messageId?: string;
}

const SurfacedErrorRow = memo(function SurfacedErrorRow({ block, messageId }: SurfacedErrorRowProps) {
  const { t } = useTranslation('app');
  const { t: tChat } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const notifyRowLayoutChanged = useNotifyRowLayoutChanged();

  const isTool = (block.type === 'tool_use' || block.type === 'server_tool_use') && Boolean(block.tool);
  const label = isTool && block.tool
    ? getToolLabel(block.tool, tChat) || getToolMainLabel(block.tool, tChat)
    : tChat('shell.toolChrome.thinking.failed');
  const reason = extractProcessErrorReason(block);

  const handleToggle = () => {
    const willExpand = !expanded;
    notifyRowLayoutChanged(willExpand ? 'process-row-expand' : 'process-row-collapse');
    setExpanded(willExpand);
  };

  return (
    <ProcessBlockErrorBoundary messageId={messageId} block={block}>
      <div className="my-1.5" data-testid="turn-process-error-row">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={handleToggle}
          className="grid w-full grid-cols-[16px_1fr_16px] items-center gap-x-2 rounded-lg bg-[var(--error-subtle)] px-2.5 py-2 text-left transition-colors hover:bg-[var(--error-bg)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--error)] cursor-pointer select-none"
        >
          <AlertIcon className="size-4 shrink-0 text-[var(--error)]" />
          <span className="min-w-0 truncate text-sm font-medium text-[var(--error)]">
            {t('blockGroup.turnStepFailed', { label })}
          </span>
          <ChevronRightIcon
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
          />
          {reason && (
            <span className="col-start-2 min-w-0 truncate text-xs text-[var(--ink-secondary)]">
              {reason}
            </span>
          )}
        </button>
        {expanded && (
          <div className="mt-1.5 overflow-hidden rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-elevated)]/60 p-3 select-text">
            {block.type === 'thinking' && block.thinking && (
              <Markdown compact>{block.thinking}</Markdown>
            )}
            {isTool && block.tool && <ToolUse tool={block.tool} />}
          </div>
        )}
      </div>
    </ProcessBlockErrorBoundary>
  );
});

interface CoaxialStepRowProps {
  block: ContentBlock;
  index: number;
  totalBlocks: number;
  isStreaming: boolean;
}

const CoaxialStepRow = memo(function CoaxialStepRow({
  block,
  index,
  totalBlocks,
  isStreaming,
}: CoaxialStepRowProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);
  const [thinkingCopied, setThinkingCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const exportingRef = useRef(false);
  const toast = useToastOptional();
  const notifyRowLayoutChanged = useNotifyRowLayoutChanged();

  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  const isThinking = block.type === 'thinking';
  const isTool = block.type === 'tool_use' || block.type === 'server_tool_use';
  const isServerTool = block.type === 'server_tool_use';
  const isLastBlock = index === totalBlocks - 1;
  const isTaskTool = isTool && !isServerTool && Boolean(block.tool?.name) && isSubagentContainerTool(block.tool!.name);

  const isRunning = isProcessBlockRunning(block, isStreaming, isLastBlock);
  const isError = isProcessBlockError(block);
  const isStopped = isProcessBlockStopped(block);
  const isPending = isProcessBlockPending(block);

  const processAttachments = useMemo(
    () => (isTool ? (block.tool?.attachments ?? []).filter(a => a.presentation === 'process') : []),
    [isTool, block.tool?.attachments],
  );

  const hasContent =
    (isThinking && Boolean(block.thinking && block.thinking.length > 0))
    || (isTool && Boolean(block.tool) && Boolean(
      block.tool!.inputJson
      || Object.keys(block.tool!.parsedInput ?? block.tool!.input ?? {}).length > 0
      || block.tool!.result !== undefined
      || block.tool!.isLoading
      || isError
      || isStopped
      || block.tool!.subagentCalls?.length
      || (block.tool!.subagentCallsOmittedCount ?? 0) > 0
      || processAttachments.length > 0,
    ));

  const summaryNode = isTool && block.tool ? getToolSummaryNode(block.tool, t) : null;
  const subagentLifecycleStatus = isTaskTool && block.tool ? getSubagentContainerLifecycleStatus(block.tool) : null;

  const taskDuration = useMemo(() => {
    if (!isTaskTool || !block.tool) return null;
    if (block.tool.result) {
      try {
        const parsed = JSON.parse(block.tool.result) as { totalDurationMs?: number };
        if (parsed?.totalDurationMs) return formatDuration(parsed.totalDurationMs);
      } catch {
        // ignore non-json result
      }
    }
    const lifecycleDuration = getSubagentContainerDurationMs(block.tool);
    return lifecycleDuration !== null ? formatDuration(lifecycleDuration) : null;
  }, [isTaskTool, block.tool]);

  let icon = null;
  let mainLabel = '';
  let subLabel = '';

  if (isThinking) {
    const durationSec = block.thinkingDurationMs ? Math.floor(block.thinkingDurationMs / 1000) : 0;
    if (isRunning) {
      mainLabel = t('shell.toolChrome.thinking.active');
      icon = <BrainIcon className="size-4" />;
    } else if (block.isFailed) {
      mainLabel = durationSec > 0
        ? t('shell.toolChrome.thinking.failedWithDuration', { duration: formatElapsedSeconds(durationSec) })
        : t('shell.toolChrome.thinking.failed');
      icon = <XCircleIcon className="size-4 text-[var(--error)]" />;
    } else if (block.isStopped) {
      mainLabel = durationSec > 0
        ? t('shell.toolChrome.thinking.stoppedWithDuration', { duration: formatElapsedSeconds(durationSec) })
        : t('shell.toolChrome.thinking.stopped');
      icon = <StopCircleIcon className="size-4 text-[var(--warning)]" />;
    } else {
      mainLabel = t('shell.toolChrome.thinking.completedWithDuration', { duration: formatElapsedSeconds(Math.max(durationSec, 1)) });
      icon = <BrainIcon className="size-4" />;
    }
  } else if (isTool && block.tool) {
    const config = getToolBadgeConfig(block.tool.name);
    const toolLabel = getToolLabel(block.tool, t);
    mainLabel = getToolMainLabel(block.tool, t);
    subLabel = toolLabel !== mainLabel ? toolLabel : '';

    if (isRunning) {
      icon = config.icon;
    } else if (subagentLifecycleStatus === 'failed' || block.tool.isFailed) {
      icon = <XCircleIcon className="size-4 text-[var(--error)]" />;
    } else if (subagentLifecycleStatus === 'interrupted' || block.tool.isStopped) {
      icon = <StopCircleIcon className="size-4 text-[var(--warning)]" />;
    } else if (block.tool.isError) {
      icon = <AlertIcon className="size-4 text-[var(--error)]" />;
    } else {
      icon = config.icon;
    }
  }

  const handleToggle = () => {
    if (!hasContent) return;
    const willExpand = !expanded;
    notifyRowLayoutChanged(willExpand ? 'process-row-expand' : 'process-row-collapse');
    setExpanded(willExpand);
  };

  const handleCopyThinking = () => {
    if (!block.thinking) return;
    void copyPlainText(block.thinking).then(() => {
      track('thinking_copy', {});
      setThinkingCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setThinkingCopied(false), 1500);
    }).catch(error => {
      console.warn('[TurnProcessSection] Failed to copy thinking:', error);
      toast?.error(t('workspaceFiles.common.copyFailed'));
    });
  };

  const handleExportThinking = async () => {
    if (!block.thinking || exportingRef.current) return;
    exportingRef.current = true;
    try {
      track('thinking_export', {});
      const fileName = `${localDateStr()}_${t('shell.toolChrome.thinking.exportFilename')}.md`;
      toast?.success(await downloadMarkdown(fileName, buildThinkingMarkdown(block.thinking)));
    } finally {
      exportingRef.current = false;
    }
  };

  const toolAnchorId = isTaskTool ? block.tool?.id : undefined;

  return (
    <div className="turn-process-step-item" data-tool-id={toolAnchorId}>
      <button
        type="button"
        onClick={handleToggle}
        disabled={!hasContent}
        aria-expanded={hasContent ? expanded : undefined}
        data-step-error={isError ? 'true' : undefined}
        className={`turn-process-step group/step flex h-8 w-full min-w-0 items-center rounded-lg text-left text-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent-warm)] ${
          isError ? 'text-[var(--error)]' : 'text-[var(--ink-muted)]'
        } ${hasContent ? 'cursor-pointer' : 'cursor-default'}`}
      >
        <span className="turn-process-step-icon flex size-4 shrink-0 items-center justify-center [&>svg]:size-4">
          {icon}
        </span>
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span
            className={`min-w-0 truncate ${
              isRunning
                ? 'turn-process-live'
                : isError
                  ? 'text-[var(--error)] font-medium'
                  : isThinking
                    ? 'text-[var(--ink-muted)] group-hover/step:text-[var(--ink-secondary)]'
                    : 'text-[var(--ink-secondary)] group-hover/step:text-[var(--ink)]'
            }`}
          >
            {mainLabel}
          </span>
          {subLabel && (
            <span className="max-w-[55%] min-w-0 truncate font-mono text-xs text-[var(--ink-muted)] group-hover/step:text-[var(--ink-secondary)]">
              {subLabel}
            </span>
          )}
          {isTaskTool && block.tool && isBackgroundSubagentTool(block.tool) && (
            <span className="self-center rounded-full bg-[var(--accent)]/10 px-1.5 py-0.5 text-xs font-medium text-[var(--accent)]">
              {t('shell.toolChrome.common.background')}
            </span>
          )}
          {!isServerTool && !isRunning && (isStopped || isPending) && (
            <span className="shrink-0 text-xs text-[var(--warning)]">
              {t(`shell.toolChrome.bash.status.${isStopped ? 'stopped' : 'pending'}`)}
            </span>
          )}
          {taskDuration && (
            <span className="shrink-0 text-xs text-[var(--ink-muted)] tabular-nums">{taskDuration}</span>
          )}
          {processAttachments.length > 0 && (
            <span className="flex shrink-0 items-center gap-0.5 text-xs text-[var(--ink-muted)]">
              <ImageIcon className="size-3" />
              {processAttachments.length > 1 ? `×${processAttachments.length}` : ''}
            </span>
          )}
          {summaryNode && <span className="shrink-0 text-xs">{summaryNode}</span>}
        </span>
        {hasContent && (
          <ChevronRightIcon
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-[opacity,transform] duration-[var(--duration-fast)] motion-reduce:transition-none ${
              expanded ? 'rotate-90 opacity-100' : 'opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100'
            }`}
          />
        )}
      </button>

      {hasContent && expanded && (
        <div className="turn-process-detail turn-process-enter mb-2 ml-8 select-text">
          {isThinking && block.thinking && (
            <div className="group/think text-sm leading-relaxed text-[var(--ink-muted)]">
              <Markdown compact>{block.thinking}</Markdown>
              {!isRunning && (
                <div className="-ml-2 mt-1.5 flex select-none items-center gap-1 opacity-0 transition-opacity duration-[var(--duration-normal)] motion-reduce:transition-none group-hover/think:opacity-100 focus-within:opacity-100">
                  <Tip label={thinkingCopied ? t('shell.toolChrome.common.copied') : t('shell.toolChrome.common.copy')}>
                    <button
                      type="button"
                      aria-label={t('shell.toolChrome.thinking.copyAria')}
                      onClick={handleCopyThinking}
                      className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                    >
                      {thinkingCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                    </button>
                  </Tip>
                  <Tip label={t('shell.toolChrome.common.exportMarkdown')}>
                    <button
                      type="button"
                      aria-label={t('shell.toolChrome.thinking.exportAria')}
                      onClick={handleExportThinking}
                      className="compact-action text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                    >
                      <DownloadIcon className="size-3.5" />
                    </button>
                  </Tip>
                </div>
              )}
            </div>
          )}
          {isTool && block.tool && (
            <div className="w-full overflow-hidden rounded-lg border border-[var(--line-subtle)] bg-[var(--code-bg)] p-3">
              <ToolUse tool={block.tool} />
              {processAttachments.length > 0 && (
                <div className="mt-3">
                  <ToolAttachmentGallery attachments={processAttachments} />
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

interface TurnProcessSegmentProps {
  blocks: ContentBlock[];
  messageId?: string;
  expanded: boolean;
  isLatestActiveSection: boolean;
  isStreaming: boolean;
}

export const TurnProcessSegment = memo(function TurnProcessSegment({
  blocks,
  messageId,
  expanded,
  isLatestActiveSection,
  isStreaming,
}: TurnProcessSegmentProps) {
  if (blocks.length === 0) return null;

  const isStreamingActive = isStreaming && isLatestActiveSection;

  if (!expanded) {
    const errorBlocks = blocks.filter(
      (block, index) => isProcessBlockError(block) && !isProcessBlockRunning(block, isStreamingActive, index === blocks.length - 1),
    );
    if (errorBlocks.length === 0) return null;
    return (
      <div className="turn-process-errors">
        {errorBlocks.map((block, index) => (
          <SurfacedErrorRow key={block.tool?.id ?? `err-${index}`} block={block} messageId={messageId} />
        ))}
      </div>
    );
  }

  return (
    <div className="turn-process-flow turn-process-enter select-none">
      {blocks.map((block, index) => (
        <ProcessBlockErrorBoundary key={block.tool?.id ?? `step-${index}`} messageId={messageId} block={block}>
          <CoaxialStepRow
            block={block}
            index={index}
            totalBlocks={blocks.length}
            isStreaming={isStreamingActive}
          />
        </ProcessBlockErrorBoundary>
      ))}
    </div>
  );
});
