import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const indexCssPath = resolve(__dirname, '../index.css');
const themeDir = resolve(__dirname, '../theme/themes');
const THEME_FILES = ['agenteam-light.css', 'agenteam-warm.css', 'court.css'] as const;

/** Extract each top-level `@media (prefers-reduced-motion: reduce) { ... }` block with brace balancing. */
function extractReducedMotionBlocks(css: string): string[] {
  const blocks: string[] = [];
  const headerRe = /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{/g;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(css)) !== null) {
    let depth = 1;
    let cursor = match.index + match[0].length;
    while (cursor < css.length && depth > 0) {
      const ch = css[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      cursor += 1;
    }
    blocks.push(css.slice(match.index, cursor));
  }
  return blocks;
}

/** Find all cubic-bezier curves with overshoot (y1 > 1 or y2 > 1) along with their CSS line. */
function findOvershootCurves(css: string): Array<{ lineNumber: number; line: string }> {
  const hits: Array<{ lineNumber: number; line: string }> = [];
  const bezierRe = /cubic-bezier\(\s*[-+]?[\d.]+\s*,\s*([-+]?[\d.]+)\s*,\s*[-+]?[\d.]+\s*,\s*([-+]?[\d.]+)\s*\)/g;
  const lines = css.split(/\r?\n/);
  lines.forEach((line, index) => {
    let m: RegExpExecArray | null;
    bezierRe.lastIndex = 0;
    while ((m = bezierRe.exec(line)) !== null) {
      const y1 = Number.parseFloat(m[1]);
      const y2 = Number.parseFloat(m[2]);
      if (y1 > 1 || y2 > 1) {
        hits.push({ lineNumber: index + 1, line: line.trim() });
      }
    }
  });
  return hits;
}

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

  it('enforces zero overshoot on --ease-switch across index.css and all three production theme stylesheets', () => {
    const stylesheets = [
      { name: 'index.css', content: css },
      ...THEME_FILES.map((file) => ({
        name: file,
        content: readFileSync(resolve(themeDir, file), 'utf8'),
      })),
    ];

    for (const sheet of stylesheets) {
      const easeSwitchMatches = [...sheet.content.matchAll(/--ease-switch\s*:\s*([^;]+);/g)];
      for (const m of easeSwitchMatches) {
        expect(m[1].trim(), `${sheet.name} --ease-switch must be non-overshooting`).toBe(
          'cubic-bezier(0.2, 0, 0, 1)',
        );
      }
    }
  });

  it('allows no unregistered overshoot cubic-bezier curves in index.css or theme CSS', () => {
    // Explicit allowlist: only the brand welcome-page logo breathing animation is exempted.
    const ALLOWED_OVERSHOOT_PATTERNS = [/agenteam-hop-breathe/];

    const indexHits = findOvershootCurves(css);
    const unregisteredIndexHits = indexHits.filter(
      (hit) => !ALLOWED_OVERSHOOT_PATTERNS.some((pattern) => pattern.test(hit.line)),
    );
    expect(unregisteredIndexHits).toEqual([]);

    for (const file of THEME_FILES) {
      const themeCss = readFileSync(resolve(themeDir, file), 'utf8');
      expect(findOvershootCurves(themeCss), `${file} must have zero overshoot curves`).toEqual([]);
    }
  });

  it('disables motion-control, motion-popover, and motion-panel inside a single prefers-reduced-motion: reduce block', () => {
    const reducedBlocks = extractReducedMotionBlocks(css);
    const motionBlock = reducedBlocks.find(
      (block) =>
        block.includes('.motion-control')
        && block.includes('.motion-popover')
        && block.includes('.motion-panel'),
    );
    expect(motionBlock).toBeDefined();
    expect(motionBlock).toContain('transition: none');
    expect(motionBlock).toContain('animation: none');
  });

  it('defines live focus-reading wide canvas rules without dead child selectors', () => {
    expect(css).toContain("html[data-focus-reading='true']");
    expect(css).not.toContain('[data-app-shell] > .global-sidebar-resize-handle');
  });
});
