import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildRequestBody,
  buildRoute,
  cliRequestTimeoutMs,
  parseArgs,
  validateCliCommand,
  validateInternalCliInvocation,
} from '../../cli/agenteam';
import { handleTeamCreate } from '../employees/admin-handlers';
import { listEmployees, resolveEmployeesFilePath } from '../employees/employee-store';
import { classifySidecarRequest } from '../sidecar-composition';
import type { AdminAppConfig, ProjectSlim } from '../utils/admin-config';
import { handleHubTeamBundle } from './team-bundle-admin-handler';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ISS-020 team-copy CLI bridge & guards', () => {
  it('handleTeamCreate persists imported-team-bundle without builtin templateId, applies full-open permissionMode, and enables proactive heartbeat and memory evolution by default', async () => {
    const homeDir = makeTempDir('agenteam-team-create-home-');
    const customWorkspace = join(homeDir, 'projects', 'custom-team-dir');

    let projects: ProjectSlim[] = [
      {
        id: 'proj-1',
        name: 'custom-team-dir',
        path: customWorkspace,
        agentId: 'agent-1',
        templateId: 'project-execution',
      },
    ];
    let config = {
      agents: [
        {
          id: 'agent-1',
          name: 'custom-team-dir',
          workspacePath: customWorkspace,
          enabled: true,
        },
      ],
    } as unknown as AdminAppConfig;

    const result = await handleTeamCreate(
      {
        name: '克隆开发团队',
        workspacePath: customWorkspace,
        icon: 'users',
        permissionMode: 'dangerously-skip-permissions',
        templateSource: 'imported-team-bundle',
      },
      {
        homeDir,
        registerWorkspace: vi.fn(async (wsPath: string) => ({
          agentId: 'agent-1',
          projectId: 'proj-1',
          workspacePath: wsPath,
          created: true,
        })) as never,
        modifyProjects: vi.fn(async (fn) => {
          projects = await fn(projects);
          return projects;
        }),
        modifyConfig: vi.fn(async (fn) => {
          config = await fn(config);
          return config;
        }),
      },
    );

    expect(result.success).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.teamId).toBe('agent-1');
    expect(result.agentId).toBe('agent-1');
    expect(result.workspacePath).toBe(customWorkspace);
    expect(existsSync(customWorkspace)).toBe(true);

    expect(projects[0]?.templateSource).toBe('imported-team-bundle');
    expect(projects[0]?.templateId).toBeUndefined();
    expect(projects[0]?.permissionMode).toBe('dangerously-skip-permissions');
    expect(projects[0]?.icon).toBe('users');

    const updatedAgent = (config.agents as Array<Record<string, unknown>>)[0]!;
    expect(updatedAgent.name).toBe('克隆开发团队');
    expect(updatedAgent.enabled).toBe(true);
    expect(updatedAgent.permissionMode).toBe('dangerously-skip-permissions');
    expect(updatedAgent.heartbeat).toMatchObject({ enabled: true });
    expect(updatedAgent.memoryAutoUpdate).toMatchObject({ enabled: true });
    expect(updatedAgent.memoryEvolution).toMatchObject({ enabled: true });
    expect(result.data).toMatchObject({
      heartbeatEnabled: true,
      memoryAutoUpdateEnabled: true,
      memoryEvolutionEnabled: true,
    });
  });

  it('listEmployees operates strictly read-only without rewriting employees.json or changing mtime', () => {
    const homeDir = makeTempDir('agenteam-emp-ro-');
    const empPath = resolveEmployeesFilePath({ homeDir });
    const rawWithDupNames = JSON.stringify(
      {
        version: 1,
        schemaVersion: 1,
        employees: [
          {
            id: 'emp-1',
            teamAgentId: 'team-dev',
            name: '顾问',
            activeSessionId: 's-1',
            archivedSessionIds: [],
            createdAt: '2026-12-10T00:00:00Z',
            updatedAt: '2026-12-10T00:00:00Z',
          },
          {
            id: 'emp-2',
            teamAgentId: 'team-dev',
            name: '顾问',
            activeSessionId: 's-2',
            archivedSessionIds: [],
            createdAt: '2026-12-11T00:00:00Z',
            updatedAt: '2026-12-11T00:00:00Z',
          },
        ],
      },
      null,
      2,
    );
    writeFileSync(empPath, rawWithDupNames, 'utf8');
    const beforeMtime = statSync(empPath).mtimeMs;

    const listed = listEmployees({ teamAgentId: 'team-dev' }, { homeDir });
    expect(listed.length).toBe(2);

    expect(readFileSync(empPath, 'utf8')).toBe(rawWithDupNames);
    expect(statSync(empPath).mtimeMs).toBe(beforeMtime);
  });

  it('handleHubTeamBundle proxies to Rust /api/hub/team-bundle with 70s timeout and preserves egress / Hub error codes', async () => {
    const fetchOk = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: true,
          ok: true,
          httpStatus: 201,
          data: { bundleId: 'b-1', version: 1, revision: 1 },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const okRes = await handleHubTeamBundle(
      {
        action: 'push',
        org: 'agenteam-dev',
        file: '/tmp/bundle.zip',
        idempotencyKey: 'idem-1',
      },
      { managementPort: '43123', fetchFn: fetchOk as never },
    );
    expect(okRes.success).toBe(true);
    expect(okRes.httpStatus).toBe(201);
    expect(fetchOk).toHaveBeenCalledWith(
      'http://127.0.0.1:43123/api/hub/team-bundle',
      expect.objectContaining({ method: 'POST' }),
      { timeoutMs: 70_000 },
    );

    const fetchEgressBlocked = vi.fn(async () =>
      new Response(
        JSON.stringify({
          success: false,
          ok: false,
          code: 'EGRESS_RESTRICTED',
          error: 'egress locked',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const blocked = await handleHubTeamBundle(
      { action: 'list', org: 'agenteam-dev' },
      { managementPort: '43123', fetchFn: fetchEgressBlocked as never },
    );
    expect(blocked.success).toBe(false);
    expect(blocked.httpStatus).toBe(403);
    expect(blocked.code).toBe('EGRESS_RESTRICTED');
  });

  it('validates and parses agenteam team create and agenteam hub team-bundle CLI commands', () => {
    // team create
    const teamCreate = parseArgs([
      'team',
      'create',
      '--name',
      'Dev Clone',
      '--workspace-path',
      '/tmp/dev-clone',
      '--icon',
      'users',
      '--permission-mode',
      'dangerously-skip-permissions',
      '--template-source',
      'imported-team-bundle',
      '--json',
    ]);
    expect(validateCliCommand(teamCreate.positional)).toBeUndefined();
    expect(validateInternalCliInvocation(teamCreate.positional, teamCreate.flags)).toBeUndefined();
    expect(buildRoute('team', 'create', [])).toBe('team/create');
    expect(buildRequestBody('team', 'create', [], teamCreate.flags)).toEqual({
      name: 'Dev Clone',
      workspacePath: '/tmp/dev-clone',
      icon: 'users',
      permissionMode: 'dangerously-skip-permissions',
      templateSource: 'imported-team-bundle',
    });

    // hub team-bundle update
    const tbUpdate = parseArgs([
      'hub',
      'team-bundle',
      'update',
      '--org',
      'agenteam-dev',
      '--bundle',
      'b-42',
      '--if-match',
      '3',
      '--file',
      '/tmp/v2.zip',
      '--idempotency-key',
      'idem-42',
      '--json',
    ]);
    expect(validateCliCommand(tbUpdate.positional)).toBeUndefined();
    expect(validateInternalCliInvocation(tbUpdate.positional, tbUpdate.flags)).toBeUndefined();
    expect(buildRoute('hub', 'team-bundle', ['update'])).toBe('hub/team-bundle');
    expect(cliRequestTimeoutMs('hub/team-bundle')).toBe(75_000);
    expect(buildRequestBody('hub', 'team-bundle', ['update'], tbUpdate.flags)).toEqual({
      action: 'update',
      org: 'agenteam-dev',
      bundle: 'b-42',
      ifMatch: '3',
      file: '/tmp/v2.zip',
      idempotencyKey: 'idem-42',
    });

    // hub team-bundle download
    const tbDownload = parseArgs([
      'hub',
      'team-bundle',
      'download',
      '--org',
      'agenteam-dev',
      '--bundle',
      'b-42',
      '--version',
      '2',
      '--out',
      '/tmp/out.zip',
      '--json',
    ]);
    expect(validateCliCommand(tbDownload.positional)).toBeUndefined();
    expect(validateInternalCliInvocation(tbDownload.positional, tbDownload.flags)).toBeUndefined();
    expect(buildRequestBody('hub', 'team-bundle', ['download'], tbDownload.flags)).toEqual({
      action: 'download',
      org: 'agenteam-dev',
      bundle: 'b-42',
      version: 2,
      out: '/tmp/out.zip',
    });

    // Sidecar route classification
    expect(
      classifySidecarRequest(
        new Request('http://127.0.0.1:31415/api/admin/team/create', { method: 'POST' }),
      ),
    ).toBe('common');
    expect(
      classifySidecarRequest(
        new Request('http://127.0.0.1:31415/api/admin/hub/team-bundle', { method: 'POST' }),
      ),
    ).toBe('common');
  });
});
