import { execFileSync } from 'node:child_process';
import type { InboxTurnMeta } from './types';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { deliverNetworkReturn } from '../agent-network/return';
import { materializeReplyBody } from './reply-body';
import { deliverSessionWatchEvents } from './watch-deliver';
import { handleAdminSessionWatch } from './watch-handler';
import { clearPendingSessionWatchesForTest, pendingSessionWatchCount, registerPendingSessionWatch } from './watch-registry';

vi.hoisted(() => {
  if (process.env.INBOX_CI_ROOT && process.env.INBOX_GUARD_PID !== String(process.pid)) process.exit(86);
});

const io = vi.hoisted(() => ({ dir: '', fetch: vi.fn(), latest: vi.fn() }));
vi.mock('../utils/data-root', () => ({ resolveAgenteamDataPath: () => io.dir, resolveAgenteamDataDir: () => join(root, 'data') }));
vi.mock('../SessionStore', () => ({ getSessionMetadata: () => null, getSessionData: async () => null }));
vi.mock('../utils/cancellation', () => ({ cancellableFetch: io.fetch }));
vi.mock('../session-observation', () => ({ readLatestSessionResult: io.latest }));
vi.mock('./turn-meta-store', () => ({ settlePersistedInboxTurnMetas: vi.fn() }));
vi.mock('../agent-network/return', () => ({ deliverNetworkReturn: vi.fn() }));

const body = '过程一🌲\n过程二'.repeat(2000) + '终稿';
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'result-mode-'));
  vi.mocked(deliverNetworkReturn).mockReset();
  io.dir = join(root, 'refs');
  vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '8123');
  io.fetch.mockReset().mockImplementation(async () =>
    Response.json({ ok: true, outcome: { status: 'delivered' } }));
});
afterEach(async () => {
  clearPendingSessionWatchesForTest();
  vi.unstubAllEnvs();
  if (root) await rm(root, { recursive: true, force: true });
});

async function checkReceipt(text: string, original = body) {
  expect(Buffer.byteLength(text)).toBeLessThan(512);
  const receipt = JSON.parse(text);
  expect(receipt).toEqual({
    status: 'ok', refPath: expect.any(String), bytes: Buffer.byteLength(original),
    sha256: createHash('sha256').update(original).digest('hex'),
  });
  expect(await readFile(receipt.refPath, 'utf8')).toBe(original);
  return receipt.refPath;
}

it('forces small receipts and references but keeps ordinary short answers inline', async () => {
  const context = { messageId: 'short', refDir: io.dir };
  expect(await materializeReplyBody('secret', context)).toEqual({ text: 'secret' });
  for (const resultMode of ['receipt', 'ref'] as const) {
    const options = { ...context, resultMode };
    const result = await materializeReplyBody('secret', options);
    expect(result.text).not.toContain('secret');
    if (resultMode === 'receipt') await checkReceipt(result.text, 'secret');
    expect(await readFile(result.refPath!, 'utf8')).toBe('secret');
  }
});

it('deduplicates concurrent and replayed bodies and never derives filenames from request IDs', async () => {
  const write = (messageId: string) => {
    const context = { messageId, resultMode: 'receipt' as const, refDir: io.dir };
    return materializeReplyBody(body, context);
  };
  const replies = await Promise.all(['r1', 'r2', 'r3'].map(write));
  const path = await checkReceipt(replies[0].text);
  expect((await write('../escaped')).refPath).toBe(path);
  expect(await readdir(io.dir)).toHaveLength(1);
  expect(await readdir(root)).toEqual(['refs']);
});

it('fails closed for an unrepresentable UTF-8 path or unwritable destination', async () => {
  const context = { messageId: 'r', resultMode: 'receipt' as const, refDir: join(root, '路'.repeat(65), '径'.repeat(65)) };
  await expect(materializeReplyBody('secret', context)).rejects.toThrow();
  await writeFile(io.dir, 'blocked');
  await expect(materializeReplyBody('secret', { ...context, refDir: io.dir })).rejects.toThrow();
});

