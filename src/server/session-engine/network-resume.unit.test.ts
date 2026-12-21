import { afterEach, describe, expect, it, vi } from 'vitest';

const management = vi.hoisted(() => vi.fn());
vi.mock('../utils/management-api-client', () => ({ managementApi: management }));

afterEach(() => management.mockReset());

import { NETWORK_RESUME_VISIBLE_MESSAGE } from '../../shared/systemReminder';
import { withSessionCompletionTerminal } from '../../shared/sessionCompletion';
import { createNetworkResume, createProductionNetworkResume, isEgressPauseText, isNetworkErrorText, messageErrorText } from './network-resume';

describe('network error detection', () => {
  it.each([
    'Connection error.',
    'fetch failed',
    'request failed: ECONNRESET',
    'getaddrinfo ENOTFOUND api.example.com',
    '网络连接失败，请检查网络',
  ])('treats %s as a network failure', text => expect(isNetworkErrorText(text)).toBe(true));

  it.each([
    '',
    'API Error: 429 rate limit exceeded',
    'HTTP 503 service unavailable',
    'status: 401 invalid api key',
    'HTTP 403 forbidden',
    'HTTP 404 not found',
    'status: 500 internal server error',
    'HTTP 502 bad gateway',
    'HTTP 529 overloaded',
    '响应超时',
    '无法确认限制模式配置，已暂停模型请求。',
    '限制模式配置已变更，正在刷新会话连接，请稍候重试。',
  ])('does not treat %s as a network failure', text => expect(isNetworkErrorText(text)).toBe(false));

  it.each([
    '无法核验 chatgpt.com 看到的出口 IP，已暂停本轮模型请求。请检查网络后重试。',
    '无法核验 api.anthropic.com 看到的出口 IP，已暂停本轮模型请求。请检查网络后重试。',
    'chatgpt.com 看到的出口 IP 是 198.51.100.7，与允许的 203.0.113.10 不一致，已暂停本轮模型请求。',
    '客户端尚未确认当前出口 IP，已暂停模型请求。',
    '出口 IP 与限制模式的设置不一致或尚未核验，已暂停模型相关的网络访问。',
    'Error: 无法核验 chatgpt.com 看到的出口 IP，已暂停本轮模型请求。请检查网络后重试。',
  ])('recognizes egress admission pause as a recoverable interruption: %s', text => {
    expect(isEgressPauseText(text)).toBe(true);
    expect(isNetworkErrorText(text)).toBe(true);
  });

  it('recognizes an egress pause carried in a completion-terminal payload', () => {
    const message = '无法核验 chatgpt.com 看到的出口 IP，已暂停本轮模型请求。请检查网络后重试。';
    const wrapped = withSessionCompletionTerminal(message, {
      sessionId: 's-egress',
      workspacePath: '/w',
      turnId: 't-egress',
      origin: { kind: 'desktop', surface: 'launcher_input' },
      status: 'error',
    });
    expect(messageErrorText(wrapped)).toBe(message);
    expect(isNetworkErrorText(messageErrorText(wrapped))).toBe(true);
    expect(isEgressPauseText('Connection error.')).toBe(false);
    expect(isEgressPauseText('')).toBe(false);
  });

  it('reads the message from wrapped payloads', () => {
    expect(messageErrorText('x')).toBe('x');
    expect(messageErrorText({ message: 'y', completionTerminal: {} })).toBe('y');
    expect(messageErrorText(undefined)).toBe('');
  });
});

