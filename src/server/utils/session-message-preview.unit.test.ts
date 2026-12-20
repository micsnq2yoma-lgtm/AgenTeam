import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  CLIENT_HISTORY_AUXILIARY_MAX_BYTES,
  isHumanUserMessage,
  resolveLastVisibleTurnPreview,
  resolveVisibleUserTurnText,
  shrinkSessionMessageForClient,
  shrinkReplayContentForClient,
} from './session-message-preview';
import type { SessionMessage } from '../types/session';
import {
  buildFloatingBallContextReminder,
  LOCAL_COMMAND_OUTPUT_TAG,
  SESSION_EVENT_TAG,
} from '../../shared/systemReminder';

function msg(content: string): SessionMessage {
  return {
    id: 'm1',
    role: 'assistant',
    content,
    timestamp: '2026-05-25T00:00:00.000Z',
  };
}

function goldenHistory() {
  const tool = (i: number, size: number) => ({
    type: 'tool_use', id: String(i), tool: {
      name: 'Read', result: 'x'.repeat(size), inputJson: '  {"x":1.23e+4}',
      subagentCalls: [{ id: 'child', name: 'Task', isLoading: true, result: 'z'.repeat(1000) }],
    },
  });
  return [[1, 300000], [100, 5000], [200, 2000], [340, 1200], [650, 1200], [5000, 80]].map(([count, size]) => [
    { type: 'text', text: '正文🙂' },
    ...Array.from({ length: count }, (_, i) => tool(i, size)),
    { type: 'text', text: '尾段' },
  ]);
}

describe('history projection compatibility', () => {
  it('matches pre-optimization bytes for REST and both replay shapes through block capping', () => {
    // SHA-256 of the exact compact JSON emitted at da3f8eb9a, including key order.
    const hashes = [
      '0b38e12e2803f1730ded477d1cb08e411bc852f773c857764a7a00a63b1cdc90',
      '5a693f155684bbdaea7fdbbe8a2a9f76fe9a739ba09d8f17e2bb6c6e281d415f',
      'e6f596210cde4103c0a0f7517ac4172080a14de2ce50b1b128dc23fde10ec824',
      'b7ce29140f4772ea8faf6b56e61177170b7bae83ab27610af250c983621ef0b8',
      '27342d96b4b87999de4a14cc287abe988eafc9768c86ccfdaf8436ea272aa786',
      'bc07040127ca72e1092c395e8d5473360caf5dd73307af7783205c86d3162f91',
    ];
    goldenHistory().forEach((blocks, i) => {
      const content = JSON.stringify(blocks);
      const rest = shrinkSessionMessageForClient(msg(content)).content;
      expect(createHash('sha256').update(rest).digest('hex')).toBe(hashes[i]);
      expect(shrinkReplayContentForClient(content)).toBe(rest);
      expect(JSON.stringify(shrinkReplayContentForClient(blocks))).toBe(rest);
    });
  });

  it('budgets only auxiliary JSON including UTF-8, escaping and array punctuation', () => {
    const aux = [{ type: 'tool_result', content: '🙂中"\\\n' }, { type: 'other', content: '' }];
    aux[1].content = 'a'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES - Buffer.byteLength(JSON.stringify(aux)));
    const prose = { type: 'text', text: '正文' };
    const input = () => JSON.stringify([aux[0], prose, aux[1]], null, 2);
    const exact = input();
    expect(shrinkSessionMessageForClient(msg(exact)).content).toBe(exact);
    aux[1].content += 'a';
    expect(shrinkSessionMessageForClient(msg(input())).content).toBe(
      JSON.stringify([{ type: 'tool_result' }, prose, { type: 'other' }]),
    );
  });

  it('preserves non-block input, pure prose and invalid JSON at large sizes', () => {
    const big = '字'.repeat(100000);
    for (const content of ['[]', JSON.stringify({ nested: { type: big } }), '[plain ' + big,
      '["type",' + big, JSON.stringify([{ type: 'text', text: big }], null, 2)]) {
      expect(shrinkSessionMessageForClient(msg(content)).content).toBe(content);
    }
    expect(() => shrinkSessionMessageForClient(msg(42 as unknown as string))).toThrow(TypeError);
  });

  it('does not serialize an immutable oversized tool_result in every pass', () => {
    const content = JSON.stringify([{ type: 'tool_result', content: 'x'.repeat(300000) }]);
    const spy = vi.spyOn(JSON, 'stringify');
    let repeats: number;
    try {
      shrinkSessionMessageForClient(msg(content));
      repeats = spy.mock.results.filter(r => typeof r.value === 'string' && r.value.length >= 300000).length;
    } finally {
      spy.mockRestore();
    }
    expect(repeats).toBeLessThanOrEqual(1);
  });
});

