import { describe, expect, it } from 'vitest';

import type { SessionOrigin } from '../../shared/session-origin';
import { completedTransitions, resolveCompletionToastTarget } from './sessionCompletionToast';

const project = { id: 'team', agentId: 'team', path: '/work/team' };
const session = (extra: Record<string, unknown> = {}) => ({ id: 's', agentDir: '/work/team', ...extra });
const employee = (roleTitle: string, extra: Record<string, unknown> = {}) => ({
  id: 'e', teamAgentId: 'team', activeSessionId: 's', name: 'N', roleTitle, ...extra,
});
const resolve = (
  sessions: ReturnType<typeof session>[],
  employees: ReturnType<typeof employee>[] = [],
) => resolveCompletionToastTarget('s', { sessions, employees, projects: [project] });

describe('completedTransitions', () => {
  it('reports only sessions previously seen running', () => {
    expect(completedTransitions(
      new Map([['a', 'running'], ['b', 'completed'], ['c', 'waiting_for_user'], ['d', 'running']]),
      new Map([['a', 'completed'], ['b', 'completed'], ['c', 'completed'], ['d', 'error'], ['cold', 'completed']]),
    )).toEqual(['a']);
  });
});

describe('resolveCompletionToastTarget', () => {
  it.each<[string, SessionOrigin | undefined]>([
    ['desktop', { kind: 'desktop', surface: 'launcher_input' }],
    ['legacy unknown', undefined],
  ])('accepts an ordinary %s session', (_name, origin) => {
    expect(resolve([session({ origin })])).toMatchObject({ project, session: { id: 's' } });
  });

  it('accepts a team leader and rejects members', () => {
    expect(resolve([session()], [employee('项目负责人')])).toMatchObject({ employee: { id: 'e' } });
    expect(resolve([session()], [employee('执行智能体')])).toBeNull();
  });

  it('rejects a member session that is no longer bound to its desk', () => {
    expect(resolve([session({ employeeId: 'e' })], [employee('执行智能体', { activeSessionId: 'x' })])).toBeNull();
    expect(resolve([session()], [employee('项目负责人', { activeSessionId: 'x', archivedSessionIds: ['s'] })])).toBeNull();
  });

  it('rejects automation history even in the leader session', () => {
    for (const surface of ['cron', 'task_run'] as const) {
      const origin = { kind: 'automation', surface };
      expect(resolve([session({ origin })])).toBeNull();
      expect(resolve([session({ origin })], [employee('项目负责人')])).toBeNull();
    }
    expect(resolve([session({ cronTaskId: 'cron' })])).toBeNull();
    expect(resolve([session({ origin: { kind: 'automation', surface: 'channel_heartbeat' } })])).toBeNull();
  });

  it('rejects channel, dispatched, hidden and unknown sessions', () => {
    expect(resolve([session({ origin: { kind: 'agent-channel', surface: 'channel_message' } })])).toBeNull();
    expect(resolve([session({ origin: { kind: 'session-inbox', surface: 'session_send' } })])).toBeNull();
    expect(resolve([session({ sessionKind: 'meeting' })])).toBeNull();
    expect(resolve([session({ agentDir: '/work/elsewhere' })])).toBeNull();
    expect(resolve([])).toBeNull();
  });
});
