import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeTranscript } from '../../../../src/server/session-transcript/codec';
import { parseExecutionTarget } from '../../../../src/shared/executionTarget';
import { transcriptMessages } from '../../../../src/shared/sessionTranscript';
import {
  ACTIVE_EXCLUDED_SESSION_COUNT,
  IDENTICAL_BASH_TOOL_CALL_COUNT,
  LARGE_TEXT_SAMPLE_BYTES,
  UNCLOSED_STREAMING_SESSION_COUNT,
  assertSafeSeedTargetDir,
  buildGoldenSeed,
} from './seed-builder.mjs';

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Golden Seed v1 builder', () => {
  it('refuses paths overlapping real ~/.agenteam (including symlink/junction ancestor subdirs, Windows case variants, UNC, relative)', () => {
    const fakeHome = createScratchDir('qa-seed-home-');
    const realAgenteam = join(fakeHome, '.agenteam');
    mkdirSync(realAgenteam, { recursive: true });

    expect(() => assertSafeSeedTargetDir('', { homeDir: fakeHome })).toThrow(/non-empty/);
    expect(() => assertSafeSeedTargetDir('relative/path', { homeDir: fakeHome })).toThrow(/absolute/);
    expect(() => assertSafeSeedTargetDir('\\\\server\\share\\qa', { homeDir: fakeHome })).toThrow(/UNC/);
    expect(() => assertSafeSeedTargetDir(realAgenteam, { homeDir: fakeHome })).toThrow(/real user state/);
    expect(() =>
      assertSafeSeedTargetDir(join(realAgenteam, 'sandbox-sub'), { homeDir: fakeHome }),
    ).toThrow(/real user state/);

    // Symlink/junction pointing to real ~/.agenteam with a non-existent child subdir must be rejected
    const linkParent = createScratchDir('qa-seed-link-');
    const linkPath = join(linkParent, 'sneaky-link');
    symlinkSync(realAgenteam, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() =>
      assertSafeSeedTargetDir(join(linkPath, 'nonexistent-child', 'deep'), { homeDir: fakeHome }),
    ).toThrow(/real user state/);

    if (process.platform === 'win32') {
      expect(() =>
        assertSafeSeedTargetDir(realAgenteam.toUpperCase(), { homeDir: fakeHome }),
      ).toThrow(/real user state/);
    }
  });

  it('builds blank mode with isolation marker and real production R-10 / IM-disabled config keys', () => {
    const targetDir = join(createScratchDir('qa-seed-blank-'), 'sandbox');
    const result = buildGoldenSeed({
      targetDir,
      mode: 'blank',
      canaryId: 'QA-CANARY-BLANK-001',
    });

    expect(result.mode).toBe('blank');
    expect(result.counts.projects).toBe(0);
    expect(result.counts.sessions).toBe(0);

    const marker = JSON.parse(readFileSync(join(targetDir, '.qa-sandbox-marker.json'), 'utf8'));
    expect(marker).toMatchObject({
      synthetic: true,
      mode: 'blank',
      canaryWatermark: 'QA-CANARY-BLANK-001',
    });

    const config = JSON.parse(readFileSync(join(targetDir, 'config.json'), 'utf8'));
    expect(config.globalSummonShortcut).toEqual({
      enabled: false,
      accelerator: 'CmdOrCtrl+Shift+M',
    });
    expect(config.shareUserProfile).toBe(false);
    expect(config.imBotConfigs).toEqual([]);
    expect(config.agents).toEqual([]);
    expect(config.imChannels).toBeUndefined();
    expect(existsSync(join(targetDir, 'projects.json'))).toBe(false);
  });

  it('builds full mode aligned with real production schemas (projects, employees tombstones, ExecutionTarget, V2 JSONL 70+3)', () => {
    const targetDir = join(createScratchDir('qa-seed-full-'), 'sandbox');
    const result = buildGoldenSeed({
      targetDir,
      mode: 'full',
      canaryId: 'QA-CANARY-FULL-001',
    });

    // 1. config.json uses real production keys (imBotConfigs + agents[].channels = [])
    const config = JSON.parse(readFileSync(join(targetDir, 'config.json'), 'utf8')) as {
      projects?: unknown;
      imChannels?: unknown;
      imBotConfigs: unknown[];
      agents: Array<{ id: string; enabled: boolean; channels: unknown[] }>;
      globalSummonShortcut: { enabled: boolean; accelerator: string };
      qaCanaryWatermark: string;
    };
    expect(config.projects).toBeUndefined();
    expect(config.imChannels).toBeUndefined();
    expect(config.imBotConfigs).toEqual([]);
    expect(config.agents).toHaveLength(2);
    expect(config.agents.every((a) => Array.isArray(a.channels) && a.channels.length === 0 && a.enabled === false)).toBe(true);
    expect(config.globalSummonShortcut).toEqual({
      enabled: false,
      accelerator: 'CmdOrCtrl+Shift+M',
    });
    expect(config.qaCanaryWatermark).toBe('QA-CANARY-FULL-001');

    // 2. Standalone projects.json aligned with Project interface (providerId, permissionMode, hidden + hiddenAt, no fake deleted)
    const projects = JSON.parse(readFileSync(join(targetDir, 'projects.json'), 'utf8')) as Array<{
      id: string;
      agentId: string;
      path: string;
      providerId: string | null;
      permissionMode: string | null;
      hidden?: boolean;
      hiddenAt?: string;
      deleted?: unknown;
      deletedAt?: unknown;
    }>;
    expect(Array.isArray(projects)).toBe(true);
    expect(projects).toHaveLength(3);
    for (const project of projects) {
      expect('providerId' in project).toBe(true);
      expect('permissionMode' in project).toBe(true);
      expect(project.deleted).toBeUndefined();
      expect(project.deletedAt).toBeUndefined();
    }
    const t1 = projects.find((p) => p.id === 'proj-qa-t1');
    const t2 = projects.find((p) => p.id === 'proj-qa-t2');
    const hidden = projects.find((p) => p.hidden === true);
    expect(t1?.id).not.toBe(t1?.agentId);
    expect(t1?.path).toContain('研发一组 测试项目');
    expect(t1?.providerId).toBe('mock-anthropic');
    expect(t1?.permissionMode).toBe('auto');
    expect(t2?.id).not.toBe(t2?.agentId);
    expect(t2?.providerId).toBe('mock-openai');
    expect(t2?.permissionMode).toBe('plan');
    expect(hidden?.hiddenAt).toBeTruthy();

    // 3. employees.json (version 1) with 4 runtimes + real deletedEmployeeIds / deletedSessionIds tombstones
    const empFile = JSON.parse(readFileSync(join(targetDir, 'employees.json'), 'utf8')) as {
      version: number;
      employees: Array<{
        id: string;
        teamAgentId: string;
        name: string;
        defaultTarget?: { runtime?: string };
      }>;
      deletedEmployeeIds?: string[];
      deletedSessionIds?: string[];
    };
    expect(empFile.version).toBe(1);
    expect(empFile.deletedEmployeeIds).toEqual(['emp-qa-t2-deleted']);
    expect(empFile.deletedSessionIds).toEqual(['sess-qa-t2-deleted']);

    const t1Employees = empFile.employees.filter((e) => e.teamAgentId === 'agent-qa-t1');
    const t2Employees = empFile.employees.filter((e) => e.teamAgentId === 'agent-qa-t2');
    expect(t1Employees).toHaveLength(4);
    expect(t2Employees).toHaveLength(1);
    expect(t2Employees[0].name).toBe(t1Employees[0].name);

    const runtimes = new Set(
      empFile.employees.map((e) => e.defaultTarget?.runtime).filter(Boolean),
    );
    expect(runtimes).toEqual(new Set(['builtin', 'claude-code', 'codex', 'antigravity']));
    expect(t1Employees.some((e) => e.defaultTarget === undefined)).toBe(true);

    // 4. sessions.json activeTarget parses cleanly via real parseExecutionTarget()
    const sessions = JSON.parse(readFileSync(join(targetDir, 'sessions.json'), 'utf8')) as Array<{
      id: string;
      runtime?: string;
      activeTarget?: unknown;
      continuationOf?: { deferred?: boolean };
    }>;
    const longConvSession = sessions.find((s) => s.id === 'sess-qa-long-conv');
    const parsedTarget = parseExecutionTarget(longConvSession?.activeTarget);
    expect(parsedTarget).toBeDefined();
    expect(parsedTarget).toMatchObject({
      executor: 'claude-sdk',
      providerId: 'mock-deepseek',
      modelId: 'deepseek-v4-pro',
      reasoningEffort: 'high',
    });

    expect(result.counts.unclosedStreamingSessions).toBe(UNCLOSED_STREAMING_SESSION_COUNT);
    expect(result.counts.activeExcludedSessions).toBe(ACTIVE_EXCLUDED_SESSION_COUNT);
    expect(sessions.length).toBe(5 + UNCLOSED_STREAMING_SESSION_COUNT + ACTIVE_EXCLUDED_SESSION_COUNT);
    expect(sessions.find((s) => s.id === 'sess-qa-agy-deferred')?.continuationOf?.deferred).toBe(true);

    // 5. V2 transcripts decode cleanly via real decodeTranscript()
    const toolHeavyRaw = readFileSync(join(targetDir, 'sessions-v2', 'sess-qa-tool-heavy.jsonl'), 'utf8');
    const decodedTools = decodeTranscript(toolHeavyRaw, 'sess-qa-tool-heavy');
    expect(decodedTools.tail).toBe('clean');
    const toolMsgs = transcriptMessages(decodedTools.projection);
    const assistantMsg = toolMsgs.find((m) => m.role === 'assistant');
    const assistantContent = JSON.parse(assistantMsg?.content ?? '[]') as Array<{
      type: string;
      tool?: { name: string };
    }>;
    expect(Array.isArray(assistantContent)).toBe(true);
    const bashCalls = assistantContent.filter((b) => b.type === 'tool_use' && b.tool?.name === 'Bash');
    expect(bashCalls).toHaveLength(IDENTICAL_BASH_TOOL_CALL_COUNT);

    for (const staleId of ['sess-qa-stale-001', 'sess-qa-stale-070', 'sess-qa-active-excl-01']) {
      const raw = readFileSync(join(targetDir, 'sessions-v2', `${staleId}.jsonl`), 'utf8');
      const decoded = decodeTranscript(raw, staleId);
      expect(decoded.tail).toBe('clean');
      const msgs = transcriptMessages(decoded.projection);
      expect(msgs.some((m) => m.transcriptState === 'streaming')).toBe(true);
    }

    // 6. Special workspace files (#262 / #265)
    expect(existsSync(result.specialFiles.docxPath)).toBe(true);
    expect(existsSync(result.specialFiles.pdfPath)).toBe(true);
    expect(statSync(result.specialFiles.sameNameDir).isDirectory()).toBe(true);
    expect(statSync(result.specialFiles.largeTextPath).size).toBe(LARGE_TEXT_SAMPLE_BYTES);
  });
});
