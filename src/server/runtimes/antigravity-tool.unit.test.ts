import { describe, expect, it } from 'vitest';
import { resolveFilePatchRenderModel } from '../../shared/toolDisplay/filePatch';
import {
  antigravityToolResult,
  antigravityToolWatchdogHint,
  presentAntigravityTool,
  productMcpToolName,
} from './antigravity-tool';

describe('Antigravity tool presentation', () => {
  it('maps the native file range and delegation fields to common cards', () => {
    expect(presentAntigravityTool({
      toolCallId: 'read',
      title: 'File some folder/sample.txt',
      rawInput: { Path: 'some folder/sample.txt', StartLine: 2, EndLine: 4 },
    })).toEqual({ toolName: 'Read', input: { file_path: 'some folder/sample.txt', offset: 2, limit: 3 } });
    expect(presentAntigravityTool({
      toolCallId: 'child', title: 'Run invoke_subagent',
      rawInput: { Model: 'current-model', Prompt: 'Read notes', Role: 'Review', TypeName: 'task' },
    })).toEqual({ toolName: 'CollabAgent', input: {
      tool: 'spawnAgent', model: 'current-model', prompt: 'Read notes', description: 'Review', subagent_type: 'task',
    } });
  });

  it('names agy single-underscore MCP tools after the registered server, not "Tool"', () => {
    // Captured from agy 1.5.15 in the Antigravity acceptance diagnosis.
    const tool = (name: string) => ({ toolCallId: 't', name, rawInput: { text: 'x' } });
    expect(presentAntigravityTool(tool('mcp_receipt_fresh_receipt'), ['receipt']).toolName).toBe('mcp__receipt__fresh_receipt');
    expect(presentAntigravityTool(tool('mcp_ticket_issue_ticket'), ['ticket']).toolName).toBe('mcp__ticket__issue_ticket');
    // Without the session's server ids the split would be a guess, so it stays generic.
    expect(presentAntigravityTool(tool('mcp_receipt_fresh_receipt')).toolName).toBe('Tool');
    // The product's own double-underscore form is untouched.
    expect(presentAntigravityTool(tool('mcp__receipt__fresh_receipt'), ['receipt']).toolName).toBe('mcp__receipt__fresh_receipt');
  });

  it('splits MCP names against the longest matching server id, including ids with punctuation or underscores', () => {
    expect(productMcpToolName('mcp_my_server_do_thing', ['my', 'my_server'])).toBe('mcp__my_server__do_thing');
    expect(productMcpToolName('mcp_my_server_do_thing', ['my-server'])).toBe('mcp__my-server__do_thing');
    expect(productMcpToolName('mcp_other_do_thing', ['my_server'])).toBeUndefined();
    // A name that is only the prefix has no tool part.
    expect(productMcpToolName('mcp_receipt_', ['receipt'])).toBeUndefined();
  });

  it('preserves native multi-file differences in the renderer patch contract', () => {
    const { toolName, input } = presentAntigravityTool({
      toolCallId: 'edit', kind: 'edit',
      content: [
        { type: 'diff', path: '/test/first.txt', oldText: 'same\nold\n', newText: 'same\nnew\n' },
        { type: 'diff', path: '/test/second.txt', newText: 'added\n' },
      ],
    });
    expect(toolName).toBe('Edit');
    const model = resolveFilePatchRenderModel({ name: toolName, input });
    expect(model?.summary).toEqual({ files: 2, added: 2, removed: 1 });
    expect(model?.changes.map(({ kind, path }) => ({ kind, path }))).toEqual([
      { kind: 'update', path: '/test/first.txt' },
      { kind: 'add', path: '/test/second.txt' },
    ]);
  });

  it('normalizes Windows drive paths that arrive with a leading slash', () => {
    const { toolName, input } = presentAntigravityTool({
      toolCallId: 'win-edit', kind: 'edit',
      locations: [{ path: '/C:/Users/me/work/dispatch.txt' }],
      content: [
        { type: 'diff', path: '/C:/Users/me/work/dispatch.txt', oldText: 'a\n', newText: 'b\n' },
      ],
    });
    expect(toolName).toBe('Edit');
    expect(input.file_path).toBe('C:/Users/me/work/dispatch.txt');
    expect(input.changes).toEqual([
      expect.objectContaining({ path: 'C:/Users/me/work/dispatch.txt', kind: 'update' }),
    ]);
    // POSIX paths are untouched.
    expect(presentAntigravityTool({
      toolCallId: 'posix-read', name: 'read_file',
      locations: [{ path: '/home/me/notes.md' }],
    })).toMatchObject({ toolName: 'Read', input: { file_path: '/home/me/notes.md' } });
  });

  it('keeps ACP resource links structured and embedded media out of result text', () => {
    const search = antigravityToolResult({
      toolCallId: 'search', status: 'completed',
      content: [{ type: 'content', content: {
        type: 'resource_link', uri: 'https://example.test/reference', name: 'Reference',
      } }],
    }, 'WebSearch');
    expect(JSON.parse(search.result).results).toEqual([
      { title: 'Reference', url: 'https://example.test/reference' },
    ]);
    expect(antigravityToolResult({
      toolCallId: 'image', status: 'completed',
      content: [{ type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' } }],
      rawOutput: { nativeImageBytes: 'aW1hZ2U=' },
    }, 'Tool').result).toBe('');
  });

  it('keeps unknown presentation data out of the tool identity', () => {
    expect(presentAntigravityTool({
      toolCallId: 'unknown', name: 'novel_tool', title: 'Title contains a path', rawInput: ['detail'],
    })).toMatchObject({ toolName: 'Tool', input: { native_name: 'novel_tool', title: 'Title contains a path', arguments: ['detail'] } });
    expect(antigravityToolResult({ toolCallId: 'unknown', status: 'completed' }, 'Tool')).toMatchObject({ result: '' });
  });

  it('derives timer watchdog hints for Antigravity schedule calls', () => {
    expect(antigravityToolWatchdogHint({
      toolCallId: 'sched-1',
      title: 'Run schedule',
      rawInput: { DurationSeconds: 1200, Prompt: 'check CI' },
    })).toEqual({ kind: 'timer', durationMs: 1_200_000 });

    expect(antigravityToolWatchdogHint({
      toolCallId: 'sched-cron',
      name: 'schedule',
      rawInput: { CronExpression: '*/15 * * * *', Prompt: 'poll' },
    })).toEqual({ kind: 'timer', recurring: true });

    expect(antigravityToolWatchdogHint({
      toolCallId: 'sched-empty',
      name: 'schedule',
      rawInput: { DurationSeconds: 0 },
    })).toEqual({ kind: 'timer' });

    expect(antigravityToolWatchdogHint({
      toolCallId: 'bash-1',
      name: 'run_command',
      rawInput: { CommandLine: 'npm test' },
    })).toBeUndefined();
  });
});
