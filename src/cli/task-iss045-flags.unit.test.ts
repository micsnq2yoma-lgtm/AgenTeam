import { describe, expect, it } from 'vitest';
import {
  buildRoute,
  parseArgs,
  validateExternalCliInvocation,
  validateInternalCliInvocation,
} from './agenteam';

describe('ISS-045 P1-3 CLI internal & external flag admission for task flags', () => {
  it('admits task create-direct --once-on-activate for both internal and external CLI', () => {
    const parsed = parseArgs([
      'task',
      'create-direct',
      '--name',
      'Watch CI once',
      '--workspacePath',
      'C:\\repo',
      '--taskMdContent',
      'Check CI',
      '--once-on-activate',
      '--json',
    ]);
    expect(buildRoute(parsed.positional[0]!, parsed.positional[1]!, parsed.positional.slice(2))).toBe('task/create-direct');
    expect(validateInternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
    expect(validateExternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
  });

  it('admits task update --once-on-activate for both internal and external CLI', () => {
    const parsed = parseArgs([
      'task',
      'update',
      'task-123',
      '--once-on-activate',
      '--json',
    ]);
    expect(buildRoute(parsed.positional[0]!, parsed.positional[1]!, parsed.positional.slice(2))).toBe('task/update');
    expect(validateInternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
    expect(validateExternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
  });

  it('admits task stop <id> --abort-current-turn for both internal and external CLI', () => {
    const parsed = parseArgs([
      'task',
      'stop',
      'task-123',
      '--abort-current-turn',
      '--json',
    ]);
    expect(buildRoute(parsed.positional[0]!, parsed.positional[1]!, parsed.positional.slice(2))).toBe('task/stop');
    expect(validateInternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
    expect(validateExternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
  });
});
