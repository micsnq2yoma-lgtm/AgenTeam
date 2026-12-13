import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';

const mocks = vi.hoisted(() => ({
  admitModelAccess: vi.fn(async () => {}),
  admitModelTurn: vi.fn(async () => {}),
  claudeSend: vi.fn(async () => {}),
  codexSend: vi.fn(async () => {}),
  antigravitySend: vi.fn(async () => {}),
  claudeStart: vi.fn(async () => ({ sessionId: 's1' })),
}));

vi.mock('../model-turn-admission', async importOriginal => {
  const original = await importOriginal<typeof import('../model-turn-admission')>();
  return {
    ...original,
    admitModelAccess: mocks.admitModelAccess,
    admitModelTurn: mocks.admitModelTurn,
  };
});

vi.mock('./claude-code', () => ({
  ClaudeCodeRuntime: class {
    startSession = mocks.claudeStart;
    sendMessage = mocks.claudeSend;
  },
}));

vi.mock('./codex', () => ({
  CodexRuntime: class {
    sendMessage = mocks.codexSend;
  },
}));

vi.mock('./antigravity', () => ({
  AntigravityRuntime: class {
    sendMessage = mocks.antigravitySend;
  },
}));

import { getExternalRuntime } from './factory';
import type { AgentRuntime, RuntimeProcess, SessionStartOptions } from './types';

describe('external runtime factory model admission', () => {
  const fakeProcess = { pid: 1234 } as unknown as RuntimeProcess;
  const fakeStartOptions = {} as unknown as SessionStartOptions;
  const fakeCallbacks = {} as unknown as Parameters<AgentRuntime['startSession']>[1];

  beforeEach(() => {
    mocks.admitModelAccess.mockReset().mockResolvedValue(undefined);
    mocks.admitModelTurn.mockReset().mockResolvedValue(undefined);
    mocks.claudeSend.mockReset().mockResolvedValue(undefined);
    mocks.codexSend.mockReset().mockResolvedValue(undefined);
    mocks.antigravitySend.mockReset().mockResolvedValue(undefined);
    mocks.claudeStart.mockReset().mockResolvedValue({ sessionId: 's1' });
  });

  it('passes runtimeId and canonical providerId to admitModelTurn for every external runtime', async () => {
    const claude = getExternalRuntime('claude-code');
    await claude.sendMessage(fakeProcess, 'hello');
    expect(mocks.admitModelTurn).toHaveBeenCalledWith({
      hosts: ['api.anthropic.com'],
      runtimeId: 'claude-code',
      providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
    });
    expect(mocks.claudeSend).toHaveBeenCalledWith(fakeProcess, 'hello');

    mocks.admitModelTurn.mockClear();
    const codex = getExternalRuntime('codex');
    await codex.sendMessage(fakeProcess, 'hello');
    expect(mocks.admitModelTurn).toHaveBeenCalledWith({
      hosts: ['chatgpt.com'],
      runtimeId: 'codex',
      providerId: SYSTEM_CODEX_PROVIDER_ID,
    });
    expect(mocks.codexSend).toHaveBeenCalledWith(fakeProcess, 'hello');

    mocks.admitModelTurn.mockClear();
    const antigravity = getExternalRuntime('antigravity');
    await antigravity.sendMessage(fakeProcess, 'hello');
    expect(mocks.admitModelTurn).toHaveBeenCalledWith({
      hosts: [],
      runtimeId: 'antigravity',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
    });
    expect(mocks.antigravitySend).toHaveBeenCalledWith(fakeProcess, 'hello');
  });

  it('runs admitModelAccess before startSession', async () => {
    const claude = getExternalRuntime('claude-code');
    await claude.startSession(fakeStartOptions, fakeCallbacks);
    expect(mocks.admitModelAccess).toHaveBeenCalledTimes(1);
    expect(mocks.claudeStart).toHaveBeenCalledTimes(1);
  });
});
