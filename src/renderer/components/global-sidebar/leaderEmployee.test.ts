import { describe, expect, it } from 'vitest';

import { isLeaderEmployee } from './leaderEmployee';

describe('isLeaderEmployee', () => {
  it('returns false for missing employee records (plain or pinned sessions)', () => {
    expect(isLeaderEmployee(undefined)).toBe(false);
    expect(isLeaderEmployee(null)).toBe(false);
  });

  it('matches built-in Chinese and English template leader role titles', () => {
    expect(isLeaderEmployee({ name: '项目负责人', roleTitle: '负责人' })).toBe(true);
    expect(isLeaderEmployee({ name: '顾问团队负责人', roleTitle: '负责人' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Project Lead', roleTitle: 'Lead' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Advisory Lead', roleTitle: 'Lead' })).toBe(true);
  });

  it('matches renamed leaders when roleTitle still identifies a lead role', () => {
    expect(isLeaderEmployee({ name: 'Alice', roleTitle: '负责人' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Bob', roleTitle: '项目负责人' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Carol', roleTitle: 'Team Lead' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Dave', roleTitle: 'Coordinator' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Eve', roleTitle: '总控' })).toBe(true);
  });

  it('falls back to leader name only when roleTitle is absent', () => {
    expect(isLeaderEmployee({ name: '项目负责人' })).toBe(true);
    expect(isLeaderEmployee({ name: '顾问团队负责人', roleTitle: '   ' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Project Lead' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Advisory Lead' })).toBe(true);
    expect(isLeaderEmployee({ name: 'Team Leader' })).toBe(true);
  });

  it('does not match non-leader employees even if renamed or pinned', () => {
    expect(isLeaderEmployee({ name: '智能体一号', roleTitle: '执行智能体' })).toBe(false);
    expect(isLeaderEmployee({ name: 'Agent #1', roleTitle: 'Executor' })).toBe(false);
    expect(isLeaderEmployee({ name: '资深顾问', roleTitle: '顾问专家' })).toBe(false);
    expect(isLeaderEmployee({ name: 'Senior Advisor', roleTitle: 'Advisor' })).toBe(false);
    expect(isLeaderEmployee({ name: '项目负责人', roleTitle: '执行智能体' })).toBe(false);
    expect(isLeaderEmployee({ name: '智能体一号' })).toBe(false);
  });
});
