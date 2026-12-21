import { expect, it } from 'vitest';
import { buildRequestBody, buildRoute, validateCliCommand, validateInternalCliInvocation } from './agenteam';
import { isKnowledgeCommand } from '../shared/knowledge/cli-contract';

it.each(['search','timeline','read','note','remember','forget','inbox','approve','dismiss'])('routes memory %s and its kb alias', action => {
  for (const argv of [['memory', action], ['kb', 'memory', action]]) {
    expect(validateCliCommand(argv, false)).toBeUndefined();
    expect(validateInternalCliInvocation(argv, { scope: 'user' })?.code).toBe('UNKNOWN_FLAG');
  }
  expect(isKnowledgeCommand(buildRoute('memory', action, []))).toBe(true);
  expect(buildRoute('kb', 'memory', [action])).toBe('memory/' + action);
});

it('keeps kb search intact and never forwards scope from the CLI', () => {
  expect(buildRoute('kb', 'search', ['x'])).toBe('kb/search');
  expect(buildRequestBody('memory', 'note', ['text'], {})).toEqual({ text: 'text' });
  expect(buildRequestBody('kb', 'memory', ['search', 'text'], { cursor: 'opaque' })).toMatchObject({ query: 'text', cursor: 'opaque' });
});
