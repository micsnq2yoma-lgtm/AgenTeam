import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { resolveAgenteamDataDir } from '../utils/data-root';
import type { PatchSessionRouteDeps } from '../routes/session-patch';

// Resolve and verify the actual product root before loading stores or registering cases.
const scratch = mkdtempSync(join(tmpdir(), 'round-retain-'));
const homeDir = join(scratch, 'data');
mkdirSync(homeDir);
for (const key of ['AGENTEAM_DATA_DIR', 'AGENTEAM_CONFIG_DIR', 'AGENTEAM_HOME']) vi.stubEnv(key, homeDir);
if (resolveAgenteamDataDir() !== homeDir) throw new Error('Refusing to use an unisolated session store');
const { handlePatchSessionRoute } = await import('../routes/session-patch');
const store = await import('../SessionStore');
const roster = await import('../employees/employee-store');
const { handleEmployeeReset, handleEmployeeRename, resolveEmployeeActiveTarget } = await import('../employees/admin-handlers');
const workspace = join(scratch, 'workspace');
mkdirSync(workspace);
const time = '2026-01-02T00:00:00.000Z';
const sid = 'fixture-next';
const owner = { id: 'emp-a', name: '原工位', teamAgentId: 'team', activeSessionId: sid,
  archivedSessionIds: ['previous'], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: time };
const extra = { ...owner, id: sid, name: 'New Chat', archivedSessionIds: [], createdAt: time };
const project = { id: 'project', name: '合成团队', agentId: 'team', path: workspace };
const row = { id: sid, agentDir: workspace, title: owner.name, titleSource: 'user', employeeId: owner.id,
  createdAt: time, lastActiveAt: time, runtime: 'builtin', providerId: 'deepseek', model: 'deepseek-chat',
  reasoningEffort: 'medium', permissionMode: 'smartAuto', unifiedSession: true };
const write = (file: string, value: unknown) => writeFileSync(join(homeDir, file), JSON.stringify(value));
const raw = (file: string) => readFileSync(join(homeDir, file), 'utf8');
function seed(employees = [owner]) {
  write('employees.json', { version: 1, employees, deletedEmployeeIds: ['past'], deletedSessionIds: ['retired'] });
}
beforeEach(() => {
  seed();
  write('projects.json', [project]);
  write('sessions.json', [{ ...row, id: 'previous', title: '历史' }, row]);
});
afterAll(async () => {
  await store.drainSessionTranscripts();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

// Synthetic request fields. The fields of the reported production PATCHes are unknown.
function patch(payload: Record<string, unknown>, overrides: Partial<PatchSessionRouteDeps> = {}, target = sid) {
  return handlePatchSessionRoute(target, new Request('http://localhost/sessions/' + target, {
    method: 'PATCH', body: JSON.stringify(payload),
  }), {
    sidecarMode: 'production', sidecarRole: 'global', getRuntimeSessionIdForRequest: () => null,
    jsonResponse: (body, status) => Response.json(body, { status }),
    validateKnowledgeBindings: async ids => ({ ok: true, ids: ids ?? [] }),
    shouldBumpSessionRecency: () => false,
    getSessionMetadata: store.getSessionMetadata, getPersistedSessionMetadata: store.getPersistedSessionMetadata,
    updateSessionMetadata: store.updateSessionMetadata, buildLegacyBaseSnapshot: () => undefined,
    toClientSessionMetadata: meta => meta, ...overrides,
  });
}

it.each([true, false])('refuses ambiguous user rename without changing either file (reverse=%s)', async reverse => {
  const customized = { ...extra, roleTitle: '保留的定制' };
  seed(reverse ? [customized, owner] : [owner, customized]);
  const before = [raw('sessions.json'), raw('employees.json')];
  const result = await patch({ title: '手动改名', titleSource: 'user' });
  expect.soft(result.status).toBe(409);
  expect([raw('sessions.json'), raw('employees.json')]).toEqual(before);
});

it('reports a failed name sync and allows a retry after re-reading both stores', async () => {
  const request = { title: '校对', titleSource: 'user' };
  const failed = await patch(request, { syncEmployeeNameForSession() { throw new Error('write failed'); } });
  expect.soft(failed.ok).toBe(false);
  expect(failed.status).toBe(500);
  expect(store.getPersistedSessionMetadata(sid)?.title).toBe('校对');
  expect(roster.listEmployees(undefined, { homeDir })[0]?.name).toBe(owner.name);
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees[0].name).toBe(owner.name);
  expect((await patch(request)).ok).toBe(true);
  expect(store.getPersistedSessionMetadata(sid)?.title).toBe('校对');
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees[0]).toMatchObject({ id: owner.id, name: '校对' });
  expect(store.getPersistedSessionMetadata('previous')?.title).toBe('历史');
});

