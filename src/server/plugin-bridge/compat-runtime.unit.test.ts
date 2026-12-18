import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import routingIdentities from '../../shared/__fixtures__/channel-context/routing-identities.json';

import { createCompatRuntime } from './compat-runtime';
import { normalizeImInbound } from '../session-core/channel-context';
import {
  bindPendingStream,
  clearAllPendingDispatches,
  completePendingDispatch,
  enqueuePartial,
  enqueueRunStart,
  getPendingDispatch,
  TERMINAL_DELIVERY_DEADLINE_MS,
} from './pending-dispatch';
import {
  _getInheritedProxySnapshotForTests,
  _resetProxyStateForTests,
  getCurrentProxySettings,
} from '../proxy-state';
import { _setGeneralFetchTransportForTests } from '../utils/cancellation';

const originalProxySettings = getCurrentProxySettings();
const originalInheritedProxySnapshot = _getInheritedProxySnapshotForTests();

describe('plugin bridge compat runtime dispatch ownership', () => {
  beforeEach(() => {
    _resetProxyStateForTests(null, {});
    _setGeneralFetchTransportForTests(
      async (url, init) => globalThis.fetch(url, init as RequestInit),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetProxyStateForTests(originalProxySettings, originalInheritedProxySnapshot);
    _setGeneralFetchTransportForTests();
    vi.unstubAllGlobals();
    clearAllPendingDispatches();
  });

  it('releases the entire buffered wrapper after a renderer exceeds its deadline', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    const runtime = createCompatRuntime(31_426, 'bot', 'fixture');
    const renderer = Promise.withResolvers<void>();
    const ctx = { To: 'peer', SenderId: 'user', Body: 'hello' };
    let result: unknown;
    const completion = runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx, dispatcherOptions: { deliver: () => renderer.promise },
    }).then(value => { result = value; });
    await vi.advanceTimersByTimeAsync(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    completePendingDispatch(body.requestId, [{ text: 'done' }]);
    await vi.advanceTimersByTimeAsync(TERMINAL_DELIVERY_DEADLINE_MS + 1);
    expect(result).toMatchObject({ deliveryOutcome: 'unknown' });
    expect(ctx).toMatchObject({ AgenTeamDeliveryMode: 'tool_only' });
    // Releasing the test's vendor I/O is cleanup, not what settles the wrapper.
    renderer.resolve();
    await completion;
  });

  it.each(['protocol', 'buffered'] as const)('shares registered identity and inbound peer IDs with Rust handoffs (%s)', async path => {
    for (const row of routingIdentities) {
      const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
      vi.stubGlobal('fetch', fetchMock);
      const runtime = createCompatRuntime(31_426, 'bot', row.configured);
      runtime.setPluginId(row.registered);
      const ctx = { To: row.to, SenderId: 'sender', SenderName: 'Alice', Body: 'hello', ChatType: row.kind === 'group' ? 'group' : 'direct' };
      const pending = path === 'protocol'
        ? runtime.channel.reply.dispatchReplyFromConfig({ ctx, dispatcher: { sendFinalReply: () => true, markComplete: () => {}, getQueuedCounts: () => ({}) } })
        : runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({ ctx });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(body).toMatchObject({ botId: 'bot', pluginId: row.registered, chatId: row.inbound, chatType: row.kind === 'group' ? 'group' : 'direct' });
      if (body.requestId) completePendingDispatch(body.requestId, []);
      await pending;
    }
  });

  it.each(['protocol', 'buffered'] as const)('enriches sender before %s ingress while preserving body and route', async (path) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const query = vi.fn(async () => ({ details: JSON.stringify({ sessions: [
      { chat_id: 'sender-1', chat_type: 'single', chat_name: 'Alice' },
      { chat_id: 'group-1', chat_type: 'group', chat_name: 'Team' },
    ] }) }));
    const runtime = createCompatRuntime(31_426, 'bot-1', 'wecom', query);
    const ctx = { To: 'wecom:group-1', SenderId: 'sender-1', SenderName: 'sender-1',
      AccountId: 'account-1', Body: 'original query', ChatType: 'group' };
    const pending = path === 'protocol'
      ? runtime.channel.reply.dispatchReplyFromConfig({ ctx, dispatcher: {
        sendFinalReply: () => true, markComplete: () => {}, getQueuedCounts: () => ({}),
      } })
      : runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({ ctx });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}'));
    expect(body).toMatchObject({ senderId: 'sender-1', senderName: 'Alice', groupName: 'Team', chatId: 'group-1', text: 'original query', accountId: 'account-1' });
    expect(query).toHaveBeenCalledWith('account-1');
    expect(normalizeImInbound({ ...body, requestId: body.requestId ?? 'event', receivedAt: '2026-10-18T00:00:00Z' }).sender.name).toBe('Alice');
    if (body.requestId) completePendingDispatch(body.requestId, []);
    await pending;
  });

  it.each(['protocol', 'buffered'] as const)('projects QQ @ events on %s ingress without overriding explicit false', async path => {
    for (const explicit of [undefined, false]) {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
      vi.stubGlobal('fetch', fetchMock);
      const runtime = createCompatRuntime(31_426, 'bot', 'qqbot');
      const ctx = { To: 'qqbot:g', SenderId: 'u', Body: 'hi', ChatType: 'group', IsMention: explicit };
      const pending = path === 'protocol'
        ? runtime.channel.reply.dispatchReplyFromConfig({ ctx, dispatcher: { sendFinalReply: () => true, markComplete: () => {}, getQueuedCounts: () => ({}) } })
        : runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({ ctx });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(body.isMention).toBe(explicit ?? true);
      if (body.requestId) completePendingDispatch(body.requestId, []);
      await pending;
    }
  });

  it('resolves Lark transport group IDs through the plugin directory before ingress', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    const directory = vi.fn(async (kind, id) => [{ kind, id, name: 'Team' }]);
    const runtime = createCompatRuntime(31_426, 'bot', 'feishu', undefined, directory);
    const pending = runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({ctx:{ To: 'feishu:g', SenderId: 'u', SenderName: 'Alice', GroupSubject: 'g', Body: 'hi', ChatType: 'group', AccountId: 'account' }});
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(body.groupName).toBe('Team');
    expect(directory).toHaveBeenCalledWith('group', 'g', 'account');
    if (body.requestId) completePendingDispatch(body.requestId, []);
    await pending;
  });

  it('registers a request-scoped standard dispatcher before forwarding to Rust', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-feishu');
    const events: string[] = [];
    const finalPayloads: Array<Record<string, unknown>> = [];
    const dispatchPromise = runtime.channel.reply.dispatchReplyFromConfig({
      ctx: {
        To: 'chat:peer-1',
        SenderId: 'sender-1',
        AccountId: 'account-1',
        Body: 'hello',
      },
      dispatcher: {
        sendFinalReply: (payload: Record<string, unknown>) => {
          finalPayloads.push(payload);
          return true;
        },
        markComplete: () => {},
        getQueuedCounts: () => ({ tool: 0, block: 0, final: finalPayloads.length }),
      },
      replyOptions: {
        onReplyStart: () => { events.push('start'); },
        onPartialReply: (payload: { text?: string }) => { events.push(`partial:${payload.text}`); },
      },
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const request = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body ?? '{}')) as Record<string, unknown>;
    expect(body).toMatchObject({
      chatId: 'peer-1',
      accountId: 'account-1',
      deliveryProtocol: 'openclaw-reply',
    });
    expect(typeof body.requestId).toBe('string');
    const requestId = String(body.requestId);
    expect(getPendingDispatch(requestId)).toBeDefined();

    enqueueRunStart(requestId);
    bindPendingStream(requestId, 'stream-1');
    enqueuePartial('stream-1', { text: 'answer' }, 'answer');
    completePendingDispatch(requestId, [{ text: 'answer' }]);

    await expect(dispatchPromise).resolves.toEqual({
      queuedFinal: 1,
      counts: { tool: 0, block: 0, final: 1 },
    });
    expect(events).toEqual(['start', 'partial:answer']);
    expect(finalPayloads).toEqual([{ text: 'answer' }]);
  });

  it('keeps completed delivery successful when post-idle diagnostics throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => (
        new Response('{}', { status: 200 })
      ));
      vi.stubGlobal('fetch', fetchMock);

      const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-feishu');
      const dispatchPromise = runtime.channel.reply.dispatchReplyFromConfig({
        ctx: {
          To: 'chat:peer-1',
          SenderId: 'sender-1',
          Body: 'hello',
        },
        dispatcher: {
          sendFinalReply: () => true,
          markComplete: () => {},
          waitForIdle: async () => {},
          getQueuedCounts: () => { throw new Error('diagnostics unavailable'); },
        },
        replyOptions: {},
      });

      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
      completePendingDispatch(String(body.requestId), [{ text: 'answer' }]);

      await expect(dispatchPromise).resolves.toEqual({
        queuedFinal: 1,
        counts: { final: 1 },
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps buffered plugin delivery open until the AI terminal reaches its renderer', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'wecom-openclaw-plugin');
    const events: string[] = [];
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>(resolve => { releaseDelivery = resolve; });
    let settled = false;
    const dispatchPromise = runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: {
        To: 'chat:peer-1',
        SenderId: 'sender-1',
        AccountId: 'account-legacy',
        Body: 'hello',
      },
      dispatcherOptions: {
        onReplyStart: () => { events.push('thinking'); },
        deliver: async (payload: { text?: string }, info: { kind: string }) => {
          events.push(`${info.kind}:${payload.text}`);
          await deliveryGate;
          events.push('delivered');
        },
      },
    });
    void dispatchPromise.then(() => { settled = true; });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const request = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body ?? '{}')) as Record<string, unknown>;
    expect(body.deliveryProtocol).toBe('openclaw-reply');
    expect(typeof body.requestId).toBe('string');
    expect(body.accountId).toBe('account-legacy');
    expect(settled).toBe(false);

    const requestId = String(body.requestId);
    enqueueRunStart(requestId);
    completePendingDispatch(requestId, [{ text: 'answer' }]);
    await vi.waitFor(() => expect(events).toEqual(['thinking', 'final:answer']));
    expect(settled).toBe(false);
    releaseDelivery();
    await expect(dispatchPromise).resolves.toMatchObject({ queuedFinal: 1 });
    expect(events).toEqual(['thinking', 'final:answer', 'delivered']);
    expect(settled).toBe(true);
  });

  it('keeps buffered calls without a renderer on the legacy admission path', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-yuanbao');
    await expect(runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: { To: 'chat:peer-1', SenderId: 'sender-1', Body: 'hello' },
    })).resolves.toMatchObject({ queuedFinal: 0 });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.deliveryProtocol).toBeUndefined();
    expect(body.requestId).toBeUndefined();
  });

  it('waits for the Yuanbao reply terminal and delivers through the plugin callback', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-yuanbao');
    const deliver = vi.fn(async () => undefined);
    const onPartialReply = vi.fn(async () => undefined);
    const dispatch = runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: { To: 'chat:peer-1', SenderId: 'sender-1', Body: 'hello' },
      dispatcherOptions: { deliver },
      replyOptions: { onPartialReply },
    });
    let settled = false;
    void dispatch.then(() => { settled = true; });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.deliveryProtocol).toBe('openclaw-reply');
    expect(typeof body.requestId).toBe('string');
    expect(settled).toBe(false);

    const requestId = String(body.requestId);
    enqueueRunStart(requestId);
    bindPendingStream(requestId, 'yuanbao-stream');
    enqueuePartial('yuanbao-stream', { text: 'answer' }, 'answer');
    completePendingDispatch(requestId, [{ text: 'answer' }]);

    await expect(dispatch).resolves.toMatchObject({ queuedFinal: 1 });
    expect(onPartialReply).toHaveBeenCalledWith({ text: 'answer' });
    expect(deliver).toHaveBeenCalledWith({ text: 'answer' }, { kind: 'final' });
  });

  it('leaves the Yuanbao fallback decision to an actually empty terminal', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-yuanbao');
    const deliver = vi.fn(async () => undefined);
    const dispatch = runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
      ctx: { To: 'chat:peer-1', SenderId: 'sender-1', Body: 'hello' },
      dispatcherOptions: { deliver },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    completePendingDispatch(String(body.requestId), []);
    await expect(dispatch).resolves.toMatchObject({ queuedFinal: 0 });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('preserves top-level account identity when standard callbacks fall back to legacy dispatch', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-yuanbao');
    await expect(runtime.channel.reply.dispatchReplyFromConfig({
      ctx: {
        To: 'chat:peer-1',
        SenderId: 'sender-1',
        Body: 'hello',
      },
      accountId: 'account-top-level',
    })).resolves.toMatchObject({ queuedFinal: 0 });

    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(body.accountId).toBe('account-top-level');
  });

  it('fails before registration when the plugin omits the reply destination', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-feishu');
    await expect(runtime.channel.reply.dispatchReplyFromConfig({
      ctx: {
        SenderId: 'sender-1',
        Body: 'hello',
      },
      dispatcher: {
        sendFinalReply: () => true,
        markComplete: () => {},
      },
      replyOptions: {},
    })).rejects.toThrow('requires a reply destination');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the pending completion as the single setup-failure channel', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-feishu');
    await expect(runtime.channel.reply.dispatchReplyFromConfig({
      ctx: {
        To: 'chat:peer-1',
        SenderId: 'sender-1',
        Body: 'hello',
      },
      dispatcher: {
        sendFinalReply: () => true,
        markComplete: () => {},
      },
      replyOptions: {},
    })).rejects.toThrow('Rust returned 503: unavailable');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps explicit non-mention groups in the protocol so Rust owns activation', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-1', 'openclaw-plugin-feishu');
    const dispatchPromise = runtime.channel.reply.dispatchReplyFromConfig({
      ctx: {
        To: 'chat:group-1',
        ChatType: 'group',
        IsMention: false,
        SenderId: 'sender-1',
        Body: 'background chatter',
      },
      dispatcher: {
        sendFinalReply: () => true,
        markComplete: () => {},
      },
      replyOptions: {},
    });

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const request = fetchMock.mock.calls[0]?.[1];
    const body = JSON.parse(String(request?.body ?? '{}')) as Record<string, unknown>;
    expect(body).toMatchObject({
      chatType: 'group',
      chatId: 'group-1',
      isMention: false,
      deliveryProtocol: 'openclaw-reply',
    });
    const requestId = String(body.requestId);
    expect(getPendingDispatch(requestId)).toBeDefined();

    // Rust may choose an empty complete for mention-only admission, or run the
    // model when GroupActivation::Always is authoritative.
    completePendingDispatch(requestId, []);
    await expect(dispatchPromise).resolves.toEqual({
      queuedFinal: 0,
      counts: { final: 0 },
    });
  });

  it('forwards scoped and fallback inbound media-pending hints to Rust with throttling', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/im-bridge/inbound-media-pending')) {
        return new Response('{"ok":true}', { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const runtime = createCompatRuntime(31_426, 'bot-media', 'openclaw-weixin');
    const notify = (globalThis as {
      __agenteamNotifyInboundMediaPending?: (opts?: {
        chatId?: string;
        senderId?: string;
        chatType?: string;
        ttlMs?: number;
      }) => void;
    }).__agenteamNotifyInboundMediaPending;
    expect(typeof notify).toBe('function');

    notify?.({ chatId: 'user:wx-1', senderId: 'weixin:wx-1', chatType: 'direct' });
    // Immediate duplicate within 400ms throttle window should be suppressed
    notify?.({ chatId: 'user:wx-1', senderId: 'weixin:wx-1', chatType: 'direct' });
    await runtime.channel.media.fetchRemoteMedia('https://example.test/photo.png');

    await vi.waitFor(() => {
      const pendingCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/api/im-bridge/inbound-media-pending'),
      );
      expect(pendingCalls).toHaveLength(2);
    });

    const pendingBodies = fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/api/im-bridge/inbound-media-pending'))
      .map(([, init]) => JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);

    expect(pendingBodies[0]).toEqual({
      botId: 'bot-media',
      chatId: 'wx-1',
      senderId: 'wx-1',
      chatType: 'direct',
    });
    expect(pendingBodies[1]).toEqual({
      botId: 'bot-media',
    });

    // Multi-image hint with count > 1 bypasses 400ms throttle and forwards count
    notify?.({ chatId: 'user:wx-1', senderId: 'weixin:wx-1', chatType: 'direct', count: 2 } as Record<string, unknown>);
    await vi.waitFor(() => {
      const pendingCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith('/api/im-bridge/inbound-media-pending'),
      );
      expect(pendingCalls).toHaveLength(3);
    });
    const thirdBody = JSON.parse(
      String(
        fetchMock.mock.calls
          .filter(([url]) => String(url).endsWith('/api/im-bridge/inbound-media-pending'))[2]?.[1]?.body ?? '{}',
      ),
    ) as Record<string, unknown>;
    expect(thirdBody).toEqual({
      botId: 'bot-media',
      chatId: 'wx-1',
      senderId: 'wx-1',
      chatType: 'direct',
      count: 2,
    });
  });

  it('sniffs PNG magic bytes for extensionless WeChat images with MediaType=image/*', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'agenteam-compat-media-'));
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
      const extensionlessPath = join(dir, 'media-1796792165053');
      writeFileSync(extensionlessPath, pngBytes);

      const postedBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/im-bridge/message')) {
          postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        }
        return new Response('{"ok":true}', { status: 200 });
      }));

      const runtime = createCompatRuntime(31_427, 'bot-wx-img', 'openclaw-weixin');
      // saveMediaBuffer with undefined contentType (exact openclaw-weixin call pattern)
      const saved = await runtime.channel.media.saveMediaBuffer(pngBytes, undefined, 'wx-test');
      expect(saved.path.endsWith('.png')).toBe(true);
      rmSync(saved.path, { force: true });

      const dispatchPromise = runtime.channel.reply.dispatchReplyFromConfig({
        ctx: {
          From: 'wx-user',
          To: 'wx-user',
          ChatType: 'direct',
          Body: '[图片]',
          MediaPath: extensionlessPath,
          MediaType: 'image/*',
        },
        dispatcher: {
          sendFinalReply: () => true,
          markComplete: () => {},
          waitForIdle: async () => {},
          getQueuedCounts: () => ({ final: 0 }),
        },
      });

      await vi.waitFor(() => {
        expect(postedBodies).toHaveLength(1);
      });
      const attachments = postedBodies[0]!.attachments as Array<{ fileName: string; mimeType: string; attachmentType: string }>;
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).toMatchObject({
        fileName: 'media-1796792165053.png',
        mimeType: 'image/png',
        attachmentType: 'image',
      });

      completePendingDispatch(String(postedBodies[0]!.requestId), []);
      await dispatchPromise;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saveMediaBuffer preserves original filename, sanitizes traversal and disambiguates collisions for multi-file sends', async () => {
    const { rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const mediaDir = join(tmpdir(), 'agenteam-media', 'multi-pdf-test');
    rmSync(mediaDir, { recursive: true, force: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    try {
      const runtime = createCompatRuntime(31_427, 'bot-pdf-name', 'feishu');
      const pdfBytes = Buffer.from('%PDF-1.4 synthetic\n');
      const first = await runtime.channel.media.saveMediaBuffer(
        pdfBytes,
        'application/pdf',
        'multi-pdf-test',
        undefined,
        '报告 一.pdf',
      );
      expect(first.path.endsWith('报告 一.pdf')).toBe(true);
      expect(first.contentType).toBe('application/pdf');

      const second = await runtime.channel.media.saveMediaBuffer(
        pdfBytes,
        'application/pdf',
        'multi-pdf-test',
        undefined,
        '../../报告 一.pdf',
      );
      expect(second.path.endsWith('报告 一 (1).pdf')).toBe(true);
      expect(second.contentType).toBe('application/pdf');
      expect(second.path).not.toBe(first.path);
    } finally {
      rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it('forwards every MediaPaths/MediaTypes attachment in order with original filenames', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'agenteam-compat-multi-'));
    try {
      const names = ['报告一.pdf', '报告二.pdf', '报告三.pdf'];
      const paths = names.map((name, index) => {
        const filePath = join(dir, name);
        writeFileSync(filePath, Buffer.from(`%PDF-1.4 synthetic ${index + 1}\n`));
        return filePath;
      });
      const postedBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/api/im-bridge/message')) {
          postedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        }
        return new Response('{"ok":true}', { status: 200 });
      }));

      const runtime = createCompatRuntime(31_427, 'bot-multi-pdf', 'feishu');
      const dispatchPromise = runtime.channel.reply.dispatchReplyFromConfig({
        ctx: {
          From: 'feishu-user',
          To: 'feishu-user',
          ChatType: 'direct',
          Body: '请看附件',
          MediaPaths: paths,
          MediaTypes: ['application/pdf', 'application/pdf', 'application/pdf'],
        },
        dispatcher: {
          sendFinalReply: () => true,
          markComplete: () => {},
          waitForIdle: async () => {},
          getQueuedCounts: () => ({ final: 0 }),
        },
      });

      await vi.waitFor(() => {
        expect(postedBodies).toHaveLength(1);
      });
      const attachments = postedBodies[0]!.attachments as Array<{
        fileName: string;
        mimeType: string;
        attachmentType: string;
        data: string;
      }>;
      expect(attachments.map((item) => item.fileName)).toEqual(names);
      expect(attachments.map((item) => item.mimeType)).toEqual([
        'application/pdf',
        'application/pdf',
        'application/pdf',
      ]);
      expect(attachments.map((item) => item.attachmentType)).toEqual(['file', 'file', 'file']);
      expect(attachments.every((item) => item.data.length > 0)).toBe(true);

      completePendingDispatch(String(postedBodies[0]!.requestId), []);
      await dispatchPromise;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saveMediaBuffer normalizes MIME parameters and maps audio/ogg extensions', async () => {
    const { rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const subdir = 'step0-mime-map';
    const mediaDir = join(tmpdir(), 'agenteam-media', subdir);
    rmSync(mediaDir, { recursive: true, force: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    try {
      const runtime = createCompatRuntime(31_427, 'bot-step0-mime', 'openclaw-weixin');
      const cases: Array<[string, string]> = [
        ['application/ogg', '.ogg'],
        ['audio/ogg; codecs=opus', '.ogg'],
        ['  Audio/Opus ; codecs=opus ', '.opus'],
        ['audio/mp4', '.m4a'],
        ['audio/x-m4a', '.m4a'],
        ['audio/aac', '.aac'],
        ['audio/amr', '.amr'],
        ['audio/silk', '.silk'],
        ['audio/flac', '.flac'],
      ];
      for (const [mime, ext] of cases) {
        const saved = await runtime.channel.media.saveMediaBuffer(
          Buffer.from('synthetic-media'),
          mime,
          subdir,
        );
        expect(saved.path.endsWith(ext)).toBe(true);
        expect(saved.contentType).toBe(mime.split(';')[0].trim().toLowerCase());
        expect(existsSync(saved.path)).toBe(true);
      }
    } finally {
      rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it('saveMediaBuffer infers extensions from magic bytes when filename and MIME are absent', async () => {
    const { rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const subdir = 'step0-magic';
    const mediaDir = join(tmpdir(), 'agenteam-media', subdir);
    rmSync(mediaDir, { recursive: true, force: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    try {
      const runtime = createCompatRuntime(31_427, 'bot-step0-magic', 'openclaw-weixin');
      const cases: Array<[string, Buffer, string, string]> = [
        ['OggS', Buffer.from('OggS-synthetic'), '.ogg', 'audio/ogg'],
        [
          'RIFF/WAVE',
          Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]),
          '.wav',
          'audio/wav',
        ],
        ['ID3', Buffer.from('ID3-synthetic'), '.mp3', 'audio/mpeg'],
        ['MPEG sync', Buffer.from([0xff, 0xfb, 0x90, 0x64]), '.mp3', 'audio/mpeg'],
        [
          'ftyp',
          Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypM4A ')]),
          '.m4a',
          'audio/mp4',
        ],
        [
          'ftyp video',
          Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypmp42')]),
          '.mp4',
          'video/mp4',
        ],
        ['AMR', Buffer.from('#!AMR\n-synthetic'), '.amr', 'audio/amr'],
        ['SILK', Buffer.from('#!SILK_V3-synthetic'), '.silk', 'audio/silk'],
        [
          'SILK 0x02',
          Buffer.concat([Buffer.from([0x02]), Buffer.from('#!SILK_V3-synthetic')]),
          '.silk',
          'audio/silk',
        ],
        ['FLAC', Buffer.from('fLaC-synthetic'), '.flac', 'audio/flac'],
        ['PDF', Buffer.from('%PDF-1.4 synthetic\n'), '.pdf', 'application/pdf'],
      ];
      for (const [label, bytes, ext, expectedMime] of cases) {
        const saved = await runtime.channel.media.saveMediaBuffer(bytes, undefined, subdir);
        expect(`${label}:${saved.path.endsWith(ext)}`).toBe(`${label}:true`);
        expect(`${label}:${saved.contentType}`).toBe(`${label}:${expectedMime}`);
        expect(existsSync(saved.path)).toBe(true);
      }
      for (const [label, bytes] of [
        ['UTF-16LE BOM', Buffer.from([0xff, 0xfe, 0x68, 0x00])],
        ['0xFF 0xFF', Buffer.from([0xff, 0xff, 0xfb, 0x90])],
      ] as Array<[string, Buffer]>) {
        const saved = await runtime.channel.media.saveMediaBuffer(bytes, undefined, subdir);
        expect(`${label}:${saved.path.endsWith('.mp3')}`).toBe(`${label}:false`);
        expect(`${label}:${saved.contentType}`).toBe(`${label}:application/octet-stream`);
      }
    } finally {
      rmSync(mediaDir, { recursive: true, force: true });
    }
  });

  it('saveMediaBuffer gives concurrent same-millisecond saves distinct random-suffixed names', async () => {
    const { rmSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const subdir = 'step0-concurrent';
    const mediaDir = join(tmpdir(), 'agenteam-media', subdir);
    rmSync(mediaDir, { recursive: true, force: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true}', { status: 200 })));
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const runtime = createCompatRuntime(31_427, 'bot-step0-concurrent', 'openclaw-weixin');
      const oggBytes = Buffer.from('OggS-concurrent');
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          runtime.channel.media.saveMediaBuffer(oggBytes, undefined, subdir),
        ),
      );
      const paths = results.map((result) => result.path);
      expect(new Set(paths).size).toBe(4);
      for (const filePath of paths) {
        expect(filePath).toMatch(/[/\\]media-1700000000000-[0-9a-f]{8}\.ogg$/);
        expect(existsSync(filePath)).toBe(true);
      }
    } finally {
      nowSpy.mockRestore();
      rmSync(mediaDir, { recursive: true, force: true });
    }
  });
});
