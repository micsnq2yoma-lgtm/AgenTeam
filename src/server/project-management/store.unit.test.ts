import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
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

  it('returns empty document on missing or corrupt store file', async () => {
    const empty = await listProjectItems(storePath);
    expect(empty.version).toBe(1);
    expect(empty.items).toEqual([]);

    writeFileSync(storePath, '{ not valid json', 'utf8');
    const recovered = await listProjectItems(storePath);
    expect(recovered.version).toBe(1);
    expect(recovered.items).toEqual([]);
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

    const snoozed = await snoozeProjectItemReminder(created.id, 30, storePath);
    expect(snoozed.snoozedUntil).toBeTruthy();
    expect(Date.parse(snoozed.snoozedUntil!)).toBeGreaterThan(Date.now());

    const notifiedIso = '2026-12-14T11:00:00.000Z';
    const notified = await markProjectItemNotified(created.id, notifiedIso, storePath);
    expect(notified.lastNotifiedAt).toBe(notifiedIso);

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

  it('preserves all items under concurrent writes via cross-process file lock', async () => {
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
});
