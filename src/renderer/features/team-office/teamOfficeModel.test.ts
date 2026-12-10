import { describe, expect, it } from 'vitest';

import type { SessionMetadata } from '@/api/sessionClient';
import type { Project } from '@/config/types';
import type { SessionTag } from '@/hooks/useTaskCenterData';

import { characterFrame } from './pixel/characters';
import { canvasBackingScale, layoutOffice, OfficeRenderer, seatedLabels } from './pixel/office';
import { modelFamilyFor } from './pixel/types';
import {
  buildTeamOffice,
  employeeStatus,
  MAX_DEPARTMENTS,
  RESTING_AFTER_MS,
  STAFF_PER_PROJECT,
} from './teamOfficeModel';

const NOW = Date.parse('2026-11-18T12:00:00.000Z');

function project(overrides: Partial<Project> & Pick<Project, 'id' | 'path'>): Project {
  return { name: overrides.id, providerId: null, permissionMode: null, ...overrides };
}

function session(overrides: Partial<SessionMetadata> & Pick<SessionMetadata, 'id' | 'agentDir'>): SessionMetadata {
  return {
    title: overrides.id,
    createdAt: '2026-11-18T10:00:00.000Z',
    lastActiveAt: '2026-11-18T11:00:00.000Z',
    ...overrides,
  };
}

const tags = (entries: Array<[string, SessionTag[]]> = []) => new Map(entries);

describe('employeeStatus', () => {
  const s = session({ id: 's', agentDir: '/p' });

  it('reports what the conversation is actually doing, background work first', () => {
    expect(employeeStatus(s, [{ type: 'background' }, { type: 'cron' }], NOW)).toBe('working');
    expect(employeeStatus(s, [{ type: 'background', status: 'running' }], NOW)).toBe('working');
    expect(employeeStatus(s, [], NOW)).toBe('idle');
    expect(employeeStatus(s, [{ type: 'cron' }], NOW)).toBe('scheduled');
    expect(employeeStatus(s, [{ type: 'im', platform: 'feishu' }], NOW)).toBe('on-call');
    expect(employeeStatus(s, undefined, NOW)).toBe('idle');
  });

  it('rests agents untouched for a week', () => {
    const stale = session({
      id: 'old',
      agentDir: '/p',
      lastActiveAt: new Date(NOW - RESTING_AFTER_MS - 1).toISOString(),
    });
    expect(employeeStatus(stale, undefined, NOW)).toBe('resting');
  });
});

