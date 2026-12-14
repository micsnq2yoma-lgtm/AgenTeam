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

  it('external admission binds V2 turn.id to the queue id while rootUserMessageId stays the user message id', async () => {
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
    const transcript = store.getActiveSessionTranscript(created.id)!;

    externalTranscript.pushExternalSessionMessage({
      id: 'u-ext-1',
      role: 'user',
      content: 'external queue identity',
      timestamp: '2026-12-14T04:00:02.000Z',
    }, 'q-ext-1');

    const projection = transcript.writer.projection;
    expect(projection.turns.get('q-ext-1')).toMatchObject({
      id: 'q-ext-1',
      rootUserMessageId: 'u-ext-1',
      status: 'running',
    });
    expect(projection.turns.has('u-ext-1')).toBe(false);
    expect(projection.messages.get('u-ext-1')?.turnId).toBe('q-ext-1');

    // A mid-turn message admitted without a queue id joins the running turn.
    externalTranscript.pushExternalSessionMessage({
      id: 'u-ext-2',
      role: 'user',
      content: 'external mid-turn steer',
      timestamp: '2026-12-14T04:00:03.000Z',
    });
    expect(projection.turns.size).toBe(1);
    expect(projection.messages.get('u-ext-2')?.turnId).toBe('q-ext-1');
    await transcript.writer.flush();
  });

  it('builtin admission binds V2 turn.id to the queue id while rootUserMessageId stays the user message id', async () => {
    vi.stubEnv('AGENTEAM_RUNTIME', 'builtin');
    const store = await import('../SessionStore');
    const agentSession = await import('../agent-session');
    const builtinTranscript = await import('../builtin-session/transcript');

    const created = await store.createSession(workspaceDir, { runtime: 'builtin' });
    await store.getActiveSessionTranscript(created.id)?.writer.flush();
    await agentSession.initializeAgent(workspaceDir, null, created.id, { preWarmDisabled: true });
    await store.activateSessionTranscript(created.id);
    const transcript = store.getActiveSessionTranscript(created.id)!;

    builtinTranscript.appendMessage({
      id: 'u-builtin-1',
      role: 'user',
      content: 'builtin queue identity',
      timestamp: '2026-12-14T04:00:04.000Z',
    }, 'q-builtin-1');

    const projection = transcript.writer.projection;
    expect(projection.turns.get('q-builtin-1')).toMatchObject({
      id: 'q-builtin-1',
      rootUserMessageId: 'u-builtin-1',
      status: 'running',
    });
    expect(projection.turns.has('u-builtin-1')).toBe(false);
    expect(projection.messages.get('u-builtin-1')?.turnId).toBe('q-builtin-1');

    // A mid-turn message admitted without a queue id joins the running turn.
    builtinTranscript.appendMessage({
      id: 'u-builtin-2',
      role: 'user',
      content: 'builtin mid-turn steer',
      timestamp: '2026-12-14T04:00:05.000Z',
    });
    expect(projection.turns.size).toBe(1);
    expect(projection.messages.get('u-builtin-2')?.turnId).toBe('q-builtin-1');
    await transcript.writer.flush();
  });
});
