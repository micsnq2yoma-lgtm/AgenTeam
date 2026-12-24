import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
const childTags = new WeakMap<ChildProcess, string>();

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
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dataDir = process.env.D4_DATA_DIR;
const signal = process.env.D4_CHILD_SIGNAL;
const mode = process.env.D4_CHILD_MODE;
const childTag = process.env.D4_CHILD_TAG || null;
let publishHookInvocations = 0;
let exclusiveWriteInvocations = 0;
let linkFaultInvocations = 0;
let settlementRenameFaults = 0;
let settlementWriteFaults = 0;
let linkAfterCommitObservation = null;
let syntheticRoot = null;

function childInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function assertExplicitSyntheticRoot() {
  const root = resolve(dataDir || '');
  const tmpRoot = resolve(tmpdir());
  if (!childInside(tmpRoot, root)) {
    throw new Error('child data root is not under the system temp root');
  }
  if (!basename(root).startsWith('agenteam-d4-process-')) {
    throw new Error('child data root lacks the synthetic test prefix');
  }
  if (process.env.D4_FS_FAULT) {
    const target = resolve(process.env.D4_FAULT_TARGET_FILE || '');
    const inboxDir = resolve(root, 'inbox-requests');
    if (!childInside(inboxDir, target)) {
      throw new Error('child fault target is outside the synthetic inbox-requests dir');
    }
    const expected = resolve(inboxDir, String(process.env.D4_MESSAGE_ID || '') + '.json');
    if (target !== expected) {
      throw new Error('child fault target does not match the explicit message record path');
    }
  }
  return root;
}

function prepareChildIsolation() {
  if (process.env.D4_VERIFY_SYNTHETIC_ROOT === '1' || process.env.D4_FS_FAULT) {
    syntheticRoot = assertExplicitSyntheticRoot();
  }
  const faultMode = process.env.D4_FS_FAULT || '';
  if (!faultMode) return;
  const target = resolve(process.env.D4_FAULT_TARGET_FILE || '');
  const require = createRequire(import.meta.url);
  const fsCjs = require('node:fs');
  if (faultMode === 'link-after-commit-error') {
    const realLinkSync = fsCjs.linkSync;
    fsCjs.linkSync = function (existingPath, newPath) {
      if (resolve(String(newPath)) !== target) {
        return realLinkSync.apply(this, arguments);
      }
      linkFaultInvocations += 1;
      const existingResolved = resolve(String(existingPath));
      const newResolved = resolve(String(newPath));
      if (
        dirname(existingResolved) !== dirname(newResolved)
        || dirname(newResolved) !== resolve(dataDir, 'inbox-requests')
      ) {
        throw new Error('refusing injected link fault outside the same synthetic inbox-requests dir');
      }
      realLinkSync.apply(this, arguments);
      const finalBytes = readFileSync(newResolved, 'utf8');
      const tmpBytes = readFileSync(existingResolved, 'utf8');
      const parsed = JSON.parse(finalBytes);
      linkAfterCommitObservation = {
        linkSucceeded: true,
        sameDirectory: true,
        bytesMatchTmp: finalBytes === tmpBytes,
        finalReadable: true,
        finalBytesLength: Buffer.byteLength(finalBytes, 'utf8'),
        finalMessageId: parsed && parsed.messageId,
        finalState: parsed && parsed.state,
        finalVersion: parsed && parsed.version,
        finalTargetOwner: parsed && parsed.targetOwner,
      };
      const err = new Error('simulated post-commit link publication error');
      err.code = 'EIO';
      throw err;
    };
  } else if (faultMode === 'settlement-write-fail') {
    const realRenameSync = fsCjs.renameSync;
    const realWriteFileSync = fsCjs.writeFileSync;
    fsCjs.renameSync = function (oldPath, newPath) {
      if (resolve(String(newPath)) === target) {
        settlementRenameFaults += 1;
        const err = new Error('simulated settlement rename writeback failure');
        err.code = 'EIO';
        throw err;
      }
      return realRenameSync.apply(this, arguments);
    };
    fsCjs.writeFileSync = function (filePath) {
      if (typeof filePath === 'string' && resolve(filePath) === target) {
        settlementWriteFaults += 1;
        const err = new Error('simulated settlement fallback writeback failure');
        err.code = 'EIO';
        throw err;
      }
      return realWriteFileSync.apply(this, arguments);
    };
  } else {
    throw new Error('invalid D4_FS_FAULT value');
  }
  syncBuiltinESMExports();
}

prepareChildIsolation();

const guard = await import(pathToFileURL(process.env.D4_GUARD_PATH).href);

