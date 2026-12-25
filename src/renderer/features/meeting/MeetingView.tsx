import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TeamIcon } from '@/components/icons';
import type { SessionActivity } from '@/hooks/useSessionActivity';

import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import type {
  MeetingMentionTarget,
  MeetingImage,
  MeetingSendRequest,
  MeetingSendResponse,
} from '../../../shared/types/meeting';
import { CourtMeetingStage } from './CourtMeetingStage';
import { imagePreview } from './MeetingImages';
import { MeetingComposer, type MeetingComposerHandle } from './MeetingComposer';
import {
  MeetingMessageList,
  resolveMeetingMessageBottomPaddingPx,
  type MeetingMentionSpeakerInfo,
  type MeetingQuoteTarget,
  type MeetingThinkingSpeaker,
  type MeetingTimelineMessage,
} from './MeetingMessageList';
import { MeetingRosterPanel } from './MeetingRosterPanel';
import {
  resolveEmployeeMentionDisplayName,
  type MeetingEmployeeWithMeta,
  type MeetingModelOption,
} from './meetingHelpers';

export interface MeetingViewProps {
  title?: string;
  messages: readonly MeetingTimelineMessage[];
  employees: readonly MeetingEmployeeWithMeta[];
  teams: readonly MeetingTeamDirectoryEntry[];
  runningSessionIds?: ReadonlySet<string>;
  sessionActivity?: ReadonlyMap<string, SessionActivity>;
  eunuchThinking?: boolean;
  runtimeError?: string | null;
  onClearRuntimeError?: () => void;
  draftKey?: string;
  modelOptions?: readonly MeetingModelOption[];
  selectedModelId?: string;
  teamFallbackMetaById?: ReadonlyMap<string, string>;
  onSelectModel?: (option: MeetingModelOption) => void;
  onSendRequest: (request: MeetingSendRequest) => Promise<MeetingSendResponse>;
  onOpenSession?: (sessionId: string) => void;
}

interface OptimisticMeetingMessage extends MeetingTimelineMessage {
  clientRequestId: string;
  optimisticStatus: 'sending' | 'confirmed' | 'failed';
  serverMessageId?: string;
}

function isOptimisticConfirmedByServer(
  optimistic: OptimisticMeetingMessage,
  serverMessages: readonly MeetingTimelineMessage[],
): boolean {
  return serverMessages.some((msg) => {
    if (optimistic.serverMessageId && msg.id === optimistic.serverMessageId) {
      return true;
    }
    if (msg.clientRequestId && msg.clientRequestId === optimistic.clientRequestId) {
      return true;
    }
    if (
      msg.meetingMeta?.kind === 'user-message'
      && msg.meetingMeta.clientRequestId === optimistic.clientRequestId
    ) {
      return true;
    }
    return false;
  });
}