const watch = {
  watchId: 'watch', watcherSessionId: 'caller', targetSessionId: 'target', turnId: 'turn',
  registeredAt: 'now', targetLabel: 'Target', targetStateAtRegistration: 'running', resultMode: 'receipt' as const,
};

it('protects watch.completed and already_idle including raw CLI data', async () => {
  registerPendingSessionWatch(watch);
  await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' });
  const message = JSON.parse(io.fetch.mock.calls[0][1].body).message;
  expect(message.sessionEvent.type).toBe('watch.completed');
  const ref = await checkReceipt(message.text);
  expect(message.sessionEvent.latestResult).toBe(message.text);
  io.latest.mockResolvedValue({ text: body, source: 'live' });
  io.fetch.mockResolvedValueOnce(Response.json({ ok: true, result: {
    delivery: 'already_idle', watchId: 'w', targetSessionId: 'target', targetStateAtRegistration: 'idle',
  } }));
  const response = await handleAdminSessionWatch('caller', watch);
  expect(response.status).toBe(200);
  expect(JSON.stringify(response)).not.toContain('过程一');
  expect(await checkReceipt(response.response.latestResult!.text!)).toBe(ref);
});

it('correlates three receipts separately and does not ack the watch after partial success', async () => {
  registerPendingSessionWatch(watch);
  const metas = ['r1', 'r2', 'r3'].map(originalMessageId => ({
    fromSessionId: 'caller', fromLabel: 'caller', originalMessageId, replyBack: true,
    originalSnippet: 'query', resultMode: 'receipt' as const,
  }));
  io.fetch.mockImplementation(async (_, init) => {
    const id = JSON.parse(init.body).message.sessionEvent.requestEventId;
    return Response.json({ ok: id !== 'r2', outcome: { status: 'delivered' } });
  });
  await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' }, metas);
  const events = io.fetch.mock.calls.map(call => JSON.parse(call[1].body).message.sessionEvent);
  expect(events.map(event => event.requestEventId).sort()).toEqual(['r1', 'r2', 'r3']);
  for (const event of events) await checkReceipt(event.payload);
  expect(await readdir(io.dir)).toHaveLength(1);
  expect(pendingSessionWatchCount()).toBe(1);
});

it('does not notify or acknowledge after failed storage and retries without leaking content', async () => {
  registerPendingSessionWatch(watch);
  await writeFile(io.dir, 'blocked');
  const payload = { text: body, turnId: 'turn', terminalStatus: 'error' as const };
  await deliverSessionWatchEvents('target', payload);
  expect(io.fetch).not.toHaveBeenCalled();
  expect(pendingSessionWatchCount()).toBe(1);
  io.dir = join(root, 'recovered');
  await deliverSessionWatchEvents('target', payload);
  const message = JSON.parse(io.fetch.mock.calls[0][1].body).message;
  expect(message.sessionEvent.type).toBe('watch.error');
  expect(JSON.parse(message.text).status).toBe('error');
  expect(pendingSessionWatchCount()).toBe(0);
});

it('rejects a conflicting pre-existing file without overwriting it', async () => {
  const path = join(root, createHash('sha256').update(body).digest('hex') + '.md');
  await writeFile(path, 'unrelated');
  await expect(materializeReplyBody(body, { messageId: 'r', refDir: root, resultMode: 'receipt' }))
    .rejects.toThrow('verification');
  expect(await readFile(path, 'utf8')).toBe('unrelated');
});

it('keeps mixed watch formats independent while sharing one original', async () => {
  registerPendingSessionWatch(watch);
  registerPendingSessionWatch({ ...watch, watchId: 'other', resultMode: 'ref' });
  await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' });
  const texts = new Map<string, string>(io.fetch.mock.calls.map(call => {
    const event = JSON.parse(call[1].body).message.sessionEvent;
    return [event.watchId, event.latestResult] as const;
  }));
  const path = await checkReceipt(texts.get('watch')!);
  expect(texts.get('other')).toContain('ref: ' + path);
  expect(await readdir(io.dir)).toHaveLength(1);
});

