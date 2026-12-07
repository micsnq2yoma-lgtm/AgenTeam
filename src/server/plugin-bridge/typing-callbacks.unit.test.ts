import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTypingCallbacks as createFromRuntime } from './sdk-shim/plugin-sdk/channel-runtime.js';
import { createTypingCallbacks as createFromOutbound } from './sdk-shim/plugin-sdk/channel-outbound.js';
import { createTypingCallbacks as createFromFeishu } from './sdk-shim/plugin-sdk/feishu.js';
import * as indexSdk from './sdk-shim/plugin-sdk/index.js';
import {
  createReplyDispatcherWithTyping,
  withReplyDispatcher,
} from './sdk-shim/plugin-sdk/reply-runtime.js';

describe('plugin-bridge sdk-shim createTypingCallbacks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('re-exports the same typing callback factory across plugin-sdk entrypoints', () => {
    expect(createFromOutbound).toBe(createFromRuntime);
    expect(createFromFeishu).toBe(createFromRuntime);
    expect((indexSdk as { createTypingCallbacks?: unknown }).createTypingCallbacks).toBe(createFromRuntime);
  });

  it('fires start immediately, refreshes on keepaliveIntervalMs, and stops idempotently', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);

    const callbacks = createFromOutbound({
      start,
      stop,
      keepaliveIntervalMs: 5000,
    });

    await callbacks.onReplyStart();
    expect(start).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(start).toHaveBeenCalledTimes(4);

    // Calling both onIdle and onCleanup stops timers and invokes stop() exactly once.
    callbacks.onIdle();
    callbacks.onCleanup();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(start).toHaveBeenCalledTimes(4);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not invoke stop if onReplyStart was never called', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);

    const callbacks = createFromRuntime({ start, stop, keepaliveIntervalMs: 5000 });
    callbacks.onIdle();
    callbacks.onCleanup();
    await Promise.resolve();

    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('handles stop racing with an in-flight start without leaking keepalive timers', async () => {
    let resolveStart: (() => void) | undefined;
    const start = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveStart = resolve; }),
    );
    const stop = vi.fn().mockResolvedValue(undefined);

    const callbacks = createFromRuntime({
      start,
      stop,
      keepaliveIntervalMs: 5000,
    });

    const startPromise = callbacks.onReplyStart();
    callbacks.onIdle();
    resolveStart?.();
    await startPromise;
    await vi.advanceTimersByTimeAsync(15_000);

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('swallows start/stop errors via error hooks so reply delivery never breaks', async () => {
    const onStartError = vi.fn();
    const onStopError = vi.fn();
    const callbacks = createFromRuntime({
      start: vi.fn().mockRejectedValue(new Error('network down')),
      stop: vi.fn().mockRejectedValue(new Error('cancel failed')),
      onStartError,
      onStopError,
    });

    await expect(callbacks.onReplyStart()).resolves.toBeUndefined();
    callbacks.onIdle();
    await Promise.resolve();
    await Promise.resolve();

    expect(onStartError).toHaveBeenCalledTimes(1);
    expect(onStopError).toHaveBeenCalledTimes(1);
  });

  it('auto-stops after maxDurationMs to prevent timer leaks', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);

    const callbacks = createFromRuntime({
      start,
      stop,
      keepaliveIntervalMs: 2000,
      maxDurationMs: 5000,
    });

    await callbacks.onReplyStart();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(stop).toHaveBeenCalledTimes(1);
    const callsAtStop = start.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(start).toHaveBeenCalledTimes(callsAtStop);
  });

  it('wires createReplyDispatcherWithTyping start and idle cleanup end-to-end', async () => {
    const start = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);
    const delivered: string[] = [];

    const typingCallbacks = createFromOutbound({
      start,
      stop,
      keepaliveIntervalMs: 5000,
    });

    const { dispatcher, replyOptions } = createReplyDispatcherWithTyping({
      typingCallbacks,
      deliver: async (payload: { text?: string }) => {
        if (payload.text) delivered.push(payload.text);
      },
    });

    await withReplyDispatcher({
      dispatcher,
      run: async () => {
        await replyOptions.onReplyStart?.();
        dispatcher.sendFinalReply({ text: '处理完成' });
      },
      onSettled: undefined,
    });

    expect(start).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual(['处理完成']);
  });
});
