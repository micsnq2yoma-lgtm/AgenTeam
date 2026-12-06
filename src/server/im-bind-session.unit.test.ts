import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseArgs, validateCliCommand } from '../cli/agenteam';
import { handleImBindSession } from './admin-api';
import { projectScopedChannels, readChannelIdentities } from './utils/channel-discovery';
import { managementApi } from './utils/management-api-client';

vi.mock('./utils/management-api-client', () => ({
  managementApi: vi.fn(),
}));

describe('IM channel session binding CLI & admin API', () => {
  beforeEach(() => {
    vi.mocked(managementApi).mockReset();
  });

  it('validates and parses agenteam im bind-session and rebind-session flags without swallowing args', () => {
    const parsedDefault = parseArgs([
      'im', 'bind-session', '--default', '--channel', 'ch-feishu', '--session', 'sess-1', '--json',
    ]);
    expect(validateCliCommand(parsedDefault.positional)).toBeUndefined();
    expect(parsedDefault.flags).toMatchObject({
      default: true,
      channel: 'ch-feishu',
      session: 'sess-1',
      json: true,
    });

    const parsedRebind = parseArgs([
      'im', 'rebind-session', '--channel', 'ch-wx', '--session', 'sess-2', '--session-key', 'agent:a:openclaw:openclaw-weixin:private:u1',
    ]);
    expect(validateCliCommand(parsedRebind.positional)).toBeUndefined();
    expect(parsedRebind.flags).toMatchObject({
      channel: 'ch-wx',
      session: 'sess-2',
      sessionKey: 'agent:a:openclaw:openclaw-weixin:private:u1',
    });

    const parsedClear = parseArgs(['im', 'bind-session', '--clear-default', '--channel', 'ch-feishu']);
    expect(validateCliCommand(parsedClear.positional)).toBeUndefined();
    expect(parsedClear.flags).toMatchObject({
      clearDefault: true,
      channel: 'ch-feishu',
    });
  });

  it('forwards bind-session requests to managementApi and surfaces AMBIGUOUS_SESSION_KEY details', async () => {
    const missingChannel = await handleImBindSession({ sessionId: 'sess-1' });
    expect(missingChannel.success).toBe(false);
    expect(missingChannel.error).toContain('--channel');

    const missingSession = await handleImBindSession({ channelId: 'ch-1' });
    expect(missingSession.success).toBe(false);
    expect(missingSession.error).toContain('--session');

    vi.mocked(managementApi).mockResolvedValueOnce({
      ok: true,
      mode: 'rebind',
      channelId: 'ch-1',
      sessionKey: 'agent:a:feishu:private:u1',
      sessionId: 'sess-2',
      previousSessionId: 'sess-1',
      changed: true,
    });
    const okRes = await handleImBindSession({
      channelId: 'ch-1',
      sessionId: 'sess-2',
      sessionKey: 'agent:a:feishu:private:u1',
    });
    expect(okRes.success).toBe(true);
    expect(vi.mocked(managementApi)).toHaveBeenCalledWith('/api/im/bind-session', 'POST', {
      channelId: 'ch-1',
      sessionId: 'sess-2',
      sessionKey: 'agent:a:feishu:private:u1',
    });

    vi.mocked(managementApi).mockResolvedValueOnce({
      ok: false,
      code: 'AMBIGUOUS_SESSION_KEY',
      error: '该渠道存在多条已绑定对话',
      boundSessions: [
        { sessionKey: 'k1', sessionId: 's1' },
        { sessionKey: 'k2', sessionId: 's2' },
      ],
    });
    const ambiguous = await handleImBindSession({ channelId: 'ch-1', sessionId: 'sess-3' });
    expect(ambiguous.success).toBe(false);
    expect(ambiguous.data).toMatchObject({
      code: 'AMBIGUOUS_SESSION_KEY',
      boundSessions: [
        { sessionKey: 'k1', sessionId: 's1' },
        { sessionKey: 'k2', sessionId: 's2' },
      ],
    });
  });

  it('projects defaultSessionId and boundSessions onto scoped channels from /api/im/channels', async () => {
    vi.mocked(managementApi).mockResolvedValueOnce({
      ok: true,
      channels: [
        {
          channelId: 'ch-1',
          agentId: 'agent-1',
          platform: 'feishu',
          pluginId: null,
          defaultSessionId: 'sess-default',
          boundSessions: [{ sessionKey: 'k1', sessionId: 'sess-1', chatType: 'private' }],
        },
      ],
    });
    const identities = await readChannelIdentities();
    const projected = projectScopedChannels(
      [{ channelId: 'ch-1', platform: 'feishu', targetTypes: [] }],
      identities,
    );
    expect(projected[0]).toMatchObject({
      channelId: 'ch-1',
      agentId: 'agent-1',
      defaultSessionId: 'sess-default',
      boundSessions: [{ sessionKey: 'k1', sessionId: 'sess-1', chatType: 'private' }],
    });
  });
});