function writeSignal(value) {
  writeFileSync(signal, JSON.stringify({
    ...value,
    pid: process.pid,
    tag: childTag,
    syntheticRoot,
    linkFaultInvocations,
    settlementRenameFaults,
    settlementWriteFaults,
    linkAfterCommitObservation,
  }), 'utf8');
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
    prompt: process.env.D4_PROMPT || 'work',
    replyBack: false,
    messageId: process.env.D4_MESSAGE_ID,
  }, 'external-cli');
  writeSignal({ status: result.status, response: result.response });
  process.exit(0);
} else if (mode === 'admin-send') {
  process.env.AGENTEAM_MANAGEMENT_PORT = process.env.D4_MGMT_PORT;
  if (process.env.D4_PAUSE_ON_MISSING === '1' || process.env.D4_PUBLISH_FAIL) {
    process.env.VITEST = '1';
  }
  if (process.env.D4_PUBLISH_FAIL === 'link-unsupported' || process.env.D4_PUBLISH_FAIL === 'write-interrupt') {
    // Remove the temp file after it was fully written so the real linkSync
    // call in writeInitialRecord fails with a filesystem error (not a throw
    // injected before link publication is attempted).
    guard.__setInboxInitialRecordPublishHookForTest((info) => {
      publishHookInvocations += 1;
      unlinkSync(info.tmpPath);
    });
  }
  if (process.env.D4_PUBLISH_FAIL === 'write-interrupt'
    && typeof guard.__setInboxInitialRecordExclusiveWriteHookForTest === 'function') {
    guard.__setInboxInitialRecordExclusiveWriteHookForTest((filePath, data) => {
      exclusiveWriteInvocations += 1;
      const partial = data.slice(0, Math.max(1, Math.floor(data.length / 2)));
      writeFileSync(filePath, partial, { flag: 'wx' });
      const err = new Error('simulated interrupted exclusive publish');
      err.code = 'EIO';
      throw err;
    });
  }
  if (process.env.D4_PAUSE_ON_MISSING === '1') {
    const pauseSignal = process.env.D4_PAUSE_SIGNAL;
    const continueFile = process.env.D4_CONTINUE_FILE;
    const pauseHook = (messageId) => {
      writeFileSync(pauseSignal, JSON.stringify({
        paused: true,
        messageId,
        pid: process.pid,
        tag: childTag,
      }), 'utf8');
      waitForFileSync(continueFile);
    };
    if (process.env.D4_PAUSE_POINT === 'pre-lock') {
      guard.__setInboxRegistrationPreLockHookForTest(pauseHook);
    } else if (process.env.D4_PAUSE_POINT === 'after-lock') {
      guard.__setInboxRegistrationAfterLockAcquiredHookForTest(pauseHook);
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
  try {
    const result = await admin.handleAdminInbox(
      process.env.D4_CALLER_SESSION || '',
      body,
      sourceKind,
    );
    writeSignal({
      status: result.status,
      response: result.response,
      publishHookInvocations,
      exclusiveWriteInvocations,
    });
  } catch (err) {
    writeSignal({
      phase: 'admin-send-threw',
      threw: true,
      error: String(err && err.message ? err.message : err),
      code: err && err.code ? err.code : null,
      publishHookInvocations,
      exclusiveWriteInvocations,
    });
  }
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

function assertSyntheticTestDir(dir: string): void {
  const resolved = resolve(dir);
  if (!isInside(resolve(tmpdir()), resolved) || !basename(resolved).startsWith('agenteam-d4-process-')) {
    throw new Error(`refusing test write outside explicit synthetic temp dir: ${resolved}`);
  }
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
  if (env.D4_PAUSE_POINT && env.D4_PAUSE_POINT !== 'read-missing' && env.D4_PAUSE_POINT !== 'pre-lock' && env.D4_PAUSE_POINT !== 'after-lock') {
    throw new Error('invalid D4_PAUSE_POINT value');
  }
  if (env.D4_PUBLISH_FAIL && env.D4_PUBLISH_FAIL !== 'link-unsupported' && env.D4_PUBLISH_FAIL !== 'write-interrupt') {
    throw new Error('invalid D4_PUBLISH_FAIL value');
  }
  if (env.D4_VERIFY_SYNTHETIC_ROOT && env.D4_VERIFY_SYNTHETIC_ROOT !== '1') {
    throw new Error('invalid D4_VERIFY_SYNTHETIC_ROOT flag');
  }
  if (env.D4_FS_FAULT && env.D4_FS_FAULT !== 'link-after-commit-error' && env.D4_FS_FAULT !== 'settlement-write-fail') {
    throw new Error('invalid D4_FS_FAULT value');
  }
  if (env.D4_FAULT_TARGET_FILE) {
    if (!env.D4_FS_FAULT) {
      throw new Error('D4_FAULT_TARGET_FILE requires D4_FS_FAULT');
    }
    const target = resolve(env.D4_FAULT_TARGET_FILE);
    const inboxDir = join(dataDir, 'inbox-requests');
    if (!isInside(inboxDir, target) || target !== resolve(inboxDir, `${env.D4_MESSAGE_ID}.json`)) {
      throw new Error('child fault target must be the explicit synthetic inbox-requests record path');
    }
  } else if (env.D4_FS_FAULT) {
    throw new Error('D4_FS_FAULT requires D4_FAULT_TARGET_FILE');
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
  if (env.D4_CHILD_TAG) childTags.set(child, env.D4_CHILD_TAG);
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
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const expectedTag = childTags.get(child);
          if (expectedTag) {
            if (parsed.tag !== expectedTag) {
              throw new Error(
                `stale or foreign child signal at ${filePath}: expected tag ${expectedTag}, got ${String(parsed.tag)}`,
              );
            }
            if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
              throw new Error(`child signal at ${filePath} is missing a valid runtime pid`);
            }
          }
          return parsed;
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('stale or foreign child signal')) throw err;
          if (err instanceof Error && err.message.startsWith('child signal at')) throw err;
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

async function startDeliveryServer(options?: {
  beforeAck?: (messageId: string) => void;
}): Promise<{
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
      if (options?.beforeAck) {
        options.beforeAck(typeof message.messageId === 'string' ? message.messageId : '');
      }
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
    pause?: { signal: string; continueFile: string; point?: 'read-missing' | 'pre-lock' | 'after-lock' };
    publishFail?: 'link-unsupported' | 'write-interrupt';
    fsFault?: 'link-after-commit-error' | 'settlement-write-fail';
    tag?: string;
  },
): Record<string, string> {
  return {
    ...baseChildEnv(dir),
    AGENTEAM_DATA_DIR: dir,
    D4_CHILD_MODE: 'admin-send',
    D4_CHILD_TAG: options.tag ?? `${options.messageId}|${options.signalName}`,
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
    ...(options.publishFail ? { D4_PUBLISH_FAIL: options.publishFail } : {}),
    ...(options.fsFault
      ? {
          D4_FS_FAULT: options.fsFault,
          D4_FAULT_TARGET_FILE: join(dir, 'inbox-requests', `${options.messageId}.json`),
        }
      : {}),
  };
}

function adminReplayEnv(
  prompt: string,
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
    D4_PROMPT: prompt,
    D4_CHILD_TAG: `${messageId}|${signalName}`,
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
      prompt: 'work',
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
      const winnerReplayEnv = adminReplayEnv(aWon ? 'work-to-a' : 'work-to-b', dir, delivery.port, winnerTarget, messageId, 'winner-replay.json');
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

      const loserReplayEnv = adminReplayEnv(aWon ? 'work-to-a' : 'work-to-b', dir, delivery.port, aWon ? 'sB' : 'sA', messageId, 'loser-replay.json');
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

      const replayEnv = adminReplayEnv('same-standalone-request', dir, delivery.port, 'sC', messageId, 'replay.json');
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

  it('rejects a pre-lock duplicate explicit expectedOwner on a standalone target without claiming an employee lock', async () => {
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

      // The duplicate targets a standalone session (no active employee owner),
      // pauses before ownership validation and holds NO employee lock. It carries
      // an explicit expectedOwner that cannot match the admitted owner (none).
      // A second independent process now admits and delivers the same id.
      expect(existsSync(join(dir, 'inbox-locks', 'employee-emp-a.lock'))).toBe(false);
      expect(existsSync(join(dir, 'inbox-locks', 'employee-emp-b.lock'))).toBe(false);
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

  it('rejects explicit wrong expectedOwner on first registration to a standalone target, across restart, then admits the legal request', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ], ['sC']);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-first-wrong-owner-standalone';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);

      const wrongEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'standalone-work',
        expectedOwner: 'emp-b',
        signalName: 'wrong-first.json',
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
      expect(existsSync(recordFile)).toBe(false);
      expect(delivery.deliveries).toHaveLength(0);

      const wrongRestartEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'standalone-work',
        expectedOwner: 'emp-b',
        signalName: 'wrong-restart.json',
      });
      const wrongRestart = spawnChild(wrongRestartEnv);
      const wrongRestartSignal = await waitForSignal(
        wrongRestartEnv.D4_CHILD_SIGNAL,
        wrongRestart.child,
        wrongRestart.stderr,
      );
      expect(wrongRestartSignal.status).toBe(409);
      expect(wrongRestartSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'TARGET_PERMISSION_DENIED' },
      });
      expect(await wrongRestart.exit).toBe(0);
      expect(existsSync(recordFile)).toBe(false);
      expect(delivery.deliveries).toHaveLength(0);

      const legalEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'standalone-work',
        signalName: 'legal.json',
      });
      const legal = spawnChild(legalEnv);
      const legalSignal = await waitForSignal(legalEnv.D4_CHILD_SIGNAL, legal.child, legal.stderr);
      expect(legalSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await legal.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sC',
        text: 'standalone-work',
        replyBack: false,
      });
      const persistedBeforeReplay = readFileSync(recordFile, 'utf8');
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sC',
        targetOwner: null,
      });

      const wrongReplayEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'standalone-work',
        expectedOwner: 'emp-b',
        signalName: 'wrong-replay.json',
      });
      const wrongReplay = spawnChild(wrongReplayEnv);
      const wrongReplaySignal = await waitForSignal(
        wrongReplayEnv.D4_CHILD_SIGNAL,
        wrongReplay.child,
        wrongReplay.stderr,
      );
      expect(wrongReplaySignal.status).toBe(409);
      expect(wrongReplaySignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'TARGET_PERMISSION_DENIED' },
      });
      expect(await wrongReplay.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBeforeReplay);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('rejects a wrong-owner arrival while the legal standalone request is paused, with no first file or dispatch', async () => {
    const dir = makeDir();
    seedEmployees(dir, [{ employeeId: 'emp-a', sessionId: 'sA' }], ['sC']);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-wrong-arrives-first';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const continueFile = join(dir, 'race-continue');
      const pauseLegal = join(dir, 'pause-legal.json');
      const legalEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'legal-first',
        signalName: 'legal.json',
        pause: { signal: pauseLegal, continueFile, point: 'pre-lock' },
      });
      const legal = spawnChild(legalEnv);
      const paused = await waitForSignal(pauseLegal, legal.child, legal.stderr);
      expect(paused).toMatchObject({ paused: true, messageId });

      const wrongEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sC',
        messageId,
        prompt: 'wrong-first',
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
      expect(existsSync(recordFile)).toBe(false);
      expect(delivery.deliveries).toHaveLength(0);

      writeFileSync(continueFile, 'go', 'utf8');
      const legalSignal = await waitForSignal(legalEnv.D4_CHILD_SIGNAL, legal.child, legal.stderr);
      expect(legalSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await legal.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sC',
        text: 'legal-first',
        replyBack: false,
      });
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sC',
        targetOwner: null,
      });
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('holds the real target employee lock before the under-lock second read and reconciles a competing winner', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ]);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-real-lock-second-read';
      const continueFile = join(dir, 'lock-continue');
      const pauseA = join(dir, 'lock-pause-a.json');
      const holderEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'holder-work',
        signalName: 'holder.json',
        pause: { signal: pauseA, continueFile, point: 'after-lock' },
      });
      const holder = spawnChild(holderEnv);
      const paused = await waitForSignal(pauseA, holder.child, holder.stderr);
      expect(paused).toMatchObject({ paused: true, messageId, tag: holderEnv.D4_CHILD_TAG });
      expect(typeof paused.pid).toBe('number');
      expect(holder.child.exitCode).toBeNull();

      const lockDir = join(dir, 'inbox-locks', 'employee-emp-a.lock');
      const ownerFile = join(lockDir, 'owner.json');
      expect(existsSync(ownerFile)).toBe(true);
      const lockOwner = JSON.parse(readFileSync(ownerFile, 'utf8')) as Record<string, unknown>;
      expect(lockOwner).toMatchObject({
        pid: paused.pid,
        employeeId: 'emp-a',
        kind: 'request',
      });

      const blockedEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId: 'm-real-lock-blocked',
        prompt: 'blocked-work',
        signalName: 'blocked.json',
      });
      const blocked = spawnChild(blockedEnv);
      const blockedSignal = await waitForSignal(
        blockedEnv.D4_CHILD_SIGNAL,
        blocked.child,
        blocked.stderr,
      );
      expect(blockedSignal.status).toBe(503);
      expect(blockedSignal.response).toMatchObject({
        delivered: false,
        error: { code: 'RESET_LOCK_TIMEOUT' },
      });
      expect(await blocked.exit).toBe(0);
      expect(holder.child.exitCode).toBeNull();
      expect(JSON.parse(readFileSync(ownerFile, 'utf8'))).toMatchObject({
        pid: paused.pid,
        employeeId: 'emp-a',
        kind: 'request',
      });
      expect(readInboxRequestRecord('m-real-lock-blocked', { homeDir: dir })).toBeNull();
      expect(delivery.deliveries).toHaveLength(0);

      const winnerEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sB',
        messageId,
        prompt: 'winner-work',
        signalName: 'winner.json',
      });
      const winner = spawnChild(winnerEnv);
      const winnerSignal = await waitForSignal(winnerEnv.D4_CHILD_SIGNAL, winner.child, winner.stderr);
      expect(winnerSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await winner.exit).toBe(0);
      expect(holder.child.exitCode).toBeNull();
      expect(JSON.parse(readFileSync(ownerFile, 'utf8'))).toMatchObject({
        pid: paused.pid,
        employeeId: 'emp-a',
        kind: 'request',
      });
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sB',
        text: 'winner-work',
        replyBack: false,
      });
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBefore = readFileSync(recordFile, 'utf8');

      writeFileSync(continueFile, 'go', 'utf8');
      const holderSignal = await waitForSignal(holderEnv.D4_CHILD_SIGNAL, holder.child, holder.stderr);
      expect(holderSignal.status).toBe(409);
      expect(holderSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'MESSAGE_ID_CONFLICT' },
      });
      expect(await holder.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sB',
        targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      });
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('holds the real target employee lock through a missing second read and reconciles EEXIST without overwrite', async () => {
    const dir = makeDir();
    seedEmployees(dir, [
      { employeeId: 'emp-a', sessionId: 'sA' },
      { employeeId: 'emp-b', sessionId: 'sB' },
    ]);
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-real-lock-eexist';
      const continueFile = join(dir, 'eexist-continue');
      const pauseA = join(dir, 'eexist-pause-a.json');
      const holderEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'holder-work',
        signalName: 'holder.json',
        pause: { signal: pauseA, continueFile, point: 'read-missing' },
      });
      const holder = spawnChild(holderEnv);
      const paused = await waitForSignal(pauseA, holder.child, holder.stderr);
      expect(paused).toMatchObject({ paused: true, messageId, tag: holderEnv.D4_CHILD_TAG });
      expect(typeof paused.pid).toBe('number');
      expect(holder.child.exitCode).toBeNull();
      const lockOwnerFile = join(dir, 'inbox-locks', 'employee-emp-a.lock', 'owner.json');
      expect(existsSync(lockOwnerFile)).toBe(true);
      expect(JSON.parse(readFileSync(lockOwnerFile, 'utf8'))).toMatchObject({
        pid: paused.pid,
        employeeId: 'emp-a',
        kind: 'request',
      });

      const winnerEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sB',
        messageId,
        prompt: 'winner-work',
        signalName: 'winner.json',
      });
      const winner = spawnChild(winnerEnv);
      const winnerSignal = await waitForSignal(winnerEnv.D4_CHILD_SIGNAL, winner.child, winner.stderr);
      expect(winnerSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await winner.exit).toBe(0);
      expect(holder.child.exitCode).toBeNull();
      expect(JSON.parse(readFileSync(lockOwnerFile, 'utf8'))).toMatchObject({
        pid: paused.pid,
        employeeId: 'emp-a',
        kind: 'request',
      });
      expect(delivery.deliveries).toHaveLength(1);
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const persistedBefore = readFileSync(recordFile, 'utf8');

      writeFileSync(continueFile, 'go', 'utf8');
      const holderSignal = await waitForSignal(holderEnv.D4_CHILD_SIGNAL, holder.child, holder.stderr);
      expect(holderSignal.status).toBe(409);
      expect(holderSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'MESSAGE_ID_CONFLICT' },
      });
      expect(await holder.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(persistedBefore);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        toSessionId: 'sB',
        targetOwner: { employeeId: 'emp-b', activeSessionId: 'sB' },
      });
      expect(existsSync(join(dir, 'inbox-locks', 'employee-emp-a.lock'))).toBe(false);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('fails closed when the real linkSync publication fails, with no final record, temp residue, or dispatch', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-publish-link-unsupported';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const failEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'publish-work',
        signalName: `${messageId}-fail.json`,
        publishFail: 'link-unsupported',
      });
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect.soft(
        failSignal.threw,
        `admin entry threw instead of returning a response: ${JSON.stringify(failSignal)}`,
      ).toBeUndefined();
      expect.soft(failSignal.publishHookInvocations).toBe(1);
      expect.soft(failSignal.exclusiveWriteInvocations).toBe(0);
      expect.soft(failSignal.status).toBe(500);
      expect.soft(failSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'delivery_failed' },
      });
      expect(await fail.exit).toBe(0);
      expect.soft(existsSync(recordFile)).toBe(false);
      expect.soft(readInboxRequestRecord(messageId, { homeDir: dir })).toBeNull();
      expect.soft(delivery.deliveries).toHaveLength(0);
      const dirEntries = existsSync(join(dir, 'inbox-requests'))
        ? readdirSync(join(dir, 'inbox-requests'))
        : [];
      expect.soft(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('fails closed when the exclusive-write fallback is interrupted, without a partial final record or dispatch', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-publish-write-interrupt';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const failEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'publish-work',
        signalName: `${messageId}-fail.json`,
        publishFail: 'write-interrupt',
      });
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect.soft(
        failSignal.threw,
        `admin entry threw instead of returning a response: ${JSON.stringify(failSignal)}`,
      ).toBeUndefined();
      expect.soft(failSignal.publishHookInvocations).toBe(1);
      expect.soft(failSignal.exclusiveWriteInvocations).toBe(0);
      expect.soft(failSignal.status).toBe(500);
      expect.soft(failSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'delivery_failed' },
      });
      expect(await fail.exit).toBe(0);
      const finalBytes = existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : '';
      expect.soft(existsSync(recordFile)).toBe(false);
      expect.soft(finalBytes).toBe('');
      expect.soft(readInboxRequestRecord(messageId, { homeDir: dir })).toBeNull();
      expect.soft(delivery.deliveries).toHaveLength(0);
      const dirEntries = existsSync(join(dir, 'inbox-requests'))
        ? readdirSync(join(dir, 'inbox-requests'))
        : [];
      expect.soft(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('admits the same messageId on a legitimate retry after a failed linkSync publication', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-publish-link-retry';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const failEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'failed-first-attempt',
        signalName: `${messageId}-fail.json`,
        publishFail: 'link-unsupported',
      });
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect.soft(
        failSignal.threw,
        `admin entry threw instead of returning a response: ${JSON.stringify(failSignal)}`,
      ).toBeUndefined();
      expect.soft(failSignal.publishHookInvocations).toBe(1);
      expect.soft(failSignal.exclusiveWriteInvocations).toBe(0);
      expect.soft(failSignal.status).toBe(500);
      expect.soft(failSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'delivery_failed' },
      });
      expect(await fail.exit).toBe(0);
      expect.soft(existsSync(recordFile)).toBe(false);
      expect.soft(readInboxRequestRecord(messageId, { homeDir: dir })).toBeNull();
      expect.soft(delivery.deliveries).toHaveLength(0);
      const dirEntries = existsSync(join(dir, 'inbox-requests'))
        ? readdirSync(join(dir, 'inbox-requests'))
        : [];
      expect.soft(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);

      const retryEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'retry-work',
        signalName: `${messageId}-retry.json`,
      });
      const retry = spawnChild(retryEnv);
      const retrySignal = await waitForSignal(retryEnv.D4_CHILD_SIGNAL, retry.child, retry.stderr);
      expect(retrySignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId, replyBack: false },
      });
      expect(await retry.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId,
        toSessionId: 'sA',
        text: 'retry-work',
        replyBack: false,
      });
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('admits the same messageId on a legitimate retry after an interrupted exclusive write, without residue conflict', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-publish-write-interrupt-retry';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const failEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'failed-first-attempt',
        signalName: `${messageId}-fail.json`,
        publishFail: 'write-interrupt',
      });
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect.soft(
        failSignal.threw,
        `admin entry threw instead of returning a response: ${JSON.stringify(failSignal)}`,
      ).toBeUndefined();
      expect.soft(failSignal.publishHookInvocations).toBe(1);
      expect.soft(failSignal.exclusiveWriteInvocations).toBe(0);
      expect.soft(failSignal.status).toBe(500);
      expect.soft(failSignal.response).toMatchObject({
        delivered: false,
        messageId,
        error: { code: 'delivery_failed' },
      });
      expect(await fail.exit).toBe(0);
      expect.soft(existsSync(recordFile)).toBe(false);
      expect.soft(readInboxRequestRecord(messageId, { homeDir: dir })).toBeNull();
      expect.soft(delivery.deliveries).toHaveLength(0);
      const dirEntries = existsSync(join(dir, 'inbox-requests'))
        ? readdirSync(join(dir, 'inbox-requests'))
        : [];
      expect.soft(dirEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);

      const retryEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId,
        prompt: 'retry-work',
        signalName: `${messageId}-retry.json`,
      });
      const retry = spawnChild(retryEnv);
      const retrySignal = await waitForSignal(retryEnv.D4_CHILD_SIGNAL, retry.child, retry.stderr);
      expect.soft(
        retrySignal.threw,
        `admin entry threw instead of returning a response: ${JSON.stringify(retrySignal)}`,
      ).toBeUndefined();
      expect.soft(retrySignal.status).toBe(200);
      expect.soft(retrySignal.response).toMatchObject({
        delivered: true,
        messageId,
        replyBack: false,
      });
      expect(await retry.exit).toBe(0);
      expect.soft(delivery.deliveries).toHaveLength(1);
      if (delivery.deliveries[0]) {
        expectExternalDelivery(delivery.deliveries[0], {
          messageId,
          toSessionId: 'sA',
          text: 'retry-work',
          replyBack: false,
        });
      }
      expect.soft(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('preserves EEXIST empty or partial residue across restarts, rejects same-id retries with conflict, admits other ids, and recovers only after explicit residue removal', async () => {
    const dir = makeDir();
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const requestsDir = join(dir, 'inbox-requests');
      mkdirSync(requestsDir, { recursive: true });
      const emptyId = 'm-residue-empty';
      const emptyFile = join(requestsDir, `${emptyId}.json`);
      writeFileSync(emptyFile, '', 'utf8');
      const partialId = 'm-residue-partial';
      const partialFile = join(requestsDir, `${partialId}.json`);
      const partialBytes = '{ "version": 1, "messageId": "m-residue-partial"';
      writeFileSync(partialFile, partialBytes, 'utf8');

      for (const [messageId, file, expectedBytes] of [
        [emptyId, emptyFile, ''],
        [partialId, partialFile, partialBytes],
      ] as const) {
        for (const round of ['first', 'restart'] as const) {
          const env = adminSendEnv(dir, delivery.port, {
            toSessionId: 'sA',
            messageId,
            prompt: 'residue-work',
            signalName: `${messageId}-${round}.json`,
          });
          const child = spawnChild(env);
          const signal = await waitForSignal(env.D4_CHILD_SIGNAL, child.child, child.stderr);
          expect(signal).toMatchObject({
            status: 409,
            tag: env.D4_CHILD_TAG,
            response: {
              delivered: false,
              messageId,
              error: { code: 'MESSAGE_ID_CONFLICT' },
            },
          });
          expect(await child.exit).toBe(0);
          expect(readFileSync(file, 'utf8')).toBe(expectedBytes);
        }
      }
      expect(delivery.deliveries).toHaveLength(0);
      const leftover = readdirSync(requestsDir).filter((name) => name.endsWith('.tmp'));
      expect(leftover).toEqual([]);

      const legalId = 'm-residue-other-legal';
      const legalEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId: legalId,
        prompt: 'legal-work',
        signalName: `${legalId}-legal.json`,
      });
      const legal = spawnChild(legalEnv);
      const legalSignal = await waitForSignal(legalEnv.D4_CHILD_SIGNAL, legal.child, legal.stderr);
      expect(legalSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId: legalId, replyBack: false },
      });
      expect(await legal.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(1);
      expectExternalDelivery(delivery.deliveries[0], {
        messageId: legalId,
        toSessionId: 'sA',
        text: 'legal-work',
        replyBack: false,
      });
      expect(readFileSync(emptyFile, 'utf8')).toBe('');
      expect(readFileSync(partialFile, 'utf8')).toBe(partialBytes);

      // Synthetic operator repair: remove only the unreadable partial residue.
      // The same messageId must then recover without stale conflict state,
      // while the untouched empty residue stays preserved and conflicting.
      rmSync(partialFile);
      const recoveredEnv = adminSendEnv(dir, delivery.port, {
        toSessionId: 'sA',
        messageId: partialId,
        prompt: 'recovered-same-id-work',
        signalName: `${partialId}-recovered.json`,
      });
      const recovered = spawnChild(recoveredEnv);
      const recoveredSignal = await waitForSignal(
        recoveredEnv.D4_CHILD_SIGNAL,
        recovered.child,
        recovered.stderr,
      );
      expect(recoveredSignal).toMatchObject({
        status: 200,
        response: { delivered: true, messageId: partialId, replyBack: false },
      });
      expect(await recovered.exit).toBe(0);
      expect(delivery.deliveries).toHaveLength(2);
      expectExternalDelivery(delivery.deliveries[1], {
        messageId: partialId,
        toSessionId: 'sA',
        text: 'recovered-same-id-work',
        replyBack: false,
      });
      expect(readInboxRequestRecord(partialId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
      expect(readFileSync(emptyFile, 'utf8')).toBe('');
    } finally {
      await delivery.close();
    }
  }, 40000);

  it('rejects same-messageId changed-prompt replay without storing request bodies', async () => {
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
        status: 409,
        response: { delivered: false, messageId, error: { code: 'MESSAGE_ID_CONFLICT' } },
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

  it('reports a structured failure only after a real same-directory link committed a readable complete record, then reconciles restarted same-id replay without dispatch or overwrite', async () => {
    const dir = makeDir();
    assertSyntheticTestDir(dir);
    seedEmployee(dir, 'emp-a', 'sA');
    const delivery = await startDeliveryServer();
    try {
      const messageId = 'm-link-after-commit-error';
      const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
      const failEnv: Record<string, string> = {
        ...adminSendEnv(dir, delivery.port, {
          toSessionId: 'sA',
          messageId,
          prompt: 'committed-link-work',
          signalName: `${messageId}-fail.json`,
          fsFault: 'link-after-commit-error',
        }),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      expect(resolve(failEnv.D4_DATA_DIR ?? '')).toBe(resolve(dir));
      expect(resolve(failEnv.D4_FAULT_TARGET_FILE ?? '')).toBe(resolve(recordFile));
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect(failSignal.syntheticRoot).toBe(resolve(dir));
      expect(failSignal).toMatchObject({
        tag: failEnv.D4_CHILD_TAG,
        linkFaultInvocations: 1,
        linkAfterCommitObservation: {
          linkSucceeded: true,
          sameDirectory: true,
          bytesMatchTmp: true,
          finalReadable: true,
          finalMessageId: messageId,
          finalState: 'pending_dispatch',
          finalVersion: 1,
          finalTargetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
        },
        status: 500,
        response: {
          delivered: false,
          messageId,
          error: { code: 'delivery_failed' },
        },
      });
      expect(failSignal.threw, `admin entry threw instead of returning a response: ${JSON.stringify(failSignal)}`).toBeUndefined();
      expect(typeof failSignal.pid).toBe('number');
      expect(await fail.exit).toBe(0);

      expect(existsSync(recordFile)).toBe(true);
      const committedBytes = readFileSync(recordFile, 'utf8');
      const committedRecord = JSON.parse(committedBytes) as Record<string, unknown>;
      expect(committedBytes).not.toContain('committed-link-work');
      expect(committedRecord).toMatchObject({
        version: 1,
        messageId,
        toSessionId: 'sA',
        sourceKind: 'external-cli',
        replyBack: false,
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      });
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        version: 1,
        messageId,
        toSessionId: 'sA',
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
      expect(readdirSync(join(dir, 'inbox-requests')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(delivery.deliveries.filter((item) => item.messageId === messageId)).toHaveLength(0);

      const replayEnv: Record<string, string> = {
        ...adminReplayEnv('committed-link-work', dir, delivery.port, 'sA', messageId, `${messageId}-replay.json`),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const replay = spawnChild(replayEnv);
      const replaySignal = await waitForSignal(replayEnv.D4_CHILD_SIGNAL, replay.child, replay.stderr);
      expect(replaySignal).toMatchObject({
        tag: replayEnv.D4_CHILD_TAG,
        syntheticRoot: resolve(dir),
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          messageId,
          error: { code: 'admission_unconfirmed' },
        },
      });
      expect(await replay.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === messageId)).toHaveLength(0);
      expect(readFileSync(recordFile, 'utf8')).toBe(committedBytes);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });

      const controlId = 'm-link-after-commit-control';
      const controlFile = join(dir, 'inbox-requests', `${controlId}.json`);
      const controlEnv: Record<string, string> = {
        ...adminSendEnv(dir, delivery.port, {
          toSessionId: 'sA',
          messageId: controlId,
          prompt: 'control-work',
          signalName: `${controlId}-send.json`,
        }),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const control = spawnChild(controlEnv);
      const controlSignal = await waitForSignal(controlEnv.D4_CHILD_SIGNAL, control.child, control.stderr);
      expect(controlSignal).toMatchObject({
        tag: controlEnv.D4_CHILD_TAG,
        syntheticRoot: resolve(dir),
        linkFaultInvocations: 0,
        linkAfterCommitObservation: null,
        status: 200,
        response: { delivered: true, messageId: controlId, replyBack: false },
      });
      expect(controlSignal.threw).toBeUndefined();
      expect(await control.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === controlId)).toHaveLength(1);
      expectExternalDelivery(
        delivery.deliveries.find((item) => item.messageId === controlId),
        { messageId: controlId, toSessionId: 'sA', text: 'control-work', replyBack: false },
      );
      const controlBytes = readFileSync(controlFile, 'utf8');
      expect(readInboxRequestRecord(controlId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });

      const controlReplayEnv: Record<string, string> = {
        ...adminReplayEnv('control-work', dir, delivery.port, 'sA', controlId, `${controlId}-replay.json`),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const controlReplay = spawnChild(controlReplayEnv);
      const controlReplaySignal = await waitForSignal(
        controlReplayEnv.D4_CHILD_SIGNAL,
        controlReplay.child,
        controlReplay.stderr,
      );
      expect(controlReplaySignal).toMatchObject({
        syntheticRoot: resolve(dir),
        status: 200,
        response: { delivered: true, messageId: controlId, replyBack: false },
      });
      expect(await controlReplay.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === controlId)).toHaveLength(1);
      expect(delivery.deliveries.filter((item) => item.messageId === messageId)).toHaveLength(0);
      expect(readFileSync(controlFile, 'utf8')).toBe(controlBytes);
      expect(readFileSync(recordFile, 'utf8')).toBe(committedBytes);
    } finally {
      await delivery.close();
    }
  }, 60000);

  it('fails closed after a synthetic delivery acknowledgement when settlement writeback fails, preserving the pending record and refusing success or redispatch on restart', async () => {
    const dir = makeDir();
    assertSyntheticTestDir(dir);
    seedEmployee(dir, 'emp-a', 'sA');
    const messageId = 'm-settlement-writeback-fail';
    const recordFile = join(dir, 'inbox-requests', `${messageId}.json`);
    let syntheticAckCount = 0;
    let bytesAtSyntheticAck = '';
    const delivery = await startDeliveryServer({
      beforeAck: (deliveredId) => {
        if (deliveredId === messageId) {
          syntheticAckCount += 1;
          bytesAtSyntheticAck = existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : '';
        }
      },
    });
    try {
      const failEnv: Record<string, string> = {
        ...adminSendEnv(dir, delivery.port, {
          toSessionId: 'sA',
          messageId,
          prompt: 'settlement-work',
          signalName: `${messageId}-fail.json`,
          fsFault: 'settlement-write-fail',
        }),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      expect(resolve(failEnv.D4_DATA_DIR ?? '')).toBe(resolve(dir));
      expect(resolve(failEnv.D4_FAULT_TARGET_FILE ?? '')).toBe(resolve(recordFile));
      const fail = spawnChild(failEnv);
      const failSignal = await waitForSignal(failEnv.D4_CHILD_SIGNAL, fail.child, fail.stderr);
      expect(failSignal).toMatchObject({
        tag: failEnv.D4_CHILD_TAG,
        syntheticRoot: resolve(dir),
        phase: 'admin-send-threw',
        threw: true,
        error: 'simulated settlement fallback writeback failure',
        code: 'EIO',
        settlementRenameFaults: 1,
        settlementWriteFaults: 1,
      });
      expect(failSignal.status).toBeUndefined();
      expect(failSignal.response).toBeUndefined();
      expect(await fail.exit).toBe(0);

      expect(syntheticAckCount).toBe(1);
      expect(bytesAtSyntheticAck).not.toBe('');
      const ackedRecord = JSON.parse(bytesAtSyntheticAck) as Record<string, unknown>;
      expect(bytesAtSyntheticAck).not.toContain('settlement-work');
      expect(ackedRecord).toMatchObject({
        version: 1,
        messageId,
        toSessionId: 'sA',
        sourceKind: 'external-cli',
        replyBack: false,
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', teamAgentId: 'team-1', activeSessionId: 'sA' },
      });
      const faultDeliveries = delivery.deliveries.filter((item) => item.messageId === messageId);
      expect(faultDeliveries).toHaveLength(1);
      expectExternalDelivery(faultDeliveries[0], {
        messageId,
        toSessionId: 'sA',
        text: 'settlement-work',
        replyBack: false,
      });
      expect(readFileSync(recordFile, 'utf8')).toBe(bytesAtSyntheticAck);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });
      expect(readdirSync(join(dir, 'inbox-requests')).filter((name) => name.endsWith('.tmp'))).toEqual([]);

      const replayEnv: Record<string, string> = {
        ...adminReplayEnv('settlement-work', dir, delivery.port, 'sA', messageId, `${messageId}-replay.json`),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const replay = spawnChild(replayEnv);
      const replaySignal = await waitForSignal(replayEnv.D4_CHILD_SIGNAL, replay.child, replay.stderr);
      expect(replaySignal).toMatchObject({
        tag: replayEnv.D4_CHILD_TAG,
        syntheticRoot: resolve(dir),
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          messageId,
          error: { code: 'admission_unconfirmed' },
        },
      });
      expect(await replay.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === messageId)).toHaveLength(1);
      expect(readFileSync(recordFile, 'utf8')).toBe(bytesAtSyntheticAck);
      expect(readInboxRequestRecord(messageId, { homeDir: dir })).toMatchObject({
        state: 'pending_dispatch',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });

      const controlId = 'm-settlement-writeback-control';
      const controlFile = join(dir, 'inbox-requests', `${controlId}.json`);
      const controlEnv: Record<string, string> = {
        ...adminSendEnv(dir, delivery.port, {
          toSessionId: 'sA',
          messageId: controlId,
          prompt: 'control-settlement-work',
          signalName: `${controlId}-send.json`,
        }),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const control = spawnChild(controlEnv);
      const controlSignal = await waitForSignal(controlEnv.D4_CHILD_SIGNAL, control.child, control.stderr);
      expect(controlSignal).toMatchObject({
        tag: controlEnv.D4_CHILD_TAG,
        syntheticRoot: resolve(dir),
        settlementRenameFaults: 0,
        settlementWriteFaults: 0,
        status: 200,
        response: { delivered: true, messageId: controlId, replyBack: false },
      });
      expect(controlSignal.threw).toBeUndefined();
      expect(await control.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === controlId)).toHaveLength(1);
      expectExternalDelivery(
        delivery.deliveries.find((item) => item.messageId === controlId),
        { messageId: controlId, toSessionId: 'sA', text: 'control-settlement-work', replyBack: false },
      );
      const controlBytes = readFileSync(controlFile, 'utf8');
      expect(readInboxRequestRecord(controlId, { homeDir: dir })).toMatchObject({
        state: 'accepted_no_reply',
        targetOwner: { employeeId: 'emp-a', activeSessionId: 'sA' },
      });

      const controlReplayEnv: Record<string, string> = {
        ...adminReplayEnv('control-settlement-work', dir, delivery.port, 'sA', controlId, `${controlId}-replay.json`),
        D4_VERIFY_SYNTHETIC_ROOT: '1',
      };
      const controlReplay = spawnChild(controlReplayEnv);
      const controlReplaySignal = await waitForSignal(
        controlReplayEnv.D4_CHILD_SIGNAL,
        controlReplay.child,
        controlReplay.stderr,
      );
      expect(controlReplaySignal).toMatchObject({
        syntheticRoot: resolve(dir),
        status: 200,
        response: { delivered: true, messageId: controlId, replyBack: false },
      });
      expect(await controlReplay.exit).toBe(0);
      expect(delivery.deliveries.filter((item) => item.messageId === controlId)).toHaveLength(1);
      expect(delivery.deliveries.filter((item) => item.messageId === messageId)).toHaveLength(1);
      expect(readFileSync(controlFile, 'utf8')).toBe(controlBytes);
      expect(readFileSync(recordFile, 'utf8')).toBe(bytesAtSyntheticAck);
    } finally {
      await delivery.close();
    }
  }, 60000);
});
