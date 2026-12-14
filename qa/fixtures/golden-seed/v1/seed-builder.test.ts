import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeTranscript } from '../../../../src/server/session-transcript/codec';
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
  it('refuses paths overlapping real ~/.agenteam (including Windows case variants and UNC/relative)', () => {
    const fakeHome = createScratchDir('qa-seed-home-');
    const realAgenteam = join(fakeHome, '.agenteam');

    expect(() => assertSafeSeedTargetDir('', { homeDir: fakeHome })).toThrow(/non-empty/);
    expect(() => assertSafeSeedTargetDir('relative/path', { homeDir: fakeHome })).toThrow(/absolute/);
    expect(() => assertSafeSeedTargetDir('\\\\server\\share\\qa', { homeDir: fakeHome })).toThrow(/UNC/);
    expect(() => assertSafeSeedTargetDir(realAgenteam, { homeDir: fakeHome })).toThrow(/real user state/);
    expect(() =>
      assertSafeSeedTargetDir(join(realAgenteam, 'sandbox-sub'), { homeDir: fakeHome }),
    ).toThrow(/real user state/);
    if (process.platform === 'win32') {
      expect(() =>
        assertSafeSeedTargetDir(realAgenteam.toUpperCase(), { homeDir: fakeHome }),
      ).toThrow(/real user state/);
    }
  });

  it('builds blank mode with isolation marker and safe R-10 config only', () => {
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
    expect(Object.values(config.imChannels).every((ch: unknown) => (ch as { enabled: boolean }).enabled === false)).toBe(true);
    expect(existsSync(join(targetDir, 'projects.json'))).toBe(false);
  });

  it('builds full mode with standalone projects.json, 4-runtime employees.json, 70+3 R-15 streaming sessions, and special files', () => {
    const targetDir = join(createScratchDir('qa-seed-full-'), 'sandbox');
    const result = buildGoldenSeed({
      targetDir,
      mode: 'full',
      canaryId: 'QA-CANARY-FULL-001',
    });

    // 1. Standalone projects.json (NOT embedded in config.json)
    const config = JSON.parse(readFileSync(join(targetDir, 'config.json'), 'utf8'));
    expect(config.projects).toBeUndefined();
    expect(config.globalSummonShortcut).toEqual({
      enabled: false,
      accelerator: 'CmdOrCtrl+Shift+M',
    });
    expect(config.qaCanaryWatermark).toBe('QA-CANARY-FULL-001');

    const projects = JSON.parse(readFileSync(join(targetDir, 'projects.json'), 'utf8')) as Array<{
      id: string;
      agentId: string;
      path: string;
      hidden?: boolean;
      deleted?: boolean;
    }>;
    expect(Array.isArray(projects)).toBe(true);
    const t1 = projects.find((p) => p.id === 'proj-qa-t1');
    const t2 = projects.find((p) => p.id === 'proj-qa-t2');
    const hidden = projects.find((p) => p.hidden === true);
    const deleted = projects.find((p) => p.deleted === true);
    expect(t1).toBeDefined();
    expect(t1?.id).not.toBe(t1?.agentId);
    expect(t1?.path).toContain('研发一组 测试项目');
    expect(t2?.id).not.toBe(t2?.agentId);
    expect(hidden).toBeDefined();
    expect(deleted).toBeDefined();

    // 2. employees.json (version 1) covering all 4 runtimes + same-name cross-team employee
    const empFile = JSON.parse(readFileSync(join(targetDir, 'employees.json'), 'utf8')) as {
      version: number;
      employees: Array<{
        id: string;
        teamAgentId: string;
        name: string;
        defaultTarget?: { runtime?: string };
      }>;
    };
    expect(empFile.version).toBe(1);
    const t1Employees = empFile.employees.filter((e) => e.teamAgentId === 'agent-qa-t1');
    const t2Employees = empFile.employees.filter((e) => e.teamAgentId === 'agent-qa-t2');
    expect(t1Employees).toHaveLength(4);
    expect(t2Employees).toHaveLength(1);
    expect(t2Employees[0].name).toBe(t1Employees[0].name); // same-name regression across T1/T2

    const runtimes = new Set(
      empFile.employees.map((e) => e.defaultTarget?.runtime).filter(Boolean),
    );
    expect(runtimes).toEqual(new Set(['builtin', 'claude-code', 'codex', 'antigravity']));
    // One employee intentionally omits defaultTarget to test inherit behavior
    expect(t1Employees.some((e) => e.defaultTarget === undefined)).toBe(true);

    // 3. sessions.json + V2 transcripts valid under real decodeTranscript()
    const sessions = JSON.parse(readFileSync(join(targetDir, 'sessions.json'), 'utf8')) as Array<{
      id: string;
      runtime?: string;
      continuationOf?: { deferred?: boolean };
    }>;
    expect(result.counts.unclosedStreamingSessions).toBe(UNCLOSED_STREAMING_SESSION_COUNT);
    expect(result.counts.activeExcludedSessions).toBe(ACTIVE_EXCLUDED_SESSION_COUNT);
    expect(sessions.length).toBe(5 + UNCLOSED_STREAMING_SESSION_COUNT + ACTIVE_EXCLUDED_SESSION_COUNT);
    expect(sessions.find((s) => s.id === 'sess-qa-agy-deferred')?.continuationOf?.deferred).toBe(true);

    // Decode tool-heavy session with real codec and verify 38 Bash calls + mixed calls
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

    // Decode first and 70th unclosed streaming session and verify transcriptState === 'streaming'
    for (const staleId of ['sess-qa-stale-001', 'sess-qa-stale-070', 'sess-qa-active-excl-01']) {
      const raw = readFileSync(join(targetDir, 'sessions-v2', `${staleId}.jsonl`), 'utf8');
      const decoded = decodeTranscript(raw, staleId);
      expect(decoded.tail).toBe('clean');
      const msgs = transcriptMessages(decoded.projection);
      expect(msgs.some((m) => m.transcriptState === 'streaming')).toBe(true);
    }

    // 4. Special workspace files (#262 / #265)
    expect(existsSync(result.specialFiles.docxPath)).toBe(true);
    expect(existsSync(result.specialFiles.pdfPath)).toBe(true);
    expect(statSync(result.specialFiles.sameNameDir).isDirectory()).toBe(true);
    expect(statSync(result.specialFiles.largeTextPath).size).toBe(LARGE_TEXT_SAMPLE_BYTES);
  });
});
