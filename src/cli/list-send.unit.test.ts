import { afterEach, expect, it, vi } from 'vitest';
import * as cli from './agenteam';

afterEach(() => { vi.restoreAllMocks(); });

const refused = () => new TypeError('fetch failed', { cause: { syscall: 'connect', code: 'ECONNREFUSED' } });

it.each(['employee/send', 'session/send'])('%s retries once with one UUID', async route => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(refused());
  expect(await cli.callApi(route, { prompt: 'work' })).toMatchObject({ code: 'AGENTEAM_UNAVAILABLE' });
  const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies[0].messageId).toMatch(/^[a-f0-9-]{36}$/);
  expect(bodies).toEqual([bodies[0], bodies[0]]);
});

it.each([new DOMException('deadline', 'AbortError'), new DOMException('deadline', 'TimeoutError'),
  ...['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].map(code => new TypeError('fetch failed', { cause: { code } })),
  Object.assign(refused(), { ambiguous: true }),
  Object.assign(refused(), { code: 'admission_unconfirmed' }),
  Object.assign(refused(), { bytesWritten: 1 }),
  Object.assign(refused(), { status: 500 }),
])('never retries uncertain transport %s', async error => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(error);
  expect(await cli.callApi('employee/send')).toMatchObject({ code: 'admission_unconfirmed', messageId: expect.any(String) });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['admission_unconfirmed', 'MESSAGE_ID_CONFLICT', 'ECONNREFUSED'])('preserves HTTP failure %s', async code => {
  const result = { success: false, error: 'failed', code, ambiguous: true };
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(result, { status: 503 }));
  expect(await cli.callApi('session/send')).toMatchObject(result);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(['employee', 'session', 'task', 'matter'])('%s list opt-in projection', group => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const original = { success: true, data: [{ id: 1, archivedSessionIds: ['x'] }, { id: 2 }] };
  cli.printResult(group, 'list', original, true);
  expect(log).toHaveBeenCalledWith(JSON.stringify(original, null, 2));
  const flags = { fields: 'id', limit: '1', compact: true };
  expect(cli.validateInternalCliInvocation([group, 'list'], flags)).toBeUndefined();
  cli.printResult(group, 'list', original, false, flags);
  const output = log.mock.calls.at(-1)?.[0];
  expect(output).not.toContain('\n');
  expect(JSON.parse(output)).toEqual({ success: true, data: [{ id: 1 }], meta: {
    source: group + '/list', totalCount: 2, returnedCount: 1, truncated: true, fields: ['id'],
  } });
});

it('counts UTF-8 output strictly over 8 KiB', () => {
  const stats = { count: 0, bytes: 0 };
  cli.measureLargeOutput('x'.repeat(8192), stats);
  cli.measureLargeOutput('\u4e2d'.repeat(3000), stats);
  expect(stats).toEqual({ count: 1, bytes: 9000 });
});

it('accepts a second acknowledgement after a proven connect failure', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { syscall: 'connect', code: 'ENOTCONN' } }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  expect(await cli.callApi('employee/send')).toMatchObject({ success: true });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects unlisted fields and invalid limits without opening other routes', () => {
  expect(cli.validateInternalCliInvocation(['employee', 'list'], { fields: 'archivedSessionIds' })).toBeTruthy();
  expect(cli.validateInternalCliInvocation(['matter', 'list'], { limit: '0' })).toBeTruthy();
  expect(cli.validateExternalCliInvocation(['session', 'list'], { agent: 'a', fields: 'sessionId', compact: true })).toBeUndefined();
  expect(cli.validateExternalCliInvocation(['matter', 'list'], { compact: true })).toBeTruthy();
});

it('marks a full session page as a lower bound', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  cli.printResult('session', 'list', { success: true, data: Array(50).fill({}) }, true, { limit: '50' });
  expect(JSON.parse(log.mock.calls[0][0]).meta).toMatchObject({ totalCountIsLowerBound: true, truncated: true });
});
