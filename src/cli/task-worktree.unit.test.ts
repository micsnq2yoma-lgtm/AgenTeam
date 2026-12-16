import { describe, expect, it } from 'vitest';
import { buildRequestBody, buildRoute, parseArgs, validateCliCommand, validateInternalCliInvocation } from './agenteam';
import { handleHelp } from '../server/admin-api';

describe('optional Task worktrees', () => {
  it('keeps ordinary creation unchanged and forwards the explicit isolation spec', () => {
    const flags = { name: 'code', taskMdContent: 'do it' };
    expect(buildRequestBody('task', 'create-direct', [], flags)).not.toHaveProperty('worktreeIsolation');
    const parsed = parseArgs(['--worktree-repo', '/repo', '--base-ref', 'origin/main', '--branch-prefix', 'feature']);
    expect(validateInternalCliInvocation(['task','create-direct'], {...flags, ...parsed.flags})).toBeUndefined();
    expect(buildRequestBody('task', 'create-direct', [], { ...flags, ...parsed.flags })).toMatchObject({
      worktreeIsolation: { repoRoot: '/repo', baseRef: 'origin/main', branchPrefix: 'feature' },
    });
  });

  it.each(['list','reconcile','release','prune-stale'])('routes %s and provides help', op => {
    expect(validateCliCommand(['task','worktree',op], false)).toBeUndefined();
    const destructive = op === 'release' || op === 'prune-stale';
    const parsed = parseArgs(['task', 'worktree', op, '--repo', '/repo', ...(destructive ? ['--lease-id', 'abc'] : [])]);
    expect(validateInternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
    expect(buildRoute('task','worktree',[op])).toBe('task/worktree');
    expect(buildRequestBody('task','worktree',[op],parsed.flags)).toEqual({op,repoRoot:'/repo', ...(destructive ? {leaseId:'abc'} : {})});
    expect(JSON.stringify(handleHelp({path:['task','worktree',op]}))).toContain('agenteam task worktree');
  });
});
