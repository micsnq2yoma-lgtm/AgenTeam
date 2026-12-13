import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  startPluginBridgeHostServer,
  type HostBotLaunchPayload,
  type PluginBridgeHostServer,
} from './host-mode';

describe('C1 shared plugin-bridge host mode', () => {
  let host: PluginBridgeHostServer | null = null;

  afterEach(async () => {
    if (host) {
      await host.close();
      host = null;
    }
  });

  it('hosts multiple bots of the same plugin with isolated env/ports and independent lifecycle', async () => {
    const launched: HostBotLaunchPayload[] = [];
    const terminated: string[] = [];

    host = await startPluginBridgeHostServer({
      hostPort: 0,
      pluginDir: '/tmp/openclaw-plugins/openclaw-weixin',
      workerScriptUrl: 'file:///tmp/plugin-bridge-dist.mjs',
      spawner: (payload) => {
        launched.push(payload);
        return {
          botId: payload.botId,
          port: payload.port,
          terminate: vi.fn(async () => {
            terminated.push(payload.botId);
            return 0;
          }),
        };
      },
    });

    const baseUrl = `http://127.0.0.1:${host.port}`;

    // Launch two Weixin bots inside the same plugin host process.
    const r1 = await fetch(`${baseUrl}/host/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botId: 'wx-bot-1',
        port: 41001,
        rustPort: 31000,
        pluginDir: '/tmp/openclaw-plugins/openclaw-weixin',
        configJson: '{"accountId":"wx-1"}',
        stateDir: '/tmp/agents/a1/openclaw-state',
        configPath: '/tmp/agents/a1/openclaw-state/openclaw.json',
        oauthDir: '/tmp/agents/a1/openclaw-state/credentials',
      }),
    });
    expect(r1.status).toBe(200);

    const r2 = await fetch(`${baseUrl}/host/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botId: 'wx-bot-2',
        port: 41002,
        rustPort: 31000,
        pluginDir: '/tmp/openclaw-plugins/openclaw-weixin',
        configJson: '{"accountId":"wx-2"}',
        stateDir: '/tmp/agents/a2/openclaw-state',
        configPath: '/tmp/agents/a2/openclaw-state/openclaw.json',
        oauthDir: '/tmp/agents/a2/openclaw-state/credentials',
      }),
    });
    expect(r2.status).toBe(200);

    expect(launched).toHaveLength(2);
    expect(launched[0].stateDir).toBe('/tmp/agents/a1/openclaw-state');
    expect(launched[1].stateDir).toBe('/tmp/agents/a2/openclaw-state');
    expect(launched[0].port).toBe(41001);
    expect(launched[1].port).toBe(41002);

    const health = (await (await fetch(`${baseUrl}/host/health`)).json()) as {
      ok: boolean;
      botCount: number;
      activeBots: string[];
    };
    expect(health.ok).toBe(true);
    expect(health.botCount).toBe(2);
    expect(health.activeBots.sort()).toEqual(['wx-bot-1', 'wx-bot-2']);

    // Stopping bot 1 must leave bot 2 running untouched.
    const del1 = (await (
      await fetch(`${baseUrl}/host/bots/wx-bot-1`, { method: 'DELETE' })
    ).json()) as { ok: boolean; removed: boolean; remainingBots: number };
    expect(del1).toEqual({ ok: true, botId: 'wx-bot-1', removed: true, remainingBots: 1 });
    expect(terminated).toEqual(['wx-bot-1']);
    expect(host.activeBotIds()).toEqual(['wx-bot-2']);

    // Restarting bot 1 on a fresh port must cleanly spawn a replacement worker.
    const r1Restart = await fetch(`${baseUrl}/host/bots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        botId: 'wx-bot-1',
        port: 41003,
        rustPort: 31000,
        pluginDir: '/tmp/openclaw-plugins/openclaw-weixin',
        configJson: '{"accountId":"wx-1"}',
        stateDir: '/tmp/agents/a1/openclaw-state',
        configPath: '/tmp/agents/a1/openclaw-state/openclaw.json',
        oauthDir: '/tmp/agents/a1/openclaw-state/credentials',
      }),
    });
    expect(r1Restart.status).toBe(200);
    expect(launched).toHaveLength(3);
    expect(launched[2].port).toBe(41003);
    expect(host.activeBotIds().sort()).toEqual(['wx-bot-1', 'wx-bot-2']);
  });
});
