// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ContentBlock, SubagentToolCall, ToolUseSimple } from '@/types/chat';
import { getSubagentCallLabel, getToolLabel } from './toolBadgeConfig';
import { sanitizeSubagentCalls } from './subagentActivity';
import TaskTool from './TaskTool';
import ProcessBlockErrorBoundary from '../ProcessBlockErrorBoundary';

afterEach(() => {
  cleanup();
});

describe('subagentCalls truncation & malformed entry resilience', () => {
  it('reproduces the legacy sentinel crash condition safely without throwing undefined.length', () => {
    const legacyTool = {
      id: 'call_9c0ff3126960465ca8deeaeaa65d37e6',
      name: 'CollabAgent',
      streamIndex: 0,
      isLoading: false,
      subagentLifecycle: { status: 'running', startedAt: 1000 },
      subagentCalls: [
        { id: 'c1', name: 'Read', input: { file_path: '/repo/a.ts' }, isLoading: false },
        { id: 'c2', name: 'Edit', input: { file_path: '/repo/b.ts' }, isLoading: false },
        // Legacy broken history projection appended a sentinel string at the end:
        '[history display truncated: omitted 31 array items]' as unknown as SubagentToolCall,
      ],
    } as ToolUseSimple;

    expect(() => getToolLabel(legacyTool)).not.toThrow();
    expect(getToolLabel(legacyTool)).toBe('Edit b.ts');

    const sanitized = sanitizeSubagentCalls(legacyTool);
    expect(sanitized.calls).toHaveLength(2);
    expect(sanitized.omittedCount).toBe(31);
  });

  it('prefers an active running subagent call over completed tail calls', () => {
    const tool: ToolUseSimple = {
      id: 'call-parent',
      name: 'CollabAgent',
      input: {},
      streamIndex: 0,
      isLoading: false,
      subagentLifecycle: { status: 'running', startedAt: 1000 },
      subagentCalls: [
        { id: 'c1', name: 'Grep', input: { pattern: 'foo' }, isLoading: true },
        { id: 'c2', name: 'Edit', input: { file_path: '/repo/end.ts' }, isLoading: false },
      ],
      subagentCallsOmittedCount: 18,
    };

    expect(getToolLabel(tool)).toContain('foo');
  });

  it('safely degrades when subagentCalls contains nulls, missing-name objects, and unknown tool names', () => {
    const badEntriesTool = {
      id: 'call-dirty',
      name: 'CollabAgent',
      streamIndex: 0,
      isLoading: false,
      subagentLifecycle: { status: 'running', startedAt: 1000 },
      subagentCalls: [
        null,
        { id: 'missing-name', input: {} },
        '[history display truncated: omitted 5 array items]',
        { id: 'custom-1', name: 'CustomUnknownTool', input: { description: 'step' }, isLoading: false },
      ] as unknown as SubagentToolCall[],
    } as ToolUseSimple;

    expect(() => getToolLabel(badEntriesTool)).not.toThrow();
    expect(getToolLabel(badEntriesTool)).toBe('CustomUnknownTool step');

    // Direct call to getSubagentCallLabel with missing name / null also never throws.
    expect(() => getSubagentCallLabel(null)).not.toThrow();
    expect(getSubagentCallLabel({ id: 'x', name: '', input: {} }).length).toBeGreaterThan(0);
    expect(getSubagentCallLabel({ id: 'y', input: {} } as unknown as SubagentToolCall).length).toBeGreaterThan(0);
  });

  it('renders expanded TaskTool trace safely with malformed entries and displays the omitted count notice', () => {
    const tool = {
      id: 'call-task',
      name: 'Task',
      streamIndex: 0,
      input: { description: 'Investigate', prompt: 'Check logs' },
      parsedInput: { description: 'Investigate', prompt: 'Check logs' },
      isLoading: false,
      subagentLifecycle: { status: 'running', startedAt: Date.now() - 5000 },
      subagentCallsOmittedCount: 20,
      subagentCalls: [
        { id: 'c1', name: 'Read', input: { file_path: '/repo/a.ts' }, isLoading: false },
        null,
        { id: 'missing-name', input: {} },
        '[history display truncated: omitted 11 array items]',
      ] as unknown as SubagentToolCall[],
    } as ToolUseSimple;

    render(<TaskTool tool={tool} />);

    // Stats bar toggle button should be present and show total count (1 valid + 31 omitted = 32).
    const toggleBtn = screen.getByRole('button');
    expect(toggleBtn.textContent).toContain('32');

    // Expanding trace should not crash and must show the omitted records notice (20 + 11 = 31).
    fireEvent.click(toggleBtn);
    const notice = document.querySelector('[data-subagent-omitted-notice="true"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('31');
    expect(screen.getByText('Read')).not.toBeNull();
  });

  it('isolates a single failing process card via ProcessBlockErrorBoundary without crashing siblings', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldThrow = true;

    function ThrowingCard() {
      if (shouldThrow) {
        throw new Error('simulated card crash');
      }
      return <div data-testid="recovered-card">recovered</div>;
    }

    const block: ContentBlock = {
      id: 'block-1',
      type: 'tool_use',
      tool: {
        id: 'tool-1',
        name: 'CollabAgent',
        input: {},
        streamIndex: 0,
        subagentCallsOmittedCount: 12,
      },
    };

    render(
      <div>
        <ProcessBlockErrorBoundary messageId="msg-1" block={block}>
          <ThrowingCard />
        </ProcessBlockErrorBoundary>
        <div data-testid="sibling-card">sibling ok</div>
      </div>,
    );

    expect(screen.getByTestId('sibling-card').textContent).toBe('sibling ok');
    expect(document.querySelector('[data-process-block-error="true"]')).not.toBeNull();

    // Clicking retry recovers the card once the error clears.
    shouldThrow = false;
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('recovered-card').textContent).toBe('recovered');

    consoleSpy.mockRestore();
  });
});
