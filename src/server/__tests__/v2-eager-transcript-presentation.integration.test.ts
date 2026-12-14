import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  home: '',
  events: [] as Array<{ event: string; data: unknown }>,
}));

vi.mock('os', async (original) => ({
  ...(await original<typeof import('os')>()),
  homedir: () => state.home,
}));

vi.mock('../sse', async (original) => ({
  ...(await original<typeof import('../sse')>()),
  broadcast: (event: string, data: unknown) => {
    state.events.push({ event, data });
  },
  broadcastLive: (event: string, data: unknown) => {
    state.events.push({ event, data });
  },
}));

describe('V2 TranscriptPresentation eager subscription before first broadcast', () => {
  let workspaceDir = '';

  beforeEach(async () => {
    state.home = await mkdtemp(join(tmpdir(), 'agenteam-v2-eager-'));
    workspaceDir = join(state.home, 'workspace');
    state.events.length = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    const store = await import('../SessionStore');
    await store.drainSessionTranscripts();
    if (state.home) {
      await rm(state.home, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('external runtime emits chat:transcript-operation on first user admitUser even before any prior broadcast', async () => {
    vi.stubEnv('AGENTEAM_RUNTIME', 'antigravity');
    const store = await import('../SessionStore');
    const externalSession = await import('../runtimes/external-session');
    const externalTranscript = await import('../runtimes/external-session/transcript-persistence');

    const created = await store.createSession(workspaceDir, { runtime: 'antigravity' });
    await store.getActiveSessionTranscript(created.id)?.writer.flush();

    await externalSession.restoreExternalSessionState(created.id, workspaceDir, {
      type: 'agent-channel',
      platform: 'openclaw-weixin' as never,
      sourceType: 'private',
    });

    // Clear any events emitted during restore so we specifically test the fresh
    // ProductTranscriptContent -> admitUser path prior to any broadcast().
    state.events.length = 0;

    externalTranscript.pushExternalSessionMessage({
      id: 'user-im-first-1',
      role: 'user',
      content: '微信渠道首条消息必须通过 V2 chat:transcript-operation 广播',
      timestamp: '2026-12-14T04:00:00.000Z',
    });

    const transcriptOps = state.events
      .filter((entry) => entry.event === 'chat:transcript-operation')
      .map((entry) => (entry.data as { operation?: { kind?: string; message?: { id?: string }; messageId?: string; text?: string } }).operation);

    expect(transcriptOps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'message-create',
          message: expect.objectContaining({ id: 'user-im-first-1', role: 'user' }),
        }),
        expect.objectContaining({
          kind: 'text-append',
          messageId: 'user-im-first-1',
          text: expect.stringContaining('微信渠道首条消息必须通过 V2 chat:transcript-operation 广播'),
        }),
      ]),
    );
  });

  it('builtin runtime emits chat:transcript-operation on first appendMessage even before any prior broadcast', async () => {
    vi.stubEnv('AGENTEAM_RUNTIME', 'builtin');
    const store = await import('../SessionStore');
    const agentSession = await import('../agent-session');
    const builtinTranscript = await import('../builtin-session/transcript');

    const created = await store.createSession(workspaceDir, { runtime: 'builtin' });
    await store.getActiveSessionTranscript(created.id)?.writer.flush();

    await agentSession.initializeAgent(workspaceDir, null, created.id, {
      preWarmDisabled: true,
    });
    await store.activateSessionTranscript(created.id);

    state.events.length = 0;

    builtinTranscript.appendMessage({
      id: 'user-builtin-first-1',
      role: 'user',
      content: 'Builtin 首条渠道消息必须通过 V2 chat:transcript-operation 广播',
      timestamp: '2026-12-14T04:00:01.000Z',
    });

    const transcriptOps = state.events
      .filter((entry) => entry.event === 'chat:transcript-operation')
      .map((entry) => (entry.data as { operation?: { kind?: string; message?: { id?: string }; messageId?: string; text?: string } }).operation);

    expect(transcriptOps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'message-create',
          message: expect.objectContaining({ id: 'user-builtin-first-1', role: 'user' }),
        }),
        expect.objectContaining({
          kind: 'text-append',
          messageId: 'user-builtin-first-1',
          text: expect.stringContaining('Builtin 首条渠道消息必须通过 V2 chat:transcript-operation 广播'),
        }),
      ]),
    );
  });
});