it('fails idle registration without an inline fallback when the store is unavailable', async () => {
  await writeFile(io.dir, 'blocked');
  io.latest.mockResolvedValue({ text: body, source: 'history' });
  io.fetch.mockResolvedValueOnce(Response.json({ ok: true, result: {
    delivery: 'already_idle', watchId: 'watch', targetSessionId: 'target', targetStateAtRegistration: 'idle',
  } }));
  const response = await handleAdminSessionWatch('caller', watch);
  expect(response.status).toBe(500);
  expect(response.response.watched).toBe(false);
  expect(JSON.stringify(response)).not.toContain('过程一');
  expect(JSON.parse(io.fetch.mock.calls[0][1].body).resultMode).toBe('receipt');
});

it('projects long idle and running answers in every mode from the same original', async () => {
  for (const resultMode of ['full', 'ref', 'receipt'] as const) {
    const modeWatch = { ...watch, watchId: `watch-${resultMode}`, resultMode };
    registerPendingSessionWatch(modeWatch);
    await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' });
    const live = JSON.parse(io.fetch.mock.calls.at(-1)![1].body).message.text;
    io.latest.mockResolvedValue({ text: body, source: 'history' });
    io.fetch.mockResolvedValueOnce(Response.json({ ok: true, result: {
      delivery: 'already_idle', watchId: modeWatch.watchId, targetSessionId: 'target', targetStateAtRegistration: 'idle',
    } }));
    const idle = await handleAdminSessionWatch('caller', modeWatch);
    for (const text of [live, idle.response.latestResult!.text!]) {
      if (resultMode === 'receipt') await checkReceipt(text);
      else expect(text).toContain('ref: ');
      expect(text).not.toContain(body);
      if (resultMode !== 'full') expect(text).not.toContain('过程一');
    }
  }
  expect(await readdir(io.dir)).toHaveLength(1);
});

const remote = {
  opId: '00000000-0000-4000-8000-000000000001',
  returnRouteId: '00000000-0000-4000-8000-000000000002',
};

// Both metadata recovery and result publication use this isolated Node entry.
// The child exits before importing storage if the synthetic root is not its own.
function runIsolatedChild(action: string, scriptBody: string, input: unknown): string {
  const script = `
    import { readFileSync, realpathSync } from 'node:fs';
    import { join, dirname } from 'node:path';
    import { tmpdir } from 'node:os';
    const [action, root] = process.argv.slice(1);
    if (process.env.INBOX_CI_ROOT && process.env.INBOX_GUARD_PID !== String(process.pid)) process.exit(86);
    if (process.env.AGENTEAM_QA_SANDBOX !== '1' || !root ||
        dirname(realpathSync(root)) !== realpathSync(tmpdir()) ||
        join(root, 'data') !== process.env.AGENTEAM_DATA_DIR ||
        readFileSync(join(root, 'marker'), 'utf8') !== 'synthetic-04') process.exit(81);
    const { resolveAgenteamDataPath } = await import('./src/server/utils/data-root.ts');
    if (resolveAgenteamDataPath('inbox-refs') !== join(root, 'data', 'inbox-refs')) process.exit(84);
    ${scriptBody}
  `;
  return execFileSync(process.execPath, [
    '--import', 'tsx/esm', '--input-type=module', '--eval', script, action, root,
  ], {
    env: {
      ...(process.env.INBOX_CI_ROOT ? {
        INBOX_CI_PARENT: process.env.INBOX_CI_PARENT,
        INBOX_CI_ROOT: process.env.INBOX_CI_ROOT,
        INBOX_CHILD_ROOT: root,
        NODE_OPTIONS: process.env.INBOX_GUARD_OPTION,
        TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
      } : {}),
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(),
      HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), AGENTEAM_DATA_DIR: join(root, 'data'), AGENTEAM_QA_SANDBOX: '1', TSX_DISABLE_CACHE: '1',
    },
    encoding: 'utf8', input: JSON.stringify(input), timeout: action === 'publish' ? 40000 : 10000,
  });
}

