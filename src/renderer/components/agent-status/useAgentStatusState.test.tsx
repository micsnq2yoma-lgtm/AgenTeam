import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import type { ContentBlock, Message, ToolUseSimple } from '@/types/chat';
import {
  clearAllBackgroundTaskStatuses,
  getBackgroundTaskStatus,
  hydrateBackgroundTaskStatusesFromHistory,
  isBackgroundTaskRegistered,
  registerBackgroundTask,
  setBackgroundTaskStatus,
} from '@/utils/backgroundTaskStatus';

import { useAgentStatusState } from './useAgentStatusState';

afterEach(() => {
  clearAllBackgroundTaskStatuses();
});

function toolMsg(id: string, tool: Partial<ToolUseSimple> & { name: string }): Message {
  const block: ContentBlock = {
    type: 'tool_use',
    tool: { id: tool.name + '-' + id, input: {}, streamIndex: 0, ...tool } as ToolUseSimple,
  };
  return { id, role: 'assistant', content: [block], timestamp: new Date(0) };
}

describe('useAgentStatusState — TodoWrite ↔ Task selection', () => {
  it('derives todos from Task tools when present', () => {
    const messages: Message[] = [
      toolMsg('m1', { name: 'TaskCreate', parsedInput: { subject: 'A', description: '' }, result: JSON.stringify({ task: { id: 't1', subject: 'A' } }) }),
      toolMsg('m2', { name: 'TaskUpdate', parsedInput: { taskId: 't1', status: 'completed' } }),
    ];
    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.todos.map(t => ({ content: t.content, status: t.status }))).toEqual([
      { content: 'A', status: 'completed' },
    ]);
    expect(result.current.summary.todoCompleted).toBe(1);
  });

  it('applies Task updates restored from history that carry only inputJson', () => {
    // Shape of a reloaded V2 transcript: `input` is empty, no `parsedInput`,
    // the arguments live in `inputJson`.
    const restored = (id: string, name: string, inputJson: string, result: string): Message =>
      toolMsg(id, { name, input: {}, inputJson, result });
    const messages: Message[] = [
      restored('m1', 'TaskCreate', '{"subject":"A"}', JSON.stringify({ task: { id: '1', subject: 'A' } })),
      restored('m2', 'TaskCreate', '{"subject":"B"}', JSON.stringify({ task: { id: '2', subject: 'B' } })),
      restored('m3', 'TaskUpdate', '{"taskId":"1","status":"completed"}', JSON.stringify({ success: true, taskId: '1' })),
      restored('m4', 'TaskUpdate', '{"taskId":"2","status":"in_progress"}', JSON.stringify({ success: true, taskId: '2' })),
    ];
    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.todos.map(t => ({ content: t.content, status: t.status }))).toEqual([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'in_progress' },
    ]);
    expect(result.current.summary.todoCompleted).toBe(1);
  });

  it('reads a legacy TodoWrite restored from history with only inputJson', () => {
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'TodoWrite',
        input: {},
        inputJson: JSON.stringify({ todos: [{ content: 'A', status: 'completed', activeForm: 'A' }] }),
      }),
    ];
    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.summary).toMatchObject({ todoCompleted: 1, todoTotal: 1 });
  });

  it('keeps a legacy TodoWrite list when a Task call yields no tasks (resume across upgrade)', () => {
    // Old turn wrote a TodoWrite list; a new turn emits a lone TaskGet (read-only).
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'TodoWrite',
        parsedInput: { todos: [{ content: '旧任务', status: 'in_progress', activeForm: '做旧任务' }] },
      }),
      toolMsg('m2', { name: 'TaskGet', parsedInput: { taskId: 't1' } }),
    ];
    const { result } = renderHook(() => useAgentStatusState(messages));
    // The TodoWrite list must NOT be blanked out by the empty Task accumulation.
    expect(result.current.todos.map(t => t.content)).toEqual(['旧任务']);
  });

  it('prefers a runtime-native plan snapshot when provided', () => {
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'TodoWrite',
        parsedInput: { todos: [{ content: 'stale', status: 'in_progress', activeForm: 'stale' }] },
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages, [
      { key: 'codex-plan-0', content: 'Read Codex schema', activeForm: 'Read Codex schema', status: 'completed' },
      { key: 'codex-plan-1', content: 'Wire status panel', activeForm: 'Wire status panel', status: 'in_progress' },
    ]));

    expect(result.current.todos.map(t => ({ key: t.key, content: t.content, status: t.status }))).toEqual([
      { key: 'codex-plan-0', content: 'Read Codex schema', status: 'completed' },
      { key: 'codex-plan-1', content: 'Wire status panel', status: 'in_progress' },
    ]);
    expect(result.current.summary.todoCompleted).toBe(1);
    expect(result.current.summary.todoInProgress).toBe(1);
  });

  it('treats an empty runtime-native plan snapshot as an explicit clear', () => {
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'TodoWrite',
        parsedInput: { todos: [{ content: 'stale', status: 'in_progress', activeForm: 'stale' }] },
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages, []));

    expect(result.current.todos).toEqual([]);
    expect(result.current.summary.todoTotal).toBe(0);
    expect(result.current.summary.todoInProgress).toBe(0);
  });
});