function harness(overrides: { busy?: boolean; probes?: boolean[]; mayContinue?: boolean } = {}) {
  const state = { turnId: 't1', busy: overrides.busy ?? false };
  const probes = [...(overrides.probes ?? [true])];
  const enqueue = vi.fn(async () => ({ queued: false }));
  const resume = createNetworkResume({
    engine: () => ({
      getCurrentSessionContext: () => ({ runtime: 'builtin', sessionId: 's', workspacePath: '/w' }),
      getSessionCompletionTerminal: () => ({ turnId: state.turnId }) as never,
      isBusy: () => state.busy,
      enqueueInboxMessage: enqueue,
    }),
    probe: async () => probes.shift() ?? false,
    mayContinue: async () => overrides.mayContinue ?? true,
    sleep: async () => undefined,
  });
  return { resume, state, enqueue };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

describe('createNetworkResume', () => {
  it('waits for the network and sends one continuation', async () => {
    const { resume, enqueue } = harness({ probes: [false, false, true] });
    resume('Connection error.');
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [request] = enqueue.mock.calls[0] as unknown as [{ text: string; sessionId: string; workspacePath: string }];
    expect(request.sessionId).toBe('s');
    expect(request.workspacePath).toBe('/w');
    expect(request.text).toContain(NETWORK_RESUME_VISIBLE_MESSAGE);
  });

  it('continues at most once until a turn ends some other way', async () => {
    const { resume, enqueue } = harness({ probes: [true, true, true] });
    resume('fetch failed');
    await settle();
    resume('fetch failed');
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(1);
    resume(null);
    resume('fetch failed');
    await settle();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('does nothing when Rust refuses (IM, Agent network, automation)', async () => {
    const { resume, enqueue } = harness({ mayContinue: false });
    resume('Connection error.');
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('gives up when the user already moved on', async () => {
    const { resume, state, enqueue } = harness({ probes: [true] });
    resume('Connection error.');
    state.turnId = 't2'; // the user sent something before the wait ended
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('ignores errors that are not network failures', async () => {
    const { resume, enqueue } = harness();
    resume('API Error: 429 rate limit exceeded');
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('createProductionNetworkResume never self-injects from Node and reports terminal turnId to host coordinator', async () => {
    management.mockResolvedValue({ ok: true });
    const enqueue = vi.fn(async () => ({ accepted: true, queued: true }));
    const observe = createProductionNetworkResume(
      () => ({
        getCurrentSessionContext: () => ({
          runtime: 'builtin' as const,
          sessionId: 's-prod-1',
          workspacePath: '/w',
          sessionMeta: null,
        }),
        getSessionCompletionTerminal: () => ({
          sessionId: 's-prod-1',
          workspacePath: '/w',
          turnId: 't-prod-1',
          origin: { kind: 'desktop' as const, surface: 'launcher_input' as const },
          status: 'error' as const,
        }),
        isBusy: () => false,
        enqueueInboxMessage: enqueue,
      }),
      () => 'token-prod-1',
    );
    observe('Connection error.');
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
    expect(management).toHaveBeenCalledTimes(1);
    expect(management).toHaveBeenCalledWith(
      '/api/session/network-interrupted',
      'POST',
      { turnId: 't-prod-1' },
      { timeoutMs: 2_000, sessionActivityToken: 'token-prod-1' },
    );
    // The same interrupted terminal is reported once until a non-network end resets it.
    observe('Connection error.');
    await settle();
    expect(management).toHaveBeenCalledTimes(1);
    observe(null);
    observe('Connection error.');
    await settle();
    expect(management).toHaveBeenCalledTimes(2);
  });

  it('createProductionNetworkResume reports an egress-pause terminal turnId to the host coordinator', async () => {
    management.mockResolvedValue({ ok: true });
    const pauseText = '无法核验 chatgpt.com 看到的出口 IP，已暂停本轮模型请求。请检查网络后重试。';
    const observe = createProductionNetworkResume(
      () => ({
        getCurrentSessionContext: () => ({
          runtime: 'builtin' as const,
          sessionId: 's-egress-1',
          workspacePath: '/w',
          sessionMeta: null,
        }),
        getSessionCompletionTerminal: () => ({
          sessionId: 's-egress-1',
          workspacePath: '/w',
          turnId: 't-egress-1',
          origin: { kind: 'desktop' as const, surface: 'launcher_input' as const },
          status: 'error' as const,
        }),
        isBusy: () => false,
        enqueueInboxMessage: vi.fn(async () => ({ accepted: true, queued: true })),
      }),
      () => 'token-egress-1',
    );
    observe(pauseText);
    await settle();
    expect(management).toHaveBeenCalledTimes(1);
    expect(management).toHaveBeenCalledWith(
      '/api/session/network-interrupted',
      'POST',
      { turnId: 't-egress-1' },
      { timeoutMs: 2_000, sessionActivityToken: 'token-egress-1' },
    );
  });
});
