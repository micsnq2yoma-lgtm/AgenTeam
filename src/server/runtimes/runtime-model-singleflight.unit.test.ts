import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetRuntimeModelSingleFlightForTest,
  queryRuntimeModelsSingleFlight,
} from './runtime-model-singleflight';

describe('runtime model query single-flight', () => {
  beforeEach(() => {
    __resetRuntimeModelSingleFlightForTest();
  });

  it('deduplicates concurrent queries for the same runtime', async () => {
    let release!: (value: unknown[]) => void;
    const queryer = vi.fn(() => new Promise<unknown[]>((resolve) => { release = resolve; }));

    const a = queryRuntimeModelsSingleFlight('codex', queryer);
    const b = queryRuntimeModelsSingleFlight('codex', queryer);

    release([{ value: 'gpt', displayName: 'GPT' }]);

    await expect(Promise.all([a, b])).resolves.toEqual([
      [{ value: 'gpt', displayName: 'GPT' }],
      [{ value: 'gpt', displayName: 'GPT' }],
    ]);
    expect(queryer).toHaveBeenCalledTimes(1);
  });

  it('keeps system-cli and managed-provider model queries independent', async () => {
    let releaseSystem!: (value: unknown[]) => void;
    let releaseManaged!: (value: unknown[]) => void;
    const systemQueryer = vi.fn(() => new Promise<unknown[]>((resolve) => { releaseSystem = resolve; }));
    const managedQueryer = vi.fn(() => new Promise<unknown[]>((resolve) => { releaseManaged = resolve; }));

    const system = queryRuntimeModelsSingleFlight('codex', systemQueryer, 'system-cli');
    const managed = queryRuntimeModelsSingleFlight('codex', managedQueryer, 'managed-provider');

    releaseSystem([{ value: 'system-gpt' }]);
    releaseManaged([{ value: 'managed-gpt' }]);

    await expect(Promise.all([system, managed])).resolves.toEqual([
      [{ value: 'system-gpt' }],
      [{ value: 'managed-gpt' }],
    ]);
    expect(systemQueryer).toHaveBeenCalledTimes(1);
    expect(managedQueryer).toHaveBeenCalledTimes(1);
  });

  it('clears in-flight state after rejection', async () => {
    const queryer = vi.fn<() => Promise<unknown[]>>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([{ value: 'ok' }]);

    await expect(queryRuntimeModelsSingleFlight('claude-code', queryer)).rejects.toThrow('boom');
    await expect(queryRuntimeModelsSingleFlight('claude-code', queryer)).resolves.toEqual([{ value: 'ok' }]);
    expect(queryer).toHaveBeenCalledTimes(2);
  });

  it('does not single-flight builtin runtime', async () => {
    const queryer = vi.fn(async () => [{ value: 'should-not-run' }]);

    await expect(queryRuntimeModelsSingleFlight('builtin', queryer)).resolves.toEqual([]);
    expect(queryer).not.toHaveBeenCalled();
  });

  it('does not cache an empty catalogue (transient probe failure must retry)', async () => {
    let clock = 1_000;
    const queryer = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ value: 'gpt' }]);

    await expect(queryRuntimeModelsSingleFlight('antigravity', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([]);
    clock += 1_000;
    await expect(queryRuntimeModelsSingleFlight('antigravity', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([{ value: 'gpt' }]);

    expect(queryer).toHaveBeenCalledTimes(2);
  });

  it('serves a fresh cached catalog without re-querying inside the TTL', async () => {
    let clock = 1_000;
    const queryer = vi.fn(async () => [{ value: 'gpt' }]);

    await expect(queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([{ value: 'gpt' }]);
    clock += 30_000;
    await expect(queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([{ value: 'gpt' }]);

    expect(queryer).toHaveBeenCalledTimes(1);
  });

  it('serves stale results and revalidates in the background, then serves the new catalog', async () => {
    let clock = 1_000;
    const queryer = vi.fn()
      .mockResolvedValueOnce([{ value: 'old' }])
      .mockResolvedValueOnce([{ value: 'new' }]);

    await queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    });
    clock += 90_000;

    await expect(queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([{ value: 'old' }]);

    await vi.waitFor(() => expect(queryer).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    })).resolves.toEqual([{ value: 'new' }]);
  });

  it('queries again once the stale window has fully expired', async () => {
    let clock = 1_000;
    const queryer = vi.fn(async () => [{ value: 'gpt' }]);

    await queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    });
    clock += 10 * 60_000;
    await queryRuntimeModelsSingleFlight('codex', queryer, 'system-cli', undefined, {
      now: () => clock,
    });

    expect(queryer).toHaveBeenCalledTimes(2);
  });

  it('isolates cached catalogs by CLI path and account identity', async () => {
    const queryer = vi.fn(async () => [{ value: 'gpt' }]);
    const base = { now: () => 1_000 };

    await queryRuntimeModelsSingleFlight('codex', queryer, 'managed-provider', undefined, {
      ...base,
      cacheIdentity: { cliPath: '/a/codex', cliVersion: '1.0.0', accountIdentity: 'acct-a' },
    });
    await queryRuntimeModelsSingleFlight('codex', queryer, 'managed-provider', undefined, {
      ...base,
      cacheIdentity: { cliPath: '/a/codex', cliVersion: '1.0.0', accountIdentity: 'acct-b' },
    });
    await queryRuntimeModelsSingleFlight('codex', queryer, 'managed-provider', undefined, {
      ...base,
      cacheIdentity: { cliPath: '/b/codex', cliVersion: '2.0.0', accountIdentity: 'acct-a' },
    });

    expect(queryer).toHaveBeenCalledTimes(3);
  });

  it('bypasses the cache when a caller explicitly refreshes', async () => {
    const queryer = vi.fn(async () => [{ value: 'gpt' }]);

    await queryRuntimeModelsSingleFlight('codex', queryer);
    await queryRuntimeModelsSingleFlight('codex', queryer, undefined, undefined, {
      forceRefresh: true,
    });

    expect(queryer).toHaveBeenCalledTimes(2);
  });

  it('aborts the owned query only after every subscriber has cancelled', async () => {
    const first = new AbortController();
    const second = new AbortController();
    let ownerSignal!: AbortSignal;
    const queryer = vi.fn((signal: AbortSignal) => new Promise<unknown[]>((_, reject) => {
      ownerSignal = signal;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

    const a = queryRuntimeModelsSingleFlight('claude-code', queryer, undefined, first.signal);
    const b = queryRuntimeModelsSingleFlight('claude-code', queryer, undefined, second.signal);
    first.abort(new Error('first cancelled'));

    await expect(a).rejects.toThrow('first cancelled');
    expect(ownerSignal.aborted).toBe(false);

    second.abort(new Error('second cancelled'));
    await expect(b).rejects.toThrow('second cancelled');
    expect(ownerSignal.aborted).toBe(true);
    expect(queryer).toHaveBeenCalledTimes(1);
  });
});
