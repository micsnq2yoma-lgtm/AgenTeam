import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCurrentTurnOrigin, setCurrentTurnSourceItem } from '../builtin-session/turn';
import {
  bindExternalTurn,
  getExternalCurrentTurnOrigin,
  resetExternalTurnLifecycleState,
  setExternalChannelSnapshot,
  setExternalTurnActivityFacts,
} from '../runtimes/external-session/turn-lifecycle';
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

describe('4-runtime turn-origin propagation (builtin + external antigravity/codex/claude-code)', () => {
  afterEach(() => {
    setCurrentTurnSourceItem(null);
    resetExternalTurnLifecycleState();
    setExternalChannelSnapshot(null);
  });

  const boundImChannelSnapshot = (sourceType: 'private' | 'group') => ({
    revision: 1,
    scope: {
      sourceType,
      channels: [{ channelId: 'feishu-1', platform: 'feishu', mode: 'realtime' as const }],
      defaultTarget: { channelId: 'feishu-1', platform: 'feishu', chatId: 'oc_1' },
    },
  });

  it('builtin getCurrentTurnOrigin yields desktop on IM-bound desktop turns and preserves inbox, private IM, and automation', () => {
    setCurrentTurnSourceItem({
      id: 'q-desktop',
      message: 'check mail via butler',
      activityFacts: { origin: { kind: 'desktop', surface: 'chat_input' } },
      channelSnapshot: boundImChannelSnapshot('group'),
    } as never);
    expect(getCurrentTurnOrigin()).toBe('desktop');

    setCurrentTurnSourceItem({
      id: 'q-inbox',
      message: 'delegated check',
      inputSource: 'inbox',
      activityFacts: { origin: { kind: 'session-inbox', surface: 'session_send' } },
      channelSnapshot: boundImChannelSnapshot('private'),
    } as never);
    expect(getCurrentTurnOrigin()).toBe('session_inbox');

    setCurrentTurnSourceItem({
      id: 'q-private-im',
      message: 'dm from owner',
      activityFacts: { origin: { kind: 'agent-channel', surface: 'channel_message', imGroup: false } },
      channelSnapshot: boundImChannelSnapshot('private'),
    } as never);
    expect(getCurrentTurnOrigin()).toBe('im_private');

    setCurrentTurnSourceItem({
      id: 'q-task',
      message: 'scheduled run',
      turnOwner: { kind: 'task', id: 'task-1' },
      activityFacts: { origin: { kind: 'cron', surface: 'task_scheduler' } },
    } as never);
    expect(getCurrentTurnOrigin()).toBe('automation');
  });

  it('external getExternalCurrentTurnOrigin (antigravity/codex/claude-code) yields desktop on IM-bound desktop turns and preserves inbox, private IM, and automation', () => {
    setExternalChannelSnapshot(boundImChannelSnapshot('group') as never);
    bindExternalTurn('q-ext-desktop');
    setExternalTurnActivityFacts({ origin: { kind: 'desktop', surface: 'chat_input' } } as never);
    expect(getExternalCurrentTurnOrigin()).toBe('desktop');

    resetExternalTurnLifecycleState();
    setExternalChannelSnapshot(boundImChannelSnapshot('private') as never);
    bindExternalTurn('q-ext-inbox');
    setExternalTurnActivityFacts({ origin: { kind: 'session-inbox', surface: 'session_send' } } as never);
    expect(getExternalCurrentTurnOrigin()).toBe('session_inbox');

    resetExternalTurnLifecycleState();
    setExternalChannelSnapshot(boundImChannelSnapshot('private') as never);
    bindExternalTurn('q-ext-im');
    setExternalTurnActivityFacts({
      origin: { kind: 'agent-channel', surface: 'channel_message', imGroup: false },
    } as never);
    expect(getExternalCurrentTurnOrigin()).toBe('im_private');

    resetExternalTurnLifecycleState();
    bindExternalTurn('q-ext-task', { kind: 'task', id: 'task-1' });
    setExternalTurnActivityFacts({ origin: { kind: 'cron', surface: 'task_scheduler' } } as never);
    expect(getExternalCurrentTurnOrigin()).toBe('automation');
  });
});
