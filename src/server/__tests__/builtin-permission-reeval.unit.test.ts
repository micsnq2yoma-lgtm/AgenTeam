import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(),
}));

vi.mock('../sse', () => ({
  broadcast: mocks.broadcast,
  broadcastToSession: vi.fn(),
  getSseClientCount: () => 0,
}));

import {
  __builtinPermissionTestHooks,
  isPendingPermissionEligibleForFullAgency,
  setSessionPermissionMode,
} from '../agent-session';

describe('builtin mid-turn permission re-evaluation on switch to fullAgency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __builtinPermissionTestHooks.reset();
  });

  afterEach(() => {
    __builtinPermissionTestHooks.reset();
  });

  it('auto-approves eligible pending tool permissions once SDK setPermissionMode resolves', async () => {
    let resolveSdkMode!: () => void;
    const setPermissionMode = vi.fn(
      () => new Promise<void>((resolve) => { resolveSdkMode = resolve; }),
    );
    __builtinPermissionTestHooks.setQuery({ setPermissionMode });

    const bashResolve = vi.fn();
    const askResolve = vi.fn();
    __builtinPermissionTestHooks.addPendingPermission({
      requestId: 'perm-bash-1',
      toolName: 'Bash',
      resolve: bashResolve,
    });
    __builtinPermissionTestHooks.addPendingAskUserQuestion({
      requestId: 'ask-1',
      resolve: askResolve,
    });

    setSessionPermissionMode('fullAgency');
    expect(setPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    // Not released before SDK confirms the mode switch.
    expect(bashResolve).not.toHaveBeenCalled();

    resolveSdkMode();
    await Promise.resolve();
    await Promise.resolve();

    expect(bashResolve).toHaveBeenCalledExactlyOnceWith('allow');
    expect(__builtinPermissionTestHooks.pendingPermissionIds()).toEqual([]);
    expect(mocks.broadcast).toHaveBeenCalledWith(
      'permission:expired',
      expect.objectContaining({ requestId: 'perm-bash-1', reason: 'resolved' }),
    );
    // Interactive questions must never be auto-resolved by fullAgency.
    expect(askResolve).not.toHaveBeenCalled();
    expect(__builtinPermissionTestHooks.pendingAskUserQuestionIds()).toEqual(['ask-1']);
  });

  it('keeps destructive/explicit-confirm prompts pending even under fullAgency', async () => {
    expect(isPendingPermissionEligibleForFullAgency({})).toBe(true);
    expect(isPendingPermissionEligibleForFullAgency({ defaultToNo: true })).toBe(false);
    expect(isPendingPermissionEligibleForFullAgency({ suppressAlwaysAllowRule: true })).toBe(false);

    __builtinPermissionTestHooks.setQuery({
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
    });
    const normalResolve = vi.fn();
    const destructiveResolve = vi.fn();
    const noAlwaysResolve = vi.fn();

    __builtinPermissionTestHooks.addPendingPermission({
      requestId: 'perm-normal',
      toolName: 'Bash',
      resolve: normalResolve,
    });
    __builtinPermissionTestHooks.addPendingPermission({
      requestId: 'perm-destructive',
      toolName: 'mcp__connector__delete_all',
      hints: { defaultToNo: true },
      resolve: destructiveResolve,
    });
    __builtinPermissionTestHooks.addPendingPermission({
      requestId: 'perm-no-always',
      toolName: 'mcp__connector__send_money',
      hints: { suppressAlwaysAllowRule: true },
      resolve: noAlwaysResolve,
    });

    setSessionPermissionMode('fullAgency');
    await Promise.resolve();
    await Promise.resolve();

    expect(normalResolve).toHaveBeenCalledExactlyOnceWith('allow');
    expect(destructiveResolve).not.toHaveBeenCalled();
    expect(noAlwaysResolve).not.toHaveBeenCalled();
    expect(__builtinPermissionTestHooks.pendingPermissionIds()).toEqual([
      'perm-destructive',
      'perm-no-always',
    ]);
  });

  it('does not release pending permissions if a newer selection supersedes fullAgency before RPC settles', async () => {
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const setPermissionMode = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<void>((r) => { resolveSecond = r; }));
    __builtinPermissionTestHooks.setQuery({ setPermissionMode });

    const bashResolve = vi.fn();
    __builtinPermissionTestHooks.addPendingPermission({
      requestId: 'perm-race',
      toolName: 'Bash',
      resolve: bashResolve,
    });

    setSessionPermissionMode('fullAgency');
    setSessionPermissionMode('auto');

    resolveFirst();
    resolveSecond();
    await Promise.resolve();
    await Promise.resolve();

    expect(bashResolve).not.toHaveBeenCalled();
    expect(__builtinPermissionTestHooks.pendingPermissionIds()).toEqual(['perm-race']);
  });

  it('does not release pending permissions when SDK setPermissionMode fails and rolls back', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      __builtinPermissionTestHooks.setQuery({
        setPermissionMode: vi.fn().mockRejectedValue(new Error('rpc failed')),
      });
      const bashResolve = vi.fn();
      __builtinPermissionTestHooks.addPendingPermission({
        requestId: 'perm-fail',
        toolName: 'Bash',
        resolve: bashResolve,
      });

      setSessionPermissionMode('fullAgency');
      await Promise.resolve();
      await Promise.resolve();

      expect(bashResolve).not.toHaveBeenCalled();
      expect(__builtinPermissionTestHooks.pendingPermissionIds()).toEqual(['perm-fail']);
      expect(mocks.broadcast).toHaveBeenCalledWith('chat:permission-mode-changed', { permissionMode: 'auto' });
    } finally {
      errSpy.mockRestore();
    }
  });
});