describe('buildTeamOffice', () => {
  it('seats teams and agents with zero assistant/lead characters even for preset templates', () => {
    const preset = project({
      id: 'atmer',
      path: '/home/atmer',
      displayName: 'Atmer',
      templateId: 'atmer',
      workspaceType: 'system-preset',
      systemPresetId: 'atmer',
      model: 'claude-sonnet',
    });
    const plain = project({ id: 'app', path: '/work/app', displayName: 'App' });
    const office = buildTeamOffice({
      projects: [preset, plain],
      sessions: [
        session({ id: 'a1', agentDir: '/home/atmer', title: 'Plan trip' }),
        session({ id: 'b1', agentDir: '/work/app', title: 'Fix login', model: 'gpt-5.5', runtime: 'codex' }),
      ],
      sessionTags: tags([['b1', [{ type: 'background' }]]]),
      now: NOW,
    });

    expect(office.snapshot.departments.map((d) => d.name).sort()).toEqual(['App', 'Atmer']);
    expect(office.snapshot.people.some((p) => p.isLead || p.eye === 'assistant')).toBe(false);
    expect(office.snapshot.people.map((p) => p.agentId).sort()).toEqual(['session:a1', 'session:b1']);

    const coder = office.snapshot.people.find((p) => p.agentId === 'session:b1');
    expect(coder).toMatchObject({ eye: 'codex', anim: 'working', bubble: 'Fix login' });
    expect(office.entries.get('session:b1')).toMatchObject({ kind: 'employee', status: 'working' });
    expect(office.counts).toEqual({ projects: 2, employees: 2, working: 1 });
  });

  it('seats only the most recent agents and reports the rest', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const sessions = Array.from({ length: STAFF_PER_PROJECT + 2 }, (_, i) => session({
      id: `s${i}`,
      agentDir: '/work/app',
      lastActiveAt: new Date(NOW - i * 60_000).toISOString(),
    }));
    const office = buildTeamOffice({ projects: [app], sessions, sessionTags: tags(), now: NOW });

    const seated = office.snapshot.people.map((p) => p.agentId);
    expect(seated).toHaveLength(STAFF_PER_PROJECT);
    expect(seated[0]).toBe('session:s0');
    expect(office.hiddenStaff.get('app')).toBe(2);
  });

  it('collapses an automation task into one seated agent across its runs when showAutomationSessions is true', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const runs = Array.from({ length: 8 }, (_, i) => session({
      id: `run${i}`,
      agentDir: '/work/app',
      title: '每日短篇小说推荐',
      origin: { kind: 'automation', surface: 'cron' },
      cronTaskId: 'task-novel',
      lastActiveAt: new Date(NOW - i * 24 * 60 * 60_000).toISOString(),
    }));
    const office = buildTeamOffice({
      projects: [app],
      sessions: runs,
      // The running task's tag can sit on an older run than the latest one.
      sessionTags: tags([['run3', [{ type: 'cron' }]]]),
      now: NOW,
      showAutomationSessions: true,
    });

    expect(office.snapshot.people.map((p) => p.agentId)).toEqual(['session:run0']);
    expect(office.snapshot.people[0]).toMatchObject({ name: '每日短篇小说推荐', anim: 'thinking' });
    expect(office.entries.get('session:run0')?.session.id).toBe('run0');
    expect(office.counts.employees).toBe(1);
    expect(office.hiddenStaff.has('app')).toBe(false);
  });

  it('hides all automation tasks (including running) by default while keeping ordinary agents with cronTaskId, and shows all automation when enabled', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const allSessions = [
      // Ordinary desktop agent that once had a scheduled task attached (must STAY visible)
      session({
        id: 'lead-agent',
        agentDir: '/work/app',
        title: '项目负责人',
        origin: { kind: 'desktop', surface: 'new_chat_button' },
        cronTaskId: 'attached-watch',
        lastActiveAt: '2026-11-18T11:50:00.000Z',
      }),
      // Ordinary IM-channel agent with attached cronTaskId (must STAY visible)
      session({
        id: 'im-agent',
        agentDir: '/work/app',
        title: '智能体六号',
        origin: { kind: 'agent-channel', surface: 'channel_message' },
        cronTaskId: 'attached-watch-2',
        lastActiveAt: '2026-11-18T11:45:00.000Z',
      }),
      // Finished automation task
      session({
        id: 'cron-done',
        agentDir: '/work/app',
        title: '已完成巡检',
        origin: { kind: 'automation', surface: 'cron' },
        cronTaskId: 'task-done',
        lastActiveAt: '2026-11-18T11:40:00.000Z',
      }),
      // Finished legacy automation run (no origin, only cronTaskId)
      session({
        id: 'legacy-cron-done',
        agentDir: '/work/app',
        title: '旧版定时任务',
        cronTaskId: 'legacy-done',
        lastActiveAt: '2026-11-18T11:35:00.000Z',
      }),
      // Finished task_run automation without cronTaskId
      session({
        id: 'task-run-done',
        agentDir: '/work/app',
        title: '一次性任务完成',
        origin: { kind: 'automation', surface: 'task_run' },
        lastActiveAt: '2026-11-18T11:30:00.000Z',
      }),
      // Currently running background automation task
      session({
        id: 'cron-running-bg',
        agentDir: '/work/app',
        title: '正在执行构建监控',
        origin: { kind: 'automation', surface: 'task_run' },
        cronTaskId: 'task-running-bg',
        lastActiveAt: '2026-11-18T11:25:00.000Z',
      }),
      // Currently running scheduled cron task
      session({
        id: 'cron-running-tick',
        agentDir: '/work/app',
        title: '定时巡检中',
        origin: { kind: 'automation', surface: 'cron' },
        cronTaskId: 'task-running-tick',
        lastActiveAt: '2026-11-18T11:20:00.000Z',
      }),
    ];
    const sessionTags = tags([
      ['cron-running-bg', [{ type: 'background' }]],
      ['cron-running-tick', [{ type: 'cron' }]],
    ]);

    // Default (showAutomationSessions: false): hide all automation, including running.
    const defaultOffice = buildTeamOffice({
      projects: [app],
      sessions: allSessions,
      sessionTags,
      now: NOW,
    });
    expect(defaultOffice.snapshot.people.map((p) => p.agentId)).toEqual([
      'session:lead-agent',
      'session:im-agent',
    ]);
    expect(defaultOffice.counts).toEqual({ projects: 1, employees: 2, working: 0 });

    // Enabled (showAutomationSessions: true): show all automation tasks collapsed by cronTaskId.
    const enabledOffice = buildTeamOffice({
      projects: [app],
      sessions: allSessions,
      sessionTags,
      now: NOW,
      showAutomationSessions: true,
    });
    expect(enabledOffice.snapshot.people.map((p) => p.agentId)).toEqual([
      'session:lead-agent',
      'session:im-agent',
      'session:cron-done',
      'session:legacy-cron-done',
      'session:task-run-done',
      'session:cron-running-bg',
      'session:cron-running-tick',
    ]);
    expect(enabledOffice.entries.get('session:cron-done')?.status).toBe('idle');
    expect(enabledOffice.entries.get('session:cron-running-bg')?.status).toBe('working');
    expect(enabledOffice.entries.get('session:cron-running-tick')?.status).toBe('scheduled');
    expect(enabledOffice.counts).toEqual({ projects: 1, employees: 7, working: 1 });
  });

  it('hides archived employee sessions', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const office = buildTeamOffice({
      projects: [app],
      sessions: [
        session({ id: 'emp-active', agentDir: '/work/app' }),
        session({ id: 'emp-archived', agentDir: '/work/app' }),
      ],
      sessionTags: tags(),
      now: NOW,
      archivedEmployeeSessionIds: new Set(['emp-archived']),
    });
    expect(office.snapshot.people.map((p) => p.agentId)).toEqual(['session:emp-active']);
    expect(office.counts.employees).toBe(1);
  });

  it('skips product maintenance sessions', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const office = buildTeamOffice({
      projects: [app],
      sessions: [session({ id: 'm', agentDir: '/work/app', systemMaintenanceKind: 'memory_gardener' })],
      sessionTags: tags(),
      now: NOW,
    });
    expect(office.snapshot.people).toHaveLength(0);
  });

  it('places a label under every seated person', () => {
    const app = project({ id: 'app', path: '/work/app' });
    const office = buildTeamOffice({
      projects: [app],
      sessions: [session({ id: 'a', agentDir: '/work/app' }), session({ id: 'b', agentDir: '/work/app' })],
      sessionTags: tags(),
      now: NOW,
    });
    const labels = seatedLabels(office.snapshot, layoutOffice(office.snapshot));
    expect(labels.map((l) => l.agentId).sort()).toEqual(['session:a', 'session:b']);
    for (const label of labels) {
      expect(label.left).toBeGreaterThan(0);
      expect(label.left).toBeLessThan(1);
      expect(label.top).toBeLessThan(1);
    }
  });

  it('unifies antigravity/gemini agent sprites and keeps explicit model overrides', () => {
    const app = project({ id: 'app', path: '/work/app', displayName: 'App', templateId: 'atmer', model: 'deepseek-v4' });
    const office = buildTeamOffice({
      projects: [app],
      sessions: [
        session({ id: 'g1', agentDir: '/work/app', title: 'Gemini 智能体一号', runtime: 'antigravity', model: 'gemini-4-neon-medium' }),
        session({ id: 'g2', agentDir: '/work/app', title: 'Gemini 智能体二号', runtime: 'antigravity', model: null as unknown as string }),
        session({ id: 'c1', agentDir: '/work/app', title: 'Claude 智能体', runtime: 'antigravity', model: 'claude-sonnet-5-5' }),
      ],
      sessionTags: tags(),
      now: NOW,
    });

    expect(office.snapshot.people.some((p) => p.isLead)).toBe(false);
    expect(office.snapshot.people.find((p) => p.agentId === 'session:g1')?.eye).toBe('gemini');
    expect(office.snapshot.people.find((p) => p.agentId === 'session:g2')?.eye).toBe('gemini');
    expect(office.snapshot.people.find((p) => p.agentId === 'session:c1')?.eye).toBe('claude');
  });

  it('seats more than 8 departments up to MAX_DEPARTMENTS', () => {
    const projects = Array.from({ length: MAX_DEPARTMENTS + 3 }, (_, i) => project({
      id: `p${i}`,
      path: `/work/p${i}`,
      lastOpened: new Date(NOW - i * 60_000).toISOString(),
    }));
    const office = buildTeamOffice({ projects, sessions: [], sessionTags: tags(), now: NOW });
    expect(office.snapshot.departments).toHaveLength(MAX_DEPARTMENTS);
    expect(MAX_DEPARTMENTS).toBeGreaterThanOrEqual(20);
    expect(STAFF_PER_PROJECT).toBeGreaterThanOrEqual(16);
  });
});

