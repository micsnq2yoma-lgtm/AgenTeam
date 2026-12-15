import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import {
  MACOS_JOB_NAME,
  POLICY_DIGEST,
  ZERO_SHA,
  classifyChangedPaths,
  evaluateNativePathFilter,
  isSafeToSkipMacosPath,
  parseNulDelimitedPaths,
} from './native-path-filter.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

function makeJsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function collectRsFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'target' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectRsFiles(full, out);
    } else if (entry.endsWith('.rs')) {
      out.push(full);
    }
  }
  return out;
}

test('historical replay: cf43184ff (cancelled Rust) -> b59fed2c9 (pure frontend) -> b51e00cf4 (bump version) NEVER skips macOS', async () => {
  const OLD_GREEN = '1111111111111111111111111111111111111111';
  const CF43184FF = 'cf43184ff0000000000000000000000000000000';
  const B59FED2C9 = 'b59fed2c90000000000000000000000000000000';
  const B51E00CF4 = 'b51e00cf40000000000000000000000000000000';

  const commitOrder = [OLD_GREEN, CF43184FF, B59FED2C9, B51E00CF4];
  const commitFiles = {
    [CF43184FF]: [
      'src-tauri/src/updater/mod.rs',
      'src-tauri/src/hub_account/manager.rs',
      'src-tauri/capabilities/default.json',
    ],
    [B59FED2C9]: [
      'src/renderer/components/global-sidebar/GlobalSidebar.tsx',
      'src/renderer/components/global-sidebar/GlobalSidebar.test.tsx',
      'src/renderer/App.tsx',
      'src/renderer/i18n/locales/zh-CN/app.json',
      'src/renderer/i18n/locales/en-US/app.json',
    ],
    [B51E00CF4]: [
      'package.json',
      'package-lock.json',
      'src-tauri/Cargo.toml',
      'src-tauri/tauri.conf.json',
    ],
  };

  const gitExec = (args) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const a = commitOrder.indexOf(args[2]);
      const b = commitOrder.indexOf(args[3]);
      if (a !== -1 && b !== -1 && a <= b) return Buffer.alloc(0);
      throw new Error('not ancestor');
    }
    if (args[0] === 'diff') {
      const from = commitOrder.indexOf(args[4]);
      const to = commitOrder.indexOf(args[5]);
      assert.ok(from !== -1 && to !== -1 && from < to);
      const files = new Set();
      for (let i = from + 1; i <= to; i += 1) {
        for (const f of commitFiles[commitOrder[i]] ?? []) files.add(f);
      }
      return Buffer.from(`${[...files].join('\0')}\0`, 'utf8');
    }
    throw new Error(`Unexpected git args: ${args.join(' ')}`);
  };

  // Run for cf43184ff was cancelled by b59fed2c9; only OLD_GREEN has real green macOS job.
  const fetchImpl = async (url) => {
    if (url.includes('/actions/workflows/test.yml/runs')) {
      return makeJsonResponse(200, {
        workflow_runs: [
          { id: 49501474931, head_sha: CF43184FF, conclusion: 'cancelled', run_attempt: 1 },
          { id: 49500000000, head_sha: OLD_GREEN, conclusion: 'success', run_attempt: 1 },
        ],
      });
    }
    if (url.includes('/actions/runs/49500000000/attempts/1/jobs')) {
      return makeJsonResponse(200, {
        jobs: [{ name: MACOS_JOB_NAME, conclusion: 'success' }],
      });
    }
    throw new Error(`Unexpected API URL: ${url}`);
  };

  // 1) b59fed2c9 (pure frontend) MUST NOT skip because cf43184ff's run was cancelled, so diff starts at OLD_GREEN!
  const resFrontendAfterCancel = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: CF43184FF,
    headSha: B59FED2C9,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    currentRunId: '49504380910',
    githubToken: 'ghs_test',
    gitExec,
    fetchImpl,
  });
  assert.equal(resFrontendAfterCancel.runMacos, true);
  assert.equal(resFrontendAfterCancel.anchorSha, OLD_GREEN);
  assert.ok(resFrontendAfterCancel.blockingPaths.includes('src-tauri/src/updater/mod.rs'));

  // 2) b51e00cf4 (bump version) MUST NOT skip even if b59fed2c9 had been a real green anchor!
  const fetchGreenParent = async (url) => {
    if (url.includes('/actions/workflows/test.yml/runs')) {
      return makeJsonResponse(200, {
        workflow_runs: [
          { id: 49504380910, head_sha: B59FED2C9, conclusion: 'success', run_attempt: 1 },
        ],
      });
    }
    if (url.includes('/actions/runs/49504380910/attempts/1/jobs')) {
      return makeJsonResponse(200, {
        jobs: [{ name: MACOS_JOB_NAME, conclusion: 'success' }],
      });
    }
    throw new Error(`Unexpected API URL: ${url}`);
  };
  const resBump = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: B59FED2C9,
    headSha: B51E00CF4,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    currentRunId: '49508207867',
    githubToken: 'ghs_test',
    gitExec,
    fetchImpl: fetchGreenParent,
  });
  assert.equal(resBump.runMacos, true);
  assert.ok(resBump.blockingPaths.includes('package.json'));
});

