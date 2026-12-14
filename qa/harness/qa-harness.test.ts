import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assemblePortableQa,
  assertSafePortableOutputDir,
  parseBundleResources,
  verifyPortableQaManifest,
} from '../../scripts/assemble-portable-qa.mjs';
import {
  assertAntiFlickerTemporal,
  assertCardGridAndNoOverflow,
  assertCaretBackdropSync,
  assertNoIllegalOverlap,
  assertTypographyAndHitTargets,
} from './assertions.mjs';
import {
  buildQaLaunchArgs,
  launchQaCandidate,
  validateLoopbackUrl,
  validateQaSandboxPath,
} from './cdp-launcher.mjs';
import { verifyEvidencePack, writeEvidencePack } from './evidence-pack.mjs';
import { startMockHubServer, startMockLlmServer } from './mock-servers.mjs';
import { KNOWN_BAD_MUTATION_FIXTURES, runMutationCanarySuite } from './mutation-canary.mjs';

const tempDirs: string[] = [];

function createScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('QA Sandbox Path & CDP Launcher Fail-Closed Guard', () => {
  it('rejects empty, relative, UNC, and real ~/.agenteam overlapping paths', () => {
    const fakeHome = createScratchDir('qa-cdp-home-');
    const realAgenteam = join(fakeHome, '.agenteam');
    mkdirSync(realAgenteam, { recursive: true });

    expect(() => validateQaSandboxPath('', { homeDir: fakeHome })).toThrow(/non-empty/);
    expect(() => validateQaSandboxPath('qa-sandbox', { homeDir: fakeHome })).toThrow(/absolute/);
    expect(() => validateQaSandboxPath('\\\\fileserver\\share\\sandbox', { homeDir: fakeHome })).toThrow(/UNC/);
    expect(() => validateQaSandboxPath('//fileserver/share/sandbox', { homeDir: fakeHome })).toThrow(/UNC/);
    expect(() => validateQaSandboxPath(realAgenteam, { homeDir: fakeHome })).toThrow(/overlaps real user state/);
    expect(() => validateQaSandboxPath(join(realAgenteam, 'nested'), { homeDir: fakeHome })).toThrow(/overlaps real user state/);
    expect(() => validateQaSandboxPath(fakeHome, { homeDir: fakeHome })).toThrow(/overlaps real user state/);

    if (process.platform === 'win32') {
      expect(() =>
        validateQaSandboxPath(realAgenteam.toUpperCase(), { homeDir: fakeHome }),
      ).toThrow(/overlaps real user state/);
    }

    const validSandbox = join(createScratchDir('qa-cdp-valid-'), 'sandbox-run-1');
    expect(validateQaSandboxPath(validSandbox, { homeDir: fakeHome })).toBe(validSandbox);
  });

  it('enforces loopback-only mockHubUrl and builds focusless launch arguments', () => {
    const fakeHome = createScratchDir('qa-args-home-');
    const sandboxDir = join(createScratchDir('qa-args-sandbox-'), 's1');

    expect(() => validateLoopbackUrl('https://api.agenteamhub.com')).toThrow(/http:\/\//);
    expect(() => validateLoopbackUrl('http://example.com:8080')).toThrow(/127\.0\.0\.1/);

    const args = buildQaLaunchArgs({
      sandboxDir,
      cdpPort: 9333,
      mockHubUrl: 'http://127.0.0.1:41234/',
      homeDir: fakeHome,
    });
    expect(args).toEqual([
      '--qa-sandbox',
      sandboxDir,
      '--qa-cdp-port',
      '9333',
      '--qa-no-focus',
      '--qa-mock-hub-url',
      'http://127.0.0.1:41234',
    ]);
  });

  it('connects over CDP without calling bringToFront() and cleans up lock/process on teardown', async () => {
    const fakeHome = createScratchDir('qa-launch-home-');
    const sandboxDir = join(createScratchDir('qa-launch-sandbox-'), 'run');
    const fakeBin = join(createScratchDir('qa-launch-bin-'), 'AgenTeam.exe');
    writeFileSync(fakeBin, 'stub-binary', 'utf8');

    const killMock = vi.fn();
    const closeMock = vi.fn(async () => {});
    const bringToFrontMock = vi.fn();
    const fakePage = { bringToFront: bringToFrontMock };
    const fakeBrowser = {
      contexts: () => [{ pages: () => [fakePage] }],
      close: closeMock,
    };

    const spawnMock = vi.fn(() => ({
      killed: false,
      kill: killMock,
    }));

    const session = await launchQaCandidate({
      binaryPath: fakeBin,
      sandboxDir,
      cdpPort: 9444,
      mockHubUrl: 'http://127.0.0.1:40001',
      homeDir: fakeHome,
      spawnImpl: spawnMock,
      waitForCdpImpl: async () => ({ Browser: 'WebView2-Mock' }),
      connectOverCdpImpl: async () => fakeBrowser,
    });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(bringToFrontMock).not.toHaveBeenCalled();
    expect(existsSync(session.lockFilePath)).toBe(true);

    await session.cleanup();
    expect(closeMock).toHaveBeenCalledTimes(1);
    expect(killMock).toHaveBeenCalled();
    expect(existsSync(session.lockFilePath)).toBe(false);
  });
});

describe('Deterministic QA Assertions & Mutation Canary (Lock 1)', () => {
  it('catches 4/4 known-bad regressions in Mutation Canary suite and returns PASS', () => {
    const result = runMutationCanarySuite();
    expect(result.total).toBe(4);
    expect(result.caught).toBe(4);
    expect(result.missed).toBe(0);
    expect(result.verdict).toBe('PASS');
    expect(result.cases.map((c) => c.id)).toEqual([
      'canary-1-floating-overlap-send',
      'canary-2-illegal-10px-text',
      'canary-3-card-height-mismatch-24px',
      'canary-4-loading-regression-flicker',
    ]);
  });

  it('returns BLOCKED if any known-bad fixture slips past assertions', () => {
    const tampered = [
      ...KNOWN_BAD_MUTATION_FIXTURES.slice(0, 3),
      {
        id: 'canary-tampered-miss',
        description: 'Simulates a broken assertion returning ok: true',
        html: '<div></div>',
        evaluate: () => ({ ok: true, name: 'broken', violations: [] }),
      },
    ];
    const result = runMutationCanarySuite(tampered);
    expect(result.verdict).toBe('BLOCKED');
    expect(result.missed).toBe(1);
  });

  it('validates R-13 caret/backdrop sync boundaries (19,999 / 20,000 enabled; 20,001 disabled)', () => {
    const okRes = assertCaretBackdropSync([
      {
        label: 'at-19999',
        textLength: 19_999,
        backdropEnabled: true,
        inputScrollTop: 120,
        backdropScrollTop: 120.5,
        inputScrollLeft: 0,
        backdropScrollLeft: 0,
      },
      {
        label: 'at-20000',
        textLength: 20_000,
        backdropEnabled: true,
        inputScrollTop: 240,
        backdropScrollTop: 241,
        inputScrollLeft: 10,
        backdropScrollLeft: 10,
      },
      {
        label: 'at-20001',
        textLength: 20_001,
        backdropEnabled: false,
      },
    ]);
    expect(okRes.ok).toBe(true);

    const badRes = assertCaretBackdropSync([
      {
        label: 'desync-at-20000',
        textLength: 20_000,
        backdropEnabled: true,
        inputScrollTop: 100,
        backdropScrollTop: 112,
      },
      {
        label: 'still-enabled-at-20001',
        textLength: 20_001,
        backdropEnabled: true,
      },
    ]);
    expect(badRes.ok).toBe(false);
    expect(badRes.violations).toHaveLength(2);
  });

  it('passes clean snapshots across overlap, card grid, typography/hit-target, and R-14 anti-flicker', () => {
    expect(
      assertNoIllegalOverlap({
        floatingRect: { left: 1200, top: 620, right: 1254, bottom: 674 },
        protectedTargets: [
          {
            id: '#send-btn',
            rect: { left: 1050, top: 720, right: 1094, bottom: 764 },
            topHitBlockedByFloating: false,
          },
        ],
      }).ok,
    ).toBe(true);

    expect(
      assertCardGridAndNoOverflow({
        containers: [{ id: '#root', scrollWidth: 1280, clientWidth: 1280 }],
        cardGroups: [
          {
            id: 'org-plugins',
            cards: [{ height: 68 }, { height: 68 }, { height: 69 }],
          },
        ],
      }).ok,
    ).toBe(true);

    expect(
      assertTypographyAndHitTargets({
        textNodes: [{ id: 'meta', fontSizePx: 12, visible: true }],
        iconTargets: [{ id: 'gear', width: 32, height: 32, visible: true }],
      }).ok,
    ).toBe(true);

    expect(
      assertAntiFlickerTemporal([
        { timestampMs: 0, loading: true, settled: false, anchorY: 400 },
        { timestampMs: 100, loading: false, settled: true, anchorY: 400 },
        { timestampMs: 350, loading: false, settled: true, anchorY: 401 },
        { timestampMs: 650, loading: false, settled: true, anchorY: 401.5 },
      ]).ok,
    ).toBe(true);
  });
});

describe('Loopback Mock Hub & Mock LLM Servers', () => {
  it('serves synthetic org plugins, models, and controllable error injection on 127.0.0.1 only', async () => {
    const hub = await startMockHubServer();
    const llm = await startMockLlmServer({ defaultReplyText: 'hello-from-mock-llm' });

    try {
      expect(hub.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(llm.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const pluginsRes = await fetch(`${hub.baseUrl}/api/v1/orgs/qa-org/plugins`);
      expect(pluginsRes.status).toBe(200);
      const pluginsJson = (await pluginsRes.json()) as { ok: boolean; plugins: unknown[] };
      expect(pluginsJson.ok).toBe(true);
      expect(pluginsJson.plugins).toHaveLength(3);

      hub.setErrorMode({ status: 503, code: 'maintenance', message: 'simulated outage' });
      const errRes = await fetch(`${hub.baseUrl}/v1/plugins`);
      expect(errRes.status).toBe(503);

      const msgRes = await fetch(`${llm.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'ping' }] }),
      });
      expect(msgRes.status).toBe(200);
      const msgJson = (await msgRes.json()) as { content: Array<{ text: string }> };
      expect(msgJson.content[0].text).toBe('hello-from-mock-llm');

      llm.setErrorMode({ status: 429, type: 'rate_limit_error', message: 'too many requests' });
      const rateRes = await fetch(`${llm.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5.4', messages: [] }),
      });
      expect(rateRes.status).toBe(429);
    } finally {
      await hub.close();
      await llm.close();
    }
  });
});

describe('Evidence Pack Generator (Lock 4)', () => {
  it('writes verdict.json, run.json, hashes.sha256, and report.md and detects tampering', () => {
    const packDir = join(createScratchDir('qa-evidence-'), 'pack');
    const fakeCandidate = join(createScratchDir('qa-candidate-'), 'AgenTeam.exe');
    writeFileSync(fakeCandidate, 'candidate-binary-bytes-v0.8.15', 'utf8');

    const created = writeEvidencePack({
      outputDir: packDir,
      verdict: 'PASS',
      candidatePath: fakeCandidate,
      summary: 'All deterministic probes and mutation canaries passed.',
      checks: [
        { name: 'mutation-canary', status: 'PASS', detail: '4/4 caught' },
        { name: 'r13-backdrop-sync', status: 'PASS', detail: '19999/20000/20001 verified' },
      ],
      metadata: { canaryWatermark: 'QA-CANARY-TEST' },
    });

    expect(created.verdict).toBe('PASS');
    expect(verifyEvidencePack(packDir)).toMatchObject({
      ok: true,
      runId: created.runId,
      verdict: 'PASS',
      candidateSha256: created.candidateSha256,
    });

    // Tamper with verdict.json and verify SHA-256 mismatch is caught
    const tampered = readFileSync(created.files.verdictPath, 'utf8').replace('PASS', 'FAIL');
    writeFileSync(created.files.verdictPath, tampered, 'utf8');
    const tamperedVerify = verifyEvidencePack(packDir);
    expect(tamperedVerify.ok).toBe(false);
    expect(tamperedVerify.errors.some((e) => e.includes('SHA-256 mismatch'))).toBe(true);
  });
});

describe('Portable QA Assembler (R-11)', () => {
  it('parses real src-tauri/tauri.conf.json bundle.resources without errors', () => {
    const mappings = parseBundleResources(join(process.cwd(), 'src-tauri', 'tauri.conf.json'));
    expect(mappings.length).toBeGreaterThan(10);
    expect(mappings.some((m) => m.targetRel === 'server-dist.js')).toBe(true);
    expect(mappings.some((m) => m.targetRel === 'nodejs')).toBe(true);
  });

  it('assembles binary + resources 1:1, emits manifest.sha256.json, and verifies against candidate tree', () => {
    const root = createScratchDir('qa-portable-');
    const fakeRepo = join(root, 'repo');
    const tauriDir = join(fakeRepo, 'src-tauri');
    const resourcesDir = join(tauriDir, 'resources');
    const skillsDir = join(fakeRepo, 'bundled-skills', 'demo-skill');
    mkdirSync(resourcesDir, { recursive: true });
    mkdirSync(skillsDir, { recursive: true });

    writeFileSync(join(resourcesDir, 'server-dist.js'), 'console.log("sidecar");\n', 'utf8');
    writeFileSync(join(skillsDir, 'SKILL.md'), '# Demo Skill\n', 'utf8');
    const fakeExe = join(root, 'AgenTeam.exe');
    writeFileSync(fakeExe, 'MZ-FAKE-PE-BINARY', 'utf8');

    const confPath = join(tauriDir, 'tauri.conf.json');
    writeFileSync(
      confPath,
      JSON.stringify({
        bundle: {
          resources: {
            '../src-tauri/resources/server-dist.js': 'server-dist.js',
            '../bundled-skills': 'bundled-skills',
          },
        },
      }),
      'utf8',
    );

    const outputDir = join(root, 'portable-out');
    const assembled = assemblePortableQa({
      repoRoot: fakeRepo,
      tauriConfPath: confPath,
      binaryPath: fakeExe,
      binaryName: 'AgenTeam.exe',
      outputDir,
      homeDir: join(root, 'fake-home'),
    });

    expect(assembled.manifest.totalFiles).toBe(3);
    expect(existsSync(join(outputDir, 'AgenTeam.exe'))).toBe(true);
    expect(existsSync(join(outputDir, 'server-dist.js'))).toBe(true);
    expect(existsSync(join(outputDir, 'bundled-skills', 'demo-skill', 'SKILL.md'))).toBe(true);

    const verified = verifyPortableQaManifest({
      targetDir: outputDir,
      candidateDir: outputDir,
    });
    expect(verified.ok).toBe(true);
    expect(verified.target.checkedFiles).toBe(3);
    expect(verified.candidate?.ok).toBe(true);

    // Mutate a resource file and verify tampering is caught
    writeFileSync(join(outputDir, 'server-dist.js'), 'console.log("tampered");\n', 'utf8');
    const failedVerify = verifyPortableQaManifest({ targetDir: outputDir });
    expect(failedVerify.ok).toBe(false);
    expect(failedVerify.target.mismatched).toHaveLength(1);

    // Refuse real ~/.agenteam output directory
    expect(() =>
      assertSafePortableOutputDir(join(root, 'fake-home', '.agenteam'), {
        homeDir: join(root, 'fake-home'),
      }),
    ).toThrow(/forbidden path/);
  });
});
