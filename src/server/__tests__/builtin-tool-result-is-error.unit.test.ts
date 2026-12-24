import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdkMocks = vi.hoisted(() => ({
  query: vi.fn(),
}));
const storeMocks = vi.hoisted(() => {
  const cursor = { persistedMessageCount: 0 } as never;
  return {
    cursor,
    appendSessionMessages: vi.fn(),
    mutateSessionTranscript: vi.fn(),
    loadSessionTranscript: vi.fn(),
  };
});

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: (...args: unknown[]) => sdkMocks.query(...args),
  };
});

vi.mock('../sse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sse')>();
  return {
    ...actual,
    broadcast: vi.fn(),
    broadcastLive: vi.fn(),
  };
});

vi.mock('../SessionStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../SessionStore')>();
  return {
    ...actual,
    commitPreparedSessionForFirstUserTurn: vi.fn(),
    saveSessionMetadata: vi.fn(async () => undefined),
    appendSessionMessages: storeMocks.appendSessionMessages,
    mutateSessionTranscript: storeMocks.mutateSessionTranscript,
    loadSessionTranscript: storeMocks.loadSessionTranscript,
  };
});

import { broadcast, broadcastLive } from '../sse';
import {
  enqueueUserMessage,
  getMessages,
  initializeAgent,
  interruptCurrentResponse,
} from '../agent-session';
import { resetQueueForTest } from '../builtin-session/queue';
import { resetLifecycleForTest } from '../builtin-session/lifecycle';
import { resetTurnForTest } from '../builtin-session/turn';
import { resetTranscriptForTest } from '../builtin-session/transcript';
import { NO_CHANNEL_DELIVERY } from '../session-core/channel-delivery';

function createScriptedSdkQuery(
  options: { prompt: AsyncIterable<unknown> },
  scriptedMessages: unknown[],
) {
  const prompt = options.prompt[Symbol.asyncIterator]();
  const iterator = (async function* () {
    const first = await prompt.next();
    if (first.done) return;
    for (const msg of scriptedMessages) {
      yield msg;
    }
  })();
  return Object.assign(iterator, {
    initializationResult: vi.fn(async () => ({ commands: [] })),
    interrupt: vi.fn(async () => undefined),
    close: vi.fn(),
    mcpServerStatus: vi.fn(async () => []),
    setModel: vi.fn(async () => undefined),
    applyFlagSettings: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    supportedModels: vi.fn(async () => []),
  });
}

