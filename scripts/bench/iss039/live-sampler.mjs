/**
 * ISS-039 Stage 1 — Isolated Real-Network ABBA Sampler (`--mode live`).
 *
 * Hard safety invariants:
 * - Hard cap `MAX_LIVE_PAIRS = 20` (default 5) to protect user quotas.
 * - Explicitly isolates CLI config/cache/state directories (`CLAUDE_CONFIG_DIR`,
 *   `CODEX_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_DATA_HOME`,
 *   `XDG_STATE_HOME`, `AGENTEAM_DATA_DIR`) inside fresh `os.tmpdir()` scratch dir.
 * - Takes real directory mtime/entry snapshots of `~/.agenteam` before and after
 *   sampling; `isolationClean` requires BOTH zero leaked PIDs AND unchanged `~/.agenteam`.
 * - Never claims `--qa-sandbox` isolation for arms that did not actually run in `--qa-sandbox`.
 * - Never fabricates live USD with hardcoded pricing rates; uses authoritative
 *   provider-reported USD when present, otherwise strictly `null` (`NA`).
 * - Records `ttftMs` ONLY on true streaming text delta events (never substitutes
 *   total wall time or non-streaming final messages).
 * - Validates actual response text quality (`OK`) rather than trusting exit code 0.
 * - Marks unexecuted/skipped slots as `skipped: true` so they never inflate `sampleCount`.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildAbbaSchedule, MAX_LIVE_PAIRS } from './metrics.mjs';

const SYSTEM_PROMPT_N1 =
  'You are running inside an AgenTeam isolated benchmark harness. Reply with the single word OK and nothing else.';

const EXPECTED_OK_PATTERN = /^\s*OK\.?\s*$/i;

function probeExecutable(name, candidates = []) {
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const lines = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (process.platform === 'win32') {
      const preferred = lines.find((p) => /\.(exe|cmd|bat)$/i.test(p));
      return preferred || lines[0] || null;
    }
    return lines[0] || null;
  } catch {
    return null;
  }
}

export function probeLocalEnvironments() {
  return {
    claude: probeExecutable('claude'),
    codex: probeExecutable('codex'),
    agy: probeExecutable('agy'),
    agenteamExe: probeExecutable('AgenTeam.exe', ['D:\\Application\\AgenTeam\\AgenTeam.exe']),
  };
}

/**
 * Build an isolated environment for external CLI child processes so config,
 * cache, session state, and data writes stay strictly inside `scratchRoot`.
 */
export function buildIsolatedCliEnv({ baseEnv = process.env, scratchRoot }) {
  const dirs = {
    agenteamData: join(scratchRoot, 'agenteam-data'),
    claudeConfig: join(scratchRoot, 'claude-config'),
    codexHome: join(scratchRoot, 'codex-home'),
    xdgConfig: join(scratchRoot, 'xdg-config'),
    xdgCache: join(scratchRoot, 'xdg-cache'),
    xdgData: join(scratchRoot, 'xdg-data'),
    xdgState: join(scratchRoot, 'xdg-state'),
  };
  for (const d of Object.values(dirs)) {
    mkdirSync(d, { recursive: true });
  }

  const nextEnv = { ...baseEnv };
  // Strip any inherited write-target overrides before injecting isolated paths.
  delete nextEnv.AGENTEAM_DATA_DIR;
  delete nextEnv.CLAUDE_CONFIG_DIR;
  delete nextEnv.CODEX_HOME;
  delete nextEnv.XDG_CONFIG_HOME;
  delete nextEnv.XDG_CACHE_HOME;
  delete nextEnv.XDG_DATA_HOME;
  delete nextEnv.XDG_STATE_HOME;

  return {
    ...nextEnv,
    AGENTEAM_DATA_DIR: dirs.agenteamData,
    CLAUDE_CONFIG_DIR: dirs.claudeConfig,
    CODEX_HOME: dirs.codexHome,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_CACHE_HOME: dirs.xdgCache,
    XDG_DATA_HOME: dirs.xdgData,
    XDG_STATE_HOME: dirs.xdgState,
  };
}

