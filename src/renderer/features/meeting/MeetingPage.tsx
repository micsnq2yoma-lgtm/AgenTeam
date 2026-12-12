import { useCallback, useMemo } from 'react';

import { getAgentById } from '@/config/services/agentConfigService';
import { useTabState } from '@/context/TabContext';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import type { ContentBlock, Message } from '@/types/chat';
import { isProjectArchived, isProjectVisibleToUser } from '../../../shared/config-types';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';
import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import type { MeetingSendRequest, MeetingSendResponse } from '../../../shared/types/meeting';
import type { MeetingTimelineMessage } from './MeetingMessageList';
import { MeetingView } from './MeetingView';

export interface MeetingPageProps {
  title?: string;
  onOpenSession?: (sessionId: string) => void;
}

function flattenMessageContent(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

function toTimelineMessage(message: Message): MeetingTimelineMessage {
  return {
    id: message.id,
    role: message.role,
    content: flattenMessageContent(message.content),
    timestamp:
      message.timestamp instanceof Date
        ? message.timestamp.toISOString()
        : String(message.timestamp ?? ''),
    ...(message.meetingMeta ? { meetingMeta: message.meetingMeta } : {}),
  };
}

/**
 * Stateful container mounted inside `<TabProvider>` for a `meeting` Tab.
 *
 * Uses `useTabState().apiPost` (routed through Rust SidecarManager generation
 * proxy) for `POST /api/meeting/send`, consumes V2 transcript messages via
 * TabProvider REST + SSE (`chat:transcript-operation`), and derives live
 * "处理中" badges from Rust `SessionActivityRegistry`.
 */
export default function MeetingPage({ title, onOpenSession }: MeetingPageProps) {
  const { messages, apiPost } = useTabState();
  const employees = useEmployees();
  const { config, projects } = useConfig();
  const activity = useSessionActivity();

  const teams = useMemo<MeetingTeamDirectoryEntry[]>(() => {
    return projects
      .filter((project) => Boolean(project.agentId))
      .map((project) => ({
        agentId: project.agentId!,
        name: resolveTeamDisplayName({
          project,
          agent: config && project.agentId ? getAgentById(config, project.agentId) : undefined,
          workspacePath: project.path,
        }),
        archived: isProjectArchived(project),
        visible: isProjectVisibleToUser(project),
      }));
  }, [config, projects]);

  const timelineMessages = useMemo(
    () => messages.map(toTimelineMessage),
    [messages],
  );

  const runningSessionIds = useMemo(() => {
    const running = new Set<string>();
    for (const [sessionId, entry] of activity.entries()) {
      if (entry === 'running' || entry === 'waiting_for_user') {
        running.add(sessionId);
      }
    }
    return running;
  }, [activity]);

  const handleSendRequest = useCallback(
    (request: MeetingSendRequest) =>
      apiPost<MeetingSendResponse>('/api/meeting/send', request),
    [apiPost],
  );

  return (
    <MeetingView
      title={title}
      messages={timelineMessages}
      employees={employees}
      teams={teams}
      runningSessionIds={runningSessionIds}
      onSendRequest={handleSendRequest}
      onOpenSession={onOpenSession}
    />
  );
}
