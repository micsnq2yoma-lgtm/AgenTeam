import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import {
  acquireEmployeeResetLease,
  markInboxRequestDispatched,
  markInboxRequestSettled,
  readInboxRequestRecord,
  registerInboxRequest,
} from './delivery-guard';

const tempDirs: string[] = [];
const children: ChildProcess[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agenteam-d4-process-'));
  tempDirs.push(dir);
  return dir;
}

function seedEmployee(dir: string, employeeId: string, sessionId: string): void {
  writeFileSync(join(dir, 'employees.json'), JSON.stringify({
    version: 1,
    employees: [{
      id: employeeId,
      teamAgentId: 'team-1',
      name: employeeId,
      activeSessionId: sessionId,
      archivedSessionIds: [],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    }],
    deletedEmployeeIds: [],
    deletedSessionIds: [],
  }, null, 2), 'utf8');
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify([{
    id: sessionId,
    agentDir: join(dir, 'workspace'),
    title: sessionId,
    createdAt: '2026-12-17T00:00:00.000Z',
    lastActiveAt: '2026-12-17T00:00:00.000Z',
    employeeId,
  }], null, 2), 'utf8');
}

const CHILD_SCRIPT = `
import { existsSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const guard = await import(pathToFileURL(process.env.D4_GUARD_PATH).href);
const dataDir = process.env.D4_DATA_DIR;
const signal = process.env.D4_CHILD_SIGNAL;
const mode = process.env.D4_CHILD_MODE;

function writeSignal(value) {
  writeFileSync(signal, JSON.stringify(value), 'utf8');
}

if (mode === 'hold-lease') {
  const gate = await guard.acquireEmployeeResetLease(process.env.D4_CHILD_EMPLOYEE, {
    homeDir: dataDir,
    leaseMs: Number(process.env.D4_LEASE_MS),
    heartbeatMs: Number(process.env.D4_HEARTBEAT_MS),
    lockTimeoutMs: 800,
  });
  writeSignal({ ok: gate.ok, code: gate.ok ? null : gate.code });
  if (!gate.ok) process.exit(2);
  const release = process.env.D4_CHILD_RELEASE;
  const deadline = Date.now() + 8000;
  while (!existsSync(release) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await gate.lease.release();
  process.exit(0);
}

if (mode === 'hold-until-killed') {
  const gate = await guard.acquireEmployeeResetLease(process.env.D4_CHILD_EMPLOYEE, {
    homeDir: dataDir,
    leaseMs: Number(process.env.D4_LEASE_MS),
    heartbeatMs: Number(process.env.D4_HEARTBEAT_MS),
    lockTimeoutMs: 800,
  });
  writeSignal({ ok: gate.ok, code: gate.ok ? null : gate.code });
  if (!gate.ok) process.exit(2);
  setInterval(() => {}, 1000);
} else if (mode === 'admin-replay') {
  process.env.AGENTEAM_MANAGEMENT_PORT = process.env.D4_MGMT_PORT;
  const admin = await import(pathToFileURL(process.env.D4_ADMIN_PATH).href);
  const result = await admin.handleAdminInbox('', {
    toSessionId: process.env.D4_TO_SESSION,
    prompt: 'work',
    replyBack: false,
    messageId: process.env.D4_MESSAGE_ID,
  }, 'external-cli');
  writeSignal({ status: result.status, response: result.response });
  process.exit(0);
} else if (mode === 'try-register') {
  const result = guard.registerInboxRequest({
    messageId: process.env.D4_MESSAGE_ID,
    fromSessionId: null,
    toSessionId: process.env.D4_TO_SESSION,
    sourceKind: 'external-cli',
    replyBack: true,
    caller: { kind: 'external-cli' },
  }, { homeDir: dataDir, lockTimeoutMs: 400 });
  writeSignal(result);
  process.exit(0);
}
`;

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function assertSyntheticSpawnIsolation(env: Record<string, string>): void {
  const dataDir = resolve(env.D4_DATA_DIR ?? '');
  const tempRoot = resolve(tmpdir());
  const realHome = resolve(homedir());
  const realDataRoots = [
    join(realHome, '.agenteam'),
    process.env.AGENTEAM_DATA_DIR,
    process.env.AGENTEAM_CONFIG_DIR,
    process.env.AGENTEAM_HOME,
  ].filter((value): value is string => Boolean(value?.trim())).map((value) => resolve(value));
  if (!isInside(tempRoot, dataDir) || !basename(dataDir).startsWith('agenteam-d4-process-')) {
    throw new Error(`refusing to spawn child outside synthetic temp dir: ${dataDir}`);
  }
  for (const realRoot of realDataRoots) {
    if (dataDir === realRoot || isInside(realRoot, dataDir)) {
      throw new Error(`refusing to spawn child inside real data root: ${realRoot}`);
    }
  }
  if (!isInside(dataDir, env.D4_CHILD_SCRIPT ?? '')) {
    throw new Error('refusing to spawn child script outside synthetic temp dir');
  }
  if (!isInside(dataDir, env.D4_CHILD_SIGNAL ?? '')) {
    throw new Error('refusing to spawn child signal outside synthetic temp dir');
  }
  if (env.D4_CHILD_RELEASE && !isInside(dataDir, env.D4_CHILD_RELEASE)) {
    throw new Error('refusing to spawn child release path outside synthetic temp dir');
  }
  const expectedGuard = resolve(process.cwd(), 'src', 'server', 'inbox', 'delivery-guard.ts');
  if (resolve(env.D4_GUARD_PATH ?? '') !== expectedGuard) {
    throw new Error(`unexpected guard module for child: ${env.D4_GUARD_PATH}`);
  }
  if (env.AGENTEAM_DATA_DIR && resolve(env.AGENTEAM_DATA_DIR) !== dataDir) {
    throw new Error('child AGENTEAM_DATA_DIR must equal the synthetic temp data dir');
  }
  if (env.D4_MGMT_PORT && !/^[1-9][0-9]{0,4}$/.test(env.D4_MGMT_PORT)) {
    throw new Error(`invalid synthetic loopback management port: ${env.D4_MGMT_PORT}`);
  }
  if (env.D4_ADMIN_PATH) {
    const expectedAdmin = resolve(process.cwd(), 'src', 'server', 'inbox', 'admin-handler.ts');
    if (resolve(env.D4_ADMIN_PATH) !== expectedAdmin) {
      throw new Error(`unexpected admin module for child: ${env.D4_ADMIN_PATH}`);
    }
  }
}