function runStoreChild(action: 'write' | 'read', input: InboxTurnMeta[] = []): InboxTurnMeta[] {
  const stdout = runIsolatedChild(action, `
    const store = await import('./src/server/inbox/turn-meta-store.ts');
    if (store.getInboxTurnMetaFilePath('target') !== join(root, 'data', 'inbox-turn-meta', 'target.json')) process.exit(82);
    if (action === 'write') {
      for (const meta of JSON.parse(readFileSync(0, 'utf8'))) store.persistInboxTurnMeta(meta, 'target');
    } else if (action === 'read') {
      process.stdout.write(JSON.stringify(store.loadPersistedInboxTurnMetas('target')));
    } else process.exit(83);
  `, input);
  return action === 'write' ? [] : JSON.parse(stdout);
}

it('keeps remote ref and receipt closed after a fresh process reloads turn metadata', async () => {
  const entries = (['ref', 'receipt'] as const).map(resultMode => ({
    fromSessionId: 'caller', fromLabel: 'caller', originalMessageId: 'request-' + resultMode,
    originalSnippet: 'query', networkReturn: remote, resultMode, replyBack: true,
  }));
  await writeFile(join(root, 'marker'), 'synthetic-04', { flag: 'wx' });
  runStoreChild('write', entries);
  const persisted = await readFile(join(root, 'data', 'inbox-turn-meta', 'target.json'), 'utf8');
  expect(JSON.parse(persisted).metas).toMatchObject(entries);
  const recovered = runStoreChild('read');
  expect(recovered).toMatchObject(entries);
  for (const meta of recovered) {
    // Watches are in-memory only. Recreate this boundary explicitly.
    registerPendingSessionWatch({ ...watch, watchId: meta.originalMessageId, networkReturn: remote,
      resultMode: meta.resultMode });
    await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' }, [meta]);
    expect(deliverNetworkReturn).not.toHaveBeenCalled();
    expect(io.fetch).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain('refs');
    expect(await readdir(join(root, 'data'))).toEqual(['inbox-turn-meta']);
  }
}, 30000);

it('returns full remote request and active watch bodies inline through distinct routes', async () => {
  const watchRoute = { ...remote, returnRouteId: '00000000-0000-4000-8000-000000000003' };
  registerPendingSessionWatch({ ...watch, networkReturn: watchRoute, resultMode: 'full' });
  vi.mocked(deliverNetworkReturn).mockResolvedValue('delivered');
  await deliverSessionWatchEvents('target', { text: body, turnId: 'turn' }, [{
    fromSessionId: 'caller', fromLabel: 'caller', originalMessageId: 'r', originalSnippet: 'query',
    networkReturn: remote, resultMode: 'full', replyBack: true,
  }]);
  expect(deliverNetworkReturn).toHaveBeenCalledTimes(2);
  expect(deliverNetworkReturn).toHaveBeenCalledWith(remote, expect.objectContaining({
    type: 'send.result', requestEventId: 'r', payload: body,
  }));
  expect(deliverNetworkReturn).toHaveBeenCalledWith(watchRoute, expect.objectContaining({
    type: 'watch.completed', watchId: 'watch', latestResult: body,
  }));
  expect(pendingSessionWatchCount()).toBe(0);
  expect(io.fetch).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual([]);
});