it('does not treat config, auto title or an archived turn as a manual rename', async () => {
  const before = raw('employees.json');
  expect((await patch({ favorite: true })).ok).toBe(true);
  expect((await patch({ title: '自动生成', titleSource: 'auto' })).ok).toBe(true);
  expect(roster.syncEmployeeNameForSession('previous', '不可串写', { homeDir })).toBeNull();
  expect(raw('employees.json')).toBe(before);
  expect((await patch({ title: '新名字', titleSource: 'user' })).ok).toBe(true);
  roster.syncEmployeeNameForSession(sid, '迟到标题', { mode: 'auto', onlyIfDefaultOrMatches: '自动生成', homeDir });
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees[0].name).toBe('新名字');
});

it('does not archive the live turn when a reset is retried', () => {
  roster.resetEmployeeActiveSession(owner.id, sid, { homeDir });
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees).toEqual([owner]);
});

it('rejects rebinding to a session held by a different desk', () => {
  seed([owner, { ...extra, id: 'emp-b', activeSessionId: 'other', name: '另一个工位' }]);
  const before = raw('employees.json');
  try {
    expect(roster.resetEmployeeActiveSession(owner.id, 'other', { homeDir })).toBeNull();
  } finally {
    expect(raw('employees.json')).toBe(before);
  }
});

it.each([false, true])('CLI rename refuses to rename a shared target (reverse=%s)', async reverse => {
  seed(reverse ? [extra, owner] : [owner, extra]);
  write('sessions.json', [{ ...row, employeeId: undefined }]);
  const before = [raw('sessions.json'), raw('employees.json')];
  const result = await handleEmployeeRename({ employeeId: owner.id, name: '不可串写' }, { homeDir });
  expect(result.success).toBe(false);
  expect([raw('sessions.json'), raw('employees.json')]).toEqual(before);
});

it.each([true, false])('only active claimants block employee dispatch (reverse=%s)', reverse => {
  const archived = { ...extra, id: 'former', activeSessionId: 'other', archivedSessionIds: [sid] };
  seed([owner, archived]);
  expect(resolveEmployeeActiveTarget(owner.id, { homeDir })).toMatchObject({ ok: true, activeSessionId: sid });
  seed(reverse ? [archived, owner, extra] : [extra, owner, archived]);
  const before = raw('employees.json');
  for (const id of [owner.id, extra.id]) {
    expect(resolveEmployeeActiveTarget(id, { homeDir })).toMatchObject({
      ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS',
    });
  }
  expect(raw('employees.json')).toBe(before);
});

it('CLI rename reaches the active session and leaves history intact', async () => {
  const result = await handleEmployeeRename({ employeeId: owner.id, name: '校对' }, { homeDir });
  expect(result.success).toBe(true);
  expect(store.getPersistedSessionMetadata(sid)?.title).toBe('校对');
  expect(store.getPersistedSessionMetadata('previous')?.title).toBe('历史');
  expect(roster.findEmployeeByActiveSessionId(sid, { homeDir })?.name).toBe('校对');
});

const deps = {
  homeDir, callerSessionId: 'synthetic', sourceKind: 'internal-session' as const,
  acquireResetLease: async (employeeId: string, options: { homeDir?: string }) => {
    const current = roster.readEmployeesStoreStrict(options).employees.find(item => item.id === employeeId);
    const previousSessionId = current?.activeSessionId ?? sid;
    return {
      ok: true as const,
      previousSessionId,
      activeSessionId: previousSessionId,
      lease: { employeeId, previousSessionId, release: async () => {} },
    };
  },
  resolveRegistry: async () => {
    const identity = { agentId: 'team', workspacePath: workspace, project, projectId: project.id,
      agent: { id: 'team', name: '合成团队', runtime: 'builtin' }, association: 'project-linked' };
    return { identities: [identity], agentProjections: [identity], projects: [project],
      diagnostics: [], config: { providers: [{ id: 'deepseek', models: ['deepseek-chat'] }] } } as unknown as Awaited<ReturnType<
      typeof import('../utils/agent-workspace-identity').resolvePersistedAgentWorkspaceRegistry>>;
  },
};

