import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
import { VALID_VERDICTS, verifyEvidencePack, writeEvidencePack } from './evidence-pack.mjs';
import { startMockHubServer, startMockLlmServer } from './mock-servers.mjs';
import {
  KNOWN_BAD_MUTATION_FIXTURES,
  evaluateOverlapHtmlInDom,
  runMutationCanarySuite,
} from './mutation-canary.mjs';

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
  it('rejects empty, relative, UNC, symlink ancestor, and real ~/.agenteam overlapping paths', () => {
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

    const linkRoot = createScratchDir('qa-cdp-link-');
    const sneakyLink = join(linkRoot, 'to-agenteam');
    symlinkSync(realAgenteam, sneakyLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => validateQaSandboxPath(join(sneakyLink, 'new-child'), { homeDir: fakeHome })).toThrow(
      /overlaps real user state/,
    );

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

  it('connects over CDP without bringToFront() and escalates SIGTERM -> SIGKILL when child ignores SIGTERM', async () => {
    const fakeHome = createScratchDir('qa-launch-home-');
    const sandboxDir = join(createScratchDir('qa-launch-sandbox-'), 'run');
    const fakeBin = join(createScratchDir('qa-launch-bin-'), 'AgenTeam.exe');
    writeFileSync(fakeBin, 'stub-binary', 'utf8');

    const signalsSent: string[] = [];
    const fakeChild = new EventEmitter() as EventEmitter & {
      killed: boolean;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: (sig?: string) => boolean;
    };
    fakeChild.killed = false;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.kill = vi.fn((sig?: string) => {
      // Simulate real Node.js ChildProcess: `killed` flips to true on first kill(),
      // even if process ignores SIGTERM and stays alive (`exitCode === null`).
      fakeChild.killed = true;
      signalsSent.push(sig ?? 'SIGTERM');
      if (sig === 'SIGKILL') {
        fakeChild.signalCode = 'SIGKILL';
        fakeChild.emit('exit', null, 'SIGKILL');
      }
      return true;
    });

    const closeMock = vi.fn(async () => {});
    const bringToFrontMock = vi.fn();
    const fakePage = { bringToFront: bringToFrontMock };
    const fakeBrowser = {
      contexts: () => [{ pages: () => [fakePage] }],
      close: closeMock,
    };

    const spawnMock = vi.fn(() => fakeChild);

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
    expect(signalsSent).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(session.lockFilePath)).toBe(false);
  });
});

