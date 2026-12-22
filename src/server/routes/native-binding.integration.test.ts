import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { legacyRuntimeForExecutor, type ExecutorKind, type NativeThreadMap } from '../../shared/executionTarget';
import type { SessionMetadata } from '../types/session';

const state = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => state.home }));
vi.mock('../agent-session', () => ({ recordNotificationEvent: vi.fn() }));
vi.mock('../runtimes/external-session', () => ({}));
vi.mock('../session-engine/builtin-adapter', () => ({ createBuiltinSessionEngine: vi.fn() }));
vi.mock('../session-engine/external-adapter', () => ({ createExternalSessionEngine: vi.fn() }));

let path: string;
beforeEach(async () => {
  vi.resetModules();
  state.home = await mkdtemp(join(process.cwd(), '.tmp-binding-'));
  await mkdir(join(state.home, '.agenteam'));
  path = join(state.home, '.agenteam', 'sessions.json');
});
afterEach(async () => { await rm(state.home, { recursive: true, force: true }); });

async function seed(fields: object) {
  const now = new Date().toISOString();
  await writeFile(path, JSON.stringify([{ id: 'old', title: 'old', agentDir: '/workspace',
    createdAt: now, lastActiveAt: now, ...fields }]));
}

async function post(executor: ExecutorKind, nativeSessions?: NativeThreadMap, status = 200) {
  const { handleSessionEngineRuntimeRoute } = await import('./session-engine-runtime');
  const url = '/api/session/active-target';
  const target = { executor, providerId: executor === 'managed-codex' ? 'codex-sub' : 'subscription', modelId: 'new' };
  const response = await handleSessionEngineRuntimeRoute(url, new Request('http://local' + url, {
    method: 'POST', body: JSON.stringify({ sessionId: 'old', target, nativeSessions }),
  }), { workspacePath: '/workspace', resolvePrewarmSessionId: () => 'old' });
  expect(response?.status).toBe(status);
  vi.resetModules();
  return (await import('../SessionStore')).getSessionMetadata('old')!;
}

it.each(['agy-acp', 'system-codex', 'managed-codex', 'claude-code', 'claude-sdk'] as const)(
  'keeps legacy %s on disk after a model change', async executor => {
    const key = executor === 'claude-sdk' ? 'sdkSessionId' : 'runtimeSessionId';
    await seed({ ...legacyRuntimeForExecutor(executor), [key]: 'original' });
    const restored = await post(executor);
    expect(restored[key]).toBe('original');
    expect(restored.nativeSessions?.[executor]?.nativeSessionId).toBe('original');
  });

it('backfills an empty map on a live V2 binding and flushes the rotated ID', async () => {
  const store = await import('../SessionStore');
  const meta = await store.createSession('/workspace', { runtime: 'antigravity', nativeSessions: {} });
  const active = store.getActiveSessionTranscript(meta.id)!;
  try {
    await store.updateSessionMetadata(meta.id, { runtimeSessionId: 'first' });
    await store.updateSessionMetadata(meta.id, { runtimeSessionId: 'rotated' });
    await store.updateSessionMetadata(meta.id, { runtimeSessionId: undefined, nativeSessions: {} });
    expect(await active.writer.flush()).toBe(true);
    expect(store.getPersistedSessionMetadata(meta.id)?.nativeSessions?.['agy-acp']?.nativeSessionId).toBe('rotated');
  } finally {
    await active.revoke();
  }
});

it('keeps late external initialization on its originating executor', async () => {
  await seed({ runtime: 'antigravity', runtimeSessionId: 'agy', nativeSessions: {} });
  expect((await post('agy-acp')).runtimeSessionId).toBe('agy');
  await post('system-codex');
  const store = await import('../SessionStore');
  await store.updateSessionMetadata('old', { runtimeSessionId: 'cx' });
  await store.updateSessionMetadata('old', { runtime: 'antigravity', runtimeSource: 'system-cli', runtimeSessionId: 'late' });
  expect(store.getSessionMetadata('old')?.runtimeSessionId).toBe('cx');
  expect((await post('agy-acp')).runtimeSessionId).toBe('late');
});

it('preserves SDK identity across omitted IDs and an external round trip', async () => {
  await seed({ runtime: 'builtin' });
  const store = await import('../SessionStore');
  await store.updateSessionMetadataForBinding('old', { sdkSessionId: 'sdk' }, () => true);
  await store.updateSessionMetadata('old', { sdkSessionId: undefined });
  expect(store.getSessionMetadata('old')?.sdkSessionId).toBe('sdk');
  expect((await post('claude-code')).sdkSessionId).toBeUndefined();
  expect((await post('claude-sdk')).sdkSessionId).toBe('sdk');
});

it('merges partial maps and restores the original executor without leaking IDs', async () => {
  const cursor = { nativeSessionId: 'sdk', lastSyncedTurnSeq: 7, updatedAt: new Date().toISOString() };
  await seed({ runtime: 'antigravity', runtimeSessionId: 'agy', nativeSessions: { 'claude-sdk': cursor } });
  const switched = await post('system-codex', { 'system-codex': { ...cursor, nativeSessionId: 'cx' } });
  expect(switched.runtime).toBe('codex');
  expect(switched.runtimeSessionId).toBe('cx');
  expect(switched.nativeSessions?.['claude-sdk']).toEqual(cursor);
  expect((await post('claude-code')).runtimeSessionId).toBeUndefined();
  expect((await post('agy-acp')).runtimeSessionId).toBe('agy');
});

it('synchronizes native writes, ignores undefined and honors explicit stale resets', async () => {
  await seed({ runtime: 'antigravity', nativeSessions: {} });
  const store = await import('../SessionStore');
  await store.updateSessionMetadata('old', { runtimeSessionId: 'fresh' });
  await store.updateSessionMetadata('old', { runtimeSessionId: undefined });
  const [row]: SessionMetadata[] = JSON.parse(await readFile(path, 'utf8'));
  expect(row.runtimeSessionId).toBe('fresh');
  expect(row.nativeSessions?.['agy-acp']?.nativeSessionId).toBe('fresh');
  await store.updateSessionMetadata('old', { runtimeSessionId: '' });
  expect((await post('agy-acp')).runtimeSessionId).toBeUndefined();
});

it('quarantines retired DSH without rewriting its legacy ID', async () => {
  await seed({ runtime: 'dsh', runtimeSessionId: 'retired' });
  expect((await post('claude-sdk', undefined, 409)).runtimeSessionId).toBe('retired');
});
