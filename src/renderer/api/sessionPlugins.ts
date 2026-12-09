import { apiPostJson } from '@/api/apiFetch';
import type { SessionMetadata } from '@/api/sessionClient';
import type { AgentPluginOverrides } from '../../../shared/unifiedPlugin';

export interface SessionPluginMutationResponse {
  success: boolean;
  error?: string;
  sessionConfig?: 'saved';
  runtimeApply?: 'applied' | 'deferred' | 'failed' | 'not-bound';
  metadata?: SessionMetadata;
  pluginId?: string;
  enabled?: boolean;
}

export async function toggleSessionUnifiedPlugin(payload: {
  agentId: string;
  sessionId: string;
  pluginId: string;
  enabled: boolean;
}): Promise<SessionPluginMutationResponse> {
  return apiPostJson<SessionPluginMutationResponse>(
    '/api/plugins/session-toggle',
    payload,
  );
}

export async function resetSessionUnifiedPlugins(payload: {
  agentId: string;
  sessionId: string;
}): Promise<SessionPluginMutationResponse> {
  return apiPostJson<SessionPluginMutationResponse>(
    '/api/plugins/session-reset',
    payload,
  );
}

export function sessionPluginOverrides(
  metadata: Pick<SessionMetadata, 'pluginOverrides'> | null | undefined,
): AgentPluginOverrides | null {
  return metadata?.pluginOverrides ?? null;
}
