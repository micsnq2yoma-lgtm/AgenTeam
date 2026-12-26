import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildRequestBody,
  buildRoute,
  parseArgs,
  validateCliCommand,
  validateExternalCliInvocation,
  validateInternalCliInvocation,
} from './agenteam';
import { INTERNAL_CLI_FLAGS } from './internalCliFlags';
import { handleHelp } from '../server/admin-api';
import { findExternalCliPublicCapability, isExternalCliPublicRoute } from '../shared/externalCliCapabilities';

afterEach(() => {
  vi.restoreAllMocks();
});

function expectCliExit(fn: () => unknown, expectedCode: number): string {
  const output: string[] = [];
  const capture = (...args: unknown[]) => {
    output.push(args.map(String).join(' '));
  };
  // `--json` errors go through console.log via exitAgentCliError; non-JSON errors go through console.error.
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit);

  expect(fn).toThrow(`process.exit(${expectedCode})`);
  return output.join('\n');
}

describe('ISS-027-05 CLI employee update contract', () => {
  it('registers employee/update in internal allowlist and help, while keeping external CLI default-denied', () => {
    expect(INTERNAL_CLI_FLAGS['employee/update']).toEqual([
      'employeeId',
      'id',
      'tier',
      'runtime',
      'provider',
      'providerId',
      'model',
      'reasoningEffort',
      'effort',
      'permissionMode',
    ]);

    const parsed = parseArgs([
      'employee', 'update', 'emp-001',
      '--runtime', 'antigravity',
      '--model', 'gemini-4-neon',
      '--effort', 'high',
      '--permission-mode', 'full_access',
      '--json',
    ]);
    expect(validateCliCommand(parsed.positional)).toBeUndefined();
    expect(validateInternalCliInvocation(parsed.positional, parsed.flags)).toBeUndefined();
    expect(buildRoute('employee', 'update', ['emp-001'])).toBe('employee/update');
    expect(buildRequestBody('employee', 'update', ['emp-001'], parsed.flags)).toEqual({
      employeeId: 'emp-001',
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'high',
      permissionMode: 'full_access',
    });

    // External CLI must keep employee update denied by default
    const extErr = validateExternalCliInvocation(parsed.positional, parsed.flags);
    expect(extErr).toBeDefined();
    expect(isExternalCliPublicRoute('employee/update')).toBe(false);
    expect(findExternalCliPublicCapability(['employee', 'update', 'emp-001'])).toBeUndefined();

    // Long-form aliases resolve to the same request body
    const aliased = parseArgs([
      'employee', 'update', 'emp-001',
      '--provider-id', 'anthropic',
      '--reasoning-effort', 'high',
      '--json',
    ]);
    expect(buildRequestBody('employee', 'update', ['emp-001'], aliased.flags)).toEqual({
      employeeId: 'emp-001',
      providerId: 'anthropic',
      reasoningEffort: 'high',
    });

    // Help entries exist for both `employee` group and `employee update` leaf
    const groupHelp = handleHelp({ path: ['employee'] });
    expect(groupHelp.success).toBe(true);
    expect((groupHelp.data as { text?: string }).text).toContain('employee update <id>');

    const leafHelp = handleHelp({ path: ['employee', 'update'] });
    expect(leafHelp.success).toBe(true);
    expect((leafHelp.data as { text?: string }).text).toContain('--reasoning-effort');
    expect((leafHelp.data as { text?: string }).text).toContain('--permission-mode');
  });

  it('rejects forbidden flags at internal CLI allowlist with UNKNOWN_FLAG', () => {
    for (const forbidden of [
      ['--title', 'Renamed'],
      ['--name', 'Renamed'],
      ['--persona', 'Override'],
      ['--prompt', 'Run now'],
      ['--unknown-opt', '1'],
    ]) {
      const parsed = parseArgs(['employee', 'update', 'emp-001', ...forbidden, '--effort', 'high', '--json']);
      const err = validateInternalCliInvocation(parsed.positional, parsed.flags);
      expect(err?.code).toBe('UNKNOWN_FLAG');
    }
  });

  it('rejects missing fields, bare boolean flags, duplicate flags, and conflicting aliases with exit code 3', () => {
    // No update fields
    const empty = parseArgs(['employee', 'update', 'emp-001', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], empty.flags), 3))
      .toContain('ARGUMENT_INVALID');

    // Bare boolean flag (`--effort` with no value)
    const bareEffort = parseArgs(['employee', 'update', 'emp-001', '--effort', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], bareEffort.flags), 3))
      .toContain('ARGUMENT_INVALID');

    // Duplicate `--effort`
    const dupEffort = parseArgs(['employee', 'update', 'emp-001', '--effort', 'high', '--effort', 'medium', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], dupEffort.flags), 3))
      .toContain('duplicate');

    // Duplicate `--model` (both valid values — proves rejection is due to duplication, not invalid value)
    const dupModel = parseArgs(['employee', 'update', 'emp-001', '--model', 'gemini-4-neon', '--model', 'gemini-4-pro', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], dupModel.flags), 3))
      .toContain('duplicate');

    // Conflicting `--effort` and `--reasoning-effort`
    const conflictEffort = parseArgs(['employee', 'update', 'emp-001', '--effort', 'high', '--reasoning-effort', 'low', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], conflictEffort.flags), 3))
      .toContain('conflicting --reasoning-effort and --effort');

    // Conflicting `--provider` and `--provider-id`
    const conflictProvider = parseArgs(['employee', 'update', 'emp-001', '--provider', 'anthropic', '--provider-id', 'deepseek', '--json']);
    expect(expectCliExit(() => buildRequestBody('employee', 'update', ['emp-001'], conflictProvider.flags), 3))
      .toContain('conflicting --provider and --provider-id');
  });
});
