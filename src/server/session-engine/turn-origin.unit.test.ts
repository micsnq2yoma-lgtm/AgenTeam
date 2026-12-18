import { describe, expect, it, vi } from 'vitest';
import { classifyActiveTurnOriginKind } from '../session-core/turn-origin';
import { createSessionActivityReporter } from './activity-reporter';

describe('turn-origin classification for fine-grained capability auth', () => {
  it('classifies interactive desktop turns as desktop', () => {
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'desktop', surface: 'launcher_input' },
        analyticsSource: 'desktop',
      }),
    ).toBe('desktop');
  });

  it('classifies IM group and private turns separately', () => {
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        analyticsSource: 'feishu_group',
        sourceType: 'group',
      }),
    ).toBe('im_group');

    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        analyticsSource: 'wechat_private',
        sourceType: 'private',
      }),
    ).toBe('im_private');
  });

  it('strictly prioritizes automation, inbox, and IM origins over desktop', () => {
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'desktop', surface: 'launcher_input' },
        turnOwner: { kind: 'task', id: 'task-1' },
      }),
    ).toBe('automation');

    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'desktop', surface: 'launcher_input' },
        isInbox: true,
      }),
    ).toBe('session_inbox');

    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'session-inbox', surface: 'session_send' },
      }),
    ).toBe('session_inbox');

    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'desktop', surface: 'launcher_input' },
        analyticsSource: 'feishu_group',
      }),
    ).toBe('im_group');
  });

  it('fails closed for group and ambiguous agent-channel turns and preserves desktop turns on IM-bound sessions', () => {
    // Builtin passes analyticsSource='agent-channel' without 'group' in the string;
    // origin.imGroup=true MUST classify as im_group, never im_private.
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'agent-channel', surface: 'channel_message', imGroup: true },
        analyticsSource: 'agent-channel',
      }),
    ).toBe('im_group');

    // Ambiguous agent-channel without explicit private evidence must fail closed to unknown.
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        analyticsSource: 'agent-channel',
      }),
    ).toBe('unknown');

    // Explicit desktop turn on an IM-bound session must not be misclassified by a stale channel analyticsSource.
    expect(
      classifyActiveTurnOriginKind({
        origin: { kind: 'desktop', surface: 'launcher_input' },
        analyticsSource: 'agent-channel',
      }),
    ).toBe('desktop');
  });

  it('reports turnOrigin via activity reporter and clears it on turn completion', async () => {
    let busy = false;
    let turnOrigin: ReturnType<typeof classifyActiveTurnOriginKind> | null = null;
    let terminal: { turnId: string; status: 'complete' } | null = null;
    const sent: Array<{ activity: string; turnOrigin?: string }> = [];

    const reporter = createSessionActivityReporter(
      () => ({
        getLiveSessionState: () => ({
          isBusy: busy,
          sessionState: busy ? 'running' : 'idle',
          pendingPermissions: [],
          pendingAskUserQuestions: [],
          pendingPlanModes: [],
          pendingExitPlanModes: [],
        } as never),
        getSessionCompletionTerminal: () => terminal as never,
        getCurrentTurnOrigin: () => turnOrigin,
      }),
      async (activity, origin) => {
        sent.push({ activity, ...(origin ? { turnOrigin: origin } : {}) });
      },
    );

    // Desktop turn starts
    busy = true;
    turnOrigin = 'desktop';
    await reporter.flush();
    expect(sent).toEqual([{ activity: 'running', turnOrigin: 'desktop' }]);

    // Turn finishes -> origin cleared
    busy = false;
    turnOrigin = null;
    terminal = { turnId: 't-1', status: 'complete' };
    await reporter.flush();
    expect(sent[1]).toEqual({ activity: 'complete' });

    // Next turn from IM group -> im_group reported
    busy = true;
    turnOrigin = 'im_group';
    await reporter.flush();
    expect(sent[2]).toEqual({ activity: 'running', turnOrigin: 'im_group' });

    expect(vi.isMockFunction(reporter)).toBe(false);
  });
});