function spawnChild(env: Record<string, string>): {
  child: ChildProcess;
  stderr: () => string;
  exit: Promise<number | null>;
} {
  assertSyntheticSpawnIsolation(env);
  const nodePath = process.execPath;
  const tsxCli = resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  // Never let the child inherit live product data/management endpoints; all
  // guard/admin calls use the explicit synthetic temp homeDir.
  for (const key of [
    'AGENTEAM_DATA_DIR',
    'AGENTEAM_CONFIG_DIR',
    'AGENTEAM_HOME',
    'AGENTEAM_MANAGEMENT_PORT',
    'AGENTEAM_SESSION_ID',
    'AGENTEAM_QA_SANDBOX',
  ]) {
    delete childEnv[key];
  }
  // Explicit synthetic values are applied only after inherited live env is stripped.
  Object.assign(childEnv, env);
  const child = spawn(nodePath, [tsxCli, env.D4_CHILD_SCRIPT], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  const exit = new Promise<number | null>((resolveExit) => {
    child.on('exit', (code) => resolveExit(code));
    child.on('error', () => resolveExit(null));
  });
  return { child, stderr: () => stderr, exit };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForSignal(
  filePath: string,
  child: ChildProcess,
  stderr: () => string,
  timeoutMs = 8000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim()) {
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // File may still be mid-write; retry until timeout.
        }
      }
    }
    if (child.exitCode !== null) {
      throw new Error(`child exited early code=${child.exitCode} stderr=${stderr()}`);
    }
    await sleep(20);
  }
  throw new Error(`timed out waiting for child signal; stderr=${stderr()}`);
}

function writeChildScript(dir: string): string {
  const scriptPath = join(dir, 'd4-child.mts');
  writeFileSync(scriptPath, CHILD_SCRIPT, 'utf8');
  return scriptPath;
}

