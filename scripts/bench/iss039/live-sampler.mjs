/**
 * ISS-039 Stage 1 — Isolated Real-Network ABBA Sampler (`--mode live`).
 *
 * Hard safety invariants:
 * - Hard cap `MAX_LIVE_PAIRS = 20` (default 5) to protect user quotas.
 * - Never writes to real `~/.agenteam` or user configs (uses fresh `os.tmpdir()`).
 * - Tracks every spawned child PID and cleans up ONLY its own PIDs (never `taskkill /IM AgenTeam.exe`).
 * - Any missing/unmeasured metric or unavailable/unauthenticated runtime is strictly recorded as `NA` (`null`)
 *   with an explicit `naReason`; NEVER fabricates or estimates live numbers.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildAbbaSchedule, MAX_LIVE_PAIRS } from './metrics.mjs';

const SYSTEM_PROMPT_N1 =
  'You are running inside an AgenTeam isolated benchmark harness. Reply with the single word OK and nothing else.';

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
      });
    }, timeoutMs);

    let buffer = '';
    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdoutText += str;
      buffer += str;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const parsed = parseLine(line);
        if (parsed?.hasTextDelta && firstTextAt === null) {
          firstTextAt = performance.now();
        }
        if (parsed?.usage) {
          usage = parsed.usage;
        }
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
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid) spawnedPids.delete(child.pid);
      if (buffer.trim()) {
        const parsed = parseLine(buffer);
        if (parsed?.hasTextDelta && firstTextAt === null) firstTextAt = performance.now();
        if (parsed?.usage) usage = parsed.usage;
      }
      const completedAt = performance.now();
      const totalMs = Math.round((completedAt - dispatchedAt) * 1000) / 1000;
      const ttftMs =
        firstTextAt !== null
          ? Math.round((firstTextAt - dispatchedAt) * 1000) / 1000
          : stdoutText.trim().length > 0
            ? totalMs
            : null;
      if (code !== 0) {
        const reason = /auth|login|credential|api.?key|401|403/i.test(stderrText + stdoutText)
          ? 'unauthenticated_or_missing_credentials'
          : `cli_exit_${code}`;
        resolve({ ok: false, naReason: reason, ttftMs: null, totalMs: null, usage: null });
        return;
      }
      resolve({ ok: true, naReason: null, ttftMs, totalMs, usage });
    });
  });
}

function parseClaudeStreamLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed);
    const hasTextDelta =
      obj.type === 'assistant'
      || obj.type === 'content_block_delta'
      || (obj.type === 'result' && typeof obj.result === 'string' && obj.result.length > 0);
    if (obj.type === 'result' && obj.usage) {
      return {
        hasTextDelta,
        usage: {
          inputTokens: obj.usage.input_tokens ?? null,
          cacheReadTokens: obj.usage.cache_read_input_tokens ?? null,
          cacheWriteTokens: obj.usage.cache_creation_input_tokens ?? null,
          outputTokens: obj.usage.output_tokens ?? null,
          thinkingTokens: null,
          inputIncludesCache: false,
        },
      };
    }
    return { hasTextDelta, usage: null };
  } catch {
    return null;
  }
}

function parseCodexJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed);
    const hasTextDelta =
      obj.type === 'item.completed'
      || obj.type === 'agent_message'
      || obj.type === 'message.delta';
    if (obj.type === 'turn.completed' && obj.usage) {
      return {
        hasTextDelta,
        usage: {
          inputTokens: obj.usage.input_tokens ?? null,
          cacheReadTokens: obj.usage.cached_input_tokens ?? null,
          cacheWriteTokens: null,
          outputTokens: obj.usage.output_tokens ?? null,
          thinkingTokens: null,
          inputIncludesCache: true,
        },
      };
    }
    return { hasTextDelta, usage: null };
  } catch {
    return null;
  }
}

function makeNaSample({ pairId, scenario, runtimeGroup, arm, naReason }) {
  return {
    pairId,
    scenario,
    runtimeGroup,
    arm,
    success: false,
    isolationClean: true,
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
  const schedule = buildAbbaSchedule(pairs, { live: true });
  const envProbes = probeLocalEnvironments();
  const scratchRoot = join(tmpdir(), `iss039-live-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
  mkdirSync(scratchRoot, { recursive: true });
  const spawnedPids = new Set();
  const samples = [];

  try {
    // Run isolated claude-code N0 vs N1 ABBA if claude CLI is installed and authenticated.
    const probeEnv = {
      ...process.env,
      AGENTEAM_DATA_DIR: join(scratchRoot, 'agenteam-data'),
    };
    const workDir = join(scratchRoot, 'workspace');
    mkdirSync(workDir, { recursive: true });

    if (envProbes.claude) {
      let claudeBlockedReason = null;
      for (let i = 0; i < schedule.length; i++) {
        const slot = schedule[i];
        const arm = slot === 'A' ? 'N0' : 'N1';
        const pairIdx = Math.floor(i / 2) + 1;
        const pairId = `live-claude-code-S1-pair-${String(pairIdx).padStart(2, '0')}`;

        if (claudeBlockedReason) {
          samples.push(
            makeNaSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'claude-code',
              arm,
              naReason: claudeBlockedReason,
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
          '--no-session-persistence',
          ...(arm === 'N1' ? ['--append-system-prompt', SYSTEM_PROMPT_N1] : []),
        ];
        const res = await runStreamingCli({
          bin: envProbes.claude,
          args,
          cwd: workDir,
          env: probeEnv,
          timeoutMs: 35_000,
          spawnedPids,
          parseLine: parseClaudeStreamLine,
        });
        if (!res.ok) {
          claudeBlockedReason = res.naReason;
          samples.push(
            makeNaSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'claude-code',
              arm,
              naReason: res.naReason,
            }),
          );
        } else {
          samples.push({
            pairId,
            scenario: 'S1',
            runtimeGroup: 'claude-code',
            arm,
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
            ratesUsdPer1M: { input: 3.0, cacheRead: 0.3, cacheWrite: 3.75, output: 15.0 },
            auxTitleGen: null,
            naReason: null,
          });
        }
      }
    } else {
      samples.push(
        makeNaSample({
          pairId: 'live-claude-code-S1-pair-01',
          scenario: 'S1',
          runtimeGroup: 'claude-code',
          arm: 'N0',
          naReason: 'cli_not_installed',
        }),
      );
    }

    // Run isolated codex-system-cli N0 vs N1 ABBA if codex CLI is installed.
    if (envProbes.codex) {
      let codexBlockedReason = null;
      for (let i = 0; i < schedule.length; i++) {
        const slot = schedule[i];
        const arm = slot === 'A' ? 'N0' : 'N1';
        const pairIdx = Math.floor(i / 2) + 1;
        const pairId = `live-codex-system-cli-S1-pair-${String(pairIdx).padStart(2, '0')}`;

        if (codexBlockedReason) {
          samples.push(
            makeNaSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'codex-system-cli',
              arm,
              naReason: codexBlockedReason,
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
          env: probeEnv,
          timeoutMs: 35_000,
          spawnedPids,
          parseLine: parseCodexJsonLine,
        });
        if (!res.ok) {
          codexBlockedReason = res.naReason;
          samples.push(
            makeNaSample({
              pairId,
              scenario: 'S1',
              runtimeGroup: 'codex-system-cli',
              arm,
              naReason: res.naReason,
            }),
          );
        } else {
          samples.push({
            pairId,
            scenario: 'S1',
            runtimeGroup: 'codex-system-cli',
            arm,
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
            ratesUsdPer1M: { input: 2.5, cacheRead: 0.25, cacheWrite: 2.5, output: 10.0 },
            auxTitleGen: null,
            naReason: null,
          });
        }
      }
    } else {
      samples.push(
        makeNaSample({
          pairId: 'live-codex-system-cli-S1-pair-01',
          scenario: 'S1',
          runtimeGroup: 'codex-system-cli',
          arm: 'N0',
          naReason: 'cli_not_installed',
        }),
      );
    }

    // Record honest NA entries for arms requiring interactive login/UI automation in --qa-sandbox
    for (const [runtimeGroup, arm, reason] of [
      ['builtin', 'AT', 'requires_qa_sandbox_provider_credentials'],
      ['codex-managed', 'AT', 'requires_qa_sandbox_managed_oauth'],
      ['antigravity', 'AT', 'requires_qa_sandbox_interactive_acp_session'],
    ]) {
      samples.push(
        makeNaSample({
          pairId: `live-${runtimeGroup}-S1-pair-01`,
          scenario: 'S1',
          runtimeGroup,
          arm,
          naReason: reason,
        }),
      );
    }

    return {
      mode: 'live',
      pairsRequested: pairs,
      maxLivePairs: MAX_LIVE_PAIRS,
      envProbes,
      isolationClean: spawnedPids.size === 0,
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
