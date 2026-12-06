import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '@/utils/browserMock';

export interface ImChannelPeer {
  id: string;
  sessionKey: string | null;
  sourceType: 'private' | 'group';
  sourceId: string;
  name: string | null;
  sessionId: string | null;
  sessionIds: string[];
  access: 'pending' | 'approved' | 'bound' | 'blocked' | 'open' | null;
}

export interface ImChannelPeersRow {
  channelId: string;
  platform: string;
  name: string | null;
  enabled: boolean;
  setupCompleted?: boolean;
  online: boolean;
  status: string;
  error?: string | null;
  loadError?: string | null;
  peers: ImChannelPeer[];
}

export async function fetchImChannelPeers(agentId: string): Promise<{ channels: ImChannelPeersRow[] }> {
  if (!isTauriEnvironment()) {
    return { channels: [] };
  }
  return invoke<{ channels: ImChannelPeersRow[] }>('cmd_im_channel_peers', { agentId });
}