describe('adaptive layoutOffice', () => {
  function snapshotFor(deptCount: number, staffPerDept: number) {
    const projects = Array.from({ length: deptCount }, (_, i) => project({
      id: `p${i}`,
      path: `/work/p${i}`,
      displayName: `团队 ${i + 1}`,
    }));
    const sessions = projects.flatMap((p) =>
      Array.from({ length: staffPerDept }, (_, j) => session({
        id: `${p.id}-s${j}`,
        agentDir: p.path,
        title: `智能体 ${j + 1}`,
      })),
    );
    return buildTeamOffice({ projects, sessions, sessionTags: tags(), now: NOW }).snapshot;
  }

  it('defaults to single-row full room when viewport is omitted', () => {
    const snap = snapshotFor(6, 3);
    const layout = layoutOffice(snap);
    expect(layout.tier).toBe('room');
    expect(layout.density).toBe('full');
    expect(layout.scale).toBe(2);
  });

  it('grows progressively through room → dense → floors → tower → campus and fills the viewport', () => {
    const vp = { width: 1040, height: 700 };

    const small = layoutOffice(snapshotFor(2, 3), vp);
    expect(small.tier).toBe('room');
    expect(small.density).toBe('full');
    expect(small.width * small.scale).toBeLessThanOrEqual(vp.width);
    expect(small.height * small.scale).toBeLessThanOrEqual(vp.height);
    expect((small.width * small.scale) / vp.width).toBeGreaterThan(0.95);
    expect((small.height * small.scale) / vp.height).toBeGreaterThan(0.95);

    const medium = layoutOffice(snapshotFor(1, 10), vp);
    expect(medium.tier).toBe('dense');
    expect(medium.density).toBe('compact');
    expect(medium.width * medium.scale).toBeLessThanOrEqual(vp.width);
    expect(medium.height * medium.scale).toBeLessThanOrEqual(vp.height);
    expect((medium.width * medium.scale) / vp.width).toBeGreaterThan(0.95);

    const multi = layoutOffice(snapshotFor(8, 4), vp);
    expect(multi.tier).toBe('floors');
    expect(multi.buildings[0]!.floors.length).toBeGreaterThanOrEqual(2);
    expect(multi.width * multi.scale).toBeLessThanOrEqual(vp.width);
    expect(multi.height * multi.scale).toBeLessThanOrEqual(vp.height);

    const tower = layoutOffice(snapshotFor(18, 12), vp);
    expect(['tower', 'campus']).toContain(tower.tier);
    expect(tower.density).toBe('mini');
    expect(tower.width * tower.scale).toBeLessThanOrEqual(vp.width);
    expect(tower.height * tower.scale).toBeLessThanOrEqual(vp.height);

    const wideShortVp = { width: 1040, height: 280 };
    const campus = layoutOffice(snapshotFor(20, 16), wideShortVp);
    expect(campus.tier).toBe('campus');
    expect(campus.buildings.length).toBeGreaterThanOrEqual(2);
    expect(campus.width * campus.scale).toBeLessThanOrEqual(wideShortVp.width);
    expect(campus.height * campus.scale).toBeLessThanOrEqual(wideShortVp.height);
  });

  it('expands a single team room to fill widescreen viewports without side gaps', () => {
    const wideVp = { width: 1440, height: 820 };
    const single = layoutOffice(snapshotFor(1, 3), wideVp);
    expect(single.tier).toBe('room');
    expect(single.width * single.scale).toBeLessThanOrEqual(wideVp.width);
    expect(single.height * single.scale).toBeLessThanOrEqual(wideVp.height);
    expect((single.width * single.scale) / wideVp.width).toBeGreaterThan(0.98);
    expect((single.height * single.scale) / wideVp.height).toBeGreaterThan(0.98);
    expect(single.zones[0]!.w).toBe(single.width);
    expect(single.zones[0]!.h).toBe(single.height);
  });

  it('positions non-overlapping hanging signboard and memory blackboard inside every zone', () => {
    for (const [deptCount, staffCount, vp] of [
      [1, 3, { width: 1280, height: 760 }],
      [4, 3, { width: 1040, height: 700 }],
      [16, 6, { width: 1040, height: 700 }],
    ] as const) {
      const layout = layoutOffice(snapshotFor(deptCount, staffCount), vp);
      for (const zone of layout.zones) {
        expect(zone.signboard.x).toBeGreaterThanOrEqual(zone.x);
        expect(zone.signboard.x + zone.signboard.w).toBeLessThan(zone.blackboard.x);
        expect(zone.blackboard.x + zone.blackboard.w).toBeLessThanOrEqual(zone.x + zone.w);
        expect(zone.signboard.y).toBeGreaterThanOrEqual(zone.y);
        expect(zone.blackboard.y + zone.blackboard.h).toBeLessThanOrEqual(zone.y + zone.topH);
      }
    }
  });

  it('produces valid normalized hit-boxes for every seated person across tiers', () => {
    const snap = snapshotFor(12, 8);
    const layout = layoutOffice(snap, { width: 1040, height: 700 });
    const labels = seatedLabels(snap, layout);
    expect(labels).toHaveLength(snap.people.length);
    for (const label of labels) {
      expect(label.hitLeft).toBeGreaterThanOrEqual(0);
      expect(label.hitTop).toBeGreaterThanOrEqual(0);
      expect(label.hitLeft + label.hitWidth).toBeLessThanOrEqual(1);
      expect(label.hitTop + label.hitHeight).toBeLessThanOrEqual(1);
    }
  });

  it('renders authentic distinct model sprites (not identical blue squares) even in mini tower view', () => {
    const projects = Array.from({ length: 16 }, (_, i) => project({
      id: `p${i}`,
      path: `/work/p${i}`,
      displayName: `团队 ${i + 1}`,
    }));
    const sessions = [
      session({ id: 'gem', agentDir: '/work/p0', title: 'Gemini 智能体', runtime: 'antigravity', model: 'gemini-3-pro' }),
      session({ id: 'ds', agentDir: '/work/p0', title: 'DeepSeek 智能体', model: 'deepseek-v4' }),
      ...projects.slice(1).flatMap((p) =>
        Array.from({ length: 6 }, (_, j) => session({ id: `${p.id}-s${j}`, agentDir: p.path, title: `智能体 ${j + 1}` })),
      ),
    ];
    const built = buildTeamOffice({ projects, sessions, sessionTags: tags(), now: NOW });
    const vp = { width: 960, height: 600 };
    const layout = layoutOffice(built.snapshot, vp);
    expect(layout.density).toBe('mini');
    expect(canvasBackingScale(layout.density, layout.width, layout.height)).toBeGreaterThanOrEqual(3);

    const paintedColors = new Set<string>();
    const ctxStub = {
      fillStyle: '',
      imageSmoothingEnabled: true,
      fillRect() { paintedColors.add(String(ctxStub.fillStyle).toLowerCase()); },
      clearRect() {},
      save() {},
      restore() {},
      beginPath() {},
      rect() {},
      clip() {},
      translate() {},
      scale() {},
      setTransform() {},
    };
    const fakeCtx = ctxStub as unknown as CanvasRenderingContext2D;
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: () => fakeCtx,
    } as unknown as HTMLCanvasElement;

    const renderer = new OfficeRenderer(fakeCanvas);
    renderer.reducedMotion = true;
    renderer.setSnapshot(built.snapshot, vp);
    renderer.renderFrame(0);

    // Gemini 4-color sprite paints its signature red/yellow/green accents,
    // and DeepSeek whale paints its signature pale belly (#d6ebff).
    const geminiPalette = new Set(characterFrame('gemini', 'idle', 0).map((px) => px[4].toLowerCase()));
    const deepseekPalette = new Set(characterFrame('deepseek', 'idle', 0).map((px) => px[4].toLowerCase()));
    const geminiOnly = [...geminiPalette].filter((c) => !deepseekPalette.has(c));
    expect(geminiOnly.some((c) => paintedColors.has(c))).toBe(true);
    expect(paintedColors.has('#d6ebff')).toBe(true);
  });
});

describe('pixel characters and model families', () => {
  it('maps runtime and model names to model families', () => {
    expect(modelFamilyFor('antigravity', 'gemini-4-neon-medium')).toBe('gemini');
    expect(modelFamilyFor('codex', 'gpt-5')).toBe('codex');
    expect(modelFamilyFor('builtin', 'claude-opus-4-6')).toBe('claude');
    expect(characterFrame('claude', 'working', 0).length).toBeGreaterThan(0);
  });
});
