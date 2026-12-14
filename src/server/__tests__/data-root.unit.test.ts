import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  assertNotRealUserDataDir,
  DataRootConfigError,
  getRealUserAgenteamDataDir,
  isQaSandboxMode,
  resolveAgenteamDataDir,
  resolveAgenteamDataPath,
} from '../utils/data-root';
import {
  acquireCrossProcessSessionWriteLease,
  activateSessionTranscript,
  createSession,
  getAllSessionMetadata,
  releaseSessionTranscriptForBinding,
} from '../SessionStore';

const DATA_ROOT_ENV_KEYS = [
  'AGENTEAM_DATA_DIR',
  'AGENTEAM_CONFIG_DIR',
  'AGENTEAM_HOME',
  'AGENTEAM_QA_SANDBOX',
  'HOME',
  'USERPROFILE',
] as const;

function collectSourceFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(fullPath);
        continue;
      }
      if (!/\.(ts|js|mjs|cjs)$/.test(entry.name)) continue;
      if (/\.(test|spec)\.(ts|js|mjs|cjs)$/.test(entry.name)) continue;
      out.push(fullPath);
    }
  };
  walk(rootDir);
  return out;
}

describe('data-root single source of truth (ISS-022 Q-03)', () => {
  const tempDirs: string[] = [];
  const tempLinks: string[] = [];
  const savedEnv: Record<string, string | undefined> = {};

  for (const key of DATA_ROOT_ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }

  afterEach(() => {
    for (const key of DATA_ROOT_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    while (tempLinks.length > 0) {
      const link = tempLinks.pop()!;
      try {
        unlinkSync(link);
      } catch {
        // Already removed or cleaned with parent directory.
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createDirLink(targetDir: string, linkPath: string): void {
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    tempLinks.push(linkPath);
  }

  it('resolves env precedence (AGENTEAM_DATA_DIR > AGENTEAM_CONFIG_DIR > AGENTEAM_HOME) and allows identical values', () => {
    const dirA = makeTempDir('agenteam-data-root-a-');
    expect(resolveAgenteamDataDir({ AGENTEAM_HOME: dirA })).toBe(resolve(dirA));
    expect(resolveAgenteamDataDir({ AGENTEAM_CONFIG_DIR: dirA })).toBe(resolve(dirA));
    expect(resolveAgenteamDataDir({ AGENTEAM_DATA_DIR: dirA })).toBe(resolve(dirA));
    expect(
      resolveAgenteamDataDir({
        AGENTEAM_DATA_DIR: dirA,
        AGENTEAM_CONFIG_DIR: `${dirA}${process.platform === 'win32' ? '\\' : '/'}`,
        AGENTEAM_HOME: dirA,
      }),
    ).toBe(resolve(dirA));
    expect(resolveAgenteamDataPath('sessions-v2', 's1.jsonl')).toBe(
      join(resolveAgenteamDataDir(), 'sessions-v2', 's1.jsonl'),
    );
  });

  it('fails closed when multiple data-root env vars point to different directories', () => {
    const dirA = makeTempDir('agenteam-conflict-a-');
    const dirB = makeTempDir('agenteam-conflict-b-');

    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_DATA_DIR: dirA,
        AGENTEAM_CONFIG_DIR: dirB,
      }),
    ).toThrow(/Conflicting AgenTeam data directory/i);

    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_CONFIG_DIR: dirA,
        AGENTEAM_HOME: dirB,
      }),
    ).toThrow(/Conflicting AgenTeam data directory/i);
  });

  it('enforces QA sandbox fail-closed isolation invariants', () => {
    const sandboxDir = makeTempDir('agenteam-qa-sandbox-');
    const realDataDir = getRealUserAgenteamDataDir();

    expect(isQaSandboxMode({ AGENTEAM_QA_SANDBOX: '1' })).toBe(true);
    expect(isQaSandboxMode({})).toBe(false);

    // Valid isolated sandbox succeeds.
    expect(
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: sandboxDir,
      }),
    ).toBe(resolve(sandboxDir));

    // Missing AGENTEAM_DATA_DIR in sandbox mode throws.
    expect(() => resolveAgenteamDataDir({ AGENTEAM_QA_SANDBOX: '1' })).toThrow(
      /requires AGENTEAM_DATA_DIR/i,
    );

    // Relative path in sandbox mode throws.
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: './relative-sandbox',
      }),
    ).toThrow(/absolute AGENTEAM_DATA_DIR/i);

    // Real ~/.agenteam itself throws (also case-varied on Windows).
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: realDataDir,
      }),
    ).toThrow(/must not overlap real user data directory/i);

    if (process.platform === 'win32') {
      expect(() =>
        resolveAgenteamDataDir({
          AGENTEAM_QA_SANDBOX: '1',
          AGENTEAM_DATA_DIR: realDataDir.toUpperCase(),
        }),
      ).toThrow(/must not overlap real user data directory/i);
    }

    // Subdirectory inside real ~/.agenteam throws.
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: join(realDataDir, 'nested-sandbox'),
      }),
    ).toThrow(/must not overlap real user data directory/i);

    // Ancestor containing real ~/.agenteam (user home) throws.
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: homedir(),
      }),
    ).toThrow(/must not overlap real user data directory/i);
  });

  it('blocks writes targeting real ~/.agenteam via assertNotRealUserDataDir in sandbox mode', () => {
    const sandboxDir = makeTempDir('agenteam-qa-guard-');
    const realDataDir = getRealUserAgenteamDataDir();
    const env = { AGENTEAM_QA_SANDBOX: '1', AGENTEAM_DATA_DIR: sandboxDir };

    expect(() => assertNotRealUserDataDir(join(sandboxDir, 'sessions.json'), { env })).not.toThrow();
    expect(() => assertNotRealUserDataDir(join(realDataDir, 'sessions.json'), { env })).toThrow(
      /Blocked access to real user AgenTeam data directory/i,
    );
  });

  it('blocks nonexistent subdirectories behind a symlink/junction pointing at real ~/.agenteam (ancestor realpath guard)', () => {
    const fakeHome = makeTempDir('agenteam-fake-home-');
    const fakeRealAgenteam = join(fakeHome, '.agenteam');
    mkdirSync(fakeRealAgenteam, { recursive: true });

    const linkParent = makeTempDir('agenteam-link-parent-');
    const linkToReal = join(linkParent, 'alias-agenteam');
    createDirLink(fakeRealAgenteam, linkToReal);

    const validSandbox = makeTempDir('agenteam-valid-sandbox-');

    // Point HOME/USERPROFILE at our synthetic home so real ~/.agenteam is never touched.
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    expect(getRealUserAgenteamDataDir()).toBe(resolve(fakeRealAgenteam));

    // AGENTEAM_DATA_DIR pointing at a nonexistent child under a symlink to real ~/.agenteam MUST fail closed.
    const nonexistentChild = join(linkToReal, 'nonexistent-child');
    expect(existsSync(nonexistentChild)).toBe(false);
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: nonexistentChild,
      }),
    ).toThrow(DataRootConfigError);
    expect(() =>
      resolveAgenteamDataDir({
        AGENTEAM_QA_SANDBOX: '1',
        AGENTEAM_DATA_DIR: join(nonexistentChild, 'nested-deeper'),
      }),
    ).toThrow(/must not overlap real user data directory/i);

    // assertNotRealUserDataDir on a nonexistent file under the symlink MUST also fail closed.
    const nonexistentFile = join(linkToReal, 'nonexistent-file.json');
    expect(existsSync(nonexistentFile)).toBe(false);
    expect(() =>
      assertNotRealUserDataDir(nonexistentFile, {
        env: { AGENTEAM_QA_SANDBOX: '1', AGENTEAM_DATA_DIR: validSandbox },
      }),
    ).toThrow(DataRootConfigError);
    expect(() =>
      assertNotRealUserDataDir(nonexistentFile, {
        env: { AGENTEAM_QA_SANDBOX: '1', AGENTEAM_DATA_DIR: validSandbox },
      }),
    ).toThrow(/Blocked access to real user AgenTeam data directory/i);
  });

  it('enforces assertNotRealUserDataDir along production write paths (resolveAgenteamDataPath and SessionStore)', async () => {
    const fakeHome = makeTempDir('agenteam-prod-home-');
    const fakeRealAgenteam = join(fakeHome, '.agenteam');
    const fakeRealSessionsV2 = join(fakeRealAgenteam, 'sessions-v2');
    mkdirSync(fakeRealSessionsV2, { recursive: true });

    const sandboxDir = makeTempDir('agenteam-prod-sandbox-');
    // Plant a symlinked sessions-v2 inside the otherwise valid sandbox pointing at real ~/.agenteam/sessions-v2.
    createDirLink(fakeRealSessionsV2, join(sandboxDir, 'sessions-v2'));

    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    delete process.env.AGENTEAM_CONFIG_DIR;
    delete process.env.AGENTEAM_HOME;
    process.env.AGENTEAM_QA_SANDBOX = '1';
    process.env.AGENTEAM_DATA_DIR = sandboxDir;

    // 1. Production helper resolveAgenteamDataPath rejects sandbox escape into real ~/.agenteam.
    expect(() => resolveAgenteamDataPath('sessions-v2', 'escaped.jsonl')).toThrow(DataRootConfigError);

    // 2. SessionStore cross-process write lease fails closed before touching real ~/.agenteam/sessions-v2.
    const leaseSessionId = '11111111-1111-4111-8111-111111111111';
    expect(() => acquireCrossProcessSessionWriteLease(leaseSessionId)).toThrow(DataRootConfigError);
    expect(readdirSync(fakeRealSessionsV2)).toEqual([]);

    // 3. SessionStore V2 session creation/write path fails closed before creating any JSONL in real ~/.agenteam.
    await expect(createSession('/work/sandbox-escape-test')).rejects.toThrow(DataRootConfigError);
    expect(readdirSync(fakeRealSessionsV2)).toEqual([]);
  });

  it('switches SessionStore disk location dynamically when AGENTEAM_DATA_DIR changes after import', async () => {
    const dirA = makeTempDir('agenteam-dynamic-store-a-');
    const dirB = makeTempDir('agenteam-dynamic-store-b-');

    delete process.env.AGENTEAM_CONFIG_DIR;
    delete process.env.AGENTEAM_HOME;
    delete process.env.AGENTEAM_QA_SANDBOX;

    const persistSessionInActiveDataDir = async (agentDir: string) => {
      const created = await createSession(agentDir);
      const transcript = await activateSessionTranscript(created.id);
      expect(transcript).toBeDefined();
      transcript!.writer.observe({
        kind: 'message-create',
        message: {
          id: `msg-${created.id}`,
          role: 'user',
          timestamp: '2026-12-14T10:00:00.000Z',
          content: 'hello',
        },
      });
      expect(await transcript!.writer.flush()).toBe(true);
      await releaseSessionTranscriptForBinding(created.id);
      return created;
    };

    process.env.AGENTEAM_DATA_DIR = dirA;
    const sessionA = await persistSessionInActiveDataDir('/work/project-a');
    expect(existsSync(join(dirA, 'sessions.json'))).toBe(true);
    expect(existsSync(join(dirA, 'sessions-v2', `${sessionA.id}.jsonl`))).toBe(true);
    expect(existsSync(join(dirB, 'sessions.json'))).toBe(false);

    // Switch AGENTEAM_DATA_DIR dynamically in the SAME loaded module instance.
    process.env.AGENTEAM_DATA_DIR = dirB;
    expect(getAllSessionMetadata().map((s) => s.id)).not.toContain(sessionA.id);

    const sessionB = await persistSessionInActiveDataDir('/work/project-b');
    expect(existsSync(join(dirB, 'sessions.json'))).toBe(true);
    expect(existsSync(join(dirB, 'sessions-v2', `${sessionB.id}.jsonl`))).toBe(true);
    expect(existsSync(join(dirA, 'sessions-v2', `${sessionB.id}.jsonl`))).toBe(false);
    expect(getAllSessionMetadata().map((s) => s.id)).toContain(sessionB.id);
    expect(getAllSessionMetadata().map((s) => s.id)).not.toContain(sessionA.id);

    // Switch back to dirA and confirm sessionA is still cleanly readable.
    process.env.AGENTEAM_DATA_DIR = dirA;
    expect(getAllSessionMetadata().map((s) => s.id)).toContain(sessionA.id);
    expect(getAllSessionMetadata().map((s) => s.id)).not.toContain(sessionB.id);
  });

  it('static source gate: prevents direct homedir()+.agenteam hardcoding regressions in src/server', () => {
    const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const allowedRelPaths = new Set([
      'utils/data-root.ts',
      // Generated standalone CLI launcher script template honors AGENTEAM_DATA_DIR first.
      'utils/cli-tools-registry.ts',
      // Pure JS OpenClaw shim honors AGENTEAM_DATA_DIR first.
      'plugin-bridge/sdk-shim/plugin-sdk/infra-runtime.js',
    ]);

    const offenders: string[] = [];
    for (const filePath of collectSourceFiles(serverRoot)) {
      const rel = relative(serverRoot, filePath).replace(/\\/g, '/');
      if (allowedRelPaths.has(rel)) continue;
      const content = readFileSync(filePath, 'utf8');
      if (/homedir\s*\(\s*\)[\s\S]{0,60}['"]\.agenteam['"]/.test(content)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
