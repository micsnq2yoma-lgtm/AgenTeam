import { describe, expect, it, vi } from 'vitest';

import type { UnifiedEvent } from '../runtimes/types';
import type {
  AgentRuntime,
  ResolvedImagePayload,
  RuntimeProcess,
  SessionStartOptions,
} from '../runtimes/types';
import type { RuntimeType } from '../../shared/types/runtime';
import {
  buildVisionRuntimeSessionOptions,
  runVisionThroughRuntime,
} from './vision-runtime';

const image = {
  name: 'screen.png',
  mimeType: 'image/png',
  data: 'aW1hZ2U=',
  sizeBytes: 5,
};

function baseOptions(runtimeType: RuntimeType) {
  return {
    runtimeType,
    model: 'vision-model',
    workspacePath: '/workspace',
    systemPrompt: 'system',
    prompt: 'describe this',
    images: [image],
    sessionId: 'session-id',
    clientUserMessageId: 'client-id',
  };
}

function fakeRuntime(
  runtimeType: RuntimeType,
  events: (emit: (event: UnifiedEvent) => void) => void,
): { runtime: AgentRuntime; starts: SessionStartOptions[]; stops: () => number } {
  const starts: SessionStartOptions[] = [];
  let stopped = 0;
  const runtime = {
    type: runtimeType,
    startSession: vi.fn(async (options: SessionStartOptions, emit: (event: UnifiedEvent) => void) => {
      starts.push(options);
      events(emit);
      return { type: runtimeType } as unknown as RuntimeProcess;
    }),
    stopSession: vi.fn(async () => {
      stopped += 1;
    }),
  } as unknown as AgentRuntime;
  return { runtime, starts, stops: () => stopped };
}

describe('buildVisionRuntimeSessionOptions', () => {
  it('turns the request into one tool-free image turn for Antigravity', () => {
    const options = buildVisionRuntimeSessionOptions(baseOptions('antigravity'));

    expect(options.permissionMode).toBe('plan');
    expect(options.maxTurns).toBe(1);
    expect(options.initialTurn).toMatchObject({
      message: 'describe this',
      clientUserMessageId: 'client-id',
      images: [image],
    });
    expect(options.disallowedTools).toContain('Bash');
    expect(options.runtimeSource).toBeUndefined();
    expect(options.mcpServers).toBeUndefined();
  });

  it('keeps the Codex execution home and isolates managed Codex', () => {
    const system = buildVisionRuntimeSessionOptions({
      ...baseOptions('codex'),
      runtimeSource: 'system-cli',
    });
    expect(system.permissionMode).toBe('suggest');
    expect(system.runtimeSource).toBe('system-cli');
    expect(system.mcpServers).toBeUndefined();
    // Codex receives its turn through sendMessage after the process starts.
    expect(system.initialTurn).toBeUndefined();

    const managed = buildVisionRuntimeSessionOptions({
      ...baseOptions('codex'),
      runtimeSource: 'managed-provider',
    });
    expect(managed.runtimeSource).toBe('managed-provider');
    expect(managed.mcpServers).toEqual([]);
    expect(managed.ephemeral).toBe(true);
    expect(managed.reasoningEffort).toBe('low');
  });

  it('strips tools for Claude Code while staying on the least-privilege mode', () => {
    const options = buildVisionRuntimeSessionOptions(baseOptions('claude-code'));

    expect(options.permissionMode).toBe('fullAgency');
    expect(options.disallowedTools?.length).toBeGreaterThan(0);
  });
});