it('CLI reset binds before publishing and rolls back a failed publication', async () => {
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      expect(meta.employeeId).toBe(owner.id);
      expect(meta.title).toBe(owner.name);
      expect(roster.findEmployeeByActiveSessionId(meta.id, { homeDir })?.id).toBe(owner.id);
      throw new Error('publication failed');
    },
  });
  expect(res).toMatchObject({ success: false, code: 'RESET_FAILED', error: expect.stringContaining('publication failed') });
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees).toEqual([owner]);
});

it.each(['late', 'ack', 'successor'])('V2 admitted birth survives flush failure (%s)', async mode => {
  let id = '';
  const result = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      id = meta.id;
      await store.saveSessionMetadata(meta);
      const writer = store.getActiveSessionTranscript(id)!.writer;
      if (mode !== 'late') expect(await writer.flushForMutation()).toBe(true);
      vi.spyOn(writer, 'flushForMutation').mockImplementationOnce(async () => {
        if (mode === 'successor') roster.resetEmployeeActiveSession(owner.id, 'later', { homeDir });
        return false;
      });
    },
  });
  if (mode === 'successor') expect(result).toMatchObject({ success: false, code: 'RESET_FAILED' });
  else expect(result.success).toBe(true);
  expect(store.getPersistedSessionMetadata(id)?.employeeId).toBe(owner.id);
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees).toEqual([expect.objectContaining({
    ...owner, activeSessionId: mode === 'successor' ? 'later' : id,
    archivedSessionIds: mode === 'successor' ? ['previous', sid, id] : ['previous', sid],
    updatedAt: expect.any(String),
    ...(mode !== 'successor' ? {
      defaultTarget: expect.objectContaining({ executor: 'claude-sdk' }),
      permissionMode: expect.any(String),
    } : {}),
  })]);
});

it('unconfirmed flush retains the binding while the original writer can finish', async () => {
  let id = '';
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      id = meta.id;
      await store.saveSessionMetadata(meta);
      const writer = store.getActiveSessionTranscript(id)!.writer;
      vi.spyOn(writer, 'flushForMutation').mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    },
  });
  expect(res).toMatchObject({
    success: false, code: 'RESET_FAILED', error: expect.stringContaining('publication unconfirmed'),
  });
  const before = raw('employees.json');
  expect(roster.findEmployeeByActiveSessionId(id, { homeDir })?.id).toBe(owner.id);
  expect(await store.getActiveSessionTranscript(id)!.writer.flushForMutation()).toBe(true);
  expect(store.getPersistedSessionMetadata(id)?.employeeId).toBe(owner.id);
  expect(raw('employees.json')).toBe(before);
});

it.each(['closed', 'throw-after-admit'])('failed V2 publication has a complete disk binding (%s)', async mode => {
  const before = raw('sessions.json');
  let id = '';
  let admitted = false;
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      id = meta.id;
      await store.saveSessionMetadata(meta);
      const writer = store.getActiveSessionTranscript(id)!.writer;
      admitted = true;
      await writer.close();
      if (mode === 'throw-after-admit') throw new Error('publisher threw after admission');
    },
  });
  expect(res).toMatchObject({
    success: false,
    code: 'RESET_FAILED',
    error: expect.stringContaining(mode === 'closed' ? 'publication unconfirmed' : 'publisher threw after admission'),
  });
  expect(admitted).toBe(true);
  expect(await store.getActiveSessionTranscript(id)!.writer.flushForMutation()).toBe(false);
  // Re-open the files without the live transcript overlay or another save.
  const sessions = JSON.parse(raw('sessions.json')) as Array<{ id: string; employeeId?: string }>;
  const rows = roster.readEmployeesStoreStrict({ homeDir }).employees;
  expect(rows).toHaveLength(1);
  expect(sessions.filter(item => item.id !== id)).toEqual(JSON.parse(before));
  const published = sessions.filter(item => item.id === id);
  if (!published.length) {
    expect(rows).toEqual([owner]);
  } else {
    expect(published).toEqual([expect.objectContaining({ employeeId: owner.id })]);
    expect(rows[0]).toMatchObject({ ...owner, activeSessionId: id,
      archivedSessionIds: ['previous', sid], updatedAt: expect.any(String) });
  }
});