/**
 * Capture a recursive directory snapshot (relative path, entry kind, size, mtimeMs)
 * without following symlinks, bounded by safe depth and entry limits.
 * Any read/traversal error or limit overflow fails closed (`ok: false`).
 */
export function snapshotDirState(dirPath, options = {}) {
  const maxDepth = options.maxDepth ?? 16;
  const maxEntries = options.maxEntries ?? 100_000;

  if (!dirPath) {
    return { ok: false, exists: false, rootMtimeMs: null, entries: [], error: 'invalid_dir_path' };
  }

  let rootStat;
  try {
    rootStat = lstatSync(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, exists: false, rootMtimeMs: null, entries: [], error: null };
    }
    return {
      ok: false,
      exists: false,
      rootMtimeMs: null,
      entries: [],
      error: `root_stat_error:${err?.code || err?.message || 'unknown'}`,
    };
  }

  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      exists: true,
      rootMtimeMs: null,
      entries: [],
      error: 'not_a_directory',
    };
  }

  const entries = [];

  const walk = (currentDir, relPrefix, depth) => {
    if (depth > maxDepth) {
      return 'snapshot_depth_limit_exceeded';
    }
    let names;
    try {
      names = readdirSync(currentDir).sort();
    } catch (err) {
      return `readdir_error:${relPrefix || '.'}:${err?.code || err?.message || 'unknown'}`;
    }

    for (const name of names) {
      if (entries.length >= maxEntries) {
        return 'snapshot_entry_limit_exceeded';
      }
      const full = join(currentDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st;
      try {
        st = lstatSync(full);
      } catch (err) {
        return `lstat_error:${rel}:${err?.code || err?.message || 'unknown'}`;
      }
      const kind = st.isSymbolicLink()
        ? 'l'
        : st.isDirectory()
          ? 'd'
          : st.isFile()
            ? 'f'
            : 'o';
      entries.push(`${rel}:${kind}:${st.size}:${st.mtimeMs}`);
      if (kind === 'd') {
        const subErr = walk(full, rel, depth + 1);
        if (subErr) return subErr;
      }
    }
    return null;
  };

  const walkError = walk(dirPath, '', 0);
  if (walkError) {
    return {
      ok: false,
      exists: true,
      rootMtimeMs: rootStat.mtimeMs,
      entries: [],
      error: walkError,
    };
  }

  return {
    ok: true,
    exists: true,
    rootMtimeMs: rootStat.mtimeMs,
    entries,
    error: null,
  };
}

/**
 * Verify isolation using BOTH fail-closed recursive directory snapshot equality
 * AND child PID cleanup. Never claims `--qa-sandbox` verification unless
 * `sandboxExecuted === true`.
 */
export function verifyIsolation({
  realDataDirPath,
  beforeSnapshot,
  afterSnapshot,
  remainingPidsCount,
  sandboxExecuted = false,
}) {
  const snapshotsValid =
    beforeSnapshot?.ok === true && afterSnapshot?.ok === true;
  const realDataDirUnchanged =
    snapshotsValid && JSON.stringify(beforeSnapshot) === JSON.stringify(afterSnapshot);
  const pidsClean = remainingPidsCount === 0;
  const isolationClean = realDataDirUnchanged && pidsClean;

  return {
    realDataDirPath,
    snapshotsValid,
    beforeSnapshotError: beforeSnapshot?.error ?? null,
    afterSnapshotError: afterSnapshot?.error ?? null,
    realDataDirUnchanged,
    leakedPidsCount: remainingPidsCount,
    sandboxExecuted: Boolean(sandboxExecuted),
    isolationClean,
  };
}

/**
 * Validate that actual model output text matches the expected benchmark response.
 */
export function evaluateOutputQuality(outputText, expectedPattern = EXPECTED_OK_PATTERN) {
  if (typeof outputText !== 'string') return false;
  return expectedPattern.test(outputText);
}

/**
 * Parse a single Claude Code stream-json line.
 * Only real streaming text delta events (`content_block_delta` with `delta.type === 'text_delta'`)
 * set `hasTextDelta: true`. Full `assistant` or `result` envelopes NEVER count as first_text_delta.
 */
