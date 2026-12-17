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

function seedEmployees(
  dir: string,
  employees: Array<{ employeeId: string; sessionId: string }>,
  standaloneSessions: string[] = [],
): void {
  const now = '2026-12-17T00:00:00.000Z';
  writeFileSync(join(dir, 'employees.json'), JSON.stringify({
    version: 1,
    employees: employees.map(({ employeeId, sessionId }) => ({
      id: employeeId,
      teamAgentId: 'team-1',
      name: employeeId,
      activeSessionId: sessionId,
      archivedSessionIds: [],
      createdAt: now,
      updatedAt: now,
    })),
    deletedEmployeeIds: [],
    deletedSessionIds: [],
  }, null, 2), 'utf8');
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify([
    ...employees.map(({ employeeId, sessionId }) => ({
      id: sessionId,
      agentDir: join(dir, 'workspace'),
      title: sessionId,
      createdAt: now,
      lastActiveAt: now,
      employeeId,
    })),
    ...standaloneSessions.map((sessionId) => ({
      id: sessionId,
      agentDir: join(dir, 'workspace'),
      title: sessionId,
      createdAt: now,
      lastActiveAt: now,
    })),
  ], null, 2), 'utf8');
}

function seedEmployee(dir: string, employeeId: string, sessionId: string): void {
  seedEmployees(dir, [{ employeeId, sessionId }]);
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

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function waitForFileSync(filePath, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) {
    Atomics.wait(sleepBuffer, 0, 0, 10);
  }
  if (!existsSync(filePath)) throw new Error('timed out waiting for ' + filePath);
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
} else if (mode === 'admin-send') {
  process.env.AGENTEAM_MANAGEMENT_PORT = process.env.D4_MGMT_PORT;
  if (process.env.D4_PAUSE_ON_MISSING === '1') {
    process.env.VITEST = '1';
    const pauseSignal = process.env.D4_PAUSE_SIGNAL;
    const continueFile = process.env.D4_CONTINUE_FILE;
    const pauseHook = (messageId) => {
      writeFileSync(pauseSignal, JSON.stringify({ paused: true, messageId }), 'utf8');
      waitForFileSync(continueFile);
    };
    if (process.env.D4_PAUSE_POINT === 'pre-lock') {
      guard.__setInboxRegistrationPreLockHookForTest(pauseHook);
    } else {
      guard.__setInboxRegistrationReadMissingHookForTest(pauseHook);
    }
  }
  const admin = await import(pathToFileURL(process.env.D4_ADMIN_PATH).href);
  const sourceKind = process.env.D4_SOURCE_KIND || 'external-cli';
  const body = {
    toSessionId: process.env.D4_TO_SESSION,
    prompt: process.env.D4_PROMPT || 'work',
    replyBack: process.env.D4_REPLY_BACK === '0' ? false : true,
    messageId: process.env.D4_MESSAGE_ID,
    ...(process.env.D4_EXPECTED_OWNER
      ? { expectedOwnerEmployeeId: process.env.D4_EXPECTED_OWNER }
      : {}),
  };
  const result = await admin.handleAdminInbox(
    process.env.D4_CALLER_SESSION || '',
    body,
    sourceKind,
  );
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
  for (const key of ['D4_PAUSE_SIGNAL', 'D4_CONTINUE_FILE'] as const) {
    const value = env[key];
    if (value && !isInside(dataDir, value)) {
      throw new Error(`refusing to spawn child ${key} path outside synthetic temp dir`);
    }
  }
  if (env.D4_PAUSE_ON_MISSING && env.D4_PAUSE_ON_MISSING !== '1') {
    throw new Error('invalid D4_PAUSE_ON_MISSING flag');
  }
  if (env.D4_PAUSE_POINT && env.D4_PAUSE_POINT !== 'read-missing' && env.D4_PAUSE_POINT !== 'pre-lock') {
    throw new Error('invalid D4_PAUSE_POINT value');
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

interface DeliveryRecord {
  messageId: string;
  toSessionId: string;
  text: string;
  replyBack: boolean;
  sourceKind: string;
  fromSessionId: string | null;
  fromLabel: string;
  eventSourceKind: string;
  eventSourceSessionId: string | null;
  eventSourceLabel: string;
  eventTargetSessionId: string;
  eventPayload: string;
  eventNotification: string;
}

function expectExternalDelivery(
  record: DeliveryRecord | undefined,
  expected: { messageId: string; toSessionId: string; text: string; replyBack: boolean },
): void {
  expect(record).toMatchObject({
    messageId: expected.messageId,
    toSessionId: expected.toSessionId,
    text: expected.text,
    replyBack: expected.replyBack,
    sourceKind: 'external-cli',
    fromSessionId: null,
    fromLabel: 'External CLI',
    eventSourceKind: 'external-cli',
    eventSourceSessionId: null,
    eventSourceLabel: 'External CLI',
    eventTargetSessionId: expected.toSessionId,
    eventPayload: expected.text,
    eventNotification: expected.replyBack ? 'auto' : 'none',
  });
}

async function startDeliveryServer(): Promise<{
  port: number;
  deliveries: DeliveryRecord[];
  close: () => Promise<void>;
}> {
  const deliveries: DeliveryRecord[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      let parsed: {
        message?: {
          messageId?: unknown;
          toSessionId?: unknown;
          text?: unknown;
          replyBack?: unknown;
          sourceKind?: unknown;
          fromSessionId?: unknown;
          fromLabel?: unknown;
          sessionEvent?: {
            sourceKind?: unknown;
            sourceSessionId?: unknown;
            sourceLabel?: unknown;
            targetSessionId?: unknown;
            payload?: unknown;
            sourceNotification?: unknown;
          };
        };
      } = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed;
      } catch {
        // Record the empty delivery below so assertion failures show a hit.
      }
      const message = parsed.message ?? {};
      const event = message.sessionEvent ?? {};
      deliveries.push({
        messageId: typeof message.messageId === 'string' ? message.messageId : '',
        toSessionId: typeof message.toSessionId === 'string' ? message.toSessionId : '',
        text: typeof message.text === 'string' ? message.text : '',
        replyBack: message.replyBack === true,
        sourceKind: typeof message.sourceKind === 'string' ? message.sourceKind : '',
        fromSessionId: typeof message.fromSessionId === 'string' ? message.fromSessionId : null,
        fromLabel: typeof message.fromLabel === 'string' ? message.fromLabel : '',
        eventSourceKind: typeof event.sourceKind === 'string' ? event.sourceKind : '',
        eventSourceSessionId: typeof event.sourceSessionId === 'string' ? event.sourceSessionId : null,
        eventSourceLabel: typeof event.sourceLabel === 'string' ? event.sourceLabel : '',
        eventTargetSessionId: typeof event.targetSessionId === 'string' ? event.targetSessionId : '',
        eventPayload: typeof event.payload === 'string' ? event.payload : '',
        eventNotification: typeof event.sourceNotification === 'string' ? event.sourceNotification : '',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        outcome: {
          status: 'delivered',
          message_id: typeof message.messageId === 'string' ? message.messageId : '',
        },
      }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    deliveries,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function adminSendEnv(
  dir: string,
  port: number,
  options: {
    toSessionId: string;
    messageId: string;
    prompt?: string;
    sourceKind?: 'external-cli' | 'internal-session';
    callerSession?: string;
    expectedOwner?: string;
    signalName: string;
    pause?: { signal: string; continueFile: string; point?: 'read-missing' | 'pre-lock' };
  },
): Record<string, string> {
  return {
    ...baseChildEnv(dir),
    AGENTEAM_DATA_DIR: dir,
    D4_CHILD_MODE: 'admin-send',
    D4_ADMIN_PATH: resolve(process.cwd(), 'src', 'server', 'inbox', 'admin-handler.ts'),
    D4_MGMT_PORT: String(port),
    D4_TO_SESSION: options.toSessionId,
    D4_MESSAGE_ID: options.messageId,
    D4_PROMPT: options.prompt ?? 'work',
    D4_SOURCE_KIND: options.sourceKind ?? 'external-cli',
    D4_CHILD_SIGNAL: join(dir, options.signalName),
    ...(options.callerSession ? { D4_CALLER_SESSION: options.callerSession } : {}),
    ...(options.expectedOwner ? { D4_EXPECTED_OWNER: options.expectedOwner } : {}),
    ...(options.pause
      ? {
          D4_PAUSE_ON_MISSING: '1',
          D4_PAUSE_POINT: options.pause.point ?? 'read-missing',
          D4_PAUSE_SIGNAL: options.pause.signal,
          D4_CONTINUE_FILE: options.pause.continueFile,
        }
      : {}),
  };
}

function adminReplayEnv(
  dir: string,
  port: number,
  toSessionId: string,
  messageId: string,
  signalName: string,
): Record<string, string> {
  return {
    ...baseChildEnv(dir),
    AGENTEAM_DATA_DIR: dir,
    D4_CHILD_MODE: 'admin-replay',
    D4_ADMIN_PATH: resolve(process.cwd(), 'src', 'server', 'inbox', 'admin-handler.ts'),
    D4_MGMT_PORT: String(port),
    D4_TO_SESSION: toSessionId,
    D4_MESSAGE_ID: messageId,
    D4_CHILD_SIGNAL: join(dir, signalName),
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

  it('serializes cross-process first registration of one messageId to two legal targets without overwrite or misdelivery', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ]);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-race-targets';
      const continueFile = join(dir, 'race-continue');
      const pauseA = join(dir, 'pause-a.json');
      const pauseB = join(dir, 'pause-b.json');
      const envA = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'work-to-a',
        signalName: 'child-a.json',
        pause: { signal: pauseA, continueFile },
      });
      const envB = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sB',
        messageId,
        prompt: 'work-to-b',
        signalName: 'child-b.json',
        pause: { signal: pauseB, continueFile },
      });
      const first = spawnChild(envA);
      const pauseSignalA = await waitForSignal(pauseA, first.child, first.stderr);
      expect(pauseSignalA).toMatchObject({ paused: true, messageId });
      // Only spawn the second independent process after the first has read a
      // missing record and paused, so both are inside the write window together.
      const second = spawnChild(envB);
      const pauseSignalB = await waitForSignal(pauseB, second.child, second.stderr);
      expect(pauseSignalB).toMatchObject({ paused: true, messageId });

      // Both processes observed no registry record; release them together.
      writeFileSync(continueFile, 'go', 'utf8');

      const signalA = await waitForSignal(envA.D4_CHILD_SIGNAL, first.child, first.stderr);
      const signalB = await waitForSignal(envB.D4_CHILD_SIGNAL, second.child, second.stderr);
      expect(await first.exit).toBe(0);
      expect(await second.exit).toBe(0);

      const aWon = signalA.status === 200;
      const winnerSignal = aWon ? signalA : signalB;
      const loserSignal = aWon ? signalB : signalA;
      const winnerTarget = aWon ? 'sA' : 'sB';
      const winnerEmployee = aWon ? 'emp-a' : 'emp-b';
      const winnerPrompt = aWon ? 'work-to-a' : 'work-to-b';

      expect(winnerSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(loserSignal.status).toBe(409);
      expect(loserSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'MESSAGE_ID_CONFLICT' },
      });

      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: winnerTarget,
        text: winnerPrompt,
        replyBack: false,
      });

      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBeforeRestart = readFileSync(recordFile, 'utf8');
      expect(persistedBeforeRestart).not.toContain('work-to-a');
      expect(persistedBeforeRestart).not.toContain('work-to-b');
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: winnerTarget,
        targetOwner: { employeeId: winnerEmployee, activeSessionId: winnerTarget },
        replyBack: false,
      });

      // Cold replay in fresh processes returns the winner receipt once and
      // rejects the losing target without overwriting the record or delivering.
      const winnerReplayEnv = adminReplayEnv(dir, delivery.port, winnerTarget, messageId, 'winner-replay.json');
      const winnerReplay = spawnChild(winnerReplayEnv);
      const winnerReplaySignal = await waitForSignal(
        winnerReplayEnv.D4_CHILD_SIGNAL,
        winnerReplay.child,
        winnerReplay.stderr,
      );
      expect(winnerReplaySignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await winnerReplay.exit).toBe(0);

      const loserReplayEnv = adminReplayEnv(dir, delivery.port, aWon ? 'sB' : 'sA', messageId, 'loser-replay.json');
      const loserReplay = spawnChild(loserReplayEnv);
      const loserReplaySignal = await waitForSignal(
        loserReplayEnv.D4_CHILD_SIGNAL,
        loserReplay.child,
        loserReplay.stderr,
      );
      expect(loserReplaySignal.status).toBe(409);
      expect(loserReplaySignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'MESSAGE_ID_CONFLICT' },
      });
      expect(await loserReplay.exit).toBe(0);

      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBeforeRestart);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: winnerTarget,
        targetOwner: { employeeId: winnerEmployee, activeSessionId: winnerTarget },
      });
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('serializes concurrent identical requests to a non-employee target into one admission and delivery', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ employeeId: 'emp-a', sessionId: 'sA' }], ['sC']);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-race-standalone';
      const continueFile = join(dir, 'race-continue');
      const pauseA = join(dir, 'pause-a.json');
      const pauseB = join(dir, 'pause-b.json');
      const envA = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'same-standalone-request',
        signalName: 'child-a.json',
        pause: { signal: pauseA, continueFile },
      });
      const envB = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'same-standalone-request',
        signalName: 'child-b.json',
        pause: { signal: pauseB, continueFile },
      });
      const first = spawnChild(envA);
      const pauseSignalA = await waitForSignal(pauseA, first.child, first.stderr);
      expect(pauseSignalA).toMatchObject({ paused: true, messageId });
      const second = spawnChild(envB);
      const pauseSignalB = await waitForSignal(pauseB, second.child, second.stderr);
      expect(pauseSignalB).toMatchObject({ paused: true, messageId });

      writeFileSync(continueFile, 'go', 'utf8');

      const signalA = await waitForSignal(envA.D4_CHILD_SIGNAL, first.child, first.stderr);
      const signalB = await waitForSignal(envB.D4_CHILD_SIGNAL, second.child, second.stderr);
      expect(await first.exit).toBe(0);
      expect(await second.exit).toBe(0);

      for (const signal of [signalA, signalB]) {
        if (signal.status === 200) {
          expect(signal.response).toMatchObject({
            delivered: true,
            messageId,
            replyBack: false,
          });
        } else {
          expect(signal.status).toBe(502);
          expect(signal.response).toMatchObject({
            delivered: false,
            unconfirmed: true,
            messageId,
            error: { code: 'admission_unconfirmed' },
          });
        }
      }
      expect([signalA.status, signalB.status]).toContain(200);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sC',
        text: 'same-standalone-request',
        replyBack: false,
      });

      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBeforeRestart = readFileSync(recordFile, 'utf8');
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sC',
        targetOwner: null,
        replyBack: false,
      });

      const replayEnv = adminReplayEnv(dir, delivery.port, 'sC', messageId, 'replay.json');
      const replay = spawnChild(replayEnv);
      const replaySignal = await waitForSignal(replayEnv.D4_CHILD_SIGNAL, replay.child, replay.stderr);
      expect(replaySignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await replay.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBeforeRestart);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('rejects duplicate replay in a restarted process when expectedOwnerEmployeeId mismatches the admitted owner', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ]);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-dup-wrong-owner';
      const firstEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'original-request',
        signalName: 'first.json',
      });
      const first = spawnChild(firstEnv);
      const firstSignal = await waitForSignal(firstEnv.D4_CHILD_SIGNAL, first.child, first.stderr);
      expect(firstSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await first.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sA',
        text: 'original-request',
        replyBack: false,
      });

      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBefore = readFileSync(recordFile, 'utf8');

      const wrongEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'original-request',
        expectedOwner: 'emp-b',
        signalName: 'wrong.json',
      });
      const wrong = spawnChild(wrongEnv);
      const wrongSignal = await waitForSignal(wrongEnv.D4_CHILD_SIGNAL, wrong.child, wrong.stderr);
      expect(wrongSignal.status).toBe(409);
      expect(wrongSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'TARGET_PERMISSION_DENIED' },
      });
      expect(await wrong.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });

      const rightEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'original-request',
        expectedOwner: 'emp-a',
        signalName: 'right.json',
      });
      const right = spawnChild(rightEnv);
      const rightSignal = await waitForSignal(rightEnv.D4_CHILD_SIGNAL, right.child, right.stderr);
      expect(rightSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await right.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('rejects an under-lock duplicate explicit expectedOwner when the admitted target is standalone', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ], ['sC']);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-dup-owner-under-lock';
      const continueFile = join(dir, 'under-lock-continue');
      const pauseA = join(dir, 'under-lock-pause-a.json');
      const duplicateEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'under-lock-original',
        expectedOwner: 'emp-b',
        signalName: 'under-lock-duplicate.json',
        pause: { signal: pauseA, continueFile, point: 'pre-lock' },
      });
      const duplicate = spawnChild(duplicateEnv);
      const pauseSignal = await waitForSignal(pauseA, duplicate.child, duplicate.stderr);
      expect(pauseSignal).toMatchObject({ paused: true, messageId });

      // The first process targets a standalone session (no active employee owner)
      // and pauses before its under-lock registry reread. It carries an explicit
      // expectedOwner that cannot match the admitted owner (none). A second
      // independent process now admits and delivers the same id.
      const winnerEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'under-lock-original',
        signalName: 'under-lock-winner.json',
      });
      const winner = spawnChild(winnerEnv);
      const winnerSignal = await waitForSignal(
        winnerEnv.D4_CHILD_SIGNAL,
        winner.child,
        winner.stderr,
      );
      expect(winnerSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await winner.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sC',
        text: 'under-lock-original',
        replyBack: false,
      });

      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBefore = readFileSync(recordFile, 'utf8');
      writeFileSync(continueFile, 'go', 'utf8');
      const duplicateSignal = await waitForSignal(
        duplicateEnv.D4_CHILD_SIGNAL,
        duplicate.child,
        duplicate.stderr,
      );
      expect(duplicateSignal.status).toBe(409);
      expect(duplicateSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'TARGET_PERMISSION_DENIED' },
      });
      expect(await duplicate.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sC',
        targetOwner: null,
      });
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('keeps the existing same-messageId changed-prompt duplicate convention without storing request bodies', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-same-id-changed-body';
      const firstEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'original-private-body',
        signalName: 'first.json',
      });
      const first = spawnChild(firstEnv);
      const firstSignal = await waitForSignal(firstEnv.D4_CHILD_SIGNAL, first.child, first.stderr);
      expect(firstSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await first.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sA',
        text: 'original-private-body',
        replyBack: false,
      });

      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBefore = readFileSync(recordFile, 'utf8');
      expect(persistedBefore).not.toContain('original-private-body');
      const stored = JSON.parse(persistedBefore) as Record<string, unknown>;
      expect(stored).not.toHaveProperty('prompt');
      expect(stored).not.toHaveProperty('text');
      expect(stored).not.toHaveProperty('body');

      const secondEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'changed-private-body',
        signalName: 'second.json',
      });
      const second = spawnChild(secondEnv);
      const secondSignal = await waitForSignal(secondEnv.D4_CHILD_SIGNAL, second.child, second.stderr);
      expect(secondSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await second.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
    } finally {
      await delivery.close();
    }
  }, 40000);
});
