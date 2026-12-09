import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveAncestorClaudeMdExcludes } from './claude-md-scope';

const HOME = join(process.cwd(), 'fixture-home');
const AGENTEAM = join(HOME, '.agenteam');
const PROJECTS = join(AGENTEAM, 'projects');
const ASSISTANT_CLAUDE_MD = join(AGENTEAM, 'CLAUDE.md').replace(/\\/g, '/');

describe('resolveAncestorClaudeMdExcludes', () => {
  it('excludes only the assistant ancestor CLAUDE.md for managed project workspaces', () => {
    expect(resolveAncestorClaudeMdExcludes(join(PROJECTS, 'acme'), HOME)).toEqual([
      ASSISTANT_CLAUDE_MD,
    ]);
    expect(resolveAncestorClaudeMdExcludes(join(PROJECTS, 'acme', 'nested'), HOME)).toEqual([
      ASSISTANT_CLAUDE_MD,
    ]);
    // The title generator runs from the projects root itself.
    expect(resolveAncestorClaudeMdExcludes(PROJECTS, HOME)).toEqual([ASSISTANT_CLAUDE_MD]);
  });

  it('keeps the assistant workspace, the app root, and external repos untouched', () => {
    expect(resolveAncestorClaudeMdExcludes(join(PROJECTS, 'atmer'), HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes(AGENTEAM, HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes(HOME, HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes(join('C:', 'work', 'repo'), HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes(join(AGENTEAM, 'projects-archive'), HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes(undefined, HOME)).toEqual([]);
    expect(resolveAncestorClaudeMdExcludes('   ', HOME)).toEqual([]);
  });

  it('does not exclude a project-local CLAUDE.md', () => {
    const excluded = resolveAncestorClaudeMdExcludes(join(PROJECTS, 'acme'), HOME);
    expect(excluded).not.toContain(join(PROJECTS, 'acme', 'CLAUDE.md').replace(/\\/g, '/'));
  });
});
