import { useCallback, useMemo } from 'react';

import { updateSession } from '@/api/sessionClient';
import { isProviderAvailable } from '@/config/configService';
import { getAgentById } from '@/config/services/agentConfigService';
import { useTabState } from '@/context/TabContext';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import type { ContentBlock, Message } from '@/types/chat';
import { filterVisibleProvidersForModelMenu } from '@/utils/antigravityCatalog';
import { isProjectArchived, isProjectVisibleToUser } from '../../../shared/config-types';
import { executionTargetFromLegacyMetadata } from '../../../shared/executionTarget';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';
import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import type { MeetingSendRequest, MeetingSendResponse } from '../../../shared/types/meeting';
import type { MeetingTimelineMessage } from './MeetingMessageList';
import { MeetingView } from './MeetingView';
import type { MeetingModelOption } from './meetingHelpers';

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
 * TabProvider REST + SSE (`chat:transcript-operation`), derives live
 * status from Rust `SessionActivityRegistry`, and binds the Eunuch model
 * selector to the live meeting session's provider/model override (or global default).
 */
export default function MeetingPage({ title, onOpenSession }: MeetingPageProps) {
  const {
    tabId,
    sessionId,
    sessionMeta,
    setSessionMeta,
    messages,
    streamingMessage,
    isLoading,
    apiPost,
  } = useTabState();
  const employees = useEmployees();
  const { config, projects, providers, apiKeys, providerVerifyStatus } = useConfig();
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
    for (const [sid, entry] of activity.entries()) {
      if (entry === 'running' || entry === 'waiting_for_user') {
        running.add(sid);
      }
    }
    return running;
  }, [activity]);

  // Show minimal blinking "..." bubble whenever the Eunuch (meeting assistant) is thinking
  // without having produced final text prose yet.
  const eunuchThinking = useMemo(() => {
    if (!isLoading) return false;
    if (!streamingMessage) return true;
    return flattenMessageContent(streamingMessage.content).trim().length === 0;
  }, [isLoading, streamingMessage]);

  // Build Eunuch model options: first item is always "全局默认", followed by available configured models.
  const modelOptions = useMemo<MeetingModelOption[]>(() => {
    const visibleProviders = filterVisibleProvidersForModelMenu(
      providers.filter(
        (provider) =>
          provider.models.length > 0
          && (!apiKeys || isProviderAvailable(provider, apiKeys, providerVerifyStatus ?? {})),
      ),
    );

    const globalProviderId =
      config.defaultModelSelection?.providerId
      ?? config.defaultProviderId
      ?? visibleProviders[0]?.id;
    const globalModelId =
      config.defaultModelSelection?.model
      ?? visibleProviders.find((p) => p.id === globalProviderId)?.models[0]?.model
      ?? visibleProviders[0]?.models[0]?.model;
    const globalProvider = visibleProviders.find((p) => p.id === globalProviderId);
    const globalModelRecord = globalProvider?.models.find((m) => m.model === globalModelId);
    const globalLabel = globalModelRecord?.modelName || globalModelId || '跟随全局';

    const list: MeetingModelOption[] = [
      {
        id: 'global',
        label: globalLabel,
        sub: '跟随全局默认模型',
        isGlobal: true,
      },
    ];

    for (const provider of visibleProviders) {
      for (const m of provider.models) {
        list.push({
          id: `${provider.id}::${m.model}`,
          label: m.modelName || m.model,
          sub: provider.name,
          isGlobal: false,
          providerId: provider.id,
          model: m.model,
        });
      }
    }
    return list;
  }, [apiKeys, config.defaultModelSelection, config.defaultProviderId, providerVerifyStatus, providers]);

  const selectedModelId = useMemo(() => {
    const explicitProvider = sessionMeta?.activeTarget?.providerId || sessionMeta?.providerId;
    const explicitModel = sessionMeta?.activeTarget?.modelId || sessionMeta?.model;
    if (!explicitProvider || !explicitModel) return 'global';
    const candidateId = `${explicitProvider}::${explicitModel}`;
    return modelOptions.some((opt) => opt.id === candidateId) ? candidateId : 'global';
  }, [modelOptions, sessionMeta?.activeTarget, sessionMeta?.model, sessionMeta?.providerId]);

  const handleSelectModel = useCallback(
    async (option: MeetingModelOption) => {
      if (!sessionId) return;
      try {
        const owner = tabId ? { type: 'tab' as const, id: tabId } : undefined;
        if (option.isGlobal) {
          const updated = await updateSession(
            sessionId,
            { providerId: null, model: null, activeTarget: null },
            owner,
          );
          if (updated) setSessionMeta(updated);
          return;
        }
        if (!option.providerId || !option.model) return;
        const activeTarget = executionTargetFromLegacyMetadata({
          providerId: option.providerId,
          model: option.model,
        });
        const updated = await updateSession(
          sessionId,
          {
            providerId: option.providerId,
            model: option.model,
            activeTarget,
          },
          owner,
        );
        if (updated) setSessionMeta(updated);
      } catch (err) {
        console.error('[MeetingPage] Failed to switch Eunuch model:', err);
      }
    },
    [sessionId, setSessionMeta, tabId],
  );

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
      sessionActivity={activity}
      eunuchThinking={eunuchThinking}
      draftKey={sessionId ?? tabId}
      modelOptions={modelOptions}
      selectedModelId={selectedModelId}
      onSelectModel={handleSelectModel}
      onSendRequest={handleSendRequest}
      onOpenSession={onOpenSession}
    />
  );
}