test('static drift guard: every include_str!/include_bytes!/build.rs embedded path in src-tauri/ triggers run_macos=true', () => {
  const rsFiles = collectRsFiles(join(REPO_ROOT, 'src-tauri'));
  assert.ok(rsFiles.length > 50, 'expected to scan real src-tauri .rs files');

  const macroRe = /\b(?:include_str|include_bytes)!\(\s*"([^"]+)"\s*\)/g;
  const buildJoinRe = /manifest_dir\.join\(\s*"(\.\.\/[^"]+)"\s*\)/g;
  const buildConstRe = /const\s+[A-Z0-9_]+:\s*&str\s*=\s*"(\.\.\/[^"]+)"/g;

  const discovered = new Set();

  for (const rsFile of rsFiles) {
    const content = readFileSync(rsFile, 'utf8');
    const dir = dirname(rsFile);

    for (const match of content.matchAll(macroRe)) {
      const targetAbs = resolve(dir, match[1]);
      const rel = relative(REPO_ROOT, targetAbs).replace(/\\/g, '/');
      if (!rel.startsWith('..')) {
        discovered.add(rel);
      }
    }

    if (rsFile.endsWith('build.rs') || rsFile.includes('build_')) {
      for (const re of [buildJoinRe, buildConstRe]) {
        for (const match of content.matchAll(re)) {
          const targetAbs = resolve(join(REPO_ROOT, 'src-tauri'), match[1]);
          const rel = relative(REPO_ROOT, targetAbs).replace(/\\/g, '/');
          if (!rel.startsWith('..')) {
            discovered.add(rel);
          }
        }
      }
    }
  }

  assert.ok(discovered.size >= 5, `expected >= 5 embedded/build.rs paths, found ${discovered.size}`);
  for (const repoRelPath of discovered) {
    assert.equal(
      isSafeToSkipMacosPath(repoRelPath),
      false,
      `Embedded/build.rs path "${repoRelPath}" MUST NOT be skippable (must trigger run_macos=true)`,
    );
  }
});

