import { useCallback, useEffect, useMemo, useState } from 'react';

import { getSessions, updateSession, type SessionMetadata } from '@/api/sessionClient';
import { isProviderAvailable } from '@/config/configService';
import { getAgentById } from '@/config/services/agentConfigService';
import {
  getEffectiveModelAliases,
  isOrgLlmProviderId,
  ORG_LLM_PLACEHOLDER_API_KEY,
  orgLlmSlugFromProviderId,
  type Provider,
} from '@/config/types';
import { useTabState } from '@/context/TabContext';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { useSessionActivity } from '@/hooks/useSessionActivity';
import type { ContentBlock, Message } from '@/types/chat';
import { filterVisibleProvidersForModelMenu } from '@/utils/antigravityCatalog';
import { resolveEffectiveEmployeeTarget } from '@/utils/employeeEffectiveTarget';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import type { RuntimeType } from '../../../shared/types/runtime';
import { isProjectArchived, isProjectVisibleToUser, type ModelAliases } from '../../../shared/config-types';
import { executionTargetFromLegacyMetadata } from '../../../shared/executionTarget';
import {
  formatFallbackModelDisplayName,
  resolveProviderModelDisplayName,
} from '@/utils/modelDisplayName';
import type { MeetingTeamDirectoryEntry } from '../../../shared/meetingMentions';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';
import type {
  MeetingProviderEnv,
  MeetingSendRequest,
  MeetingSendResponse,
} from '../../../shared/types/meeting';
import type { MeetingTimelineMessage } from './MeetingMessageList';
import { MeetingView } from './MeetingView';
import type { MeetingModelOption } from './meetingHelpers';

export interface MeetingPageProps {
  meetingSessionId: string;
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
    attachments: message.attachments,
    timestamp:
      message.timestamp instanceof Date
        ? message.timestamp.toISOString()
        : String(message.timestamp ?? ''),
    ...(message.metadata?.clientRequestId
      ? { clientRequestId: message.metadata.clientRequestId }
      : {}),
    ...(message.meetingMeta ? { meetingMeta: message.meetingMeta } : {}),
  };
}

export function buildMeetingProviderEnv(
  provider: Provider | undefined,
  apiKeys: Record<string, string> | undefined,
  providerModelAliases?: Record<string, ModelAliases>,
): MeetingProviderEnv | 'subscription' | undefined {
  if (!provider) return undefined;
  if (provider.type === 'subscription') return 'subscription';
  const aliases = getEffectiveModelAliases(provider, providerModelAliases);
  const orgSlug = isOrgLlmProviderId(provider.id)
    ? (orgLlmSlugFromProviderId(provider.id) ?? provider.orgSlug)
    : undefined;
  return {
    providerId: provider.id,
    providerName: provider.name,
    baseUrl: provider.config.baseUrl,
    apiKey: orgSlug ? ORG_LLM_PLACEHOLDER_API_KEY : apiKeys?.[provider.id],
    authType: provider.authType,
    apiProtocol: provider.apiProtocol,
    maxOutputTokens: provider.maxOutputTokens,
    maxOutputTokensParamName: provider.maxOutputTokensParamName,
    upstreamFormat: provider.upstreamFormat,
    ...(aliases ? { modelAliases: aliases } : {}),
    ...(orgSlug ? { orgSlug } : {}),
  };
}

/**
 * Stateful container mounted inside `<TabProvider>` for a `meeting` Tab.
 *
 * Uses `useTabState().apiPost` (routed through Rust SidecarManager generation
 * proxy) for `POST /api/meeting/send`, consumes V2 transcript messages via
 * TabProvider REST + SSE (`chat:transcript-operation`), derives live
 * status from Rust `SessionActivityRegistry`, and binds live `providerEnv` to the meeting session's active model (or global default).
 */