describe('session-message-preview', () => {
  it('distinguishes human-visible queries from maintenance and scheduled turns', () => {
    const isHuman = (content: string, attachments?: SessionMessage['attachments']) => (
      isHumanUserMessage({ content, attachments })
    );

    expect(isHuman('普通用户消息')).toBe(true);
    expect(isHuman(
      '<system-reminder><MEMORY_UPDATE>maintain</MEMORY_UPDATE></system-reminder>',
    )).toBe(false);
    expect(isHuman(
      '<system-reminder><CRON_TASK>scheduled</CRON_TASK></system-reminder>task prompt',
    )).toBe(false);
    expect(isHuman(
      '<system-reminder><GOAL_CONTINUATION>continue</GOAL_CONTINUATION></system-reminder>',
    )).toBe(false);
    expect(isHuman(
      '<system-reminder><GOAL_CONTINUATION>continue</GOAL_CONTINUATION></system-reminder>用户发起的 Goal 输入',
    )).toBe(true);
    expect(isHuman(
      '<system-reminder><GOAL_CONTEXT>context</GOAL_CONTEXT></system-reminder>用户追问',
    )).toBe(true);
    expect(isHuman('请解释为什么会出现 /UPDATE_MEMORY')).toBe(true);
    expect(isHuman('请解释 <CRON_TASK> 标签')).toBe(true);
    expect(isHuman(
      `<system-reminder><${LOCAL_COMMAND_OUTPUT_TAG}>local</${LOCAL_COMMAND_OUTPUT_TAG}></system-reminder><local-command-stdout>cost output</local-command-stdout>`,
    )).toBe(false);
    expect(isHuman(
      `<system-reminder><${SESSION_EVENT_TAG}>result</${SESSION_EVENT_TAG}></system-reminder>`,
    )).toBe(false);
    expect(isHuman(
      '<system-reminder><agenteam-space-issue>issue</agenteam-space-issue></system-reminder>',
    )).toBe(false);
    expect(isHuman('请解释 <inbox-message> 标签')).toBe(true);
    expect(isHuman('', [{
      id: 'image-1',
      name: 'image.png',
      mimeType: 'image/png',
      path: 'image.png',
    }])).toBe(true);
    expect(isHumanUserMessage(
      { content: '<system-reminder><CRON_TASK>quoted</CRON_TASK></system-reminder>human text' },
      { kind: 'desktop', surface: 'launcher_input' },
    )).toBe(false);
    expect(isHumanUserMessage(
      { content: '<system-reminder><agenteam-space-issue>issue</agenteam-space-issue></system-reminder>Visible issue' },
      { kind: 'registered-agent', surface: 'space_issue_delivery', context: { spaceId: 'space-1', registeredAgentId: 'ra-1' } },
    )).toBe(false);
  });

  it.each(['rest', 'replay-array', 'replay-string'] as const)('preserves every answer block under tool pressure through %s (#665)', (path) => {
    const finalText = '结论'.repeat(372); // 2,232 UTF-8 bytes; small on its own.
    const blocks = [
      ...Array.from({ length: 191 }, (_, i) => ({ type: 'tool_use', id: `block-${i}`, tool: {
        id: `call-${i}`, name: 'Read', inputJson: JSON.stringify({ query: 'i'.repeat(10_000) }),
        parsedInput: { query: 'i'.repeat(10_000) }, result: JSON.stringify({ output: 'o'.repeat(20_000) }),
      } })),
      ...Array.from({ length: 118 }, (_, i) => ({ type: 'thinking', id: `thinking-${i}`, thinking: 't'.repeat(8_000) })),
      ...Array.from({ length: 17 }, (_, i) => ({ type: 'text', id: `text-${i}`, text: `Progress ${i}.` })),
      { type: 'text', id: 'final', text: finalText },
    ];
    const serialized = JSON.stringify(blocks);
    const projected = path === 'rest' ? shrinkSessionMessageForClient(msg(serialized)).content
      : shrinkReplayContentForClient(path === 'replay-array' ? blocks : serialized);
    const output = typeof projected === 'string' ? JSON.parse(projected) : projected;
    expect(output.filter((block: { type: string }) => block.type === 'text')).toEqual(blocks.filter(block => block.type === 'text'));
    expect(JSON.stringify(blocks)).toBe(serialized);
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
  });

  it('retains huge prose and middle answer blocks even when auxiliary blocks must be omitted', () => {
    const body = { type: 'text', id: 'middle', text: '完整😀'.repeat(100_000) };
    const tools = Array.from({ length: 1800 }, (_, i) => ({
      type: 'tool_use', id: `block-${i}`, tool: { id: `tool-${i}`, name: 'Read', result: 'x'.repeat(1000) },
    }));
    const input = [...tools.slice(0, 900), body, ...tools.slice(900)];
    const output = shrinkReplayContentForClient(input) as typeof input;
    expect(output.find(block => block.id === 'middle')).toEqual(body);
    expect(output.filter(block => block.type !== 'text').length).toBeLessThan(1800);
    expect(Buffer.byteLength(JSON.stringify(output.filter(block => block.type !== 'text')))).toBeLessThan(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
    expect(output.findIndex(block => block.id === 'middle')).toBeGreaterThan(0);
    expect(output.at(-1)?.id).toBe('block-1799');
    expect(input[900]).toEqual(body);
  });

  it('keeps normal history messages unchanged by reference', () => {
    const input = msg('short message');
    expect(shrinkSessionMessageForClient(input)).toBe(input);
  });

  it('preserves oversized plain body for transport spilling', () => {
    const original = `HEAD-${'a'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES)}-TAIL`;
    const output = shrinkSessionMessageForClient(msg(original));

    expect(output.content).toBe(original);
  });

  it('preserves every UTF-8 character in a huge body', () => {
    const original = `开头${'界'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES)}结尾`;
    const output = shrinkSessionMessageForClient(msg(original));

    expect(output.content).toContain('开头');
    expect(output.content).toContain('结尾');
    expect(output.content).toBe(original);
  });

  it('preserves oversized structured assistant history as parseable content blocks', () => {
    const inputJson = JSON.stringify({
      command: 'npm test',
      cwd: '/tmp/project',
      large: 'input-'.repeat(20_000),
    }, null, 2);
    const resultJson = JSON.stringify({
      stdout: 'output-'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES),
      stderr: '',
      exitCode: 0,
    }, null, 2);
    const original = JSON.stringify([
      {
        type: 'thinking',
        thinking: 'thought-'.repeat(20_000),
        isComplete: true,
      },
      {
        type: 'tool_use',
        tool: {
          id: 'call_1',
          name: 'Bash',
          input: JSON.parse(inputJson),
          inputJson,
          parsedInput: JSON.parse(inputJson),
          result: resultJson,
          isLoading: false,
        },
      },
      {
        type: 'text',
        text: 'final answer',
      },
    ]);

    const output = shrinkSessionMessageForClient(msg(original));

    expect(output.content).not.toBe(original);
    expect(output.content.startsWith('[')).toBe(true);
    expect(Buffer.byteLength(output.content, 'utf8')).toBeLessThan(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);

    const parsed = JSON.parse(output.content) as Array<{
      type: string;
      thinking?: string;
      text?: string;
      tool?: {
        id?: string;
        name?: string;
        input?: unknown;
        inputJson?: string;
        parsedInput?: unknown;
        result?: string;
      };
    }>;
    expect(parsed.map((block) => block.type)).toEqual(['thinking', 'tool_use', 'text']);
    expect(parsed[0].thinking).toContain('history display truncated');
    expect(parsed[1].tool?.id).toBe('call_1');
    expect(parsed[1].tool?.name).toBe('Bash');
    expect(parsed[1].tool?.input).toBeUndefined();
    expect(parsed[1].tool?.inputJson).toBeDefined();
    expect(parsed[1].tool?.parsedInput).toBeDefined();
    expect(JSON.parse(parsed[1].tool?.result ?? '{}')).toMatchObject({
      stderr: '',
      exitCode: 0,
    });
    expect(JSON.parse(parsed[1].tool?.result ?? '{}').stdout).toContain('history display truncated');
    expect(parsed[2].text).toBe('final answer');
  });

  it('preserves malformed JSON-looking legacy body as plain text', () => {
    const original = `[{"type":"text","text":"${'x'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES)}"`;
    const output = shrinkSessionMessageForClient(msg(original));

    expect(output.content).toBe(original);
    expect(() => JSON.parse(output.content)).toThrow();
  });

  it('extracts last real user preview instead of the trailing assistant response', () => {
    const result = resolveLastVisibleTurnPreview([
      { role: 'user', content: '用户真正的问题', id: 'u1', timestamp: 't1' } as SessionMessage,
      { role: 'assistant', content: '我会先处理这个问题', id: 'a1', timestamp: 't2' } as SessionMessage,
    ]);

    expect(result).toEqual({ found: true, preview: '用户真正的问题' });
  });

  it('keeps the previous visible preview after an attachment-only turn', () => {
    const result = resolveLastVisibleTurnPreview([
      { role: 'user', content: '前一条可见问题' },
      { role: 'user', content: '   ' },
    ]);

    expect(result).toEqual({ found: true, preview: '前一条可见问题' });
  });

  it('keeps local command output visible without making it the conversation preview', () => {
    const localCommand = `<system-reminder><${LOCAL_COMMAND_OUTPUT_TAG}>local</${LOCAL_COMMAND_OUTPUT_TAG}></system-reminder><local-command-stdout>cost output</local-command-stdout>`;
    expect(resolveVisibleUserTurnText(localCommand)).toBe(
      '<local-command-stdout>cost output</local-command-stdout>',
    );
    expect(resolveLastVisibleTurnPreview([
      { role: 'user', content: '真人问题' },
      { role: 'user', content: localCommand },
    ])).toEqual({ found: true, preview: '真人问题' });
  });

  it('skips pure system reminders but keeps mixed user-visible text', () => {
    const result = resolveLastVisibleTurnPreview([
      {
        role: 'user',
        content: '<system-reminder><HEARTBEAT>A schedule fired</HEARTBEAT></system-reminder>',
        id: 'system',
        timestamp: 't1',
      } as SessionMessage,
      {
        role: 'user',
        content: '<system-reminder>context</system-reminder>用户群聊消息',
        id: 'mixed',
        timestamp: 't2',
      } as SessionMessage,
      { role: 'assistant', content: 'assistant', id: 'a1', timestamp: 't3' } as SessionMessage,
    ]);

    expect(result).toEqual({ found: true, preview: '用户群聊消息' });
  });

  it('does not mine hidden cron payloads for a display preview', () => {
    const result = resolveLastVisibleTurnPreview([
      {
        role: 'user',
        content: '<system-reminder>\n<CRON_TASK>\n\n执行任务：# GitHub Issue 自动化处理\n\n每 6 小时自动 triage\n</CRON_TASK>\n</system-reminder>',
        id: 'cron',
        timestamp: 't1',
      } as SessionMessage,
      { role: 'assistant', content: 'assistant', id: 'a1', timestamp: 't2' } as SessionMessage,
    ]);

    expect(result).toEqual({ found: false });
  });

  it('keeps floating-ball mixed queries but skips pure floating context', () => {
    const result = resolveLastVisibleTurnPreview([
      {
        role: 'user',
        content: buildFloatingBallContextReminder({ screenshotAttached: true }),
        id: 'shot-only',
        timestamp: 't1',
      } as SessionMessage,
      {
        role: 'user',
        content: `${buildFloatingBallContextReminder({ appName: 'Safari', selectedText: 'selected' })}\n\n解释这段文字`,
        id: 'mixed',
        timestamp: 't2',
      } as SessionMessage,
    ]);

    expect(result).toEqual({ found: true, preview: '解释这段文字' });
  });

  // ── Shared REST/replay auxiliary projection ──
  describe('shrinkReplayContentForClient', () => {
    it('passes through small string content by reference', () => {
      const s = 'short reply';
      expect(shrinkReplayContentForClient(s)).toBe(s);
    });

    it('passes through small ContentBlock[] content by reference', () => {
      const blocks = [{ type: 'text', text: 'hi' }];
      expect(shrinkReplayContentForClient(blocks)).toBe(blocks);
    });

    it('shrinks an oversized ContentBlock[] but KEEPS the array shape (renderer needs blocks)', () => {
      // Mirrors a Codex sub-agent fan-out turn: many tool blocks with huge results.
      const blocks = Array.from({ length: 400 }, (_, i) => ({
        type: 'tool_use',
        tool: { id: `call_${i}`, name: 'Bash', result: 'output-'.repeat(2000), isLoading: false },
      }));
      const out = shrinkReplayContentForClient(blocks);

      expect(Array.isArray(out)).toBe(true); // shape preserved — NOT a JSON string
      const arr = out as Array<{ type: string; tool?: { id?: string; name?: string } }>;
      expect(arr[0].type).toBe('tool_use');
      expect(arr[0].tool?.name).toBe('Bash');
      // Tool-only payload stays within the auxiliary budget.
      expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
    });

    it('guarantees under-cap (array shape) even at extreme block counts where minimal blocks alone exceed the cap', () => {
      // 900 tool blocks: even the minimal per-block form (id/name/result≤256B) sums
      // > 256KB. This is the real 757-block Codex fan-out class that the first fix
      // pass missed (Codex review HIGH). Must still come back under cap AS AN ARRAY.
      const blocks = Array.from({ length: 900 }, (_, i) => ({
        type: 'tool_use',
        tool: { id: `call_${i}`, name: 'Bash', result: 'output-'.repeat(2000), isLoading: false },
      }));
      const out = shrinkReplayContentForClient(blocks);

      expect(Array.isArray(out)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
      // An omission marker block is present so the user knows content was dropped.
      const arr = out as Array<{ type: string; text?: string }>;
      expect(arr.some(b => b.type === 'text' && (b.text ?? '').includes('blocks omitted'))).toBe(true);
    });

    it('preserves oversized plain replay body', () => {
      const big = `HEAD-${'z'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES)}-TAIL`;
      const out = shrinkReplayContentForClient(big);
      expect(typeof out).toBe('string');
      expect(out).toBe(big);
    });
  });

  it('keeps heartbeat and memory-update system reminders out of previews', () => {
    const result = resolveLastVisibleTurnPreview([
      {
        role: 'user',
        content: '<system-reminder><HEARTBEAT>A schedule fired</HEARTBEAT></system-reminder>',
        id: 'heartbeat',
        timestamp: 't1',
      } as SessionMessage,
      {
        role: 'user',
        content: '<system-reminder><MEMORY_UPDATE>remember this</MEMORY_UPDATE></system-reminder>',
        id: 'memory',
        timestamp: 't2',
      } as SessionMessage,
      { role: 'assistant', content: 'assistant', id: 'a1', timestamp: 't3' } as SessionMessage,
    ]);

    expect(result).toEqual({ found: false });
  });

  describe('typed subagentCalls truncation', () => {
    function makeSubagentCall(index: number, overrides: Record<string, unknown> = {}) {
      return {
        id: `sub-${index}`,
        name: index === 70 ? 'Edit' : 'Bash',
        input: { command: `cmd-${index}`, file_path: `/repo/file-${index}.ts` },
        inputJson: JSON.stringify({ command: `cmd-${index}`, padding: 'a'.repeat(4000) }),
        result: JSON.stringify({ stdout: 'x'.repeat(4000), index }),
        isLoading: false,
        ...overrides,
      };
    }

    it.each(['rest', 'replay-array', 'replay-string'] as const)(
      'keeps typed subagentCalls and omitted metadata for a 71-call running CollabAgent via %s',
      (path) => {
        const subagentCalls = Array.from({ length: 71 }, (_, i) => makeSubagentCall(i));
        const blocks = [
          {
            type: 'tool_use',
            id: 'block-collab',
            tool: {
              id: 'call_parent',
              name: 'CollabAgent',
              isLoading: false,
              subagentLifecycle: { status: 'running', startedAt: 1000 },
              subagentCalls,
            },
          },
          { type: 'text', id: 'text-final', text: 'working...' },
        ];
        const serialized = JSON.stringify(blocks);
        expect(Buffer.byteLength(serialized, 'utf8')).toBeGreaterThan(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);

        const projected = path === 'rest'
          ? shrinkSessionMessageForClient(msg(serialized)).content
          : shrinkReplayContentForClient(path === 'replay-array' ? blocks : serialized);
        const output = (typeof projected === 'string' ? JSON.parse(projected) : projected) as Array<{
          type: string;
          tool?: {
            subagentCalls?: unknown[];
            subagentCallsOmittedCount?: number;
            subagentLifecycle?: { status: string };
          };
        }>;

        expect(Buffer.byteLength(JSON.stringify(output), 'utf8')).toBeLessThanOrEqual(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
        const tool = output[0].tool!;
        expect(tool.subagentLifecycle?.status).toBe('running');
        expect(Array.isArray(tool.subagentCalls)).toBe(true);
        expect(tool.subagentCalls!.every((entry) => (
          typeof entry === 'object'
          && entry !== null
          && !Array.isArray(entry)
          && typeof (entry as { id?: unknown }).id === 'string'
          && typeof (entry as { name?: unknown }).name === 'string'
        ))).toBe(true);
        // Latest tail item (Edit at index 70) must be preserved for running parent summary.
        const retainedIds = tool.subagentCalls!.map((entry) => (entry as { id: string }).id);
        expect(retainedIds).toContain('sub-70');
        expect((tool.subagentCalls!.length) + (tool.subagentCallsOmittedCount ?? 0)).toBe(71);
        // Original input was not mutated.
        expect(JSON.stringify(blocks)).toBe(serialized);
      },
    );

    it('preserves active running subagent calls located inside the truncated middle region across 80/40/20/12 tiers', () => {
      // Create heavy multi-tool pressure so the shrink loop passes through 80 -> 40 -> 20 -> 12 tiers.
      const parentCountList = [
        { parents: 1, callsPerParent: 95, padding: 1600, maxExpected: 80 },
        { parents: 2, callsPerParent: 95, padding: 1600, maxExpected: 40 },
        { parents: 6, callsPerParent: 95, padding: 1200, maxExpected: 20 },
        { parents: 28, callsPerParent: 95, padding: 1000, maxExpected: 12 },
      ];

      for (const scenario of parentCountList) {
        const blocks = Array.from({ length: scenario.parents }, (_, p) => ({
          type: 'tool_use',
          id: `parent-${p}`,
          tool: {
            id: `call-parent-${p}`,
            name: 'CollabAgent',
            subagentLifecycle: { status: 'running', startedAt: 1000 },
            subagentCalls: Array.from({ length: scenario.callsPerParent }, (_, i) => ({
              id: `p${p}-sub-${i}`,
              name: i === 45 ? 'Grep' : 'Read',
              input: { file_path: `/tmp/${i}.ts`, pad: 'p'.repeat(scenario.padding) },
              result: 'r'.repeat(scenario.padding),
              isLoading: i === 45, // Active call right in the middle of the truncated range
            })),
          },
        }));

        const out = shrinkReplayContentForClient(blocks) as Array<{
          tool?: {
            subagentCalls?: Array<{ id?: string; name?: string; isLoading?: boolean }>;
            subagentCallsOmittedCount?: number;
          };
        }>;

        expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(CLIENT_HISTORY_AUXILIARY_MAX_BYTES);
        const firstTool = out[0].tool!;
        const calls = firstTool.subagentCalls ?? [];
        expect(calls.length).toBeLessThanOrEqual(scenario.maxExpected);
        expect(calls.every((entry) => typeof entry === 'object' && entry !== null && typeof entry.name === 'string')).toBe(true);
        // Active mid-range call (index 45) must always be retained.
        expect(calls.some((entry) => entry.id === 'p0-sub-45' && entry.isLoading === true && entry.name === 'Grep')).toBe(true);
        expect(calls.length + (firstTool.subagentCallsOmittedCount ?? 0)).toBe(scenario.callsPerParent);
      }
    });

    it('strips legacy sentinel strings and merges their omitted counts when re-projecting', () => {
      const blocks = [
        {
          type: 'tool_use',
          id: 'legacy-block',
          tool: {
            id: 'call-legacy',
            name: 'CollabAgent',
            result: 'x'.repeat(CLIENT_HISTORY_AUXILIARY_MAX_BYTES + 1024),
            subagentCalls: [
              { id: 's1', name: 'Read', isLoading: false },
              null,
              '[history display truncated: omitted 31 array items]',
            ],
          },
        },
      ];

      const out = shrinkReplayContentForClient(blocks) as Array<{
        tool?: {
          subagentCalls?: unknown[];
          subagentCallsOmittedCount?: number;
        };
      }>;

      expect(out[0].tool?.subagentCalls).toEqual([{ id: 's1', name: 'Read', isLoading: false }]);
      expect(out[0].tool?.subagentCallsOmittedCount).toBe(31);
    });
  });
});
