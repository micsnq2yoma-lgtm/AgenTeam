import { describe, expect, it } from 'vitest';
import {
  ADVISORY_TEAM_TEMPLATE_ID,
  PEER_REVIEW_HETEROGENEOUS_LABEL,
  PEER_REVIEW_HOMOGENEOUS_LABEL,
  enforceAdvisoryTeamEmployeeGuardrails,
  isModeratorSeat,
  resolveAdvisoryTeamReadOnlyPermissionMode,
} from '../advisoryTeamPolicy';
import {
  buildPeerReviewSeatSpecs,
  extractTargetFromSession,
  resolveEffectiveEmployeeTarget,
} from '../employeeEffectiveTarget';
import {
  PEER_REVIEW_CONTEXT_TAG,
  PEER_REVIEW_REMINDER_MAX_BYTES,
  buildPeerReviewContextReminder,
  prependPeerReviewContextReminder,
} from '../systemReminder';

describe('advisoryTeamPolicy & employeeEffectiveTarget (#48b Matrix 1)', () => {
  it('enforces read-only permission modes and forbidDirectCodeWrites for advisory-team', () => {
    expect(resolveAdvisoryTeamReadOnlyPermissionMode('claude-code')).toBe('plan');
    expect(resolveAdvisoryTeamReadOnlyPermissionMode('antigravity')).toBe('plan');
    expect(resolveAdvisoryTeamReadOnlyPermissionMode('codex')).toBe('read-only-unattended');
    expect(resolveAdvisoryTeamReadOnlyPermissionMode('builtin')).toBe('plan');

    const guarded = enforceAdvisoryTeamEmployeeGuardrails(
      { id: 'emp-1', name: 'GPT 顾问' },
      ADVISORY_TEAM_TEMPLATE_ID,
    );
    expect(guarded.coordinatorGuardrails?.forbidDirectCodeWrites).toBe(true);

    const untouched = enforceAdvisoryTeamEmployeeGuardrails(
      { id: 'emp-2', name: '普通研发' },
      'dev-team',
    );
    expect(untouched.coordinatorGuardrails).toBeUndefined();
  });

  it('prefers live activeSession target over employee.defaultTarget and falls back cleanly', () => {
    const fromSession = resolveEffectiveEmployeeTarget(
      {
        defaultTarget: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
      },
      {
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
      },
    );
    expect(fromSession).toEqual({
      runtime: 'antigravity',
      providerId: 'antigravity-cli',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
    });

    const fallback = resolveEffectiveEmployeeTarget(
      {
        defaultTarget: { runtime: 'codex', providerId: 'codex-sub', model: 'gpt-5.5' },
      },
      undefined,
    );
    expect(fallback).toEqual({
      runtime: 'codex',
      providerId: 'codex-sub',
      model: 'gpt-5.5',
    });

    expect(extractTargetFromSession({ runtime: 'builtin' }, 'builtin')).toBeUndefined();
  });

  it('excludes moderator seats by default and honestly labels homogeneous vs heterogeneous panels', () => {
    expect(isModeratorSeat({ name: '圆桌主持', roleTitle: '负责人' })).toBe(true);
    expect(isModeratorSeat({ name: 'Alice', roleTitle: 'Moderator' })).toBe(true);
    expect(isModeratorSeat({ name: 'Gemini 顾问', roleTitle: '架构评审' })).toBe(false);

    const homogeneous = buildPeerReviewSeatSpecs({
      employees: [
        {
          id: 'lead',
          name: '圆桌主持',
          roleTitle: '负责人',
          status: 'active',
          defaultTarget: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        },
        {
          id: 'seat-a',
          name: '架构视角',
          roleTitle: '评审',
          status: 'active',
          activeSessionId: 'sess-a',
          defaultTarget: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        },
        {
          id: 'seat-b',
          name: '安全视角',
          roleTitle: '评审',
          status: 'active',
          activeSessionId: 'sess-b',
          defaultTarget: { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-reasoner' },
        },
      ],
      activeSessionsById: {
        'sess-a': { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat' },
        'sess-b': { runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-reasoner' },
      },
    });

    expect(homogeneous.excludedModeratorIds).toEqual(['lead']);
    expect(homogeneous.seats.map((s) => s.seatId)).toEqual(['seat-a', 'seat-b']);
    expect(homogeneous.panelDiversity).toBe('homogeneous_multi_angle');
    expect(homogeneous.diversityLabel).toBe(PEER_REVIEW_HOMOGENEOUS_LABEL);

    const heterogeneous = buildPeerReviewSeatSpecs({
      employees: [
        {
          id: 'seat-g',
          name: 'Gemini 顾问',
          status: 'active',
          activeSessionId: 'sess-g',
        },
        {
          id: 'seat-c',
          name: 'GPT 顾问',
          status: 'active',
          activeSessionId: 'sess-c',
        },
      ],
      activeSessionsById: {
        'sess-g': { runtime: 'antigravity', model: 'gemini-4-neon' },
        'sess-c': { runtime: 'codex', providerId: 'codex-sub', model: 'gpt-5.5' },
      },
    });
    expect(heterogeneous.panelDiversity).toBe('heterogeneous_multi_model');
    expect(heterogeneous.diversityLabel).toBe(PEER_REVIEW_HETEROGENEOUS_LABEL);
  });

  it('caps leading PEER_REVIEW_CONTEXT <system-reminder> strictly at <= 2048 UTF-8 bytes without splitting CJK/emoji', () => {
    const hugeSummary = '评审共识与分歧细节🚀'.repeat(400);
    const reminder = buildPeerReviewContextReminder({
      runId: 'run-2048-test',
      revision: 3,
      consensusTier: 'split',
      participatingSeats: ['seat-a', 'seat-b'],
      decisionStatus: 'decided',
      selections: { D1: '1A', D2: '2B' },
      customNote: '先做核心底座再扩展',
      consensusSummary: hugeSummary,
      disagreementsSummary: hugeSummary,
    });

    expect(reminder).toContain(`<${PEER_REVIEW_CONTEXT_TAG}`);
    expect(Buffer.byteLength(reminder, 'utf8')).toBeLessThanOrEqual(PEER_REVIEW_REMINDER_MAX_BYTES);
    // Re-encoding roundtrip proves no broken UTF-16 surrogate pair
    expect(Buffer.from(reminder, 'utf8').toString('utf8')).toBe(reminder);

    const prepended = prependPeerReviewContextReminder('请按拍板继续实现', {
      runId: 'run-2048-test',
      revision: 3,
      consensusTier: 'unanimous',
      participatingSeats: ['seat-a', 'seat-b'],
      decisionStatus: 'decided',
      selections: { D1: '1A' },
    });
    expect(prepended.endsWith('\n\n请按拍板继续实现')).toBe(true);
  });
});