export function parseClaudeStreamLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return { hasTextDelta: false, textChunk: '', usage: null, authoritativeUsd: null };
  }
  try {
    const obj = JSON.parse(trimmed);
    const event = obj.type === 'stream_event' && obj.event ? obj.event : obj;
    const isRealTextDelta =
      event.type === 'content_block_delta'
      && event.delta?.type === 'text_delta'
      && typeof event.delta?.text === 'string'
      && event.delta.text.length > 0;

    let textChunk = '';
    if (isRealTextDelta) {
      textChunk = event.delta.text;
    } else if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      textChunk = obj.message.content
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('');
    } else if (obj.type === 'result' && typeof obj.result === 'string') {
      textChunk = obj.result;
    }

    if (obj.type === 'result') {
      const authoritativeUsd =
        typeof obj.total_cost_usd === 'number' && Number.isFinite(obj.total_cost_usd)
          ? obj.total_cost_usd
          : null;
      const usage = obj.usage
        ? {
            inputTokens: obj.usage.input_tokens ?? null,
            cacheReadTokens: obj.usage.cache_read_input_tokens ?? null,
            cacheWriteTokens: obj.usage.cache_creation_input_tokens ?? null,
            outputTokens: obj.usage.output_tokens ?? null,
            thinkingTokens: null,
            inputIncludesCache: false,
          }
        : null;
      return { hasTextDelta: false, textChunk, usage, authoritativeUsd };
    }

    return { hasTextDelta: isRealTextDelta, textChunk, usage: null, authoritativeUsd: null };
  } catch {
    return { hasTextDelta: false, textChunk: '', usage: null, authoritativeUsd: null };
  }
}

/**
 * Parse a single Codex `--json` event line.
 * Only true streaming delta events (`message.delta` / `item.agentMessage.delta` with non-empty text)
 * set `hasTextDelta: true`. Completed item envelopes (`item.completed`) NEVER count as first_text_delta.
 */
export function parseCodexJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return { hasTextDelta: false, textChunk: '', usage: null, authoritativeUsd: null };
  }
  try {
    const obj = JSON.parse(trimmed);
    const deltaText =
      typeof obj.delta === 'string'
        ? obj.delta
        : typeof obj.text === 'string' && obj.type === 'message.delta'
          ? obj.text
          : '';
    const isRealTextDelta =
      (obj.type === 'message.delta' || obj.type === 'item.agentMessage.delta')
      && deltaText.length > 0;

    let textChunk = '';
    if (isRealTextDelta) {
      textChunk = deltaText;
    } else if (
      obj.type === 'item.completed'
      && obj.item?.type === 'agent_message'
      && typeof obj.item?.text === 'string'
    ) {
      textChunk = obj.item.text;
    }

    if (obj.type === 'turn.completed' && obj.usage) {
      return {
        hasTextDelta: false,
        textChunk,
        usage: {
          inputTokens: obj.usage.input_tokens ?? null,
          cacheReadTokens: obj.usage.cached_input_tokens ?? null,
          cacheWriteTokens: null,
          outputTokens: obj.usage.output_tokens ?? null,
          thinkingTokens: null,
          inputIncludesCache: true,
        },
        authoritativeUsd: null,
      };
    }

    return { hasTextDelta: isRealTextDelta, textChunk, usage: null, authoritativeUsd: null };
  } catch {
    return { hasTextDelta: false, textChunk: '', usage: null, authoritativeUsd: null };
  }
}

function killPidTreeSafe(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Already exited
  }
}