// Hold the real link() promise open until another Node process has actually
// attempted publication. The barrier is the peer's exit, not a timer.
const publicationScript = `
  import fs from 'node:fs/promises';
  import assert from 'node:assert/strict';
  import { execFileSync } from 'node:child_process';
  import { createHash } from 'node:crypto';
  import { syncBuiltinESMExports } from 'node:module';
  const text = JSON.parse(readFileSync(0, 'utf8'));
  const dir = resolveAgenteamDataPath('inbox-refs');
  const digest = createHash('sha256').update(text).digest('hex');
  const path = join(dir, digest + '.md');
  const { link, lstat } = fs;
  const observations = [];
  let contender;
  let linkedIdentity;
  function peer(name) {
    // Re-enter the same --eval script with its sandbox checks and bounded env.
    return JSON.parse(execFileSync(process.execPath, [...process.execArgv, name, root], {
      encoding: 'utf8', input: JSON.stringify(text), timeout: 10000,
    }));
  }
  async function identity(file) {
    const s = await lstat(file, { bigint: true });
    assert.ok(s.isFile());
    assert.equal(s.mode & 0o222n, 0n);
    if (process.platform !== 'win32') assert.equal(s.mode & 0o777n, 0o400n);
    return [String(s.dev), String(s.ino), Number(s.mode), Number(s.size), Number(s.nlink)];
  }
  fs.lstat = async (file, ...args) => {
    const s = await lstat(file, ...args);
    if (file === path) observations.push(s.nlink);
    return s;
  };
  fs.link = async (source, target) => {
    assert.equal(action, 'publish');
    assert.equal(target, path);
    await link(source, target);
    const initial = await identity(target);
    assert.equal(initial[4], 2);
    linkedIdentity = initial.slice(0, 4);
    assert.deepEqual(await identity(source), initial);
    contender = peer('contend');
    assert.notEqual(contender.pid, process.pid);
    assert.deepEqual(await identity(target), initial);
    assert.deepEqual(await identity(source), initial);
  };
  syncBuiltinESMExports();
  const { materializeReplyBody } = await import('./src/server/inbox/reply-body.ts');
  const attempt = () => materializeReplyBody(text, { messageId: action, resultMode: 'receipt' });
  if (action === 'contend') {
    await assert.rejects(attempt(), { message: 'Stored result failed verification' });
    assert.ok(observations.length > 1 && observations.every(n => n === 2));
    process.stdout.write(JSON.stringify({ pid: process.pid, observations }));
  } else if (action === 'publish') {
    const result = await attempt();
    assert.ok(contender);
    const winner = await identity(path);
    assert.equal(winner[4], 1);
    assert.deepEqual(winner.slice(0, 4), linkedIdentity);
    const retry = peer('retry');
    assert.deepEqual(await identity(path), winner);
    assert.deepEqual(retry, result);
    assert.equal(result.refPath, path);
    assert.equal(await fs.readFile(path, 'utf8'), text);
    assert.deepEqual(JSON.parse(result.text), { status: 'ok', refPath: path, bytes: Buffer.byteLength(text), sha256: digest });
    // A lasting second name outside the ref directory must not be "repaired".
    const other = join(root, 'other-owner');
    await link(path, other);
    const shared = await identity(other);
    assert.equal(shared[4], 2);
    const denied = peer('contend');
    assert.deepEqual(await identity(other), shared);
    assert.deepEqual(await identity(path), shared);
    assert.equal(await fs.readFile(other, 'utf8'), text);
    process.stdout.write(JSON.stringify({ result, contender, denied }));
  } else if (action === 'retry') {
    const result = await attempt();
    assert.ok(observations.length > 0 && observations.every(n => n === 1));
    process.stdout.write(JSON.stringify(result));
  } else process.exit(85);
`;

it('rejects a live two-name publisher, reuses its protected winner and refuses a lasting alias', async () => {
  await writeFile(join(root, 'marker'), 'synthetic-04', { flag: 'wx' });
  const raw = runIsolatedChild('publish', publicationScript, body);
  expect(raw).not.toContain('过程一');
  const { result, contender, denied } = JSON.parse(raw);
  for (const peer of [contender, denied]) {
    expect(peer.observations.length).toBeGreaterThan(1);
    expect(new Set(peer.observations)).toEqual(new Set([2]));
  }
  const dir = join(root, 'data', 'inbox-refs');
  const name = createHash('sha256').update(body).digest('hex') + '.md';
  expect(result.refPath).toBe(join(dir, name));
  expect(JSON.parse(result.text).refPath).toBe(result.refPath);
  await checkReceipt(result.text);
  expect(await readdir(dir)).toEqual([name]);
}, 45000);
