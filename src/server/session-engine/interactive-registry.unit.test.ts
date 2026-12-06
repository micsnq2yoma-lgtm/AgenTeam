import { describe, expect, it, vi } from 'vitest';
import { InteractiveRequestRegistry } from './interactive-registry';

describe('InteractiveRequestRegistry', () => {
  it('routes permission, ask_user, and plan_review strictly by requestId', async () => {
    const registry = new InteractiveRequestRegistry();
    const claudePerm = vi.fn().mockResolvedValue(true);
    const agyPermOpt = vi.fn().mockResolvedValue(true);
    const agyAsk = vi.fn().mockResolvedValue(true);
    const claudePlan = vi.fn().mockResolvedValue(true);

    registry.register({
      requestId: 'req-perm-claude',
      kind: 'permission',
      executorId: 'exec-claude-1',
      executorKind: 'claude-sdk',
      respondPermission: claudePerm,
    });
    registry.register({
      requestId: 'req-perm-agy',
      kind: 'permission',
      executorId: 'exec-agy-1',
      executorKind: 'agy-acp',
      respondPermissionOption: agyPermOpt,
    });
    registry.register({
      requestId: 'req-ask-agy',
      kind: 'ask_user',
      executorId: 'exec-agy-1',
      executorKind: 'agy-acp',
      respondAskUserQuestion: agyAsk,
    });
    registry.register({
      requestId: 'req-plan-claude',
      kind: 'plan_review',
      executorId: 'exec-claude-1',
      executorKind: 'claude-sdk',
      respondPlanReview: claudePlan,
    });

    expect(registry.size).toBe(4);
    expect(registry.has('req-ask-agy', 'ask_user')).toBe(true);
    expect(registry.has('req-ask-agy', 'permission')).toBe(false);

    // Wrong kind must not consume the request.
    const wrongKind = await registry.respondPermission('req-ask-agy', 'allow_once');
    expect(wrongKind.handled).toBe(false);
    expect(registry.has('req-ask-agy')).toBe(true);

    const r1 = await registry.respondPermission('req-perm-claude', 'always_allow');
    expect(r1).toEqual({
      handled: true,
      executorId: 'exec-claude-1',
      executorKind: 'claude-sdk',
    });
    expect(claudePerm).toHaveBeenCalledWith('always_allow');

    const r2 = await registry.respondPermissionOption('req-perm-agy', 'opt-allow-once');
    expect(r2.handled).toBe(true);
    expect(agyPermOpt).toHaveBeenCalledWith('opt-allow-once');

    const r3 = await registry.respondAskUserQuestion('req-ask-agy', { q1: 'yes' });
    expect(r3.handled).toBe(true);
    expect(agyAsk).toHaveBeenCalledWith({ q1: 'yes' });

    const r4 = await registry.respondPlanReview('req-plan-claude', {
      approved: true,
      feedback: 'LGTM',
    });
    expect(r4.handled).toBe(true);
    expect(claudePlan).toHaveBeenCalledWith({ approved: true, feedback: 'LGTM' });
    expect(registry.size).toBe(0);
  });

  it('preserves pending entry if executor rejects response so caller can retry', async () => {
    const registry = new InteractiveRequestRegistry();
    const handler = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    registry.register({
      requestId: 'req-retry',
      kind: 'ask_user',
      executorId: 'exec-1',
      executorKind: 'agy-acp',
      respondAskUserQuestion: handler,
    });

    const first = await registry.respondAskUserQuestion('req-retry', { q: 'a' });
    expect(first.handled).toBe(false);
    expect(registry.has('req-retry')).toBe(true);

    const second = await registry.respondAskUserQuestion('req-retry', { q: 'a' });
    expect(second.handled).toBe(true);
    expect(registry.has('req-retry')).toBe(false);
  });

  it('releases only pending permission prompts on releasePendingForFullAccess', async () => {
    const registry = new InteractiveRequestRegistry();
    const allowCustom = vi.fn().mockResolvedValue(true);
    const allowFallback = vi.fn().mockResolvedValue(true);
    const askHandler = vi.fn().mockResolvedValue(true);
    const planHandler = vi.fn().mockResolvedValue(true);

    registry.register({
      requestId: 'p-custom',
      kind: 'permission',
      executorId: 'e-agy',
      executorKind: 'agy-acp',
      allowForFullAccess: allowCustom,
    });
    registry.register({
      requestId: 'p-fallback',
      kind: 'permission',
      executorId: 'e-claude',
      executorKind: 'claude-sdk',
      respondPermission: allowFallback,
    });
    registry.register({
      requestId: 'ask-1',
      kind: 'ask_user',
      executorId: 'e-agy',
      executorKind: 'agy-acp',
      respondAskUserQuestion: askHandler,
    });
    registry.register({
      requestId: 'plan-1',
      kind: 'plan_review',
      executorId: 'e-claude',
      executorKind: 'claude-sdk',
      respondPlanReview: planHandler,
    });

    const released = await registry.releasePendingForFullAccess();
    expect(released.sort()).toEqual(['p-custom', 'p-fallback']);
    expect(allowCustom).toHaveBeenCalledTimes(1);
    expect(allowFallback).toHaveBeenCalledWith('allow_once');
    expect(askHandler).not.toHaveBeenCalled();
    expect(planHandler).not.toHaveBeenCalled();
    expect(registry.listPending().map((item) => item.requestId).sort()).toEqual([
      'ask-1',
      'plan-1',
    ]);
  });

  it('cancels pending requests filtered by executorId or all', async () => {
    const registry = new InteractiveRequestRegistry();
    const cancel1 = vi.fn();
    const cancel2 = vi.fn();

    registry.register({
      requestId: 'r1',
      kind: 'permission',
      executorId: 'exec-a',
      executorKind: 'claude-sdk',
      cancel: cancel1,
    });
    registry.register({
      requestId: 'r2',
      kind: 'ask_user',
      executorId: 'exec-b',
      executorKind: 'agy-acp',
      cancel: cancel2,
    });

    const cancelledA = await registry.cancelAll('ttl-expired', { executorId: 'exec-a' });
    expect(cancelledA).toEqual(['r1']);
    expect(cancel1).toHaveBeenCalledWith('ttl-expired');
    expect(cancel2).not.toHaveBeenCalled();
    expect(registry.size).toBe(1);

    const cancelledRest = await registry.cancelAll('session-closed');
    expect(cancelledRest).toEqual(['r2']);
    expect(cancel2).toHaveBeenCalledWith('session-closed');
    expect(registry.size).toBe(0);
  });
});