function runStreamingCli({ bin, args, cwd, env, timeoutMs = 45_000, spawnedPids, parseLine }) {
  return new Promise((resolve) => {
    const dispatchedAt = performance.now();
    let firstTextAt = null;
    let usage = null;
    let authoritativeUsd = null;
    let streamedDeltaText = '';
    let envelopeText = '';
    let stderrText = '';
    let stdoutText = '';
    let settled = false;

    const useShell = process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(bin);
    const child = spawn(bin, args, {
      cwd,
      env,
      shell: useShell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (child.pid) spawnedPids.add(child.pid);

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (child.pid) killPidTreeSafe(child.pid);
      resolve({
        ok: false,
        naReason: `timeout_${timeoutMs}ms`,
        ttftMs: null,
        totalMs: null,
        usage: null,
        authoritativeUsd: null,
        outputText: '',
      });
    }, timeoutMs);

    const consumeLine = (line) => {
      const parsed = parseLine(line);
      if (!parsed) return;
      if (parsed.hasTextDelta) {
        if (firstTextAt === null) firstTextAt = performance.now();
        if (parsed.textChunk) streamedDeltaText += parsed.textChunk;
      } else if (parsed.textChunk) {
        envelopeText = parsed.textChunk;
      }
      if (parsed.usage) usage = parsed.usage;
      if (parsed.authoritativeUsd !== null && parsed.authoritativeUsd !== undefined) {
        authoritativeUsd = parsed.authoritativeUsd;
      }
    };

    let buffer = '';
    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdoutText += str;
      buffer += str;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        consumeLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk.toString('utf8').slice(0, 600);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) spawnedPids.delete(child.pid);
      resolve({
        ok: false,
        naReason: `spawn_error:${err.code || err.message}`,
        ttftMs: null,
        totalMs: null,
        usage: null,
        authoritativeUsd: null,
        outputText: '',
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) spawnedPids.delete(child.pid);
      if (buffer.trim()) consumeLine(buffer);

      const completedAt = performance.now();
      const totalMs = Math.round((completedAt - dispatchedAt) * 1000) / 1000;
      // Strict delta-only TTFT: if no real first_text_delta was observed, TTFT MUST be null (NA).
      const ttftMs =
        firstTextAt !== null
          ? Math.round((firstTextAt - dispatchedAt) * 1000) / 1000
          : null;
      const outputText = streamedDeltaText.length > 0 ? streamedDeltaText : envelopeText;

      if (code !== 0) {
        const reason = /auth|login|credential|api.?key|401|403/i.test(stderrText + stdoutText)
          ? 'unauthenticated_or_missing_credentials'
          : `cli_exit_${code}`;
        resolve({
          ok: false,
          naReason: reason,
          ttftMs: null,
          totalMs: null,
          usage: null,
          authoritativeUsd: null,
          outputText,
        });
        return;
      }

      if (!evaluateOutputQuality(outputText)) {
        resolve({
          ok: false,
          naReason: 'quality_mismatch',
          ttftMs,
          totalMs,
          usage,
          authoritativeUsd,
          outputText,
        });
        return;
      }

      resolve({
        ok: true,
        naReason: ttftMs === null ? 'no_streaming_text_delta_observed' : null,
        ttftMs,
        totalMs,
        usage,
        authoritativeUsd,
        outputText,
      });
    });
  });
}

function makeSkippedSample({ pairId, scenario, runtimeGroup, arm, naReason }) {
  return {
    pairId,
    scenario,
    runtimeGroup,
    arm,
    dataKind: 'live',
    skipped: true,
    success: false,
    isolationClean: null,
    promptDispatchedMs: null,
    firstTextDeltaMs: null,
    completedMs: null,
    ttftMs: null,
    totalMs: null,
    billingMode: runtimeGroup === 'antigravity' ? 'subscription' : 'metered',
    usage: {
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      inputIncludesCache: runtimeGroup.startsWith('codex'),
    },
    ratesUsdPer1M: null,
    authoritativeUsd: null,
    auxTitleGen: null,
    naReason,
  };
}

function makeFailedSample({ pairId, scenario, runtimeGroup, arm, naReason, res }) {
  return {
    pairId,
    scenario,
    runtimeGroup,
    arm,
    dataKind: 'live',
    skipped: false,
    success: false,
    isolationClean: true, // Reconciled with real dir snapshot before returning.
    promptDispatchedMs: 0,
    firstTextDeltaMs: res?.ttftMs ?? null,
    completedMs: res?.totalMs ?? null,
    ttftMs: res?.ttftMs ?? null,
    totalMs: res?.totalMs ?? null,
    billingMode: runtimeGroup === 'antigravity' ? 'subscription' : 'metered',
    usage: res?.usage ?? {
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      inputIncludesCache: runtimeGroup.startsWith('codex'),
    },
    ratesUsdPer1M: null,
    authoritativeUsd: res?.authoritativeUsd ?? null,
    auxTitleGen: null,
    naReason,
  };
}