it('an admitted publisher throwing with an open writer must not expose a dangling disk binding', async () => {
  let id = '';
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      id = meta.id;
      await store.saveSessionMetadata(meta);
      expect(store.getActiveSessionTranscript(id)).toBeDefined();
      throw new Error('open writer after admission');
    },
  });
  expect(res).toMatchObject({
    success: false, code: 'RESET_FAILED', error: expect.stringContaining('open writer after admission'),
  });
  const disk = JSON.parse(raw('sessions.json')) as Array<{ id: string; employeeId?: string }>;
  const rows = roster.readEmployeesStoreStrict({ homeDir }).employees;
  // Only drain after freezing the failure-time observations, before the next fixture.
  await store.getActiveSessionTranscript(id)!.writer.flushForMutation();
  const published = disk.filter(item => item.id === id);
  if (!published.length) expect(rows).toEqual([owner]);
  else {
    expect(published).toEqual([expect.objectContaining({ employeeId: owner.id })]);
    expect(rows).toEqual([{ ...owner, activeSessionId: id, archivedSessionIds: ['previous', sid],
      updatedAt: expect.any(String) }]);
  }
});

it('a failed publisher cannot undo a later successful rebind', async () => {
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async () => {
      roster.resetEmployeeActiveSession(owner.id, 'newer-turn', { homeDir });
      throw new Error('late failure');
    },
  });
  expect(res).toMatchObject({
    success: false, code: 'RESET_FAILED', error: expect.stringContaining('late failure'),
  });
  expect(roster.findEmployeeByActiveSessionId('newer-turn', { homeDir })?.id).toBe(owner.id);
});

it('re-reads a title-only edit on a user-owned title from both stores', async () => {
  expect((await patch({ title: '手动标题' })).ok).toBe(true);
  expect(store.getPersistedSessionMetadata(sid)?.title).toBe('手动标题');
  expect(roster.readEmployeesStoreStrict({ homeDir }).employees[0].name).toBe('手动标题');
});

it('same-team duplicate name fails before either store changes', async () => {
  seed([owner, { ...extra, id: 'emp-other', name: '已有名称', activeSessionId: 'another' }]);
  const before = [raw('sessions.json'), raw('employees.json')];
  expect((await patch({ title: '已有名称', titleSource: 'user' })).status).toBe(409);
  expect([raw('sessions.json'), raw('employees.json')]).toEqual(before);
});

it.each([true, false])('does not route through the first ambiguous active binding (reverse=%s)', reverse => {
  seed(reverse ? [extra, owner] : [owner, extra]);
  expect(roster.findEmployeeByActiveSessionId(sid, { homeDir })).toBeUndefined();
});

it.each([false, true])('legacy split without a target employeeId stays untouched (reverse=%s)', async reverse => {
  seed(reverse ? [extra, owner] : [owner, extra]);
  const published = { ...row, employeeId: undefined };
  write('sessions.json', [{ ...row, id: 'previous', title: '历史' }, published]);
  expect(JSON.parse(raw('sessions.json'))[1]).not.toHaveProperty('employeeId');
  const before = [raw('sessions.json'), raw('employees.json')];
  expect.soft(roster.findEmployeeByActiveSessionId(sid, { homeDir })).toBeUndefined();
  expect.soft((await patch({ title: '不可串写', titleSource: 'user' })).status).toBe(409);
  expect([raw('sessions.json'), raw('employees.json')]).toEqual(before);
});

it.each([false, true])('explicit recovery and rename survive a cold roster read only with proof; preserve both without it (reverse=%s)', async reverse => {
  const desk = { ...owner, permissionMode: 'plan', roleTitle: '审校', workdirId: 'desk-workdir',
    defaultTarget: { executor: 'claude-sdk', providerId: 'fixture-provider', modelId: 'fixture-model', reasoningEffort: 'medium' } };
  seed(reverse ? [extra, desk] : [desk, extra]);
  const before = [raw('sessions.json'), raw('employees.json')];
  const result = await patch({ title: '新的人工名称', titleSource: 'user' });
  expect(result.status).toBe(409);
  vi.resetModules();
  for (const reader of [roster, await import('../employees/employee-store')]) {
    expect(reader.listEmployees(undefined, { homeDir })).toEqual(reverse ? [extra, desk] : [desk, extra]);
    expect(reader.findEmployeeByActiveSessionId(sid, { homeDir })).toBeUndefined();
    expect([raw('sessions.json'), raw('employees.json')]).toEqual(before);
  }
});