describe('useAgentStatusState — Codex CollabAgent activity', () => {
  it('treats an explicit DSH Agent lifecycle as authoritative', () => {
    const messages: Message[] = [toolMsg('dsh-agent', {
      name: 'Agent',
      parsedInput: { subagent_type: 'general', description: 'Old input' },
      isLoading: true,
      subagentLifecycle: {
        status: 'completed',
        startedAt: 100,
        finishedAt: 500,
        agentType: 'Explore',
        description: 'Inspect the workspace',
        mode: 'continuable',
        model: 'deepseek-chat',
        result: 'Done',
        usage: { inputTokens: 12, outputTokens: 3 },
      },
    })];

    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.subagents[0]).toMatchObject({
      agentType: 'Explore',
      description: 'Inspect the workspace',
      mode: 'background',
      status: 'completed',
      inputTokens: 12,
      outputTokens: 3,
    });
    expect(result.current.summary.subagentRunning).toBe(0);
  });

  it('uses the explicit child lifecycle even when nested loading is stale', () => {
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'CollabAgent',
        parsedInput: { tool: 'spawnAgent', prompt: 'review analytics', model: 'gpt-5.5' } as unknown as ToolUseSimple['parsedInput'],
        result: 'Tool: spawnAgent\nStatus: completed',
        isLoading: false,
        subagentLifecycle: { status: 'running', startedAt: 123 },
        taskStats: { toolCount: 84, inputTokens: 0, outputTokens: 0 },
        subagentCalls: [
          { id: 'child-1', name: 'Bash', input: { command: 'rg analytics' }, result: '...', isLoading: false },
          { id: 'child-2', name: 'Thinking', input: {}, result: 'still checking', isLoading: true },
        ],
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.summary.subagentRunning).toBe(1);
    expect(result.current.subagents[0]).toMatchObject({
      id: 'CollabAgent-m1',
      agentType: 'Codex · gpt-5.5',
      description: 'review analytics',
      mode: 'sync',
      startedAt: 123,
      toolCount: 84,
      status: 'running',
    });
  });

  it('keeps terminal siblings in the current lifecycle group while another child runs', () => {
    const messages: Message[] = [{
      id: 'm1',
      role: 'assistant',
      timestamp: new Date(0),
      content: [
        {
          type: 'tool_use',
          tool: {
            id: 'card-a', name: 'CollabAgent', input: {}, streamIndex: 0,
            parsedInput: { tool: 'spawnAgent' },
            subagentLifecycle: { status: 'completed', startedAt: 100, finishedAt: 200 },
          },
        },
        {
          type: 'tool_use',
          tool: {
            id: 'card-b', name: 'CollabAgent', input: {}, streamIndex: 1,
            parsedInput: { tool: 'spawnAgent' },
            subagentLifecycle: { status: 'running', startedAt: 120 },
          },
        },
      ],
    }];

    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.subagents.map(subagent => subagent.status)).toEqual(['completed', 'running']);
    expect(result.current.summary).toMatchObject({ subagentRunning: 1, subagentTotal: 2 });
  });

  it('does not revive a legacy cold-history card from stale nested loading', () => {
    const messages: Message[] = [toolMsg('old', {
      name: 'CollabAgent',
      result: 'Tool: spawnAgent\nStatus: completed',
      subagentCalls: [{ id: 'stale', name: 'Thinking', input: {}, isLoading: true }],
    })];
    const { result } = renderHook(() => useAgentStatusState(messages));
    expect(result.current.subagents).toEqual([]);
    expect(result.current.summary.subagentRunning).toBe(0);
  });

  it('does not mix a prior terminal lifecycle group into a new plan-only turn', () => {
    const messages: Message[] = [toolMsg('old-turn', {
      name: 'CollabAgent',
      parsedInput: { tool: 'spawnAgent', prompt: 'old review' } as unknown as ToolUseSimple['parsedInput'],
      subagentLifecycle: { status: 'completed', startedAt: 100, finishedAt: 200 },
    })];
    const { result } = renderHook(() => useAgentStatusState(
      messages,
      [{ key: 'new-plan', content: 'New turn', activeForm: 'New turn', status: 'in_progress' }],
      null,
      null,
    ));

    expect(result.current.subagents).toEqual([]);
    expect(result.current.todos).toEqual([expect.objectContaining({ key: 'new-plan' })]);
  });
});

