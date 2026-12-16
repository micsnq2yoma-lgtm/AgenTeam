import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  acknowledgeProjectItem,
  createProjectItem,
  deleteProjectItem,
  listProjectItems,
  markProjectItemNotified,
  routeProjectManagementAdmin,
  setAutoProjectItemHidden,
  setAutoProjectItemOverride,
  snoozeProjectItemReminder,
  updateProjectItem,
} from './store';

describe('project-management store', () => {
  let tempDir: string;
  let storePath: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'agenteam-pm-store-'));
    storePath = join(tempDir, 'project-management.json');
    prevHome = process.env.AGENTEAM_HOME;
    process.env.AGENTEAM_HOME = tempDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.AGENTEAM_HOME;
    else process.env.AGENTEAM_HOME = prevHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('preserves old project and agent identifiers when loading historical snapshots', async () => {
    writeFileSync(storePath, JSON.stringify({ version: 2, items: [
      { id: 'item', title: 'T', teamName: '旧名', projectId: 'proj-atm', agentId: 'agent-atm' },
    ] }));
    expect((await listProjectItems(storePath)).items[0]).toMatchObject({
      teamId: 'proj-atm', teamAgentId: 'agent-atm', teamName: '旧名',
    });
  });

  it('round-trips the project identifier and clears it on legacy agent reassignment', async () => {
    const created = await createProjectItem({
      title: 'T', teamId: 'proj-atm', teamAgentId: 'agent-atm', teamName: '当前团队',
      startDate: '2026-12-14', dueDate: '2026-12-18',
    }, storePath);
    expect((await listProjectItems(storePath)).items[0].teamId).toBe('proj-atm');
    await updateProjectItem(created.id, { teamAgentId: 'other' }, storePath);
    expect((await listProjectItems(storePath)).items[0].teamId).toBeUndefined();
  });

  it('backs up corrupt store file to .corrupt-* before overwriting on next mutation', async () => {
    const empty = await listProjectItems(storePath);
    expect(empty.version).toBe(2);
    expect(empty.items).toEqual([]);
    expect(empty.autoOverrides).toEqual({});
    expect(empty.hiddenAutoKeys).toEqual([]);

    const corruptPayload = '{ not valid json - original user content';
    writeFileSync(storePath, corruptPayload, 'utf8');
    const recovered = await listProjectItems(storePath);
    expect(recovered.version).toBe(2);
    expect(recovered.items).toEqual([]);

    // Next mutation must preserve original corrupt bytes in a .corrupt-* backup.
    const created = await createProjectItem(
      {
        title: '恢复后新建事项',
        teamName: 'ATM修改',
        startDate: '2026-12-14',
        dueDate: '2026-12-16',
      },
      storePath,
    );
    expect(created.title).toBe('恢复后新建事项');

    const files = readdirSync(tempDir);
    const backupName = files.find((name) => name.startsWith('project-management.json.corrupt-'));
    expect(backupName).toBeDefined();
    expect(readFileSync(join(tempDir, backupName!), 'utf8')).toBe(corruptPayload);
  });

  it('supports atomic CRUD, acknowledge, snooze, and mark-notified without leaving tmp files', async () => {
    const created = await createProjectItem(
      {
        title: '评审项目管理方案',
        teamAgentId: 'agent-1',
        teamName: 'ATM修改',
        workspacePath: '/work/atm',
        targetSessionId: 'sess-leader-1',
        status: 'waiting_user',
        blockerNote: '需要确认侧栏入口色值',
        startDate: '2026-12-14',
        dueDate: '2026-12-16',
        reminderEnabled: true,
        remindAfterHours: 2,
      },
      storePath,
    );

    expect(created.id).toMatch(/^pm-/);
    expect(created.status).toBe('waiting_user');
    expect(created.blockerNote).toBe('需要确认侧栏入口色值');

    const listed = await listProjectItems(storePath);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].id).toBe(created.id);

    const updated = await updateProjectItem(
      created.id,
      { progressPercent: 55, appendUpdate: { text: '已补充暗色模式语义变量', author: '开发' } },
      storePath,
    );
    expect(updated.progressPercent).toBe(55);
    expect(updated.updates).toHaveLength(1);

    const updatedAtBeforeSnooze = updated.updatedAt;
    const snoozed = await snoozeProjectItemReminder(created.id, 30, storePath);
    expect(snoozed.snoozedUntil).toBeTruthy();
    expect(Date.parse(snoozed.snoozedUntil!)).toBeGreaterThan(Date.now());
    // Snoozing must not reset updatedAt (preserves waiting_user wait timer).
    expect('updatedAt' in snoozed ? snoozed.updatedAt : undefined).toBe(updatedAtBeforeSnooze);

    const notifiedIso = new Date(Date.now() - 60_000).toISOString();
    const notified = await markProjectItemNotified(created.id, notifiedIso, storePath);
    expect(notified.lastNotifiedAt).toBe(notifiedIso);
    expect('updatedAt' in notified ? notified.updatedAt : undefined).toBe(updatedAtBeforeSnooze);

    const acked = await acknowledgeProjectItem(created.id, 'in_progress', storePath);
    expect(acked.status).toBe('in_progress');
    expect(acked.blockerNote).toBeUndefined();
    expect(acked.snoozedUntil).toBeNull();

    const deleted = await deleteProjectItem(created.id, storePath);
    expect(deleted).toEqual({ deleted: true, id: created.id });

    const afterDelete = await listProjectItems(storePath);
    expect(afterDelete.items).toHaveLength(0);

    // Ensure atomic rename cleaned up all temporary files.
    const files = readdirSync(tempDir);
    expect(files.some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('preserves all items under concurrent in-process writes via file lock', async () => {
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        createProjectItem(
          {
            title: `并发事项 ${idx + 1}`,
            teamName: '并发团队',
            startDate: '2026-12-14',
            dueDate: '2026-12-18',
          },
          storePath,
        ),
      ),
    );

    const doc = await listProjectItems(storePath);
    expect(doc.items).toHaveLength(8);
  });

  it('routes admin API actions cleanly and validates missing ids', async () => {
    const createdRes = await routeProjectManagementAdmin('project-management/create', {
      title: '路由测试事项',
      teamName: '测试团队',
      startDate: '2026-12-14',
      dueDate: '2026-12-15',
    });
    expect(createdRes.success).toBe(true);
    const id = (createdRes.data as { id: string }).id;

    const listRes = await routeProjectManagementAdmin('project-management/list', {});
    expect(listRes.success).toBe(true);
    expect((listRes.data as { items: unknown[] }).items).toHaveLength(1);

    const badDelete = await routeProjectManagementAdmin('project-management/delete', {});
    expect(badDelete.success).toBe(false);

    const ackRes = await routeProjectManagementAdmin('project-management/acknowledge', { id });
    expect(ackRes.success).toBe(true);
  });

  it('validates calendar dates, startDate <= dueDate, field bounds, snooze minutes, and notifiedAt', async () => {
    await expect(
      createProjectItem(
        { title: '非法日期', teamName: '测试', startDate: '2026-02-30', dueDate: '2026-03-01' },
        storePath,
      ),
    ).rejects.toThrow(/Invalid startDate/);

    await expect(
      createProjectItem(
        { title: '倒挂日期', teamName: '测试', startDate: '2026-12-20', dueDate: '2026-12-15' },
        storePath,
      ),
    ).rejects.toThrow(/dueDate must not be earlier than startDate/);

    const item = await createProjectItem(
      {
        title: '长'.repeat(260),
        teamName: '测试',
        startDate: '2026-12-14',
        dueDate: '2026-12-20',
        remindAfterHours: 999,
      },
      storePath,
    );
    expect(Array.from(item.title).length).toBe(200);
    expect(item.remindAfterHours).toBe(168);

    await expect(snoozeProjectItemReminder(item.id, 99999, storePath)).rejects.toThrow(/Snooze minutes/);
    await expect(markProjectItemNotified(item.id, 'not-a-date', storePath)).rejects.toThrow(/Invalid notifiedAt/);
    await expect(
      markProjectItemNotified(item.id, new Date(Date.now() + 3600_000).toISOString(), storePath),
    ).rejects.toThrow(/Invalid notifiedAt/);

    // Non-string patch fields must not throw TypeError.
    const safeUpdated = await updateProjectItem(
      item.id,
      { title: 123 as unknown as string, teamName: null as unknown as string },
      storePath,
    );
    expect(safeUpdated.title).toBe(item.title);
    expect(safeUpdated.teamName).toBe('测试');
  });

  it('upgrades v1 files cleanly and persists autoOverrides, hiddenAutoKeys, and autoKey mutations with validation', async () => {
    // Write a legacy v1 file without autoOverrides / hiddenAutoKeys.
    writeFileSync(
      storePath,
      JSON.stringify({ version: 1, updatedAt: '2026-12-14T00:00:00.000Z', items: [] }),
      'utf8',
    );
    const upgraded = await listProjectItems(storePath);
    expect(upgraded.version).toBe(2);
    expect(upgraded.autoOverrides).toEqual({});
    expect(upgraded.hiddenAutoKeys).toEqual([]);

    // Override + snooze + acknowledge + hide an autoKey.
    await setAutoProjectItemOverride(
      'session:sess-live-1',
      { reminderEnabled: true, dueDate: '2026-12-25', status: 'waiting_user' },
      storePath,
    );
    await snoozeProjectItemReminder('session:sess-live-1', 30, storePath);
    await acknowledgeProjectItem('session:sess-live-1', 'in_progress', storePath);
    const hiddenRes = await setAutoProjectItemHidden('task:task-old-1', true, storePath);
    expect(hiddenRes.hiddenAutoKeys).toEqual(['task:task-old-1']);

    // Invalid autoKey prefix is rejected.
    await expect(
      setAutoProjectItemHidden('evil:key', true, storePath),
    ).rejects.toThrow(/Invalid autoKey/);

    const persisted = await listProjectItems(storePath);
    expect(persisted.autoOverrides?.['session:sess-live-1']?.reminderEnabled).toBe(true);
    expect(persisted.autoOverrides?.['session:sess-live-1']?.status).toBe('in_progress');
    expect(persisted.hiddenAutoKeys).toEqual(['task:task-old-1']);
  });

  it('strictly validates autoKey format, override patch fields, and enforces 500-entry caps', async () => {
    // Reject empty suffix, whitespace suffix, illegal characters, and overlong keys.
    for (const badKey of ['session:', 'task:   ', 'cron:', 'session:bad/slash', 'session:has space', `session:${'a'.repeat(160)}`]) {
      await expect(
        setAutoProjectItemHidden(badKey, true, storePath),
      ).rejects.toThrow(/Invalid autoKey/);
      await expect(
        setAutoProjectItemOverride(badKey, { reminderEnabled: true }, storePath),
      ).rejects.toThrow(/Invalid autoKey/);
    }

    // Reject empty patch, array patch, unknown field, and invalid status (no silent fallback).
    await expect(
      setAutoProjectItemOverride('session:ok-1', {}, storePath),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      setAutoProjectItemOverride('session:ok-1', [] as unknown as Record<string, unknown>, storePath),
    ).rejects.toThrow(/Invalid auto override patch/);
    await expect(
      setAutoProjectItemOverride('session:ok-1', { unknownField: 1 } as unknown as Record<string, unknown>, storePath),
    ).rejects.toThrow(/Unknown auto override field/);
    await expect(
      setAutoProjectItemOverride('session:ok-1', { status: 'not_a_status' as unknown as 'done' }, storePath),
    ).rejects.toThrow(/Invalid status/);

    // Cap hiddenAutoKeys and autoOverrides at 500 entries with deduplication.
    const bulkHidden = Array.from({ length: 505 }, (_, i) => `session:hid-${i}`);
    bulkHidden.push('session:hid-0', 'session:'); // duplicate + invalid
    const bulkOverrides: Record<string, { reminderEnabled: boolean }> = {};
    for (let i = 0; i < 505; i += 1) {
      bulkOverrides[`task:ovr-${i}`] = { reminderEnabled: true };
    }
    bulkOverrides['task:'] = { reminderEnabled: true }; // invalid

    writeFileSync(
      storePath,
      JSON.stringify({
        version: 2,
        updatedAt: '2026-12-15T00:00:00.000Z',
        items: [],
        hiddenAutoKeys: bulkHidden,
        autoOverrides: bulkOverrides,
      }),
      'utf8',
    );

    const loaded = await listProjectItems(storePath);
    expect(loaded.hiddenAutoKeys).toHaveLength(500);
    expect(new Set(loaded.hiddenAutoKeys).size).toBe(500);
    expect(loaded.hiddenAutoKeys).not.toContain('session:');
    expect(Object.keys(loaded.autoOverrides ?? {})).toHaveLength(500);
    expect(loaded.autoOverrides?.['task:']).toBeUndefined();

    // Adding one more override evicts the oldest so total stays capped at 500.
    await setAutoProjectItemOverride('cron:new-501', { status: 'done', progressPercent: 100 }, storePath);
    const afterAdd = await listProjectItems(storePath);
    expect(Object.keys(afterAdd.autoOverrides ?? {})).toHaveLength(500);
    expect(afterAdd.autoOverrides?.['cron:new-501']?.status).toBe('done');
  });
});