export default function MeetingPage({ meetingSessionId, title, onOpenSession }: MeetingPageProps) {
  const {
    tabId,
    sessionId,
    sessionMeta,
    setSessionMeta,
    messages,
    streamingMessage,
    isLoading,
    agentError,
    setAgentError,
    apiPost,
  } = useTabState();
  const employees = useEmployees();
  const { config, projects, providers, apiKeys, providerVerifyStatus } = useConfig();
  const activity = useSessionActivity();
  const [manualModelId, setManualModelId] = useState<string | null>(null);
  const [sessionsById, setSessionsById] = useState<ReadonlyMap<string, SessionMetadata>>(() => new Map());

  useEffect(() => {
    let active = true;
    void getSessions(undefined, { includeContinued: true })
      .then((sessions) => {
        if (active) {
          setSessionsById(new Map(sessions.map((item) => [item.id, item])));
        }
      })
      .catch(() => {});
    const handleConfigChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ sessionId?: string; metadata?: SessionMetadata | null } | undefined>
      ).detail;
      if (!detail?.metadata?.id) return;
      const meta = detail.metadata;
      setSessionsById((prev) => {
        const next = new Map(prev);
        next.set(meta.id, meta);
        return next;
      });
    };
    window.addEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, handleConfigChange);
    return () => {
      active = false;
      window.removeEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, handleConfigChange);
    };
  }, []);

  const employeesWithEffectiveTarget = useMemo(() => {
    return employees.map((emp) => {
      const activeSession = emp.activeSessionId ? sessionsById.get(emp.activeSessionId) : undefined;
      const teamAgent = config ? getAgentById(config, emp.teamAgentId) : undefined;
      const teamDefaultRuntime = (teamAgent?.runtime ?? null) as RuntimeType | null;
      const effectiveTarget = resolveEffectiveEmployeeTarget(emp, activeSession, teamDefaultRuntime);
      if (effectiveTarget === emp.defaultTarget) return emp;
      return { ...emp, defaultTarget: effectiveTarget };
    });
  }, [config, employees, sessionsById]);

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

  const visibleProviders = useMemo(
    () =>
      filterVisibleProvidersForModelMenu(
        providers.filter(
          (provider) =>
            provider.models.length > 0
            && (!apiKeys || isProviderAvailable(provider, apiKeys, providerVerifyStatus ?? {})),
        ),
      ),
    [apiKeys, providerVerifyStatus, providers],
  );

  // Resolve the effective global default provider & model from user config.
  const globalDefaultTarget = useMemo(() => {
    const globalProviderId =
      config.defaultModelSelection?.providerId
      ?? config.defaultProviderId
      ?? visibleProviders[0]?.id;
    const globalProvider =
      visibleProviders.find((p) => p.id === globalProviderId)
      ?? providers.find((p) => p.id === globalProviderId)
      ?? visibleProviders[0];
    const globalModelId =
      config.defaultModelSelection?.model
      ?? globalProvider?.models[0]?.model;
    return {
      provider: globalProvider,
      providerId: globalProvider?.id,
      model: globalModelId,
      label: resolveProviderModelDisplayName(globalProvider, globalModelId, '跟随全局'),
    };
  }, [config.defaultModelSelection, config.defaultProviderId, providers, visibleProviders]);

  // Build Eunuch model options: first item is always "全局默认", followed by available configured models.
  const modelOptions = useMemo<MeetingModelOption[]>(() => {
    const list: MeetingModelOption[] = [
      {
        id: 'global',
        label: globalDefaultTarget.label,
        sub: '跟随全局默认模型',
        isGlobal: true,
        providerId: globalDefaultTarget.providerId,
        model: globalDefaultTarget.model,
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
  }, [globalDefaultTarget, visibleProviders]);

  const selectedModelId = useMemo(() => {
    if (manualModelId && modelOptions.some((opt) => opt.id === manualModelId)) {
      return manualModelId;
    }
    const explicitProvider = sessionMeta?.activeTarget?.providerId || sessionMeta?.providerId;
    const explicitModel = sessionMeta?.activeTarget?.modelId || sessionMeta?.model;
    if (!explicitProvider || !explicitModel) return 'global';
    const candidateId = `${explicitProvider}::${explicitModel}`;
    return modelOptions.some((opt) => opt.id === candidateId) ? candidateId : 'global';
  }, [manualModelId, modelOptions, sessionMeta?.activeTarget, sessionMeta?.model, sessionMeta?.providerId]);

  const effectiveEunuchExecution = useMemo(() => {
    const chosen = modelOptions.find((opt) => opt.id === selectedModelId) ?? modelOptions[0];
    const providerId = chosen?.providerId ?? globalDefaultTarget.providerId;
    const model = chosen?.model ?? globalDefaultTarget.model;
    const provider =
      visibleProviders.find((p) => p.id === providerId)
      ?? providers.find((p) => p.id === providerId)
      ?? globalDefaultTarget.provider;
    const providerEnv = buildMeetingProviderEnv(
      provider,
      apiKeys,
      config.providerModelAliases,
    );
    return { providerId: provider?.id ?? providerId, model, providerEnv };
  }, [apiKeys, config.providerModelAliases, globalDefaultTarget, modelOptions, providers, selectedModelId, visibleProviders]);

  // Per-team fallback model labels for MeetingRosterPanel when an employee has no explicit defaultTarget
  const teamFallbackMetaById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      if (!project.agentId) continue;
      const agent = config ? getAgentById(config, project.agentId) : undefined;
      const rawModel = agent?.model || project.model || '';
      const modelName = rawModel ? formatFallbackModelDisplayName(rawModel, agent?.runtime) : '';
      if (modelName) {
        map.set(project.agentId, modelName);
      }
    }
    return map;
  }, [config, projects]);

  const handleClearRuntimeError = useCallback(() => {
    setAgentError(null);
  }, [setAgentError]);

  const handleSelectModel = useCallback(
    async (option: MeetingModelOption) => {
      setAgentError(null);
      setManualModelId(option.id);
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
    [sessionId, setAgentError, setSessionMeta, tabId],
  );

  const handleSendRequest = useCallback(
    (request: MeetingSendRequest) => {
      setAgentError(null);
      const enriched: MeetingSendRequest = {
        ...request,
        ...(effectiveEunuchExecution.providerId ? { providerId: effectiveEunuchExecution.providerId } : {}),
        ...(effectiveEunuchExecution.model ? { model: effectiveEunuchExecution.model } : {}),
        ...(effectiveEunuchExecution.providerEnv ? { providerEnv: effectiveEunuchExecution.providerEnv } : {}),
      };
      return apiPost<MeetingSendResponse>('/api/meeting/send', enriched);
    },
    [apiPost, effectiveEunuchExecution, setAgentError],
  );

  return (
    <MeetingView
      title={title}
      messages={timelineMessages}
      employees={employeesWithEffectiveTarget}
      teams={teams}
      runningSessionIds={runningSessionIds}
      sessionActivity={activity}
      eunuchThinking={eunuchThinking}
      runtimeError={agentError}
      onClearRuntimeError={handleClearRuntimeError}
      draftKey={meetingSessionId}
      modelOptions={modelOptions}
      selectedModelId={selectedModelId}
      teamFallbackMetaById={teamFallbackMetaById}
      onSelectModel={handleSelectModel}
      onSendRequest={handleSendRequest}
      onOpenSession={onOpenSession}
    />
  );
}
