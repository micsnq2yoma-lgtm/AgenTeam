import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { getThinkingBadgeConfig, getToolBadgeConfig } from './toolBadgeConfig';
import { ToolHeader } from './utils';

it('distinguishes tool types by icon while keeping headers and thinking neutral', () => {
  const tools = ['Read', 'Write', 'Edit', 'Grep', 'Bash', 'WebFetch', 'Task', 'TodoWrite',
    'mcp__edge-tts__speak', 'mcp__im-cron__list', 'mcp__playwright__open', 'unknown'];
  render(<>{tools.map(name => <ToolHeader key={name} toolName={name} />)}</>);
  const icons = new Set<string>();
  for (const name of tools) {
    const header = screen.getByText(name).parentElement!;
    const icon = header.querySelector('svg')!;
    icons.add(icon.innerHTML);
    expect(header).toHaveClass('text-[var(--ink-muted)]');
    expect(icon.parentElement).toHaveClass('text-[var(--ink-muted)]');
    expect(getToolBadgeConfig(name).colors).toEqual(getThinkingBadgeConfig().colors);
  }
  expect(icons.size).toBeGreaterThan(1);
});
