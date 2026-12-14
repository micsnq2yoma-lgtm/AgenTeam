import { describe, expect, it } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';
import { extractTargetFromSession, resolveEffectiveEmployeeTarget } from './employeeEffectiveTarget';

function makeSession(overrides: Partial<SessionMetadata>): SessionMetadata {
  return {
    id: 'sess-1',
    agentDir: '/team',
    title: 'Agent 1',
    createdAt: '2026-12-14T00:00:00Z',
    lastActiveAt: '2026-12-14T00:00:00Z',
    ...overrides,
  };
}

describe('employeeEffectiveTarget', () => {
  it('prefers active session target across all 4 runtimes when employee.defaultTarget is empty or stale', () => {
    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: undefined },
        makeSession({ runtime: 'antigravity', model: 'gemini-4-neon-medium' }),
      ),
    ).toEqual({
      runtime: 'antigravity',
      providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
      model: 'gemini-4-neon-medium',
      reasoningEffort: 'medium',
    });

    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: { runtime: 'antigravity', model: 'stale-model' } },
        makeSession({
          runtime: 'builtin',
          providerId: 'deepseek',
          model: 'deepseek-flash',
          reasoningEffort: 'high',
        }),
      ),
    ).toEqual({
      runtime: 'builtin',
      providerId: 'deepseek',
      model: 'deepseek-flash',
      reasoningEffort: 'high',
    });

    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: undefined },
        makeSession({
          runtime: 'claude-code',
          model: 'claude-sonnet-4-5',
        }),
      ),
    ).toEqual({
      runtime: 'claude-code',
      providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
      model: 'claude-sonnet-4-5',
    });

    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: undefined },
        makeSession({
          runtime: 'codex',
          model: 'gpt-5.3-codex',
          reasoningEffort: 'low',
        }),
      ),
    ).toEqual({
      runtime: 'codex',
      providerId: SYSTEM_CODEX_PROVIDER_ID,
      model: 'gpt-5.3-codex',
      reasoningEffort: 'low',
    });
  });

  it('resolves activeTarget and managed-codex identity accurately', () => {
    expect(
      extractTargetFromSession(
        makeSession({
          runtime: 'builtin',
          activeTarget: {
            executor: 'managed-codex',
            providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
            modelId: 'gpt-5.4',
            reasoningEffort: 'high',
          },
        }),
      ),
    ).toEqual({
      runtime: 'codex',
      providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    });
  });

  it('falls back to employee.defaultTarget or team default when active session has no explicit model override', () => {
    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: { providerId: 'anthropic', model: 'claude-sonnet-4-5' } },
        makeSession({ runtime: 'builtin' }),
      ),
    ).toEqual({
      providerId: 'anthropic',
      model: 'claude-sonnet-4-5',
    });

    // When a session was reset to inherit team default on an antigravity team,
    // runtime alone matching teamDefaultRuntime must not masquerade as an override.
    expect(
      resolveEffectiveEmployeeTarget(
        { defaultTarget: undefined },
        makeSession({ runtime: 'antigravity', runtimeSource: 'system-cli' }),
        'antigravity',
      ),
    ).toBeUndefined();
  });
});
