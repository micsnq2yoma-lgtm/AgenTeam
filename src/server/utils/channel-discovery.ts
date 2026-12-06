import { managementApi } from './management-api-client';

type ChannelIdentity = {
  platform: string | null;
  pluginId: string | null;
  agentId?: string | null;
  defaultSessionId?: string | null;
  boundSessions?: Array<Record<string, unknown>>;
};
type ConfiguredChannel = {
  id: string;
  type?: string;
  name?: string;
  enabled?: boolean;
  openclawPluginId?: string;
  defaultSessionId?: string;
};

/** Installation names are not protocol aliases. Only the App's live adapter
 * can report a registered plugin platform; a stopped plugin stays unknown. */
export async function readChannelIdentities(): Promise<Map<string, ChannelIdentity>> {
  const response = await managementApi('/api/im/channels');
  const channels = response.ok && Array.isArray(response.channels) ? response.channels : [];
  return new Map(channels.map(channel => [channel.channelId ?? channel.botId, {
    platform: channel.platform ?? null,
    pluginId: channel.pluginId ?? null,
    ...(channel.agentId !== undefined ? { agentId: channel.agentId ?? null } : {}),
    ...(channel.defaultSessionId !== undefined ? { defaultSessionId: channel.defaultSessionId ?? null } : {}),
    ...(Array.isArray(channel.boundSessions) ? { boundSessions: channel.boundSessions } : {}),
  }]));
}

export function projectConfiguredChannel(channel: ConfiguredChannel, identities: Map<string, ChannelIdentity>) {
  const identity = identities.get(channel.id);
  const pluginId = channel.type?.startsWith('openclaw:') ? (channel.openclawPluginId ?? channel.type.slice('openclaw:'.length)) : null;
  return {
    id: channel.id,
    // Published config field retained for compatibility; never used as protocol identity.
    type: channel.type,
    platform: identity?.platform ?? (pluginId ? null : channel.type ?? null),
    pluginId,
    name: channel.name,
    enabled: channel.enabled,
    ...(channel.defaultSessionId !== undefined || identity?.defaultSessionId !== undefined
      ? { defaultSessionId: channel.defaultSessionId ?? identity?.defaultSessionId ?? null }
      : {}),
    ...(identity?.boundSessions !== undefined ? { boundSessions: identity.boundSessions } : {}),
  };
}

/** CLI-only projection. Internal turn context and send resolution keep their
 * existing owner snapshot; discovery does not rewrite that execution state. */
export function projectScopedChannels(channels: Array<Record<string, unknown>>, identities: Map<string, ChannelIdentity>) {
  return channels.map(channel => {
    const identity = identities.get(String(channel.channelId));
    return {
      ...channel,
      platform: identity?.platform
        ?? (typeof channel.platform === 'string' && !channel.platform.startsWith('openclaw:') ? channel.platform : null),
      pluginId: identity?.pluginId ?? null,
      ...(identity?.agentId !== undefined ? { agentId: identity.agentId } : {}),
      ...(identity?.defaultSessionId !== undefined ? { defaultSessionId: identity.defaultSessionId } : {}),
      ...(identity?.boundSessions !== undefined ? { boundSessions: identity.boundSessions } : {}),
    };
  });
}