/**
 * Execute isolated live ABBA sampling (`pairs <= MAX_LIVE_PAIRS`).
 * Records `NA` with explicit `naReason` for any runtime/arm that cannot execute
 * cleanly without polluting real user configs or incurring unapproved spend.
 */
export async function runLiveAbbaSampling(options = {}) {
  const pairs = options.pairs ?? 5;
  const realDataDirPath = options.realDataDirPath ?? join(homedir(), '.agenteam');
  const schedule = buildAbbaSchedule(pairs, { live: true });
  const envProbes = probeLocalEnvironments();
  const scratchRoot = join(tmpdir(), `iss039-live-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(scratchRoot, { recursive: true });
  const spawnedPids = new Set();
  const samples = [];
  const beforeSnapshot = snapshotDirState(realDataDirPath);

  try {
    const isolatedEnv = buildIsolatedCliEnv({ baseEnv: process.env, scratchRoot });
    const workDir = join(scratchRoot, 'workspace');
    mkdirSync(workDir, { recursive: true });

    // 1. Isolated claude-code N0 vs N1 ABBA (if CLI installed)
    if (envProbes.claude) {
      let claudeBlockedReason = null;
      for (let i = 0; i < schedule.length; i++) {
        const slot = schedule[i];
        const arm = slot === 'A' ? 'N0' : 'N1';
        const pairIdx = Math.floor(i / 2) + 1;
        const pairId = `live-claude-code-S1-pair-${String(pairIdx).padStart(2, '0')}`;

        if (claudeBlockedReason) {
          samples.push(
            makeSkippedSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'claude-code',
              arm,
              naReason: `skipped_after_${claudeBlockedReason}`,
            }),
          );
          continue;
        }

        const args = [
          '-p',
          'Reply with exactly OK.',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--no-session-persistence',
          '--strict-mcp-config',
          '--disable-slash-commands',
          ...(arm === 'N1' ? ['--append-system-prompt', SYSTEM_PROMPT_N1] : []),
        ];
        const res = await runStreamingCli({
          bin: envProbes.claude,
          args,
          cwd: workDir,
          env: isolatedEnv,
          timeoutMs: 35_000,
          spawnedPids,
          parseLine: parseClaudeStreamLine,
        });
        if (!res.ok) {
          claudeBlockedReason = res.naReason;
          samples.push(
            makeFailedSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'claude-code',
              arm,
              naReason: res.naReason,
              res,
            }),
          );
        } else {
          samples.push({
            pairId,
            scenario: 'S1',
            runtimeGroup: 'claude-code',
            arm,
            dataKind: 'live',
            skipped: false,
            success: true,
            isolationClean: true,
            promptDispatchedMs: 0,
            firstTextDeltaMs: res.ttftMs,
            completedMs: res.totalMs,
            ttftMs: res.ttftMs,
            totalMs: res.totalMs,
            billingMode: 'metered',
            usage: res.usage ?? {
              inputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              outputTokens: null,
              thinkingTokens: null,
              inputIncludesCache: false,
            },
            // Never fabricate live USD with hardcoded rates; only authoritative total_cost_usd counts.
            ratesUsdPer1M: null,
            authoritativeUsd: res.authoritativeUsd,
            auxTitleGen: null,
            naReason: res.naReason,
          });
        }
      }
    } else {
      samples.push(
        makeSkippedSample({
          pairId: 'live-claude-code-S1-pair-01',
          scenario: 'S1',
          runtimeGroup: 'claude-code',
          arm: 'N0',
          naReason: 'cli_not_installed',
        }),
      );
    }

    // 2. Isolated codex-system-cli N0 vs N1 ABBA (if CLI installed)
    if (envProbes.codex) {
      let codexBlockedReason = null;
      for (let i = 0; i < schedule.length; i++) {
        const slot = schedule[i];
        const arm = slot === 'A' ? 'N0' : 'N1';
        const pairIdx = Math.floor(i / 2) + 1;
        const pairId = `live-codex-system-cli-S1-pair-${String(pairIdx).padStart(2, '0')}`;

        if (codexBlockedReason) {
          samples.push(
            makeSkippedSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'codex-system-cli',
              arm,
              naReason: `skipped_after_${codexBlockedReason}`,
            }),
          );
          continue;
        }

        const prompt =
          arm === 'N1' ? `${SYSTEM_PROMPT_N1}\n\nReply with exactly OK.` : 'Reply with exactly OK.';
        const args = ['exec', '--json', '--skip-git-repo-check', prompt];
        const res = await runStreamingCli({
          bin: envProbes.codex,
          args,
          cwd: workDir,
          env: isolatedEnv,
          timeoutMs: 35_000,
          spawnedPids,
          parseLine: parseCodexJsonLine,
        });
        if (!res.ok) {
          codexBlockedReason = res.naReason;
          samples.push(
            makeFailedSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'codex-system-cli',
              arm,
              naReason: res.naReason,
              res,
            }),
          );
        } else {
          samples.push({
            pairId,
            scenario: 'S1',
            runtimeGroup: 'codex-system-cli',
            arm,
            dataKind: 'live',
            skipped: false,
            success: true,
            isolationClean: true,
            promptDispatchedMs: 0,
            firstTextDeltaMs: res.ttftMs,
            completedMs: res.totalMs,
            ttftMs: res.ttftMs,
            totalMs: res.totalMs,
            billingMode: 'metered',
            usage: res.usage ?? {
              inputTokens: null,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              outputTokens: null,
              thinkingTokens: null,
              inputIncludesCache: true,
            },
            // Never fabricate live USD with hardcoded rates.
            ratesUsdPer1M: null,
            authoritativeUsd: null,
            auxTitleGen: null,
            naReason: res.naReason,
          });
        }
      }
    } else {
      samples.push(
        makeSkippedSample({
          pairId: 'live-codex-system-cli-S1-pair-01',
          scenario: 'S1',
          runtimeGroup: 'codex-system-cli',
          arm: 'N0',
          naReason: 'cli_not_installed',
        }),
      );
    }

    // 3. Honest skipped NA placeholders for AT arms that did NOT execute --qa-sandbox
    for (const [runtimeGroup, arm, reason] of [
      ['builtin', 'AT', 'not_run_requires_qa_sandbox_provider_credentials'],
      ['codex-managed', 'AT', 'not_run_requires_qa_sandbox_managed_oauth'],
      ['claude-code', 'AT', 'not_run_requires_qa_sandbox_session'],
      ['codex-system-cli', 'AT', 'not_run_requires_qa_sandbox_session'],
      ['antigravity', 'AT', 'not_run_requires_qa_sandbox_interactive_acp_session'],
    ]) {
      samples.push(
        makeSkippedSample({
          pairId: `live-${runtimeGroup}-S1-pair-01`,
          scenario: 'S1',
          runtimeGroup,
          arm,
          naReason: reason,
        }),
      );
    }

    const afterSnapshot = snapshotDirState(realDataDirPath);
    const isolationCheck = verifyIsolation({
      realDataDirPath,
      beforeSnapshot,
      afterSnapshot,
      remainingPidsCount: spawnedPids.size,
      sandboxExecuted: false,
    });

    // Propagate actual directory+PID isolation verification to executed live samples.
    for (const s of samples) {
      if (!s.skipped) {
        s.isolationClean = isolationCheck.isolationClean;
      }
    }

    return {
      mode: 'live',
      dataKind: 'live',
      pairsRequested: pairs,
      maxLivePairs: MAX_LIVE_PAIRS,
      envProbes,
      isolationClean: isolationCheck.isolationClean,
      isolationCheck,
      samples,
    };
  } finally {
    for (const pid of spawnedPids) {
      killPidTreeSafe(pid);
    }
    try {
      rmSync(scratchRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}
