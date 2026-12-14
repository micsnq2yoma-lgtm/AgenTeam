import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
  deliverSessionWatchEvents: vi.fn<(...args: unknown[]) => Promise<undefined>>(
    async () => undefined,
  ),
  persistExternalTurn: vi.fn<(...args: unknown[]) => Promise<{
    ok: boolean;
    appendedAssistant: boolean;
    assistantMessageId: string;
    messageCount: number;
  }>>(async () => ({
    ok: true,
    appendedAssistant: true,
    assistantMessageId: 'msg-ext-1',
    messageCount: 2,
  })),
  updateSessionMetadata: vi.fn<(...args: unknown[]) => Promise<undefined>>(
    async () => undefined,
  ),
}));

vi.mock('./antigravity', () => ({
  AntigravityRuntime: class {},
}));

vi.mock('../sse', () => ({
  broadcast: (...args: unknown[]) => mocks.broadcast(...args),
  broadcastLive: (...args: unknown[]) => mocks.broadcast(...args),
  flushPendingLiveEvents: vi.fn(),
}));

vi.mock('../inbox/watch-deliver', () => ({
  deliverSessionWatchEvents: (...args: unknown[]) =>
    mocks.deliverSessionWatchEvents(...args),
}));

vi.mock('./external-session/transcript-persistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./external-session/transcript-persistence')>();
  return {
    ...actual,
    appendAndPersistExternalAssistantTurn: (...args: unknown[]) =>
      mocks.persistExternalTurn(...args),
  };
});

vi.mock('../SessionStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../SessionStore')>();
  return {
    ...actual,
    getSessionMetadata: vi.fn(() => undefined),
    getActiveSessionTranscript: vi.fn(() => undefined),
    updateSessionMetadata: (...args: unknown[]) =>
      mocks.updateSessionMetadata(...args),
  };
});

import { __persistTurnResultForTest } from './external-session';
import {
  appendExternalAssistantText,
  pushExternalContentBlock,
  resetExternalContentState,
} from './external-session/content-blocks';
import { bindExternalSessionContext } from './external-session/lifecycle';
import {
  didExternalLastTurnSucceed,
  getExternalTurnTerminalGeneration,
  markExternalTurnComplete,
  markExternalTurnStarted,
  resetExternalTurnAccumulators,
  setExternalLastTurnSucceeded,
} from './external-session/turn-lifecycle';

describe('external-session persistTurnResult adapter failure guard (ISS-021 P0-3 B3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetExternalContentState();
    resetExternalTurnAccumulators();
    bindExternalSessionContext({
      sessionId: 'sess-ext-guard-1',
      workspacePath: '/work/team',
      scenario: { type: 'desktop', surface: 'chat' },
    });
  });

  it('intercepts MODEL_PLACEHOLDER_M533 fake-complete text as error and never emits chat:message-complete or success watch event', async () => {
    const fakeSuccess =
      '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found';
    markExternalTurnStarted();
    appendExternalAssistantText(fakeSuccess);
    pushExternalContentBlock({ type: 'text', text: fakeSuccess });
    markExternalTurnComplete(
      { kind: 'turn_complete', status: 'completed' },
      { intentionalStopInProgress: false },
    );
    const gen = getExternalTurnTerminalGeneration();

    await __persistTurnResultForTest(gen);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(didExternalLastTurnSucceed()).toBe(false);
    expect(mocks.broadcast).not.toHaveBeenCalledWith('chat:message-complete', expect.anything());
    expect(mocks.broadcast).toHaveBeenCalledWith(
      'chat:message-error',
      expect.stringContaining('MODEL_PLACEHOLDER_M533'),
    );
    expect(mocks.deliverSessionWatchEvents).toHaveBeenCalledWith(
      'sess-ext-guard-1',
      expect.objectContaining({
        terminalStatus: 'error',
        error: expect.objectContaining({
          code: 'model_blocked',
          message: expect.stringContaining('MODEL_PLACEHOLDER_M533'),
        }),
      }),
      expect.anything(),
    );
  });

  it('allows legitimate zero-text pure tool turns to complete normally (Redline 6)', async () => {
    markExternalTurnStarted();
    setExternalLastTurnSucceeded(true);
    pushExternalContentBlock({
      type: 'tool_use',
      tool: {
        id: 'tool-1',
        name: 'Bash',
        input: { command: 'echo ok' },
        streamIndex: 0,
      },
    });
    markExternalTurnComplete(
      { kind: 'turn_complete', status: 'completed' },
      { intentionalStopInProgress: false },
    );
    const gen = getExternalTurnTerminalGeneration();

    await __persistTurnResultForTest(gen);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(didExternalLastTurnSucceed()).toBe(true);
    expect(mocks.broadcast).toHaveBeenCalledWith(
      'chat:message-complete',
      expect.objectContaining({ tool_count: 1 }),
      expect.anything(),
    );
    expect(mocks.broadcast).not.toHaveBeenCalledWith('chat:message-error', expect.anything());
    expect(mocks.deliverSessionWatchEvents).toHaveBeenCalledWith(
      'sess-ext-guard-1',
      expect.objectContaining({
        terminalStatus: 'complete',
        error: undefined,
      }),
      expect.anything(),
    );
  });
});
