import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ResetTargetResolutionError,
  resolveResetTarget,
} from './reset-target';

describe('ISS-045 Wave 1 legacy employee reset-target recovery & strict fail-closed rules', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'agenteam-reset-target-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('infers antigravity-cli providerId and reads actual reasoningEffort from session disk transcript', () => {
    const v2Dir = join(homeDir, '.agenteam', 'sessions-v2');
    mkdirSync(v2Dir, { recursive: true });
    writeFileSync(
      join(v2Dir, 'sess-agy-1.jsonl'),
      `${JSON.stringify({
        batch: {
          operations: [
            {
              kind: 'message-update',
              messageId: 'm1',
              details: { reasoningEffort: 'high' },
            },
          ],
        },
      })}\n`,
      'utf8',
    );

    const resolved = resolveResetTarget(
      {},
      {
        id: 'sess-agy-1',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'default',
        permissionMode: 'full_access',
      },
      { employeeId: 'emp-agy-1', homeDir },
    );

    expect(resolved.providerId).toBe('antigravity-cli');
    expect(resolved.model).toBe('gemini-4-neon');
    expect(resolved.reasoningEffort).toBe('high');
    expect(resolved.activeTarget.executor).toBe('agy-acp');
    expect(resolved.activeTarget.providerId).toBe('antigravity-cli');
  });

  it('splits known composite model name when explicit reasoningEffort is missing', () => {
    const resolved = resolveResetTarget(
      {},
      {
        id: 'sess-agy-composite',
        runtime: 'antigravity',
        model: 'gemini-4-neon-high',
        permissionMode: 'full_access',
      },
      { employeeId: 'emp-agy-2', homeDir },
    );

    expect(resolved.providerId).toBe('antigravity-cli');
    expect(resolved.reasoningEffort).toBe('high');
  });

  it('rejects conflicting composite model suffix and explicit reasoningEffort', () => {
    expect(() =>
      resolveResetTarget(
        {},
        {
          id: 'sess-agy-conflict',
          runtime: 'antigravity',
          model: 'gemini-4-neon-high',
          reasoningEffort: 'low',
          permissionMode: 'full_access',
        },
        { employeeId: 'emp-agy-3', homeDir },
      ),
    ).toThrow(ResetTargetResolutionError);
  });

  it('never guesses medium when reasoningEffort is missing or default and no disk record exists', () => {
    let caught: unknown;
    try {
      resolveResetTarget(
        {},
        {
          id: 'sess-agy-no-effort',
          runtime: 'antigravity',
          model: 'gemini-4-neon',
          reasoningEffort: 'default',
          permissionMode: 'full_access',
        },
        { employeeId: 'emp-agy-4', homeDir },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ResetTargetResolutionError);
    const err = caught as ResetTargetResolutionError;
    expect(err.missingFields).toContain('reasoningEffort');
    expect(err.repairCommand).toContain('agenteam employee update emp-agy-4');
  });

  it('refuses builtin runtime when providerId is missing (never falls back to template default)', () => {
    let caught: unknown;
    try {
      resolveResetTarget(
        {},
        {
          id: 'sess-builtin-missing-provider',
          runtime: 'builtin',
          model: 'deepseek-flash',
          reasoningEffort: 'medium',
          permissionMode: 'full_access',
        },
        { employeeId: 'emp-builtin-1', homeDir },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ResetTargetResolutionError);
    const err = caught as ResetTargetResolutionError;
    expect(err.missingFields).toContain('providerId');
    expect(err.repairCommand).toContain('agenteam employee update emp-builtin-1');
  });

  it('infers codex-cli only when runtimeSource is explicitly system-cli, and refuses otherwise', () => {
    const resolved = resolveResetTarget(
      {},
      {
        id: 'sess-codex-cli',
        runtime: 'codex',
        runtimeSource: 'system-cli',
        model: 'gpt-5.4',
        reasoningEffort: 'medium',
        permissionMode: 'full_access',
      },
      { employeeId: 'emp-codex-1', homeDir },
    );
    expect(resolved.providerId).toBe('codex-cli');

    expect(() =>
      resolveResetTarget(
        {},
        {
          id: 'sess-codex-ambiguous',
          runtime: 'codex',
          model: 'gpt-5.4',
          reasoningEffort: 'medium',
          permissionMode: 'full_access',
        },
        { employeeId: 'emp-codex-2', homeDir },
      ),
    ).toThrow(ResetTargetResolutionError);
  });

  it('reads actual reasoningEffort when homeDir is passed directly as the data root (aligned with resolveAgenTeamHomeDir)', () => {
    const v2Dir = join(homeDir, 'sessions-v2');
    mkdirSync(v2Dir, { recursive: true });
    writeFileSync(
      join(v2Dir, 'sess-direct-root.jsonl'),
      `${JSON.stringify({
        batch: {
          operations: [
            {
              kind: 'message-update',
              messageId: 'm-direct',
              details: { reasoningEffort: 'low' },
            },
          ],
        },
      })}\n`,
      'utf8',
    );

    const resolved = resolveResetTarget(
      {},
      {
        id: 'sess-direct-root',
        runtime: 'antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'default',
        permissionMode: 'dangerously-skip-permissions',
      },
      { employeeId: 'emp-direct-root', homeDir },
    );
    expect(resolved.providerId).toBe('antigravity-cli');
    expect(resolved.reasoningEffort).toBe('low');
  });
});