it.each([false, true])('new turn binds before publication and rename survives a cold roster read (reverse=%s)', async reverse => {
  const desk = { ...owner, permissionMode: 'plan', roleTitle: '审校', workdirId: 'desk-workdir',
    defaultTarget: { executor: 'claude-sdk', providerId: 'fixture-provider', modelId: 'fixture-model', reasoningEffort: 'medium' } };
  const peer = { ...owner, id: 'peer', name: '观察员', activeSessionId: 'peer-session', archivedSessionIds: [] };
  seed(reverse ? [peer, desk] : [desk, peer]);
  const resultReset = await handleEmployeeReset({ employeeId: owner.id }, deps);
  expect(resultReset.success).toBe(true);
  const nextId = resultReset.activeSessionId;
  if (typeof nextId !== 'string') throw new Error('Reset did not publish a session');
  expect(nextId).not.toBe(sid);
  expect(roster.findEmployeeByActiveSessionId(nextId, { homeDir })?.id).toBe(owner.id);
  expect(store.getPersistedSessionMetadata(nextId)?.employeeId).toBe(owner.id);
  // Compare the previous row through the canonical Runtime projection.
  const previous = store.getPersistedSessionMetadata('previous');
  const result = await patch({ title: '新的人工名称', titleSource: 'user' }, {}, nextId);
  expect(result.ok).toBe(true);
  // writeEmployeesStore persists both the execution target and its legacy projection.
  const renamed = { ...desk, activeSessionId: nextId, archivedSessionIds: ['previous', sid],
    defaultTarget: { ...desk.defaultTarget, runtime: 'builtin', model: 'fixture-model' },
    name: '新的人工名称', updatedAt: expect.any(String) };
  const expected = reverse ? [peer, renamed] : [renamed, peer];
  expect.soft(roster.listEmployees(undefined, { homeDir })).toEqual(expected);
  expect.soft(store.getPersistedSessionMetadata(nextId)).toMatchObject({ employeeId: owner.id, title: renamed.name });
  expect(store.getPersistedSessionMetadata('previous')).toEqual(previous);
  expect(JSON.parse(raw('employees.json'))).toMatchObject({
    employees: expected, deletedEmployeeIds: ['past'], deletedSessionIds: ['retired'],
  });
  vi.resetModules();
  const cold = await import('../employees/employee-store');
  expect(cold.listEmployees(undefined, { homeDir })).toEqual(expected);
  expect(cold.findEmployeeByActiveSessionId(nextId, { homeDir })?.id).toBe(owner.id);
});

it('rollback removes only its own archive append after concurrent desk edits', async () => {
  const baseline = raw('sessions.json');
  const edits = { name: '并发新名', permissionMode: 'plan', updatedAt: '2026-07-01T00:00:00.000Z' };
  const res = await handleEmployeeReset({ employeeId: owner.id }, {
    ...deps, saveMetadata: async meta => {
      const active = roster.getEmployeeById(owner.id, { homeDir })!;
      expect(active.activeSessionId).toBe(meta.id);
      roster.upsertEmployee({ ...active, ...edits, archivedSessionIds: [...active.archivedSessionIds, 'added'] },
        { homeDir });
      throw new Error('concurrent failure');
    },
  });
  expect(res).toMatchObject({
    success: false, code: 'RESET_FAILED', error: expect.stringContaining('concurrent failure'),
  });
  const expected = { ...owner, ...edits, archivedSessionIds: ['previous', 'added'] };
  expect.soft(roster.readEmployeesStoreStrict({ homeDir }).employees).toEqual([expected]);
  expect.soft(roster.listEmployees(undefined, { homeDir })).toEqual([expected]);
  expect(raw('sessions.json')).toBe(baseline);
});

it('does not roll back a newer title when an older manual sync fails', async () => {
  const failed = await patch({ title: '早到', titleSource: 'user' }, {
    syncEmployeeNameForSession() {
      write('sessions.json', [{ ...row, id: 'previous', title: '历史' }, { ...row, title: '后到' }]);
      roster.renameEmployee(owner.id, '后到', { homeDir });
      throw new Error('superseded');
    },
  });
  expect(failed.status).toBe(500);
  expect(store.getPersistedSessionMetadata(sid)?.title).toBe('后到');
  expect(roster.listEmployees(undefined, { homeDir })[0]?.name).toBe('后到');
  expect(store.getPersistedSessionMetadata('previous')?.title).toBe('历史');
});

it('an explicit session owner cannot retire a channel-bound second desk', async () => {
  seed([owner, extra]);
  write('config.json', { agents: [{ id: 'team', channels: [{ id: 'channel', boundEmployeeId: extra.id }] }] });
  const before = [raw('sessions.json'), raw('employees.json'), raw('config.json')];
  try {
    expect.soft((await patch({ title: '禁止覆盖', titleSource: 'user' })).status).toBe(409);
    expect([raw('sessions.json'), raw('employees.json'), raw('config.json')]).toEqual(before);
  } finally {
    rmSync(join(homeDir, 'config.json'), { force: true });
  }
});