describe('DEF-025: Builtin SDK user-role tool_result is_error propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLifecycleForTest();
    resetQueueForTest();
    resetTurnForTest();
    resetTranscriptForTest();
    storeMocks.loadSessionTranscript.mockReset();
    storeMocks.loadSessionTranscript.mockResolvedValue({
      messages: [],
      cursor: storeMocks.cursor,
      hasMalformedRows: false,
    });
    storeMocks.appendSessionMessages.mockReset();
    storeMocks.appendSessionMessages.mockResolvedValue({
      ok: true,
      action: 'appended',
      count: 0,
      totalCount: 0,
      cursor: storeMocks.cursor,
    });
    storeMocks.mutateSessionTranscript.mockReset();
    storeMocks.mutateSessionTranscript.mockResolvedValue({
      ok: true,
      action: 'noop',
      cursor: storeMocks.cursor,
    });
  });

  afterEach(async () => {
    await interruptCurrentResponse().catch(() => undefined);
    resetLifecycleForTest();
    resetQueueForTest();
    resetTurnForTest();
    resetTranscriptForTest();
  });

  it('propagates is_error === true (and false/undefined as false) for top-level and subagent user tool_result to SSE and transcript', async () => {
    const scriptedMessages = [
      // Stream tool_use starts so both legacy and V2 transcript projections register the tool blocks
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tool-err', name: 'Read', input: { file_path: '/missing.txt' } },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'tool-ok', name: 'Read', input: { file_path: '/ok.txt' } },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 2,
          content_block: { type: 'tool_use', id: 'tool-undef', name: 'Read', input: { file_path: '/undef.txt' } },
        },
      },
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 3,
          content_block: { type: 'tool_use', id: 'tool-parent', name: 'Agent', input: { prompt: 'check' } },
        },
      },
      // Top-level assistant message with 3 tool_use blocks (err, ok, undef) + 1 Task parent
      {
        type: 'assistant',
        uuid: 'asst-1',
        message: {
          id: 'msg-asst-1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tool-err', name: 'Read', input: { file_path: '/missing.txt' } },
            { type: 'tool_use', id: 'tool-ok', name: 'Read', input: { file_path: '/ok.txt' } },
            { type: 'tool_use', id: 'tool-undef', name: 'Read', input: { file_path: '/undef.txt' } },
            { type: 'tool_use', id: 'tool-parent', name: 'Agent', input: { prompt: 'check' } },
          ],
        },
      },
      // Subagent assistant message with 2 nested tool_use blocks
      {
        type: 'assistant',
        uuid: 'asst-sub-1',
        parent_tool_use_id: 'tool-parent',
        message: {
          id: 'msg-sub-1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'sub-err', name: 'Read', input: { file_path: '/sub-missing.txt' } },
            { type: 'tool_use', id: 'sub-ok', name: 'Read', input: { file_path: '/sub-ok.txt' } },
          ],
        },
      },
      // Subagent user-role tool_result blocks (is_error: true vs false)
      {
        type: 'user',
        uuid: 'user-sub-res-1',
        parent_tool_use_id: 'tool-parent',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'sub-err', content: 'ENOENT: sub-missing.txt', is_error: true },
            { type: 'tool_result', tool_use_id: 'sub-ok', content: 'sub-ok-content', is_error: false },
          ],
        },
      },
      // Top-level user-role tool_result blocks (is_error: true, false, omitted)
      {
        type: 'user',
        uuid: 'user-res-1',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tool-err', content: 'ENOENT: missing.txt', is_error: true },
            { type: 'tool_result', tool_use_id: 'tool-ok', content: 'ok-content', is_error: false },
            { type: 'tool_result', tool_use_id: 'tool-undef', content: 'undef-content' },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'asst-final',
        message: {
          id: 'msg-asst-final',
          role: 'assistant',
          content: [{ type: 'text', text: 'Done inspecting files.' }],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 1200,
        duration_api_ms: 900,
        num_turns: 1,
        session_id: 'sess-def025',
      },
    ];

    sdkMocks.query.mockImplementation((opts: { prompt: AsyncIterable<unknown> }) =>
      createScriptedSdkQuery(opts, scriptedMessages),
    );

    await initializeAgent(process.cwd(), null, undefined, {
      preWarmDisabled: true,
    });

    let terminalSettled!: () => void;
    const done = new Promise<void>((resolve) => {
      terminalSettled = resolve;
    });

    await enqueueUserMessage(
      'read files',
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        channelDelivery: NO_CHANNEL_DELIVERY,
        onTerminal: () => terminalSettled(),
      },
    );
    await done;

    const broadcasts = [
      ...vi.mocked(broadcast).mock.calls,
      ...vi.mocked(broadcastLive).mock.calls,
    ];
    const topResults = broadcasts
      .filter(([event]) => event === 'chat:tool-result-complete')
      .map(([, payload]) => payload as { toolUseId: string; isError?: boolean; content?: string });
    const subResults = broadcasts
      .filter(([event]) => event === 'chat:subagent-tool-result-complete')
      .map(([, payload]) => payload as { parentToolUseId: string; toolUseId: string; isError?: boolean; content?: string });

    // Top-level SSE broadcasts preserve exact isError
    expect(topResults).toContainEqual(
      expect.objectContaining({ toolUseId: 'tool-err', isError: true }),
    );
    expect(topResults).toContainEqual(
      expect.objectContaining({ toolUseId: 'tool-ok', isError: false }),
    );
    expect(topResults).toContainEqual(
      expect.objectContaining({ toolUseId: 'tool-undef', isError: false }),
    );

    // Subagent SSE broadcasts preserve exact isError
    expect(subResults).toContainEqual(
      expect.objectContaining({ parentToolUseId: 'tool-parent', toolUseId: 'sub-err', isError: true }),
    );
    expect(subResults).toContainEqual(
      expect.objectContaining({ parentToolUseId: 'tool-parent', toolUseId: 'sub-ok', isError: false }),
    );

    // Persisted / in-memory transcript blocks preserve exact isError
    const assistantMsg = getMessages().find((m) => m.role === 'assistant');
    expect(assistantMsg).toBeDefined();
    const blocks = Array.isArray(assistantMsg?.content) ? assistantMsg.content : [];
    const findTool = (id: string) =>
      blocks.find((b) => typeof b === 'object' && b !== null && 'tool' in b && b.tool?.id === id)?.tool;

    expect(findTool('tool-err')?.isError).toBe(true);
    expect(findTool('tool-ok')?.isError).toBe(false);
    expect(findTool('tool-undef')?.isError).toBe(false);

    const parentTool = findTool('tool-parent');
    const subErr = parentTool?.subagentCalls?.find((c) => c.id === 'sub-err');
    const subOk = parentTool?.subagentCalls?.find((c) => c.id === 'sub-ok');
    expect(subErr?.isError).toBe(true);
    expect(subOk?.isError).toBe(false);
  });
});
