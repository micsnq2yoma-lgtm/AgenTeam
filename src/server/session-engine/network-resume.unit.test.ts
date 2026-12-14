import { afterEach, describe, expect, it, vi } from 'vitest';

const management = vi.hoisted(() => vi.fn());
vi.mock('../utils/management-api-client', () => ({ managementApi: management }));

afterEach(() => management.mockReset());

import { NETWORK_RESUME_VISIBLE_MESSAGE } from '../../shared/systemReminder';
import { createNetworkResume, createProductionNetworkResume, isNetworkErrorText, messageErrorText } from './network-resume';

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
    '响应超时',
  ])('does not treat %s as a network failure', text => expect(isNetworkErrorText(text)).toBe(false));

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
});
