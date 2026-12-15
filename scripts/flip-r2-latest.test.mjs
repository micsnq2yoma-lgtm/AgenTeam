import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flipR2Latest, parseCliArgs, sanitizeSummaryText } from './flip-r2-latest.mjs';

const BASE_URL = 'https://download.agenteamhub.com';

function makeResponse({ status = 200, body = '', headers = {} } = {}) {
  const normalized = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => normalized.get(String(name).toLowerCase()) ?? null,
    },
    text: async () => body,
  };
}

function validManifest(version = '0.8.13', overrides = {}) {
  return JSON.stringify({
    version,
    notes: `AgenTeam v${version}`,
    pub_date: '2026-12-13T12:00:00Z',
    platforms: {
      'windows-x86_64': {
        signature: 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHNpZ25hdHVyZQ==',
        url: `${BASE_URL}/releases/v${version}/AgenTeam_${version}_x64-setup.exe`,
      },
    },
    ...overrides,
  });
}

test('rejects invalid target_version including surrounding whitespace, newlines, and injection with 0 network requests', async () => {
  const invalidVersions = [
    '',
    'v0.8.13',
    '0.8.13-beta.1',
    '0.8',
    '01.2.3',
    '../etc/passwd',
    ' 0.8.13',
    '0.8.13 ',
    ' 0.8.13 ',
    '0.8.13\n',
    '0.8.13\r\n',
    '0.8.13;id',
  ];
  for (const bad of invalidVersions) {
    // parseCliArgs must NOT trim targetVersion so surrounding whitespace is rejected downstream.
    assert.equal(parseCliArgs(['--target-version', bad], {}).targetVersion, bad);
    let calls = 0;
    await assert.rejects(
      () =>
        flipR2Latest({
          targetVersion: bad,
          fetchImpl: async () => {
            calls += 1;
            return makeResponse();
          },
        }),
      /Invalid target_version/,
    );
    assert.equal(calls, 0, `expected 0 network calls for ${JSON.stringify(bad)}`);
  }
});

