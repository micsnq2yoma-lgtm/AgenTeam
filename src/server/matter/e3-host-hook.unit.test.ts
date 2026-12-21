import { describe, expect, it, vi } from 'vitest';
import {
  evaluateE3MatterHook,
  runE3MatterDecisionHook,
  type E3HostHookEvent,
} from './e3-host-hook';

const BASE_EVENT: E3HostHookEvent = {
  channelKind: 'desktop',
  sessionId: 'sess-owner-1',
  turnId: 'turn-42',
  generation: 1,
  activeMatterId: 'matter-1',
  activeMatterRevision: 2,
  blockReason: 'external_action_required',
  requestId: 'req-oauth-1',
  prompt: '请先在终端完成 Antigravity 登录授权',
  options: ['已登录，继续'],
};

describe('E3 deterministic host hook (zero extra LLM calls)', () => {
  it('hard-blocks group chats (im_group) with zero auto-cards and zero API calls', async () => {
    const apiFn = vi.fn();
    const result = await runE3MatterDecisionHook(
      { ...BASE_EVENT, channelKind: 'im_group' },
      apiFn,
    );
    expect(result).toEqual({ dispatched: false, reason: 'im_group_forbidden' });
    expect(apiFn).not.toHaveBeenCalled();
  });

  it('requires verified matterGrant for im_private turns', () => {
    expect(
      evaluateE3MatterHook({ ...BASE_EVENT, channelKind: 'im_private', matterGrant: '' }),
    ).toEqual({ allow: false, reason: 'unverified_im_private' });

    const allowed = evaluateE3MatterHook({
      ...BASE_EVENT,
      channelKind: 'im_private',
      matterGrant: 'grant-owner-verified',
    });
    expect(allowed.allow).toBe(true);
  });

  it('keeps transient permissions and inline follow-ups in chat without raising sidebar red badge (2A)', () => {
    expect(
      evaluateE3MatterHook({ ...BASE_EVENT, blockReason: 'transient_permission' }),
    ).toEqual({ allow: false, reason: 'transient_stays_in_chat' });

    expect(
      evaluateE3MatterHook({ ...BASE_EVENT, blockReason: 'inline_followup' }),
    ).toEqual({ allow: false, reason: 'transient_stays_in_chat' });
  });

  it('dispatches ask-decision for external action or stalled unresolved turns linked to an active matter', async () => {
    const apiFn = vi.fn().mockResolvedValue({ id: 'matter-1', status: 'needs_me' });
    const result = await runE3MatterDecisionHook(BASE_EVENT, apiFn);
    expect(result).toEqual({ dispatched: true, reason: 'dispatched' });
    expect(apiFn).toHaveBeenCalledWith(
      '/api/matter/ask-decision',
      'POST',
      expect.objectContaining({
        id: 'matter-1',
        expectedRevision: 2,
        decision: expect.objectContaining({
          kind: 'external_action',
          requestId: 'req-oauth-1',
          sourceSessionId: 'sess-owner-1',
          sourceTurnId: 'turn-42',
        }),
      }),
    );
  });

  it('respects Wave 1 suppressed_sources and 403 denials silently without recreating', async () => {
    const suppressedApi = vi.fn().mockRejectedValue(new Error('Source suppressed by undo'));
    expect(await runE3MatterDecisionHook(BASE_EVENT, suppressedApi)).toEqual({
      dispatched: false,
      reason: 'suppressed_by_undo',
    });

    const forbiddenApi = vi.fn().mockResolvedValue({ ok: false, code: 'MATTER_FORBIDDEN' });
    expect(await runE3MatterDecisionHook(BASE_EVENT, forbiddenApi)).toEqual({
      dispatched: false,
      reason: 'MATTER_FORBIDDEN',
    });
  });
});
