import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ZERO_SHA = '0000000000000000000000000000000000000000';
export const SHA40_RE = /^[0-9a-f]{40}$/i;
export const MACOS_JOB_NAME = 'macOS check · clippy & native tests';

/**
 * Negative locklist: any path matching these prefixes or exact files MUST
 * trigger macOS native checks (includes every path embedded via `include_str!`,
 * `include_bytes!`, `build.rs`, `build_cliproxy.rs`, or build/version tooling).
 */
export const BLOCKED_PREFIXES = Object.freeze([
  'src-tauri/',
  'vendor/',
  '.cargo/',
  '.github/',
  'scripts/',
  'bundled-skills/',
  'bundled-agents/',
  'src/renderer/theme/',
  'src/shared/',
  'src/server/',
  'src/cli/',
]);

export const BLOCKED_EXACT_PATHS = Object.freeze([
  'package.json',
  'package-lock.json',
  'build_macos.sh',
  'build_windows.ps1',
  'rust-toolchain.toml',
  'Cargo.toml',
  'Cargo.lock',
]);

/**
 * Strict positive allowlist: ONLY paths matching these prefixes or exact doc
 * files (and NOT matching any negative locklist entry) may skip macOS checks.
 */
export const SAFE_SKIP_PREFIXES = Object.freeze([
  'src/renderer/',
  'docs/',
  'specs/',
]);

export const SAFE_SKIP_EXACT_PATHS = Object.freeze([
  'README.md',
  'CHANGELOG.md',
  'CLAUDE.md',
  'LICENSE',
]);

export const POLICY_DIGEST = createHash('sha256')
  .update(
    JSON.stringify({
      v: 1,
      blockedPrefixes: BLOCKED_PREFIXES,
      blockedExact: BLOCKED_EXACT_PATHS,
      safePrefixes: SAFE_SKIP_PREFIXES,
      safeExact: SAFE_SKIP_EXACT_PATHS,
    }),
  )
  .digest('hex')
  .slice(0, 16);

export function normalizeRepoPath(rawPath) {
  return String(rawPath ?? '').replace(/\\/g, '/');
}

export function isValidNonZeroSha(sha) {
  return typeof sha === 'string' && SHA40_RE.test(sha) && sha !== ZERO_SHA;
}

/**
 * Return true ONLY if `rawPath` is a clean repo-relative path that:
 *  1) does NOT hit any negative locklist prefix or exact path, AND
 *  2) DOES hit the strict positive allowlist of pure frontend UI or docs.
 */