test('flips releases/latest.json end-to-end with SigV4 headers, cache-control, and post-PUT verification', async () => {
  const manifestBody = validManifest('0.8.13');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    calls.push({ url, method, headers: init.headers || {}, body: init.body });

    if (method === 'GET' && url === `${BASE_URL}/releases/v0.8.13/latest.json`) {
      return makeResponse({ status: 200, body: manifestBody });
    }
    if (
      method === 'HEAD' &&
      url === `${BASE_URL}/releases/v0.8.13/AgenTeam_0.8.13_x64-setup.exe`
    ) {
      return makeResponse({ status: 200, headers: { 'content-length': '418000000' } });
    }
    if (
      method === 'PUT' &&
      url === 'https://acct123.r2.cloudflarestorage.com/agenteam-downloads/releases/latest.json'
    ) {
      return makeResponse({ status: 200 });
    }
    if (method === 'GET' && url.startsWith(`${BASE_URL}/releases/latest.json?_cb=`)) {
      return makeResponse({ status: 200, body: manifestBody });
    }
    throw new Error(`Unexpected fetch call: ${method} ${url}`);
  };

  const result = await flipR2Latest({
    targetVersion: '0.8.13',
    reason: 'Pause v0.8.14 rollout',
    accountId: 'acct123',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
    fetchImpl,
    now: () => 1765770000000,
    sleep: async () => {},
  });

  assert.equal(result.ok, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.targetVersion, '0.8.13');
  assert.equal(result.verifiedVersion, '0.8.13');
  assert.equal(result.installerBytes, 418000000);
  assert.equal(calls.length, 4);

  const putCall = calls[2];
  assert.equal(putCall.method, 'PUT');
  assert.equal(putCall.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(putCall.headers['cache-control'], 'no-cache, max-age=0');
  assert.match(putCall.headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-access-key\//);
  assert.ok(putCall.headers['x-amz-date']);
  assert.ok(putCall.headers['x-amz-content-sha256']);
  assert.equal(Buffer.from(putCall.body).toString('utf8'), manifestBody);

  const verifyCall = calls[3];
  assert.equal(verifyCall.url, `${BASE_URL}/releases/latest.json?_cb=1765770000000`);
});

test('blocks flip with 0 S3 PUT calls when any preflight check fails', async () => {
  const cases = [
    {
      name: 'versioned latest.json 404',
      manifestRes: makeResponse({ status: 404 }),
      headRes: makeResponse({ status: 200, headers: { 'content-length': '12345' } }),
      pattern: /returned HTTP 404/,
    },
    {
      name: 'manifest version mismatch',
      manifestRes: makeResponse({ status: 200, body: validManifest('0.8.14') }),
      headRes: makeResponse({ status: 200, headers: { 'content-length': '12345' } }),
      pattern: /Manifest version mismatch/,
    },
    {
      name: 'empty windows signature',
      manifestRes: makeResponse({
        status: 200,
        body: validManifest('0.8.13', {
          platforms: {
            'windows-x86_64': {
              signature: '   ',
              url: `${BASE_URL}/releases/v0.8.13/AgenTeam_0.8.13_x64-setup.exe`,
            },
          },
        }),
      }),
      headRes: makeResponse({ status: 200, headers: { 'content-length': '12345' } }),
      pattern: /missing non-empty platforms\['windows-x86_64'\]\.signature/,
    },
    {
      name: 'installer url prefix mismatch',
      manifestRes: makeResponse({
        status: 200,
        body: validManifest('0.8.13', {
          platforms: {
            'windows-x86_64': {
              signature: 'sig-ok',
              url: 'https://evil.example.com/releases/v0.8.13/setup.exe',
            },
          },
        }),
      }),
      headRes: makeResponse({ status: 200, headers: { 'content-length': '12345' } }),
      pattern: /must start with/,
    },
    {
      name: 'HEAD installer returns 404',
      manifestRes: makeResponse({ status: 200, body: validManifest('0.8.13') }),
      headRes: makeResponse({ status: 404, headers: { 'content-length': '0' } }),
      pattern: /Installer artifact check failed/,
    },
    {
      name: 'HEAD installer returns content-length 0',
      manifestRes: makeResponse({ status: 200, body: validManifest('0.8.13') }),
      headRes: makeResponse({ status: 200, headers: { 'content-length': '0' } }),
      pattern: /Installer artifact check failed/,
    },
  ];

  for (const tc of cases) {
    let putCalls = 0;
    await assert.rejects(
      () =>
        flipR2Latest({
          targetVersion: '0.8.13',
          accountId: 'acct123',
          accessKeyId: 'ak',
          secretAccessKey: 'sk',
          fetchImpl: async (url, init = {}) => {
            const method = (init.method || 'GET').toUpperCase();
            if (method === 'PUT') {
              putCalls += 1;
              return makeResponse({ status: 200 });
            }
            if (method === 'HEAD') return tc.headRes;
            return tc.manifestRes;
          },
          sleep: async () => {},
        }),
      tc.pattern,
      tc.name,
    );
    assert.equal(putCalls, 0, `${tc.name}: expected 0 S3 PUT calls`);
  }
});

test('fails when post-flip public verification returns mismatched version', async () => {
  let putCalls = 0;
  await assert.rejects(
    () =>
      flipR2Latest({
        targetVersion: '0.8.13',
        accountId: 'acct123',
        accessKeyId: 'ak',
        secretAccessKey: 'sk',
        verifyAttempts: 2,
        sleep: async () => {},
        fetchImpl: async (url, init = {}) => {
          const method = (init.method || 'GET').toUpperCase();
          if (method === 'GET' && url === `${BASE_URL}/releases/v0.8.13/latest.json`) {
            return makeResponse({ status: 200, body: validManifest('0.8.13') });
          }
          if (method === 'HEAD') {
            return makeResponse({ status: 200, headers: { 'content-length': '418000000' } });
          }
          if (method === 'PUT') {
            putCalls += 1;
            return makeResponse({ status: 200 });
          }
          if (method === 'GET' && url.startsWith(`${BASE_URL}/releases/latest.json?_cb=`)) {
            return makeResponse({ status: 200, body: validManifest('0.8.14') });
          }
          throw new Error(`Unexpected call: ${method} ${url}`);
        },
      }),
    /Post-flip verification failed.*expected version "0\.8\.13", got "0\.8\.14"/,
  );
  assert.equal(putCalls, 1);
});

test('dry-run validates preflight checks without issuing S3 PUT and parseCliArgs reads flags/env', async () => {
  const parsed = parseCliArgs(
    ['--target-version', '0.8.13', '--reason=Pause rollout', '--dry-run'],
    { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
  );
  assert.deepEqual(parsed, {
    targetVersion: '0.8.13',
    reason: 'Pause rollout',
    publicBaseUrl: BASE_URL,
    summaryFile: '/tmp/summary.md',
    dryRun: true,
  });

  let putCalls = 0;
  const res = await flipR2Latest({
    targetVersion: '0.8.13',
    reason: 'dry run check',
    dryRun: true,
    fetchImpl: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      if (method === 'PUT') putCalls += 1;
      if (method === 'HEAD') {
        return makeResponse({ status: 200, headers: { 'content-length': '1024' } });
      }
      return makeResponse({ status: 200, body: validManifest('0.8.13') });
    },
  });
  assert.equal(res.dryRun, true);
  assert.equal(putCalls, 0);
});

test('sanitizes reason against newline, control-char, and Markdown injection when writing GITHUB_STEP_SUMMARY', async () => {
  const ctrlChars = String.fromCharCode(0, 7, 27, 127);
  const maliciousReason = `Pause v0.8.14\r\n## Fake Heading\n- spoof \`code\` ${ctrlChars} <script>`;
  const sanitized = sanitizeSummaryText(maliciousReason);
  for (const ch of sanitized) {
    const code = ch.charCodeAt(0);
    assert.ok(code > 0x1f && code !== 0x7f, `unexpected control char U+${code.toString(16)}`);
  }
  assert.ok(!sanitized.includes('\n'));
  assert.ok(sanitized.includes('\\#\\# Fake Heading'));
  assert.ok(sanitized.includes('\\`code\\`'));
  assert.ok(sanitized.includes('\\<script\\>'));

  const dir = await mkdtemp(join(tmpdir(), 'flip-r2-summary-'));
  const summaryPath = join(dir, 'step-summary.md');
  try {
    const manifestBody = validManifest('0.8.13');
    await flipR2Latest({
      targetVersion: '0.8.13',
      reason: maliciousReason,
      summaryFile: summaryPath,
      accountId: 'acct123',
      accessKeyId: 'ak',
      secretAccessKey: 'sk',
      sleep: async () => {},
      fetchImpl: async (url, init = {}) => {
        const method = (init.method || 'GET').toUpperCase();
        if (method === 'HEAD') {
          return makeResponse({ status: 200, headers: { 'content-length': '1024' } });
        }
        if (method === 'PUT') {
          return makeResponse({ status: 200 });
        }
        return makeResponse({ status: 200, body: manifestBody });
      },
    });

    const content = await readFile(summaryPath, 'utf8');
    const lines = content.trim().split('\n');
    // Strictly: title, blank, Target Version, Audit Reason, Status (no injected extra lines/headings).
    assert.equal(lines.length, 5);
    assert.equal(lines[0], '## Flip R2 `releases/latest.json`');
    assert.equal(lines[2], '- **Target Version**: `0.8.13`');
    assert.ok(lines[3].startsWith('- **Audit Reason**: '));
    assert.equal(lines.some((line) => line.startsWith('## Fake Heading')), false);
    assert.equal(lines.some((line) => line.startsWith('- spoof')), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
