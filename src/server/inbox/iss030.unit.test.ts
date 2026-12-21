import { expect, it } from 'vitest';
import { deriveSessionLabel } from './derive-label';
import type { SessionMetadata } from '../types/session';

it('keeps employee labels after a scheduled run, preserving legacy cron labels', () => {
  const label = (kind?: string) => deriveSessionLabel({
    title: 'Employee', cronTaskId: 'task', origin: kind ? { kind } : undefined,
  } as SessionMetadata);
  expect(label('desktop')).toBe('Employee');
  expect(label('session-inbox')).toBe('Employee');
  expect(label('automation')).toBe('Cron: Employee');
  expect(label()).toBe('Cron: Employee');
});