test('skips macOS on pure frontend/docs main push with Verified Green Anchor and emits full audit evidence', async () => {
  const ANCHOR = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const HEAD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  const result = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: ANCHOR,
    headSha: HEAD,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    currentRunId: '99999',
    githubToken: 'ghs_test',
    gitExec: (args) => {
      if (args[0] === 'merge-base') return Buffer.alloc(0);
      if (args[0] === 'diff') {
        assert.ok(args.includes('--no-renames'));
        assert.ok(args.includes('-z'));
        return Buffer.from(
          'src/renderer/components/My Button.tsx\0docs/architecture guide.md\0',
          'utf8',
        );
      }
      throw new Error(`Unexpected git args: ${args.join(' ')}`);
    },
    fetchImpl: async (url) => {
      if (url.includes('/actions/workflows/test.yml/runs')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            { id: 99999, head_sha: HEAD, conclusion: 'success', run_attempt: 1 },
            { id: 88888, head_sha: ANCHOR, conclusion: 'success', run_attempt: 2 },
          ],
        });
      }
      if (url.includes('/actions/runs/88888/attempts/2/jobs')) {
        return makeJsonResponse(200, {
          jobs: [{ name: MACOS_JOB_NAME, conclusion: 'success' }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(result.runMacos, false);
  assert.equal(result.anchorSha, ANCHOR);
  assert.equal(result.testedSha, ANCHOR);
  assert.equal(result.policyDigest, POLICY_DIGEST);
  assert.ok(result.skipReason.startsWith('main_verified_green_anchor:'));
  assert.equal(result.changedCount, 2);
});

test('fail-closed on zero SHA, force-push, API error, skipped-only anchor, empty diff, theme files, and NUL spaces/renames', async () => {
  // NUL parser preserves spaces
  assert.deepEqual(
    parseNulDelimitedPaths(Buffer.from('src/renderer/a b.tsx\0src-tauri/src/lib.rs\0')),
    ['src/renderer/a b.tsx', 'src-tauri/src/lib.rs'],
  );

  // Empty diff is fail-closed
  assert.equal(classifyChangedPaths([]).runMacos, true);
  // Theme path inside src/renderer/ is explicitly blocked by negative locklist
  assert.equal(isSafeToSkipMacosPath('src/renderer/theme/native-bootstrap-script.js'), false);
  assert.equal(isSafeToSkipMacosPath('src/renderer/components/Button.tsx'), true);
  assert.equal(isSafeToSkipMacosPath('build_macos.sh'), false);
  assert.equal(isSafeToSkipMacosPath('qa/verify-windows-candidate-upgrade.ps1'), false);

  const HEAD = 'cccccccccccccccccccccccccccccccccccccccc';
  const BEFORE = 'dddddddddddddddddddddddddddddddddddddddd';

  // Zero SHA
  const zeroRes = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: ZERO_SHA,
    headSha: HEAD,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    githubToken: 'ghs_test',
  });
  assert.equal(zeroRes.runMacos, true);

  // Force-push (non-ancestor)
  const forceRes = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: BEFORE,
    headSha: HEAD,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    githubToken: 'ghs_test',
    gitExec: () => {
      throw new Error('not ancestor');
    },
  });
  assert.equal(forceRes.runMacos, true);

  // API error -> fail-closed
  const apiErrRes = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: BEFORE,
    headSha: HEAD,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    githubToken: 'ghs_test',
    gitExec: () => Buffer.alloc(0),
    fetchImpl: async () => makeJsonResponse(403, { message: 'forbidden' }),
  });
  assert.equal(apiErrRes.runMacos, true);

  // Anchor where macOS job was only `skipped` (not `success`) must NOT qualify
  const skippedOnlyRes = await evaluateNativePathFilter({
    eventName: 'push',
    ref: 'refs/heads/main',
    beforeSha: BEFORE,
    headSha: HEAD,
    repository: 'micsnq2yoma-lgtm/AgenTeam',
    githubToken: 'ghs_test',
    gitExec: () => Buffer.alloc(0),
    fetchImpl: async (url) => {
      if (url.includes('/runs?')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            { id: 777, head_sha: BEFORE, conclusion: 'success', run_attempt: 1 },
          ],
        });
      }
      return makeJsonResponse(200, {
        jobs: [{ name: MACOS_JOB_NAME, conclusion: 'skipped' }],
      });
    },
  });
  assert.equal(skippedOnlyRes.runMacos, true);
});