describe('Deterministic QA Assertions & Real-DOM Mutation Canary (Lock 1)', () => {
  it('catches 4/4 known-bad regressions in real JSDOM Mutation Canary suite and returns PASS', () => {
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
    // Verify canary 1 genuinely caught BOTH rect intersection AND elementsFromPoint hit interception
    const canary1Reasons = result.cases[0].violations.map((v: { reason: string }) => v.reason);
    expect(canary1Reasons).toContain('rect-intersection');
    expect(canary1Reasons).toContain('elements-from-point-blocked');
  });

  it('distinguishes real z-order hit interception from non-blocking floating elements in JSDOM', () => {
    const cleanHtml = [
      '<div id="viewport" style="left:0px;top:0px;width:1280px;height:800px">',
      '  <button id="composer-send-btn" data-protected="true" style="left:1050px;top:720px;width:44px;height:44px;z-index:10">发送</button>',
      '  <button id="atm-floating-ball" data-floating="true" style="left:1200px;top:620px;width:54px;height:54px;z-index:50">ATM</button>',
      '</div>',
    ].join('\n');
    expect(evaluateOverlapHtmlInDom(cleanHtml).ok).toBe(true);

    // Floating element behind send button (lower z-index) should not falsely trigger elements-from-point-blocked
    const lowerZOverlapHtml = [
      '<div id="viewport" style="left:0px;top:0px;width:1280px;height:800px">',
      '  <button id="composer-send-btn" data-protected="true" style="left:1120px;top:720px;width:44px;height:44px;z-index:100">发送</button>',
      '  <button id="atm-floating-ball" data-floating="true" style="left:1124px;top:720px;width:54px;height:54px;z-index:1">ATM</button>',
      '</div>',
    ].join('\n');
    const lowerZRes = evaluateOverlapHtmlInDom(lowerZOverlapHtml);
    expect(lowerZRes.ok).toBe(false);
    expect(lowerZRes.violations.map((v: { reason: string }) => v.reason)).toEqual(['rect-intersection']);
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

  it('enforces contiguous >= 500ms settled window in R-14 anti-flicker probe (no stitching across loading flicker)', () => {
    const splitByFlicker = assertAntiFlickerTemporal([
      { timestampMs: 0, loading: false, settled: true, anchorY: 400 },
      { timestampMs: 300, loading: false, settled: true, anchorY: 400 },
      { timestampMs: 350, loading: true, settled: true, anchorY: 400 },
      { timestampMs: 400, loading: false, settled: true, anchorY: 400 },
      { timestampMs: 700, loading: false, settled: true, anchorY: 400 },
    ]);
    expect(splitByFlicker.ok).toBe(false);
    expect(splitByFlicker.loadingRegressions).toBe(1);
    expect(splitByFlicker.settledWindowMs).toBe(300);
    expect(splitByFlicker.violations.map((v: { reason: string }) => v.reason)).toEqual([
      'loading-regression-detected',
      'settled-window-too-short',
    ]);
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
  it('supports all 4 verdicts (PASS / FAIL / BLOCKED / FLAKY) with clean verification', () => {
    const fakeCandidate = join(createScratchDir('qa-cand-4state-'), 'AgenTeam.exe');
    writeFileSync(fakeCandidate, 'candidate-binary-bytes-v0.8.15', 'utf8');

    expect(VALID_VERDICTS).toEqual(['PASS', 'FAIL', 'BLOCKED', 'FLAKY']);
    for (const verdict of VALID_VERDICTS) {
      const packDir = join(createScratchDir(`qa-ev-${verdict.toLowerCase()}-`), 'pack');
      const created = writeEvidencePack({
        outputDir: packDir,
        verdict,
        candidatePath: fakeCandidate,
        summary: `Verdict test: ${verdict}`,
        checks: [{ name: `check-${verdict.toLowerCase()}`, status: verdict, detail: 'ok' }],
      });
      expect(created.verdict).toBe(verdict);
      expect(verifyEvidencePack(packDir)).toMatchObject({
        ok: true,
        runId: created.runId,
        verdict,
        candidateSha256: created.candidateSha256,
      });
    }
  });

  it('catches SHA-256 tampering, missing hash entries (deleting verdict.json line), and corrupt JSON without throwing', () => {
    const fakeCandidate = join(createScratchDir('qa-candidate-'), 'AgenTeam.exe');
    writeFileSync(fakeCandidate, 'candidate-binary-bytes-v0.8.15', 'utf8');

    // Case 1: Tamper with verdict.json AND strip verdict.json line from hashes.sha256
    const packDir1 = join(createScratchDir('qa-evidence-strip-'), 'pack');
    const created1 = writeEvidencePack({
      outputDir: packDir1,
      verdict: 'PASS',
      candidatePath: fakeCandidate,
      summary: 'Original pass',
      checks: [{ name: 'mutation-canary', status: 'PASS', detail: '4/4 caught' }],
    });
    const strippedHashes = readFileSync(created1.files.hashesPath, 'utf8')
      .split(/\r?\n/)
      .filter((line) => !line.endsWith('  verdict.json'))
      .join('\n');
    writeFileSync(created1.files.hashesPath, `${strippedHashes}\n`, 'utf8');
    writeFileSync(
      created1.files.verdictPath,
      readFileSync(created1.files.verdictPath, 'utf8').replace('PASS', 'FAIL'),
      'utf8',
    );
    const strippedVerify = verifyEvidencePack(packDir1);
    expect(strippedVerify.ok).toBe(false);
    expect(
      strippedVerify.errors.some((e: string) => e.includes('Missing required hash entry in hashes.sha256: verdict.json')),
    ).toBe(true);

    // Case 2: Corrupt JSON returns { ok: false, reason: 'corrupt-json' } instead of throwing
    const packDir2 = join(createScratchDir('qa-evidence-corrupt-'), 'pack');
    const created2 = writeEvidencePack({
      outputDir: packDir2,
      verdict: 'PASS',
      candidatePath: fakeCandidate,
      summary: 'Will corrupt',
    });
    writeFileSync(created2.files.verdictPath, '{corrupt-json', 'utf8');
    const corruptVerify = verifyEvidencePack(packDir2);
    expect(corruptVerify.ok).toBe(false);
    expect(corruptVerify.reason).toBe('corrupt-json');
  });
});

describe('Portable QA Assembler (R-11)', () => {
  it('parses real src-tauri/tauri.conf.json bundle.resources without errors', () => {
    const mappings = parseBundleResources(join(process.cwd(), 'src-tauri', 'tauri.conf.json'));
    expect(mappings.length).toBeGreaterThan(10);
    expect(mappings.some((m) => m.targetRel === 'server-dist.js')).toBe(true);
    expect(mappings.some((m) => m.targetRel === 'nodejs')).toBe(true);
  });

  it('rejects symlinked ancestor subdirs, macOS /Applications/AgenTeam.app, and --verify targeting ~/.agenteam', () => {
    const root = createScratchDir('qa-port-guard-');
    const fakeHome = join(root, 'home');
    const realAgenteam = join(fakeHome, '.agenteam');
    mkdirSync(realAgenteam, { recursive: true });

    // Symlink/junction pointing to real ~/.agenteam with non-existent child subdir
    const sneakyLink = join(root, 'link-to-agenteam');
    symlinkSync(realAgenteam, sneakyLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() =>
      assertSafePortableOutputDir(join(sneakyLink, 'nonexistent-out'), { homeDir: fakeHome }),
    ).toThrow(/forbidden path/);

    // macOS production install paths
    expect(() =>
      assertSafePortableOutputDir('/Applications/AgenTeam.app', { homeDir: fakeHome }),
    ).toThrow(/forbidden/);
    expect(() =>
      assertSafePortableOutputDir('/Applications/AgenTeam.app/Contents/Resources', { homeDir: fakeHome }),
    ).toThrow(/forbidden/);
    expect(() =>
      assertSafePortableOutputDir(join(fakeHome, 'Applications', 'AgenTeam.app'), { homeDir: fakeHome }),
    ).toThrow(/forbidden/);

    // --verify targeting ~/.agenteam or candidateDir targeting ~/.agenteam must be rejected
    expect(() =>
      verifyPortableQaManifest({ targetDir: realAgenteam, homeDir: fakeHome }),
    ).toThrow(/forbidden path/);

    const safeOut = join(root, 'safe-out');
    mkdirSync(safeOut, { recursive: true });
    expect(() =>
      verifyPortableQaManifest({
        targetDir: safeOut,
        candidateDir: realAgenteam,
        homeDir: fakeHome,
      }),
    ).toThrow(/forbidden path/);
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
    const fakeHome = join(root, 'fake-home');
    const assembled = assemblePortableQa({
      repoRoot: fakeRepo,
      tauriConfPath: confPath,
      binaryPath: fakeExe,
      binaryName: 'AgenTeam.exe',
      outputDir,
      homeDir: fakeHome,
    });

    expect(assembled.manifest.totalFiles).toBe(3);
    expect(existsSync(join(outputDir, 'AgenTeam.exe'))).toBe(true);
    expect(existsSync(join(outputDir, 'server-dist.js'))).toBe(true);
    expect(existsSync(join(outputDir, 'bundled-skills', 'demo-skill', 'SKILL.md'))).toBe(true);

    const verified = verifyPortableQaManifest({
      targetDir: outputDir,
      candidateDir: outputDir,
      homeDir: fakeHome,
    });
    expect(verified.ok).toBe(true);
    expect(verified.target.checkedFiles).toBe(3);
    expect(verified.candidate?.ok).toBe(true);

    // Mutate a resource file and verify tampering is caught
    writeFileSync(join(outputDir, 'server-dist.js'), 'console.log("tampered");\n', 'utf8');
    const failedVerify = verifyPortableQaManifest({ targetDir: outputDir, homeDir: fakeHome });
    expect(failedVerify.ok).toBe(false);
    expect(failedVerify.target.mismatched).toHaveLength(1);
  });

  it('loads .mjs modules containing CRLF shebangs without SyntaxError (DEF-004)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenteam-crlf-shebang-'));
    try {
      const crlfModulePath = join(dir, 'crlf-shebang-fixture.mjs');
      writeFileSync(
        crlfModulePath,
        "#!/usr/bin/env node\r\nexport const crlfShebangMarker = 'loaded-ok';\r\n",
        'utf8',
      );
      const mod = (await import(/* @vite-ignore */ crlfModulePath)) as {
        crlfShebangMarker: string;
      };
      expect(mod.crlfShebangMarker).toBe('loaded-ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