export function MeetingView({
  title = '智能体会议',
  messages,
  employees,
  teams,
  runningSessionIds,
  sessionActivity,
  eunuchThinking = false,
  runtimeError = null,
  onClearRuntimeError,
  draftKey,
  modelOptions,
  selectedModelId,
  teamFallbackMetaById,
  onSelectModel,
  onSendRequest,
  onOpenSession,
}: MeetingViewProps) {
  const [sending, setSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const errorSourceRef = useRef<{ kind: 'send-failed'; messageId: string } | { kind: 'other' } | null>(null);
  const setOwnedErrorMessage = useCallback(
    (message: string | null, source: { kind: 'send-failed'; messageId: string } | { kind: 'other' } | null = null) => {
      errorSourceRef.current = message ? source : null;
      setErrorMessage(message);
    },
    [],
  );
  const [stageCollapsed, setStageCollapsed] = useState(false);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [eunuchBoostTick, setEunuchBoostTick] = useState(0);
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticMeetingMessage[]>([]);
  const [quotedMessage, setQuotedMessage] = useState<MeetingQuoteTarget | null>(null);
  const [composerHeight, setComposerHeight] = useState<number | null>(null);
  const composerRef = useRef<MeetingComposerHandle | null>(null);
  const handleComposerHeightChange = useCallback((height: number) => {
    const next = Math.ceil(height);
    setComposerHeight((prev) => (prev === next ? prev : next));
  }, []);

  // Drop optimistic bubbles once the canonical backend message arrives (dedupe by clientRequestId / messageId).
  useEffect(() => {
    setOptimisticMessages((prev) => {
      if (prev.length === 0) return prev;
      const remaining = prev.filter((opt) => !isOptimisticConfirmedByServer(opt, messages));
      return remaining.length === prev.length ? prev : remaining;
    });
  }, [messages]);

  const mergedMessages = useMemo<MeetingTimelineMessage[]>(() => {
    if (optimisticMessages.length === 0) return messages as MeetingTimelineMessage[];
    const pendingOnly = optimisticMessages.filter(
      (opt) => !isOptimisticConfirmedByServer(opt, messages),
    );
    if (pendingOnly.length === 0) return messages as MeetingTimelineMessage[];
    return [...messages, ...pendingOnly];
  }, [messages, optimisticMessages]);

  const visibleTeams = useMemo(
    () => teams.filter((team) => !team.archived && team.visible !== false),
    [teams],
  );

  const visibleTeamIds = useMemo(
    () => new Set(visibleTeams.map((t) => t.agentId)),
    [visibleTeams],
  );

  const visibleEmployees = useMemo(
    () => employees.filter((emp) => visibleTeamIds.has(emp.teamAgentId)),
    [employees, visibleTeamIds],
  );

  const mentionableTeamIds = useMemo(() => {
    const set = new Set<string>();
    for (const emp of visibleEmployees) {
      if (emp.teamAgentId) set.add(emp.teamAgentId);
    }
    return set;
  }, [visibleEmployees]);

  // Derive which teams currently have a running leader (or running member) for stage animation
  const speakingTeamIds = useMemo(() => {
    const set = new Set<string>();
    if (!runningSessionIds || runningSessionIds.size === 0) return set;
    for (const emp of visibleEmployees) {
      if (emp.activeSessionId && runningSessionIds.has(emp.activeSessionId)) {
        set.add(emp.teamAgentId);
      }
    }
    return set;
  }, [runningSessionIds, visibleEmployees]);

  // Derive dispatched speakers that are currently running and haven't replied yet for "..." thinking bubbles
  const thinkingSpeakers = useMemo<MeetingThinkingSpeaker[]>(() => {
    if (!runningSessionIds || runningSessionIds.size === 0) return [];
    const seen = new Set<string>();
    const list: MeetingThinkingSpeaker[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role !== 'user' || msg.meetingMeta?.kind !== 'user-message') continue;
      for (const dispatch of msg.meetingMeta.dispatches) {
        if (
          dispatch.status !== 'replied'
          && dispatch.status !== 'failed'
          && dispatch.targetSessionId
          && runningSessionIds.has(dispatch.targetSessionId)
          && !seen.has(dispatch.targetSessionId)
        ) {
          seen.add(dispatch.targetSessionId);
          list.push({
            id: dispatch.targetSessionId,
            name: dispatch.displayName,
            teamName: dispatch.teamName,
          });
        }
      }
      // Only inspect the most recent user dispatch wave
      break;
    }
    return list;
  }, [messages, runningSessionIds]);

  const handleSelectMention = useCallback((target: MeetingMentionTarget) => {
    composerRef.current?.addMention(target);
  }, []);

  const handleSelectMinister = useCallback(
    (team: MeetingTeamDirectoryEntry) => {
      const teamEmployees = visibleEmployees.filter((emp) => emp.teamAgentId === team.agentId);
      const leader = teamEmployees.find((emp) => isLeaderEmployee(emp)) ?? teamEmployees[0];
      if (!leader) {
        setOwnedErrorMessage('该团队暂无可 @ 的成员', { kind: 'other' });
        return;
      }
      setOwnedErrorMessage(null);
      composerRef.current?.addMention({
        kind: 'employee',
        employeeId: leader.id,
        displayName: resolveEmployeeMentionDisplayName(leader, team.name, visibleEmployees),
        teamAgentId: team.agentId,
        teamName: team.name,
      });
    },
    [setOwnedErrorMessage, visibleEmployees],
  );

  const handleSelectEunuch = useCallback(() => {
    composerRef.current?.addMention({
      kind: 'assistant',
      displayName: '公公（会议助理）',
    });
  }, []);

  const handleMentionSpeaker = useCallback(
    (speaker: MeetingMentionSpeakerInfo) => {
      if (speaker.isEunuch) {
        handleSelectEunuch();
        composerRef.current?.focus();
        return;
      }
      let matched = visibleEmployees.find(
        (emp) =>
          (speaker.employeeId && emp.id === speaker.employeeId)
          || (speaker.sourceSessionId && emp.activeSessionId === speaker.sourceSessionId),
      );
      if (!matched && speaker.speakerName) {
        const teamNameById = new Map(visibleTeams.map((team) => [team.agentId, team.name]));
        const nameMatches = visibleEmployees.filter((emp) => emp.name === speaker.speakerName);
        if (speaker.teamName) {
          const teamMatches = nameMatches.filter(
            (emp) => teamNameById.get(emp.teamAgentId) === speaker.teamName,
          );
          if (teamMatches.length === 1) {
            matched = teamMatches[0];
          }
        } else if (nameMatches.length === 1) {
          matched = nameMatches[0];
        }
      }
      if (!matched) return;
      const teamName = visibleTeams.find((t) => t.agentId === matched.teamAgentId)?.name ?? speaker.teamName;
      setOwnedErrorMessage(null);
      composerRef.current?.addMention({
        kind: 'employee',
        employeeId: matched.id,
        displayName: resolveEmployeeMentionDisplayName(matched, teamName, visibleEmployees),
        teamAgentId: matched.teamAgentId,
        teamName,
      });
      composerRef.current?.focus();
    },
    [handleSelectEunuch, setOwnedErrorMessage, visibleEmployees, visibleTeams],
  );

  const handleModelSelect = useCallback(
    (option: MeetingModelOption) => {
      setOwnedErrorMessage(null);
      onClearRuntimeError?.();
      onSelectModel?.(option);
    },
    [onClearRuntimeError, onSelectModel, setOwnedErrorMessage],
  );

  const handleQuoteMessage = useCallback((quote: MeetingQuoteTarget) => {
    if (sending) return;
    setQuotedMessage(quote);
    composerRef.current?.focus();
  }, [sending]);

  const handleClearQuote = useCallback(() => {
    setQuotedMessage(null);
  }, []);

  const handleSend = useCallback(
    async (payload: {
      clientRequestId: string;
      text: string;
      mentions: MeetingMentionTarget[];
      images?: MeetingImage[];
    }) => {
      setSending(true);
      setOwnedErrorMessage(null);
      onClearRuntimeError?.();
      setEunuchBoostTick((prev) => prev + 1);
      const optimisticEntry: OptimisticMeetingMessage = {
        id: `optimistic-${payload.clientRequestId}`,
        role: 'user',
        content: payload.text,
        attachments: payload.images?.map(imagePreview),
        timestamp: new Date().toISOString(),
        clientRequestId: payload.clientRequestId,
        optimisticStatus: 'sending',
      };
      // Pairwise cleanup of any prior failed optimistic entry on retry/new send, then append immediately.
      setOptimisticMessages((prev) => [
        ...prev.filter((item) => item.optimisticStatus !== 'failed' && item.clientRequestId !== payload.clientRequestId),
        optimisticEntry,
      ]);
      try {
        const result = await onSendRequest(payload);
        if (!result.ok) {
          setOwnedErrorMessage(result.error || '发送失败', {
            kind: 'send-failed',
            messageId: optimisticEntry.id,
          });
          setOptimisticMessages((prev) =>
            prev.map((item) =>
              item.clientRequestId === payload.clientRequestId
                ? { ...item, optimisticStatus: 'failed' }
                : item,
            ),
          );
        } else {
          setOptimisticMessages((prev) =>
            prev.map((item) =>
              item.clientRequestId === payload.clientRequestId
                ? {
                    ...item,
                    optimisticStatus: 'confirmed',
                    ...(result.messageId ? { serverMessageId: result.messageId } : {}),
                  }
                : item,
            ),
          );
          if (result.assistantError) {
            setOwnedErrorMessage(result.assistantError, { kind: 'other' });
          }
        }
        return result.ok;
      } catch (err) {
        setOwnedErrorMessage(err instanceof Error ? err.message : '发送失败', {
          kind: 'send-failed',
          messageId: optimisticEntry.id,
        });
        setOptimisticMessages((prev) =>
          prev.map((item) =>
            item.clientRequestId === payload.clientRequestId
              ? { ...item, optimisticStatus: 'failed' }
              : item,
          ),
        );
        return false;
      } finally {
        setSending(false);
      }
    },
    [onClearRuntimeError, onSendRequest, setOwnedErrorMessage],
  );

  const handleDeleteFailedMessage = useCallback(
    (messageId: string) => {
      setOptimisticMessages((prev) =>
        prev.filter(
          (item) =>
            !(
              item.optimisticStatus === 'failed' &&
              (item.id === messageId || item.clientRequestId === messageId)
            ),
        ),
      );
      // Clear error banner outside the updater (StrictMode-safe) and ONLY when
      // the banner was produced by this exact failed message (never clear unrelated errors).
      if (
        errorSourceRef.current?.kind === 'send-failed' &&
        (errorSourceRef.current.messageId === messageId ||
          errorSourceRef.current.messageId === `optimistic-${messageId}`)
      ) {
        setOwnedErrorMessage(null);
      }
    },
    [setOwnedErrorMessage],
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-[var(--meeting-surface)]" data-testid="meeting-view">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--line)] bg-[var(--meeting-surface)] px-5">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
            <TeamIcon className="h-4 w-4 text-[var(--accent)]" />
            <span>{title}</span>
          </div>
          <span
            className="rounded-full bg-[var(--accent-warm-subtle)] px-2.5 py-0.5 text-xs font-semibold text-[var(--accent)]"
            data-testid="meeting-attendee-badge"
          >
            1 皇上 · 1 公公 · {visibleTeams.length} 位大臣
          </span>
        </div>

        <button
          type="button"
          onClick={() => setRosterOpen((prev) => !prev)}
          aria-pressed={rosterOpen}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
            rosterOpen
              ? 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
              : 'border-[var(--line)] bg-[var(--meeting-surface)] text-[var(--ink-secondary)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]'
          }`}
          data-testid="meeting-toggle-roster"
        >
          会议成员 ({visibleEmployees.length})
        </button>
      </header>

      <CourtMeetingStage
        visibleTeams={visibleTeams}
        speakingTeamIds={speakingTeamIds}
        mentionableTeamIds={mentionableTeamIds}
        eunuchThinking={eunuchThinking}
        eunuchBoostTick={eunuchBoostTick}
        collapsed={stageCollapsed}
        onToggleCollapsed={() => setStageCollapsed((prev) => !prev)}
        onSelectMinister={handleSelectMinister}
        onSelectEunuch={handleSelectEunuch}
      />

      {(errorMessage || runtimeError) && (
        <div
          role="alert"
          className="shrink-0 border-b border-red-500/20 bg-red-500/10 px-5 py-1.5 text-xs text-red-600 dark:text-red-400"
          data-testid="meeting-error-banner"
        >
          {errorMessage || runtimeError}
        </div>
      )}

      <div className="meeting-split relative flex min-h-0 flex-1" data-testid="meeting-split">
        <div className="relative flex min-w-0 flex-1 flex-col">
          <MeetingMessageList
            messages={mergedMessages}
            runningSessionIds={runningSessionIds}
            eunuchThinking={eunuchThinking}
            thinkingSpeakers={thinkingSpeakers}
            bottomPaddingPx={resolveMeetingMessageBottomPaddingPx(composerHeight)}
            onOpenSession={onOpenSession}
            onQuoteMessage={handleQuoteMessage}
            onDeleteFailedMessage={handleDeleteFailedMessage}
            onMentionSpeaker={handleMentionSpeaker}
          />

          <MeetingComposer
            ref={composerRef}
            employees={visibleEmployees}
            teams={visibleTeams}
            teamFallbackMetaById={teamFallbackMetaById}
            sending={sending}
            draftKey={draftKey}
            modelOptions={modelOptions}
            selectedModelId={selectedModelId}
            onSelectModel={onSelectModel ? handleModelSelect : undefined}
            quotedMessage={quotedMessage}
            onClearQuote={handleClearQuote}
            onHeightChange={handleComposerHeightChange}
            onSend={handleSend}
          />
        </div>
      </div>

      <MeetingRosterPanel
        open={rosterOpen}
        employees={visibleEmployees}
        teams={visibleTeams}
        teamFallbackMetaById={teamFallbackMetaById}
        runningSessionIds={runningSessionIds}
        sessionActivity={sessionActivity}
        composerHeight={composerHeight}
        onClose={() => setRosterOpen(false)}
        onSelectMention={handleSelectMention}
        onOpenSession={onOpenSession}
      />
    </div>
  );
}