describe('useAgentStatusState — builtin background subagents', () => {
  it('hydrates persisted task notifications into the shared background status store', async () => {
    const messages: Message[] = [
      {
        id: 'task-notification-bg-task-1',
        role: 'user',
        content: '<task-notification>{"taskId":"bg-task-1","toolUseId":"Task-m1","status":"completed","description":"Audit repo"}</task-notification>',
        timestamp: new Date(0),
      },
      toolMsg('m1', {
        name: 'Task',
        parsedInput: {
          description: 'Audit repo',
          prompt: 'Audit the repo',
        },
        isLoading: false,
      }),
    ];

    renderHook(() => useAgentStatusState(messages));

    await waitFor(() => {
      expect(getBackgroundTaskStatus('Task-m1')).toBe('completed');
    });
  });

  it('does not let prior completion history hide a resumed live Agent', async () => {
    const messages: Message[] = [{ id: 'task-notification-agent-run-1', role: 'user', timestamp: new Date(),
      content: '<task-notification>{"taskId":"agent","runId":"run-1","toolUseId":"Task-m1","status":"completed"}</task-notification>' },
      toolMsg('m1', { name: 'Task', parsedInput: { prompt: 'Audit', run_in_background: true }, isLoading: false })];
    registerBackgroundTask('agent', 'Task-m1', { runId: 'run-1' }, 'session');
    setBackgroundTaskStatus('agent', 'completed', 'Task-m1', 'session', 'run-1');
    const { result } = renderHook(() => useAgentStatusState(messages, null, 'session'));
    expect(result.current.summary.subagentRunning).toBe(0);
    act(() => { registerBackgroundTask('agent', 'Task-m1', { runId: 'run-2' }, 'session'); });
    await waitFor(() => expect(result.current.summary.subagentRunning).toBe(1));
    expect(getBackgroundTaskStatus('Task-m1', 'session')).toBe('running');
  });

  it('treats omitted run_in_background as background for SDK Task tools', () => {
    registerBackgroundTask('bg-task-1', 'Task-m1');

    const messages: Message[] = [
      toolMsg('m1', {
        name: 'Task',
        parsedInput: {
          description: 'Audit background tasks',
          prompt: 'Audit the background task lifecycle',
          subagent_type: 'Explore',
        },
        isLoading: false,
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages));

    expect(result.current.summary.subagentRunning).toBe(1);
    expect(result.current.subagents[0]).toMatchObject({
      id: 'Task-m1',
      agentType: 'Explore',
      description: 'Audit background tasks',
      mode: 'background',
    });
  });

  it('keeps a started background task visible even when no Task tool block is present in messages', () => {
    registerBackgroundTask('bg-task-1', 'Task-m1', {
      description: 'Audit background tasks',
      taskType: 'local_agent',
    });

    const { result } = renderHook(() => useAgentStatusState([]));

    expect(result.current.summary.subagentRunning).toBe(1);
    expect(result.current.subagents[0]).toMatchObject({
      id: 'Task-m1',
      agentType: 'local_agent',
      description: 'Audit background tasks',
      mode: 'background',
    });
  });

  it('reacts to a live task-started event when the panel is already mounted', async () => {
    const { result } = renderHook(() => useAgentStatusState([], null, 'session-a'));

    expect(result.current.summary.subagentRunning).toBe(0);

    act(() => {
      registerBackgroundTask('bg-task-1', 'Task-m1', {
        description: 'Audit background tasks',
        taskType: 'local_agent',
      }, 'session-a');
    });

    await waitFor(() => {
      expect(result.current.summary.subagentRunning).toBe(1);
    });
    expect(result.current.subagents[0]).toMatchObject({
      id: 'Task-m1',
      agentType: 'local_agent',
      description: 'Audit background tasks',
      mode: 'background',
    });
  });

  it('does not show live background tasks from another session', async () => {
    const { result: sessionA } = renderHook(() => useAgentStatusState([], null, 'session-a'));
    const { result: sessionB } = renderHook(() => useAgentStatusState([], null, 'session-b'));

    act(() => {
      registerBackgroundTask('bg-task-1', 'Task-m1', {
        description: 'Audit session A',
        taskType: 'local_agent',
      }, 'session-a');
    });

    await waitFor(() => {
      expect(sessionA.current.summary.subagentRunning).toBe(1);
    });
    expect(sessionB.current.summary.subagentRunning).toBe(0);
  });

  it('clears only the requested session scope', () => {
    registerBackgroundTask('bg-task-1', 'Task-m1', {
      description: 'Audit session A',
      taskType: 'local_agent',
    }, 'session-a');
    registerBackgroundTask('bg-task-2', 'Task-m2', {
      description: 'Audit session B',
      taskType: 'local_agent',
    }, 'session-b');

    clearAllBackgroundTaskStatuses('session-a');

    expect(getBackgroundTaskStatus('Task-m1', 'session-a')).toBeUndefined();
    expect(isBackgroundTaskRegistered('Task-m1', 'session-a')).toBe(false);
    expect(isBackgroundTaskRegistered('Task-m2', 'session-b')).toBe(true);

    const { result } = renderHook(() => useAgentStatusState([], null, 'session-b'));
    expect(result.current.summary.subagentRunning).toBe(1);
    expect(result.current.subagents[0]).toMatchObject({
      id: 'Task-m2',
      description: 'Audit session B',
    });
  });

  it('does not hydrate terminal task notifications that cannot be mapped to a toolUseId', () => {
    hydrateBackgroundTaskStatusesFromHistory([
      {
        id: 'task-notification-bg-task-1',
        role: 'user',
        content: '<task-notification>{"taskId":"bg-task-1","status":"stopped","description":"Old task"}</task-notification>',
        timestamp: new Date(0),
      },
    ]);

    expect(getBackgroundTaskStatus('bg-task-1')).toBeUndefined();
  });

  it('hydrates persisted terminal task notifications only into the requested session scope', () => {
    const messages: Message[] = [
      {
        id: 'task-notification-bg-task-1',
        role: 'user',
        content: '<task-notification>{"taskId":"bg-task-1","toolUseId":"Task-m1","status":"completed","description":"Audit repo"}</task-notification>',
        timestamp: new Date(0),
      },
    ];

    hydrateBackgroundTaskStatusesFromHistory(messages, 'session-a');

    expect(getBackgroundTaskStatus('Task-m1', 'session-a')).toBe('completed');
    expect(getBackgroundTaskStatus('Task-m1', 'session-b')).toBeUndefined();
  });

  it('does not treat explicit run_in_background false as background', () => {
    registerBackgroundTask('bg-task-1', 'Task-m1');

    const messages: Message[] = [
      toolMsg('m1', {
        name: 'Task',
        parsedInput: {
          description: 'Foreground audit',
          prompt: 'Run synchronously',
          run_in_background: false,
        },
        isLoading: false,
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages));

    expect(result.current.summary.subagentRunning).toBe(0);
  });

  it('keeps explicit foreground SDK Task tools in the sync subagent list while running', () => {
    const messages: Message[] = [
      toolMsg('m1', {
        name: 'Task',
        parsedInput: {
          description: 'Foreground audit',
          prompt: 'Run synchronously',
          run_in_background: false,
          subagent_type: 'Explore',
        },
        isLoading: true,
        result: undefined,
      }),
    ];

    const { result } = renderHook(() => useAgentStatusState(messages));

    expect(result.current.summary.subagentRunning).toBe(1);
    expect(result.current.subagents[0]).toMatchObject({
      id: 'Task-m1',
      agentType: 'Explore',
      description: 'Foreground audit',
      mode: 'sync',
    });
  });
});