export function isSafeToSkipMacosPath(rawPath) {
  const p = normalizeRepoPath(rawPath);
  if (!p || p.startsWith('/') || p.includes('\0')) return false;
  const segments = p.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  for (const exact of BLOCKED_EXACT_PATHS) {
    if (p === exact) return false;
  }
  for (const prefix of BLOCKED_PREFIXES) {
    if (p.startsWith(prefix)) return false;
  }
  for (const exact of SAFE_SKIP_EXACT_PATHS) {
    if (p === exact) return true;
  }
  for (const prefix of SAFE_SKIP_PREFIXES) {
    if (p.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Parse `git diff --no-renames --name-only -z` NUL-delimited byte buffer into
 * exact paths without shell quoting, truncation, or SIGPIPE loss.
 */
export function parseNulDelimitedPaths(bufferOrString) {
  const text = Buffer.isBuffer(bufferOrString)
    ? bufferOrString.toString('utf8')
    : String(bufferOrString ?? '');
  if (!text) return [];
  return text.split('\0').filter((entry) => entry.length > 0);
}

/**
 * Evaluate a list of changed paths against the allowlist + negative locklist.
 * Empty list is Fail-Closed (`runMacos: true`).
 */
export function classifyChangedPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    return {
      runMacos: true,
      reason: 'empty_diff_fail_closed',
      blockingPaths: [],
    };
  }
  const blockingPaths = [];
  for (const raw of paths) {
    if (!isSafeToSkipMacosPath(raw)) {
      blockingPaths.push(normalizeRepoPath(raw));
    }
  }
  if (blockingPaths.length > 0) {
    return {
      runMacos: true,
      reason: `matched_native_or_non_allowlisted_path(${blockingPaths.slice(0, 5).join(', ')})`,
      blockingPaths,
    };
  }
  return {
    runMacos: false,
    reason: `all_${paths.length}_paths_in_pure_frontend_or_docs_allowlist`,
    blockingPaths: [],
  };
}

function defaultGitExec(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'buffer',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function defaultIsAncestor(ancestorSha, descendantSha, { gitExec, cwd }) {
  try {
    gitExec(['merge-base', '--is-ancestor', ancestorSha, descendantSha], cwd);
    return true;
  } catch {
    return false;
  }
}

function defaultListDiffPaths(rangeArgs, { gitExec, cwd }) {
  const out = gitExec(['diff', '--no-renames', '--name-only', '-z', ...rangeArgs, '--'], cwd);
  return parseNulDelimitedPaths(out);
}

async function fetchJsonWithTimeout(url, { token, fetchImpl, timeoutMs = 15_000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'agenteam-ci-native-path-filter',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Find the most recent Verified Green Anchor on `main`:
 *  - same repo `test.yml`, `branch=main`, `event=push`, `status=completed`
 *  - excludes `currentRunId`
 *  - `conclusion === 'success'`
 *  - `head_sha` is an ancestor of `headSha`
 *  - latest `run_attempt` contains `MACOS_JOB_NAME` with `conclusion === 'success'`
 *    (never accepts `skipped`, `cancelled`, or `failure`)
 */
export async function findVerifiedGreenAnchor({
  repository,
  workflowFile = 'test.yml',
  headSha,
  currentRunId,
  githubToken,
  apiBaseUrl = 'https://api.github.com',
  fetchImpl = fetch,
  isAncestor,
  maxPages = 5,
  perPage = 30,
  timeoutMs = 15_000,
}) {
  if (!repository || !githubToken) {
    return { anchorSha: null, reason: 'missing_repo_or_github_token' };
  }
  const base = apiBaseUrl.replace(/\/+$/, '');
  for (let page = 1; page <= maxPages; page += 1) {
    const runsUrl =
      `${base}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
      `?branch=main&event=push&status=completed&per_page=${perPage}&page=${page}`;
    let payload;
    try {
      payload = await fetchJsonWithTimeout(runsUrl, {
        token: githubToken,
        fetchImpl,
        timeoutMs,
      });
    } catch (err) {
      return {
        anchorSha: null,
        reason: `github_api_error(${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    if (runs.length === 0) {
      break;
    }
    for (const run of runs) {
      if (String(run?.id ?? '') === String(currentRunId ?? '')) continue;
      if (run?.conclusion !== 'success') continue;
      const candidateSha = String(run?.head_sha ?? '');
      if (!isValidNonZeroSha(candidateSha)) continue;
      if (!isAncestor(candidateSha, headSha)) continue;

      const attempt = Number(run?.run_attempt ?? 1);
      const jobsUrl =
        `${base}/repos/${repository}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`;
      let jobsPayload;
      try {
        jobsPayload = await fetchJsonWithTimeout(jobsUrl, {
          token: githubToken,
          fetchImpl,
          timeoutMs,
        });
      } catch (err) {
        return {
          anchorSha: null,
          reason: `github_jobs_api_error(${err instanceof Error ? err.message : String(err)})`,
        };
      }
      const jobs = Array.isArray(jobsPayload?.jobs) ? jobsPayload.jobs : [];
      const macosJob = jobs.find((j) => j?.name === MACOS_JOB_NAME);
      if (macosJob && macosJob.conclusion === 'success') {
        return {
          anchorSha: candidateSha,
          testedSha: candidateSha,
          anchorRunId: String(run.id),
          anchorAttempt: attempt,
          reason: 'verified_green_anchor_found',
        };
      }
    }
    if (runs.length < perPage) {
      break;
    }
  }
  return { anchorSha: null, reason: 'no_verified_green_anchor_in_window' };
}

/**
 * Full Fail-Closed decision engine for `macos-path-filter`.
 */
export async function evaluateNativePathFilter({
  eventName,
  ref = '',
  headSha = '',
  beforeSha = '',
  prBaseSha = '',
  prHeadSha = '',
  repository = '',
  currentRunId = '',
  githubToken = '',
  workflowFile = 'test.yml',
  apiBaseUrl = 'https://api.github.com',
  cwd = process.cwd(),
  gitExec = defaultGitExec,
  fetchImpl = fetch,
  maxPages = 5,
  timeoutMs = 15_000,
} = {}) {
  const failClosed = (reason, extra = {}) => ({
    runMacos: true,
    skipReason: '',
    decisionReason: reason,
    anchorSha: extra.anchorSha ?? '',
    testedSha: extra.testedSha ?? '',
    policyDigest: POLICY_DIGEST,
    changedCount: extra.changedCount ?? 0,
    blockingPaths: extra.blockingPaths ?? [],
  });

  const isAncestor = (a, b) => defaultIsAncestor(a, b, { gitExec, cwd });

  if (eventName === 'pull_request') {
    if (!isValidNonZeroSha(prBaseSha) || !isValidNonZeroSha(prHeadSha)) {
      return failClosed('invalid_pr_shas');
    }
    let paths;
    try {
      paths = defaultListDiffPaths([`${prBaseSha}...${prHeadSha}`], { gitExec, cwd });
    } catch (err) {
      return failClosed(`git_diff_failed(${err instanceof Error ? err.message : String(err)})`);
    }
    const classification = classifyChangedPaths(paths);
    if (classification.runMacos) {
      return failClosed(classification.reason, {
        anchorSha: prBaseSha,
        testedSha: prBaseSha,
        changedCount: paths.length,
        blockingPaths: classification.blockingPaths,
      });
    }
    return {
      runMacos: false,
      skipReason: `pr_allowlist_only:${classification.reason}`,
      decisionReason: classification.reason,
      anchorSha: prBaseSha,
      testedSha: prBaseSha,
      policyDigest: POLICY_DIGEST,
      changedCount: paths.length,
      blockingPaths: [],
    };
  }

  if (eventName === 'push') {
    if (ref !== 'refs/heads/main') {
      return failClosed(`non_main_push(${ref || 'unknown'})`);
    }
    if (!isValidNonZeroSha(beforeSha) || !isValidNonZeroSha(headSha)) {
      return failClosed('zero_or_invalid_push_sha');
    }
    if (!isAncestor(beforeSha, headSha)) {
      return failClosed('non_ancestor_or_force_push');
    }

    const anchor = await findVerifiedGreenAnchor({
      repository,
      workflowFile,
      headSha,
      currentRunId,
      githubToken,
      apiBaseUrl,
      fetchImpl,
      isAncestor,
      maxPages,
      timeoutMs,
    });
    if (!anchor.anchorSha) {
      return failClosed(anchor.reason);
    }

    let paths;
    try {
      paths = defaultListDiffPaths([anchor.anchorSha, headSha], { gitExec, cwd });
    } catch (err) {
      return failClosed(`git_diff_failed(${err instanceof Error ? err.message : String(err)})`, {
        anchorSha: anchor.anchorSha,
        testedSha: anchor.testedSha,
      });
    }
    const classification = classifyChangedPaths(paths);
    if (classification.runMacos) {
      return failClosed(classification.reason, {
        anchorSha: anchor.anchorSha,
        testedSha: anchor.testedSha,
        changedCount: paths.length,
        blockingPaths: classification.blockingPaths,
      });
    }
    return {
      runMacos: false,
      skipReason: `main_verified_green_anchor:${classification.reason}`,
      decisionReason: classification.reason,
      anchorSha: anchor.anchorSha,
      testedSha: anchor.testedSha,
      policyDigest: POLICY_DIGEST,
      changedCount: paths.length,
      blockingPaths: [],
    };
  }

  return failClosed(`unsupported_event(${eventName || 'unknown'})`);
}

function writeGithubOutputs(result, outputFile, summaryFile) {
  if (outputFile) {
    const lines = [
      `run_macos=${result.runMacos ? 'true' : 'false'}`,
      `skip_reason=${result.skipReason}`,
      `anchor_sha=${result.anchorSha}`,
      `tested_sha=${result.testedSha}`,
      `policy_digest=${result.policyDigest}`,
    ];
    appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
  }
  if (summaryFile) {
    const summaryLines = [
      '### macOS Path Filter Decision',
      '',
      `- **run_macos**: \`${result.runMacos}\``,
      `- **decision**: \`${result.decisionReason}\``,
      `- **anchor_sha**: \`${result.anchorSha || '(none)'}\``,
      `- **tested_sha**: \`${result.testedSha || '(none)'}\``,
      `- **policy_digest**: \`${result.policyDigest}\``,
      `- **changed_paths**: ${result.changedCount}`,
      '',
    ];
    appendFileSync(summaryFile, `${summaryLines.join('\n')}\n`, 'utf8');
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const result = await evaluateNativePathFilter({
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    ref: process.env.GITHUB_REF ?? '',
    headSha: process.env.GITHUB_SHA ?? '',
    beforeSha: process.env.PUSH_BEFORE_SHA ?? '',
    prBaseSha: process.env.PR_BASE_SHA ?? '',
    prHeadSha: process.env.PR_HEAD_SHA ?? '',
    repository: process.env.GITHUB_REPOSITORY ?? '',
    currentRunId: process.env.GITHUB_RUN_ID ?? '',
    githubToken: process.env.GITHUB_TOKEN ?? '',
  });
  writeGithubOutputs(result, process.env.GITHUB_OUTPUT, process.env.GITHUB_STEP_SUMMARY);
  console.log(JSON.stringify(result, null, 2));
}
