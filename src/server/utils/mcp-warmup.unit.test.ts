import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MCP_WARMUP_CACHE_TTL_MS,
  createFileMcpWarmupCache,
  isWarmableMcpServer,
  mcpWarmupKey,
  resetMcpWarmupCacheForTests,
  warmNpxMcpPackage,
} from './mcp-warmup';

const launch = { command: 'node', args: ['npx-cli.js', '-y', '@playwright/mcp@0.0.68'], env: {} };

function handle(opts: { stderr?: string; exitCode?: number; error?: Error; never?: boolean } = {}) {
  const encoder = new TextEncoder();
  let closeStream = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (opts.stderr) controller.enqueue(encoder.encode(opts.stderr));
      closeStream = () => { try { controller.close(); } catch { /* already closed */ } };
      if (!opts.never) closeStream();
    },
  });
  let release!: (code: number) => void;
  const exited = opts.never ? new Promise<number>((resolve) => { release = resolve; }) : Promise.resolve(opts.exitCode ?? 0);
  return {
    pid: 1, stdin: null, stdout: null, stderr: stream, exited,
    error: opts.error, exitSignal: undefined, unref() {},
    // Killing a real child closes its pipes too.
    kill: vi.fn(() => { release?.(-1); closeStream(); }),
  };
}

describe('warmNpxMcpPackage', () => {
  beforeEach(() => resetMcpWarmupCacheForTests());

  it('runs the package once with --help and stdin closed, then remembers it', async () => {
    const spawn = vi.fn(() => handle()) as never;
    expect(await warmNpxMcpPackage(launch, { spawn })).toEqual({ status: 'warmed' });
    expect((spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual(['node', 'npx-cli.js', '-y', '@playwright/mcp@0.0.68', '--help']);
    expect((spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({ stdin: 'ignore' });
    expect(await warmNpxMcpPackage(launch, { spawn })).toEqual({ status: 'cached' });
    expect((spawn as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it('treats a non-zero --help exit as warmed (some packages exit 1) but a fetch error as a failure', async () => {
    expect(await warmNpxMcpPackage(launch, { spawn: (() => handle({ exitCode: 1 })) as never })).toEqual({ status: 'warmed' });
    resetMcpWarmupCacheForTests();
    expect(await warmNpxMcpPackage(launch, { spawn: (() => handle({ exitCode: 1, stderr: 'npm error code ENOTFOUND registry' })) as never }))
      .toEqual({ status: 'failed', reason: 'network' });
  });

  it('does not mistake the word "proxy" in ordinary output for a network failure', async () => {
    expect(await warmNpxMcpPackage(launch, { spawn: (() => handle({ stderr: 'Usage: --proxy-server <url>' })) as never }))
      .toEqual({ status: 'warmed' });
  });

  it('kills a warmup that exceeds the timeout and reports it without throwing or caching', async () => {
    const hung = handle({ never: true });
    const result = await warmNpxMcpPackage(launch, { timeoutMs: 20, spawn: (() => hung) as never });
    expect(result).toEqual({ status: 'failed', reason: 'timeout' });
    expect(hung.kill).toHaveBeenCalled();
    expect(await warmNpxMcpPackage(launch, { spawn: (() => handle()) as never })).toEqual({ status: 'warmed' });
  });

  it('reports a spawn failure instead of throwing', async () => {
    expect(await warmNpxMcpPackage(launch, { spawn: (() => { throw new Error('ENOENT'); }) as never }))
      .toEqual({ status: 'failed', reason: 'spawn_error' });
    expect(await warmNpxMcpPackage(launch, { spawn: (() => handle({ error: new Error('boom') })) as never }))
      .toEqual({ status: 'failed', reason: 'spawn_error' });
  });
});

describe('isWarmableMcpServer', () => {
  it('warms npx servers and the bundled Playwright entry, nothing else', () => {
    expect(isWarmableMcpServer({ type: 'stdio', command: 'npx' })).toBe(true);
    expect(isWarmableMcpServer({ type: 'stdio', command: '__bundled_playwright_mcp__' })).toBe(true);
    expect(isWarmableMcpServer({ type: 'stdio', command: 'node' })).toBe(false);
    expect(isWarmableMcpServer({ type: 'http', command: 'npx' })).toBe(false);
  });
});

describe('persistent MCP warmup cache', () => {
  let dir: string;

  beforeEach(() => {
    resetMcpWarmupCacheForTests();
    dir = mkdtempSync(join(tmpdir(), 'agenteam-mcp-warmup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('remembers a warmed package across simulated app restarts without spawning again', async () => {
    const file = join(dir, 'cache.json');
    const firstSpawn = vi.fn(() => handle()) as never;
    const first = await warmNpxMcpPackage(launch, { spawn: firstSpawn, cache: createFileMcpWarmupCache(file) });
    expect(first).toEqual({ status: 'warmed' });
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));

    // A new app process starts with an empty in-memory set but the same cache file.
    resetMcpWarmupCacheForTests();
    const secondSpawn = vi.fn(() => handle()) as never;
    const second = await warmNpxMcpPackage(launch, { spawn: secondSpawn, cache: createFileMcpWarmupCache(file) });
    expect(second).toEqual({ status: 'cached' });
    expect(secondSpawn).not.toHaveBeenCalled();
  });

  it('expires entries after the cache TTL so a broken npm cache is re-probed', async () => {
    const file = join(dir, 'cache.json');
    let clock = 1_700_000_000_000;
    const writer = createFileMcpWarmupCache(file, () => clock);
    await warmNpxMcpPackage(launch, { spawn: (() => handle()) as never, cache: writer });
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));

    clock += MCP_WARMUP_CACHE_TTL_MS + 1;
    expect(createFileMcpWarmupCache(file, () => clock).has(mcpWarmupKey(launch))).toBe(false);
  });

  it('treats a corrupt cache file as cold instead of failing the warmup', async () => {
    const file = join(dir, 'cache.json');
    writeFileSync(file, '{not json', 'utf8');
    const spawn = vi.fn(() => handle()) as never;
    expect(await warmNpxMcpPackage(launch, { spawn, cache: createFileMcpWarmupCache(file) })).toEqual({ status: 'warmed' });
    expect((spawn as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });
});
