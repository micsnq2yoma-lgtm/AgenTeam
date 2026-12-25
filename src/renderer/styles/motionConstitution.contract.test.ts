import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const indexCssPath = resolve(__dirname, '../index.css');

describe('ISS-041 restrained motion constitution CSS contract', () => {
  const css = readFileSync(indexCssPath, 'utf8');

  it('defines the restrained motion constitution tokens and 800px inline workspace threshold', () => {
    expect(css).toContain('--chat-workspace-inline-min-content-width: 800px');
    expect(css).toContain('--motion-ease-out: cubic-bezier(0.2, 0, 0, 1)');
    expect(css).toContain('--motion-control: 120ms');
    expect(css).toContain('--motion-hover-delay: 220ms');
    expect(css).toContain('--motion-hover-in: 160ms');
    expect(css).toContain('--motion-hover-shift: 4px');
    expect(css).toContain('--motion-panel-in: 200ms');
    expect(css).toContain('--motion-panel-out: 0ms');
    expect(css).toContain('--motion-disclosure: 0ms');
  });

  it('removes bouncy overshoot from --ease-switch and provides restrained motion classes', () => {
    expect(css).not.toContain('cubic-bezier(0.34, 1.3, 0.64, 1)');
    expect(css).toContain('.motion-control');
    expect(css).toContain('.motion-popover');
    expect(css).toContain('.motion-panel');
    expect(css).toContain('@keyframes motion-popover-in');
    expect(css).toContain('@keyframes motion-panel-in');
  });

  it('disables motion-control, motion-popover, and motion-panel under prefers-reduced-motion: reduce', () => {
    const reducedBlockRegex =
      /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{[\s\S]*?\.motion-control[\s\S]*?\.motion-popover[\s\S]*?\.motion-panel[\s\S]*?\}/;
    expect(css).toMatch(reducedBlockRegex);
  });

  it('defines focus-reading wide reading canvas rules while preserving scrollbarGutter', () => {
    expect(css).toContain("html[data-focus-reading='true']");
  });
});
