/**
 * Determines whether a `PATCH /sessions/:id` payload mutated any session
 * execution/model/runtime configuration field that live UI subscribers
 * (`TabProvider` → `Chat.tsx`) must re-sync via `chat:session-config-changed`.
 */
export const SESSION_CONFIG_PATCH_FIELDS = [
  'model',
  'providerId',
  'providerRoute',
  'providerExecutionIdentity',
  'providerEnvJson',
  'activeTarget',
  'runtime',
  'runtimeConfig',
  'reasoningEffort',
  'permissionMode',
  'mcpEnabledServers',
  'enabledPluginIds',
  'enabledOfficialToolIds',
  'knowledgeBaseIds',
] as const;

export function shouldBroadcastSessionConfigChanged(
  payload: Record<string, unknown> | null | undefined,
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  return SESSION_CONFIG_PATCH_FIELDS.some((field) => payload[field] !== undefined);
}
