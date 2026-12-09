import { useCallback, useState } from 'react';
import { MessageCircleIcon } from '@/components/icons';

import type {
  MeetingRosterEmployee,
  MeetingTeamDirectoryEntry,
} from '../../../shared/meetingMentions';
import type {
  MeetingMentionTarget,
  MeetingSendRequest,
  MeetingSendResponse,
} from '../../../shared/types/meeting';
import { MeetingComposer } from './MeetingComposer';
import {
  MeetingMessageList,
  type MeetingTimelineMessage,
} from './MeetingMessageList';

export interface MeetingViewProps {
  title?: string;
  messages: readonly MeetingTimelineMessage[];
  employees: readonly MeetingRosterEmployee[];
  teams: readonly MeetingTeamDirectoryEntry[];
  runningSessionIds?: ReadonlySet<string>;
  onSendRequest: (request: MeetingSendRequest) => Promise<MeetingSendResponse>;
  onOpenSession?: (sessionId: string) => void;
}

export function MeetingView({
  title = '智能体会议',
  messages,
  employees,
  teams,
  runningSessionIds,
  onSendRequest,
  onOpenSession,
}: MeetingViewProps) {
  const [sending, setSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleSend = useCallback(
    async (payload: {
      clientRequestId: string;
      text: string;
      mentions: MeetingMentionTarget[];
    }) => {
      setSending(true);
      setErrorMessage(null);
      try {
        const result = await onSendRequest(payload);
        if (!result.ok) {
          setErrorMessage(result.error || '发送失败');
        } else if (result.assistantError) {
          setErrorMessage(result.assistantError);
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : '发送失败');
      } finally {
        setSending(false);
      }
    },
    [onSendRequest],
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--paper)]" data-testid="meeting-view">
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--line)] px-5">
        <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
          <MessageCircleIcon className="h-4 w-4 text-[var(--accent)]" />
          <span>{title}</span>
        </div>
      </header>

      {errorMessage && (
        <div
          role="alert"
          className="border-b border-red-500/20 bg-red-500/10 px-5 py-1.5 text-xs text-red-600 dark:text-red-400"
        >
          {errorMessage}
        </div>
      )}

      <MeetingMessageList
        messages={messages}
        runningSessionIds={runningSessionIds}
        onOpenSession={onOpenSession}
      />

      <MeetingComposer
        employees={employees}
        teams={teams}
        sending={sending}
        onSend={handleSend}
      />
    </div>
  );
}