describe('runVisionThroughRuntime', () => {
  it('returns streamed text and always stops the temporary runtime', async () => {
    const { runtime, starts, stops } = fakeRuntime('antigravity', (emit) => {
      emit({ kind: 'text_delta', text: 'A screenshot of ' });
      emit({ kind: 'text_delta', text: 'the settings page.' });
      emit({ kind: 'turn_complete', status: 'completed' });
    });

    const text = await runVisionThroughRuntime({
      ...baseOptions('antigravity'),
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    });

    expect(text).toBe('A screenshot of the settings page.');
    expect(starts).toHaveLength(1);
    expect(starts[0].initialTurn?.images).toEqual([image]);
    expect(stops()).toBe(1);
  });

  it('sends the Codex image turn only after the process exists', async () => {
    let emit: ((event: UnifiedEvent) => void) | undefined;
    const sends: Array<{
      message: string;
      images?: ResolvedImagePayload[];
      clientUserMessageId?: string;
    }> = [];
    const runtime = {
      type: 'codex',
      startSession: vi.fn(async (_options: SessionStartOptions, onEvent: (event: UnifiedEvent) => void) => {
        emit = onEvent;
        return { type: 'codex' } as unknown as RuntimeProcess;
      }),
      sendMessage: vi.fn(async (
        _process: RuntimeProcess,
        message: string,
        images?: ResolvedImagePayload[],
        options?: { clientUserMessageId?: string },
      ) => {
        sends.push({ message, images, clientUserMessageId: options?.clientUserMessageId });
        emit!({ kind: 'turn_complete', status: 'completed', result: 'Codex description.' });
      }),
      stopSession: vi.fn(async () => {}),
    } as unknown as AgentRuntime;

    const text = await runVisionThroughRuntime({
      ...baseOptions('codex'),
      runtimeSource: 'managed-provider',
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    });

    expect(text).toBe('Codex description.');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ message: 'describe this', images: [image] });
    expect(sends[0].clientUserMessageId).toBeTruthy();
  });

  it('falls back to the terminal event result when no deltas stream', async () => {
    const { runtime } = fakeRuntime('codex', (emit) => {
      emit({ kind: 'turn_complete', status: 'completed', result: 'Final description.' });
    });

    const text = await runVisionThroughRuntime({
      ...baseOptions('codex'),
      runtimeSource: 'managed-provider',
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    });

    expect(text).toBe('Final description.');
  });

  it('falls back to the session result when the runtime streams no deltas', async () => {
    const { runtime } = fakeRuntime('claude-code', (emit) => {
      emit({ kind: 'session_complete', subtype: 'success', result: 'Claude description.' });
    });

    const text = await runVisionThroughRuntime({
      ...baseOptions('claude-code'),
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    });

    expect(text).toBe('Claude description.');
  });

  it('does not deadlock when the turn asks for a tool permission', async () => {
    const { runtime, stops } = fakeRuntime('claude-code', (emit) => {
      emit({ kind: 'text_delta', text: 'partial' });
      emit({ kind: 'permission_request', requestId: 'request-1' } as UnifiedEvent);
    });

    const text = await runVisionThroughRuntime({
      ...baseOptions('claude-code'),
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    });

    expect(text).toBe('partial');
    expect(stops()).toBe(1);
  });

  it('rejects failed turns with the runtime failure instead of partial text', async () => {
    const { runtime } = fakeRuntime('codex', (emit) => {
      emit({ kind: 'text_delta', text: 'partial' });
      emit({ kind: 'turn_complete', status: 'failed', error: 'model rejected the request' });
    });

    await expect(runVisionThroughRuntime({
      ...baseOptions('codex'),
      deadlineMs: Date.now() + 5_000,
      createRuntime: () => runtime,
    })).rejects.toThrow('Codex could not analyze the image: model rejected the request');
  });

  it('stops a runtime whose handshake resolves after the deadline', async () => {
    vi.useFakeTimers();
    try {
      let stopped = 0;
      const runtime = {
        type: 'antigravity',
        startSession: vi.fn(() => new Promise<RuntimeProcess>((resolve) => {
          setTimeout(() => resolve({ type: 'antigravity' } as unknown as RuntimeProcess), 4_000);
        })),
        stopSession: vi.fn(async () => {
          stopped += 1;
        }),
      } as unknown as AgentRuntime;

      const promise = runVisionThroughRuntime({
        ...baseOptions('antigravity'),
        deadlineMs: Date.now() + 1_000,
        createRuntime: () => runtime,
      });
      const rejection = expect(promise).rejects.toThrow('Antigravity could not analyze the image: timed out');

      await vi.advanceTimersByTimeAsync(6_000);

      await rejection;
      expect(stopped).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
