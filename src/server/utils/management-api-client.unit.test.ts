import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cancellableFetch: vi.fn(),
}));

vi.mock('./cancellation', () => ({
  cancellableFetch: mocks.cancellableFetch,
}));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  mocks.cancellableFetch.mockReset();
});

describe('resolveManagedOAuthCredential', () => {
  it('authenticates a Global Sidecar by its immutable process identity', async () => {
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '31415');
    vi.stubEnv('AGENTEAM_SIDECAR_GENERATION', '7');
    vi.stubEnv('AGENTEAM_SIDECAR_ID', '__global__');
    vi.stubEnv('AGENTEAM_INTERNAL_CLI_TOKEN', 'internal-capability');
    vi.stubEnv('AGENTEAM_SESSION_ID', 'stale-product-session');
    mocks.cancellableFetch.mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      accessToken: 'managed-token',
      credentialVersion: 3,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const { resolveManagedOAuthCredential } = await import('./management-api-client');
    await expect(resolveManagedOAuthCredential(
      'xai-sub',
      { reason: 'request' },
      undefined,
      { purpose: 'verification', expectedLineage: 'lineage-1' },
    )).resolves.toEqual({
      accessToken: 'managed-token',
      credentialVersion: 3,
    });

    const [url, options] = mocks.cancellableFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:31415/api/grok/bearer');
    expect(options.headers).toMatchObject({
      'X-AgenTeam-Sidecar-Generation': '7',
      'x-agenteam-internal-cli-token': 'internal-capability',
    });
    expect(JSON.parse(String(options.body))).toEqual({
      sidecarId: '__global__',
      reason: 'request',
      purpose: 'verification',
      expectedLineage: 'lineage-1',
    });
  });

  it('does not substitute a Product Session id for process authority', async () => {
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '31415');
    vi.stubEnv('AGENTEAM_SIDECAR_ID', '');
    vi.stubEnv('AGENTEAM_SESSION_ID', 'session-1');

    const { resolveManagedOAuthCredential } = await import('./management-api-client');
    await expect(resolveManagedOAuthCredential('xai-sub', { reason: 'request' }))
      .rejects.toThrow('Managed OAuth requires a Sidecar process identity');
    expect(mocks.cancellableFetch).not.toHaveBeenCalled();
  });
});


describe('isManagementHostAvailable', () => {
  it('requires both management env and the Sidecar main entrypoint marker', async () => {
    vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '31415');
    const client = await import('./management-api-client');
    // A test runner launched from a desktop Session inherits the env but is not
    // the Sidecar process that owns a work ledger.
    expect(client.isManagementHostAvailable()).toBe(false);
    client.markManagementHostActive();
    expect(client.isManagementHostAvailable()).toBe(true);
  });
});

describe('loopback input error projection', () => {
  it('preserves actionable schema details with a stable input-error code', async () => {
    const { readLoopbackJson } = await import('./loopback-response');
    const response = new Response('Failed to deserialize the JSON body into the target type: trigger.bogus: unknown field bogus', { status: 422, headers: { 'content-type': 'text/plain' } });
    await expect(readLoopbackJson(response, 'Management API')).resolves.toEqual({ ok: false, code: 'INPUT_VALIDATION_ERROR', error: 'Invalid input: trigger.bogus: unknown field bogus' });
  });
});

it('preserves mail denials and requires HTTP 200 for activity acknowledgements', async () => {
  vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '31415');
  const { managementApi } = await import('./management-api-client');
  const denial = { ok: false, code: 'MAIL_SESSION_REQUIRED', stage: 'mint',
    reason: 'workspace_identity_unresolved', traceId: 'trace', retryable: false };
  mocks.cancellableFetch.mockResolvedValueOnce(Response.json(denial, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ok: true }, { status: 202 }));
  await expect(managementApi('/api/mail/read', 'POST')).resolves.toEqual(denial);
  await expect(managementApi('/api/session/activity', 'POST')).resolves.toEqual({ ok: false });
});

it('preserves the internal matter 403 without forwarding arbitrary error details', async () => {
  vi.stubEnv('AGENTEAM_MANAGEMENT_PORT', '31415');
  const { managementApi } = await import('./management-api-client');
  mocks.cancellableFetch.mockResolvedValueOnce(Response.json({ detail: 'private' }, { status: 403 }));
  await expect(managementApi('/api/matter/list', 'POST')).resolves.toEqual({
    ok: false, code: 'MATTER_FORBIDDEN', error: 'Matter access denied.',
  });
});