function baseChildEnv(dir: string): Record<string, string> {
  return {
    D4_CHILD_SCRIPT: writeChildScript(dir),
    D4_GUARD_PATH: resolve(process.cwd(), 'src', 'server', 'inbox', 'delivery-guard.ts'),
    D4_DATA_DIR: dir,
    D4_CHILD_SIGNAL: join(dir, 'child-signal.json'),
    D4_CHILD_RELEASE: join(dir, 'child-release'),
  };
}

function externalRequest(messageId: string, toSessionId: string) {
  return {
    messageId,
    fromSessionId: null,
    toSessionId,
    sourceKind: 'external-cli' as const,
    replyBack: true,
    caller: { kind: 'external-cli' as const },
  };
}

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill();
    } catch {
      // ignore cleanup failures
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ISS-027-03 real cross-process lease and durable registry', () => {
  it('blocks registration while a separate process heartbeat keeps its reset lease alive beyond leaseMs', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-b', 'sB');
    const env: Record<string, string> = {
      ...baseChildEnv(dir),
      D4_CHILD_MODE: 'hold-lease',
      D4_CHILD_EMPLOYEE: 'emp-b',
      D4_LEASE_MS: '300',
      D4_HEARTBEAT_MS: '40',
    };
    const { child, stderr, exit } = spawnChild(env);
    const signal = await waitForSignal(env.D4_CHILD_SIGNAL, child, stderr);
    expect(signal).toMatchObject({ ok: true });

    // Wait well past the initial leaseMs; heartbeat from the child process must
    // still make this lease live for the parent process.
    await sleep(520);
    const blocked = registerInboxRequest(externalRequest('m-cross-1', 'sB'), {
      homeDir: dir,
      lockTimeoutMs: 300,
    });
    expect(blocked).toMatchObject({ ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS' });
    expect(readInboxRequestRecord('m-cross-1', { homeDir: dir })).toBeNull();

    writeFileSync(env.D4_CHILD_RELEASE, 'release', 'utf8');
    const code = await exit;
    expect(code, stderr()).toBe(0);

    const allowed = registerInboxRequest(externalRequest('m-cross-1', 'sB'), { homeDir: dir });
    expect(allowed).toMatchObject({ ok: true });
    expect(readInboxRequestRecord('m-cross-1', { homeDir: dir })).toMatchObject({
      state: 'pending_dispatch',
      targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
    });
  }, 20000);

  it('reclaims a reset lease after the holding child process is killed and its lease expires', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-b', 'sB');
    const env: Record<string, string> = {
      ...baseChildEnv(dir),
      D4_CHILD_MODE: 'hold-until-killed',
      D4_CHILD_EMPLOYEE: 'emp-b',
      D4_LEASE_MS: '150',
      D4_HEARTBEAT_MS: '25',
    };
    const { child, stderr, exit } = spawnChild(env);
    const signal = await waitForSignal(env.D4_CHILD_SIGNAL, child, stderr);
    expect(signal).toMatchObject({ ok: true });

    child.kill();
    await exit;
    await sleep(260);

    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      leaseMs: 600,
      lockTimeoutMs: 900,
    });
    expect(gate).toMatchObject({ ok: true, previousSessionId: 'sB' });
    if (gate.ok) await gate.lease.release();
  }, 20000);

  it('blocks a child process request while this process holds and renews the reset lease', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-b', 'sB');
    const gate = await acquireEmployeeResetLease('emp-b', {
      homeDir: dir,
      leaseMs: 300,
      heartbeatMs: 40,
      lockTimeoutMs: 800,
    });
    expect(gate).toMatchObject({ ok: true, previousSessionId: 'sB' });
    if (!gate.ok) return;

    const env: Record<string, string> = {
      ...baseChildEnv(dir),
      D4_CHILD_MODE: 'try-register',
      D4_CHILD_EMPLOYEE: 'emp-b',
      D4_MESSAGE_ID: 'm-cross-child',
      D4_TO_SESSION: 'sB',
    };
    const first = spawnChild(env);
    const firstSignal = await waitForSignal(env.D4_CHILD_SIGNAL, first.child, first.stderr);
    expect(firstSignal).toMatchObject({ ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS' });
    await first.exit;

    // Cross leaseMs boundary: heartbeat in this process must keep the lease live.
    await sleep(450);

    const signalPath = join(dir, 'child-signal-2.json');
    const second = spawnChild({ ...env, D4_CHILD_SIGNAL: signalPath });
    const secondSignal = await waitForSignal(signalPath, second.child, second.stderr);
    expect(secondSignal).toMatchObject({ ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS' });
    await second.exit;

    await gate.lease.release();

    const thirdSignalPath = join(dir, 'child-signal-3.json');
    const third = spawnChild({ ...env, D4_CHILD_SIGNAL: thirdSignalPath });
    const thirdSignal = await waitForSignal(thirdSignalPath, third.child, third.stderr);
    expect(thirdSignal).toMatchObject({ ok: true });
    await third.exit;

    const record = readInboxRequestRecord('m-cross-child', { homeDir: dir });
    expect(record).toMatchObject({ state: 'pending_dispatch' });
    expect(record?.targetOwner).toMatchObject({ employeeId: 'emp-b', activeSessionId: 'sB' });
  }, 25000);

  it('persists child-registered pending requests across process exit and cold reads, then settles durably', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-b', 'sB');
    const env: Record<string, string> = {
      ...baseChildEnv(dir),
      D4_CHILD_MODE: 'try-register',
      D4_CHILD_EMPLOYEE: 'emp-b',
      D4_MESSAGE_ID: 'm-cold-1',
      D4_TO_SESSION: 'sB',
    };
    const { child, stderr, exit } = spawnChild(env);
    const signal = await waitForSignal(env.D4_CHILD_SIGNAL, child, stderr);
    expect(signal).toMatchObject({ ok: true });
    expect(await exit).toBe(0);
    child.kill();

    // Fresh parent process (this test process) reads only disk artifacts.
    const cold = readInboxRequestRecord('m-cold-1', { homeDir: dir });
    expect(cold).toMatchObject({
      state: 'pending_dispatch',
      targetOwner: { employeeId: 'emp-b', teamAgentId: 'team-1', activeSessionId: 'sB' },
    });
    const blocked = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(blocked).toMatchObject({ ok: false, code: 'INBOX_IN_FLIGHT' });
    if (!blocked.ok) {
      expect((blocked.pendingRequests ?? []).map((item) => item.messageId)).toEqual(['m-cold-1']);
    }

    // Terminal settlement persists across another cold read and unblocks reset.
    expect(markInboxRequestSettled('m-cold-1', 'replied', { homeDir: dir })).toMatchObject({
      state: 'replied',
    });
    expect(readInboxRequestRecord('m-cold-1', { homeDir: dir })).toMatchObject({ state: 'replied' });
    const lease = await acquireEmployeeResetLease('emp-b', { homeDir: dir });
    expect(lease).toMatchObject({ ok: true, previousSessionId: 'sB' });
    if (lease.ok) await lease.lease.release();
  }, 20000);

  it('replays a cold persisted request through admin-handler in a restarted process without HTTP wake or writes', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-b', 'sB');
    const messageId = 'm-cold-admin-replay';
    const reg = registerInboxRequest({
      ...externalRequest(messageId, 'sB'),
      replyBack: false,
    }, { homeDir: dir });
    expect(reg).toMatchObject({ ok: true });
    expect(markInboxRequestDispatched(messageId, 'accepted', { homeDir: dir })).toMatchObject({
      state: 'accepted_no_reply',
    });
    const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
    const before = readFileSync(recordFile, 'utf8');

    let deliveryHits = 0;
    const server = createServer((_req, res) => {
      deliveryHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, outcome: { status: 'accepted' } }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const port = (server.address() as AddressInfo).port;
      const env: Record<string, string> = {
        ...baseChildEnv(dir),
        AGENTEAM_DATA_DIR: dir,
        D4_CHILD_MODE: 'admin-replay',
        D4_ADMIN_PATH: resolve(process.cwd(), 'src', 'server', 'inbox', 'admin-handler.ts'),
        D4_MGMT_PORT: String(port),
        D4_TO_SESSION: 'sB',
        D4_MESSAGE_ID: messageId,
      };
      const { child, stderr, exit } = spawnChild(env);
      const signal = await waitForSignal(env.D4_CHILD_SIGNAL, child, stderr, 15000);
      expect(signal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await exit).toBe(0);
      expect(deliveryHits).toBe(0);
      expect(readFileSync(recordFile, 'utf8')).toBe(before);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      });
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 25000);
});
