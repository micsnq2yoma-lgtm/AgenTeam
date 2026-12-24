#!/usr/bin/env node
/**
 * ISS-039 Stage 1 — Reproducible 3-Arm (N0 / N1 / AT) & Offline Replay Fixture Benchmark CLI.
 *
 * Usage:
 *   node scripts/bench/iss039/run.mjs --mode replay --pairs 35 --out-dir <dir>
 *   node scripts/bench/iss039/run.mjs --mode live --pairs 5 --out-dir <dir>
 *   node scripts/bench/iss039/run.mjs --mode both --pairs 35 --live-pairs 2 --out-dir <dir>
 *   node scripts/bench/iss039/run.mjs --mode replay --pairs 30 --out-dir <dir> --compare <baseline-summary.json>
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BENCH_ARMS,
  evaluateRegressionGate,
  formatMetric,
  RUNTIME_GROUPS,
  stratifiedPairedBootstrap,
  summarizeByRuntimeAndArm,
} from './metrics.mjs';
import { generateReplaySuite } from './replay-suite.mjs';
import { runLiveAbbaSampling } from './live-sampler.mjs';
import { runStaticAudit } from './static-audit.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

function parseArgs(argv) {
  const opts = {
    mode: 'replay',
    pairs: 35,
    livePairs: 2,
    bootstrap: 10_000,
    outDir: resolve(REPO_ROOT, 'iss039-bench-out'),
    compare: null,
    compareSource: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === '--pairs' && argv[i + 1]) opts.pairs = Number(argv[++i]);
    else if (arg === '--live-pairs' && argv[i + 1]) opts.livePairs = Number(argv[++i]);
    else if (arg === '--bootstrap' && argv[i + 1]) opts.bootstrap = Number(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (arg === '--compare' && argv[i + 1]) opts.compare = resolve(argv[++i]);
    else if (arg === '--compare-source' && argv[i + 1]) opts.compareSource = argv[++i];
  }
  return opts;
}

function buildPairedDeltas(samples, runtimeGroup, baseArm, candArm, selector) {
  const byPair = new Map();
  for (const s of samples) {
    if (s.runtimeGroup !== runtimeGroup || s.skipped === true) continue;
    if (!byPair.has(s.pairId)) byPair.set(s.pairId, { scenario: s.scenario });
    byPair.get(s.pairId)[s.arm] = selector(s);
  }
  const pairs = [];
  for (const entry of byPair.values()) {
    if (baseArm in entry && candArm in entry) {
      pairs.push({
        scenario: entry.scenario,
        baseline: entry[baseArm],
        candidate: entry[candArm],
      });
    }
  }
  return pairs;
}

/**
 * Compare candidate summary against a baseline summary JSON using `evaluateRegressionGate`.
 * Missing candidate cells for any baseline cell are NEVER skipped — they fail the gate.
 */
export function compareSummariesWithGate(baselineSummaryByGroup, candidateSummaryByGroup, thresholds = {}) {
  const groups = {};
  const allBlockers = [];
  let comparedCells = 0;
  let missingCells = 0;

  for (const rt of Object.keys(baselineSummaryByGroup ?? {})) {
    const baseArms = baselineSummaryByGroup[rt] ?? {};
    const candArms = candidateSummaryByGroup?.[rt] ?? {};
    for (const arm of Object.keys(baseArms)) {
      const baseCell = baseArms[arm];
      if (!baseCell) continue;
      comparedCells += 1;
      const candCell = candArms[arm];
      if (!groups[rt]) groups[rt] = {};

      if (!candCell) {
        missingCells += 1;
        const msg = `missing_candidate_cell: candidate is missing required baseline cell ${rt}/${arm}`;
        groups[rt][arm] = {
          passed: false,
          blockers: [msg],
          diagnostics: [],
        };
        allBlockers.push(`${rt}/${arm}: ${msg}`);
        continue;
      }

      const verdict = evaluateRegressionGate({
        baseline: baseCell,
        candidate: candCell,
        thresholds,
      });
      groups[rt][arm] = verdict;
      for (const b of verdict.blockers) {
        allBlockers.push(`${rt}/${arm}: ${b}`);
      }
    }
  }

  return {
    comparedCells,
    missingCells,
    passed: comparedCells > 0 && missingCells === 0 && allBlockers.length === 0,
    blockers: allBlockers,
    groups,
  };
}

function finalizeGateBucket(result, dataKind, extraBlockers = []) {
  const blockers = [...(result?.blockers ?? []), ...extraBlockers];
  const comparedCells = result?.comparedCells ?? 0;
  const missingCells = result?.missingCells ?? 0;
  let status;
  if (blockers.length > 0 || missingCells > 0) {
    status = 'FAIL';
  } else if (comparedCells === 0) {
    status = 'INCOMPLETE';
  } else {
    status = 'PASS';
  }
  return {
    dataKind,
    status,
    passed: status === 'PASS',
    comparedCells,
    missingCells,
    blockers,
    groups: result?.groups ?? {},
  };
}

/**
 * Evaluate `--compare` regression gate across replay (`fixture_only`), live, or both.
 * In `both` mode, `fixtureGate` and `liveGate` are explicitly separated and a passing
 * `fixtureGate` NEVER masks a failing or incomplete `liveGate` / live isolation violation.
 */
export function evaluateCompareVerdict({
  mode,
  compareSource = null,
  baselineRaw,
  replaySummary = null,
  liveSummary = null,
  liveIsolationCheck = null,
  thresholds = {},
}) {
  const effectiveSource = compareSource || (mode === 'both' ? 'both' : mode === 'live' ? 'live' : 'replay');

  const liveIsolationBlockers = [];
  if (effectiveSource === 'live' || effectiveSource === 'both') {
    if (!liveIsolationCheck || liveIsolationCheck.isolationClean !== true || liveIsolationCheck.realDataDirUnchanged !== true) {
      liveIsolationBlockers.push(
        `live_isolation_violation: isolationClean=${liveIsolationCheck?.isolationClean ?? 'missing'}, realDataDirUnchanged=${liveIsolationCheck?.realDataDirUnchanged ?? 'missing'}`,
      );
    }
  }

  if (effectiveSource === 'both') {
    const baseReplay = baselineRaw?.replay ?? null;
    const baseLive = baselineRaw?.live ?? null;
    const rawFixture = baseReplay ? compareSummariesWithGate(baseReplay, replaySummary ?? {}, thresholds) : null;
    const rawLive = baseLive ? compareSummariesWithGate(baseLive, liveSummary ?? {}, thresholds) : null;

    const fixtureGate = finalizeGateBucket(rawFixture, 'fixture_only');
    const liveGate = finalizeGateBucket(rawLive, 'live', liveIsolationBlockers);
    const allBlockers = [
      ...fixtureGate.blockers.map((b) => `[fixture] ${b}`),
      ...liveGate.blockers.map((b) => `[live] ${b}`),
      ...(liveGate.status === 'INCOMPLETE' ? ['[live] incomplete_live_baseline_or_samples'] : []),
      ...(fixtureGate.status === 'INCOMPLETE' ? ['[fixture] incomplete_fixture_baseline_or_samples'] : []),
    ];

    return {
      mode: 'both',
      passed: fixtureGate.passed && liveGate.passed,
      comparedCells: fixtureGate.comparedCells + liveGate.comparedCells,
      blockers: allBlockers,
      fixtureGate,
      liveGate,
      groups: fixtureGate.groups,
    };
  }

  if (effectiveSource === 'live') {
    const baseLive = baselineRaw?.live ?? (baselineRaw?.replay ? null : baselineRaw);
    const rawLive = baseLive ? compareSummariesWithGate(baseLive, liveSummary ?? {}, thresholds) : null;
    const liveGate = finalizeGateBucket(rawLive, 'live', liveIsolationBlockers);
    return {
      mode: 'live',
      passed: liveGate.passed,
      comparedCells: liveGate.comparedCells,
      blockers: liveGate.blockers,
      fixtureGate: null,
      liveGate,
      groups: liveGate.groups,
    };
  }

  const baseReplay = baselineRaw?.replay ?? baselineRaw;
  const rawFixture = baseReplay ? compareSummariesWithGate(baseReplay, replaySummary ?? {}, thresholds) : null;
  const fixtureGate = finalizeGateBucket(rawFixture, 'fixture_only');
  return {
    mode: 'replay',
    passed: fixtureGate.passed,
    comparedCells: fixtureGate.comparedCells,
    blockers: fixtureGate.blockers,
    fixtureGate,
    liveGate: null,
    groups: fixtureGate.groups,
  };
}

function renderMarkdownReport({ generatedAt, staticAudit, replay, live, gateVerdict, bootstrapIterations }) {
  const lines = [];
  lines.push('# ISS-039 Stage 1 — 隔离三臂基准评测与诚实冻结基线报告');
  lines.push('');
  lines.push(`- **生成时间**：${generatedAt}`);
  lines.push('- **基线范围**：Wave 0（PR `#515`）已合入主干；本 PR 零生产核心修改');
  lines.push('- **计量与诚实纪律**：');
  lines.push('  - 严格区分 **合成统计与门禁夹具（`fixture_only`）** 与 **真实隔离采样（`live`）**，绝不将夹具数据冒充产品真实基线；');
  lines.push('  - 缺测严格标 `NA`（`null`），实测零值严格保留 `0`，绝不以硬编码费率伪造真网实测 USD 或以总耗时替代 TTFT；');
  lines.push('  - `codex-managed` 与 `codex-system-cli` 严格分组；`aux_title_gen` 独立分账；未执行/跳过槽位不计入有效 `sampleCount`。');
  lines.push('');

  lines.push('## 一、当前 `origin/main` 静态载荷与架构核查（真实源码实测）');
  lines.push('');
  lines.push('| 核查项 | 当前实测事实 | 对应 Wave 1 靶点 |');
  lines.push('|---|---|---|');
  lines.push(`| \`src/server/system-prompt.ts\` 源码体量 | ${staticAudit.systemPromptSourceBytes} B | 固定桌面追加基线参考 |`);
  lines.push(`| \`claude-code\` 传参现状 | \`pluginDirs\`: ${staticAudit.claudeCode.passesPluginDirs}，\`mcpConfigPath\`: ${staticAudit.claudeCode.passesMcpConfigPath} | 按需 MCP / 传参核对 |`);
  lines.push(`| \`antigravity\` 空目录选模退避序列 | \`[${staticAudit.antigravity.retryDelaysMs.join(', ')}]\` ms（单次上限 **${staticAudit.antigravity.totalBackoffMs} ms**） | 空目录退避与预热优化 |`);
  lines.push(`| 内置 \`bundled-skills/\` Markdown 索引 | ${staticAudit.antigravity.bundledSkillsMdFiles} 个文件，合计 **${staticAudit.antigravity.bundledSkillsMdBytes} B** | 短技能描述瘦身 |`);
  lines.push(`| \`title-generator.ts\` 现状 | 系统提示词 ${staticAudit.titleGenerator.systemPromptBytes ?? 'NA'} B，禁用内置工具 ${staticAudit.titleGenerator.disallowedToolCount} 项，\`aux_title_gen\` 分账: ${staticAudit.titleGenerator.reportsAuxTitleGen}，外部新起进程: ${staticAudit.titleGenerator.spawnsFreshExternalProcess} | 同模型轻量化与分账验证 |`);
  lines.push('');

  if (live) {
    const ic = live.isolationCheck;
    lines.push(`## 二、本机隔离真网 ABBA 实测（\`dataKind=live\`，请求 ${live.pairsRequested} 对，硬封顶 ${live.maxLivePairs} 对）`);
    lines.push('');
    lines.push(`- **本机环境探测**：\`claude\`: \`${live.envProbes.claude ?? 'NA'}\` | \`codex\`: \`${live.envProbes.codex ?? 'NA'}\` | \`agy\`: \`${live.envProbes.agy ?? 'NA'}\` | \`AgenTeam.exe\`: \`${live.envProbes.agenteamExe ?? 'NA'}\``);
    lines.push(`- **真实隔离核验**：\`isolationClean=${ic.isolationClean}\` | \`realDataDirUnchanged=${ic.realDataDirUnchanged}\`（检查目标 \`${ic.realDataDirPath}\` 前后快照） | \`leakedPidsCount=${ic.leakedPidsCount}\` | \`sandboxExecuted=${ic.sandboxExecuted}\`（未运行 \`--qa-sandbox\` 的 AT 格一律标 \`NA\`，不宣称通过 sandbox 隔离）`);
    lines.push('- **费用与首字口径**：真网未返回权威账单金额时 `单位成功任务费 (USD)` 严格标 `NA`（绝不用硬编码费率估算）；未捕获真实流式 `first_text_delta` 时 TTFT 严格标 `NA`（绝不用总耗时替代）。');
    lines.push('');
    lines.push('| Runtime 分组 | 臂 | 有效样本数 | 跳过槽位数 | 成功数 | TTFT P50 (ms) | Total P95 (ms) | 单位成功任务费 (USD) | NA / 不可测原因 |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
    for (const rt of RUNTIME_GROUPS) {
      for (const arm of BENCH_ARMS) {
        const s = live.summary[rt]?.[arm];
        if (!s) continue;
        lines.push(
          `| \`${rt}\` | \`${arm}\` | ${s.sampleCount} | ${s.skippedCount} | ${s.successCount} | ${formatMetric(s.ttftP50Ms, 1)} | ${formatMetric(s.totalLatencyP95Ms, 1)} | ${formatMetric(s.costPerSuccessfulTaskUsd, 5)} | ${s.naReasons.length > 0 ? s.naReasons.join(', ') : '-'} |`,
        );
      }
    }
    lines.push('');
  }

  if (replay) {
    lines.push(`## 三、离线回放统计与门禁验证夹具（\`dataKind=fixture_only\`，非真实产品性能基线）`);
    lines.push('');
    lines.push(`> **声明（\`fixture_only\`）**：本节数据为确定性合成回放夹具（每组 ${replay.pairsPerGroup} 对，覆盖 S1–S5，${bootstrapIterations.toLocaleString()} 次分层配对 Bootstrap），**仅用于验证统计公式、NA/0 纪律与回归门禁逻辑，严禁将其作为或汇总为 AgenTeam 真实产品性能基线**。`);
    lines.push('');
    lines.push('| Runtime 分组 | 臂 | 样本数 | 通过率 | TTFT P50 (ms) | TTFT P95 (ms) | Total P95 (ms) | 夹具单位费 (USD) | 夹具 `aux_title_gen` (USD) | Cache Read Ratio | 隔离标记 |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const rt of RUNTIME_GROUPS) {
      for (const arm of BENCH_ARMS) {
        const s = replay.summary[rt]?.[arm];
        if (!s) continue;
        lines.push(
          `| \`${rt}\` | \`${arm}\` | ${s.sampleCount} | ${s.qualityPassRate === null ? 'NA' : `${(s.qualityPassRate * 100).toFixed(0)}%`} | ${formatMetric(s.ttftP50Ms, 1)} | ${formatMetric(s.ttftP95Ms, 1)} | ${formatMetric(s.totalLatencyP95Ms, 1)} | ${formatMetric(s.costPerSuccessfulTaskUsd, 5)} | ${formatMetric(s.avgAuxTitleGenUsd, 5)} | ${s.cacheReadRatio === null ? 'NA' : `${(s.cacheReadRatio * 100).toFixed(1)}%`} | ${s.isolationClean === true ? 'YES' : s.isolationClean === false ? 'NO' : 'NA'} |`,
        );
      }
    }
    lines.push('');
    lines.push('### 夹具配对 Bootstrap 95% CI（`fixture_only`，`AT - N0` TTFT 增量，ms）');
    lines.push('');
    lines.push('| Runtime 分组 | 配对数 | 均值差 (ms) | 95% CI 下界 | 95% CI 上界 |');
    lines.push('|---|---:|---:|---:|---:|');
    for (const rt of RUNTIME_GROUPS) {
      const b = replay.bootstrapAtMinusN0Ttft[rt];
      lines.push(
        `| \`${rt}\` | ${b.pairCount} | ${formatMetric(b.meanDelta, 1)} | ${formatMetric(b.ci95Low, 1)} | ${formatMetric(b.ci95High, 1)} |`,
      );
    }
    lines.push('');
  }

  if (gateVerdict) {
    lines.push('## 四、单开关回归门禁裁决（`--compare`）');
    lines.push('');
    lines.push(`- **总体结论**：\`${gateVerdict.passed ? 'PASS' : 'BLOCK'}\`（比对格数：${gateVerdict.comparedCells}）`);
    if (gateVerdict.fixtureGate) {
      lines.push(`- **夹具门禁（\`fixtureGate\` / \`fixture_only\`）**：\`${gateVerdict.fixtureGate.status}\`（比对格数：${gateVerdict.fixtureGate.comparedCells}）`);
    }
    if (gateVerdict.liveGate) {
      lines.push(`- **实测门禁（\`liveGate\` / \`live\`）**：\`${gateVerdict.liveGate.status}\`（比对格数：${gateVerdict.liveGate.comparedCells}）`);
    }
    if (gateVerdict.blockers.length > 0) {
      lines.push('- **阻断项**：');
      for (const b of gateVerdict.blockers) {
        lines.push(`  - ${b}`);
      }
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.outDir, { recursive: true });

  const staticAudit = runStaticAudit(REPO_ROOT);
  let replayResult = null;
  let liveResult = null;
  const allJsonl = [];

  if (opts.mode === 'replay' || opts.mode === 'both') {
    const suite = generateReplaySuite({ pairsPerGroup: opts.pairs });
    const summary = summarizeByRuntimeAndArm(suite.samples);
    const bootstrapAtMinusN0Ttft = {};
    for (const rt of RUNTIME_GROUPS) {
      const pairs = buildPairedDeltas(suite.samples, rt, 'N0', 'AT', (s) => s.ttftMs);
      bootstrapAtMinusN0Ttft[rt] = stratifiedPairedBootstrap(pairs, {
        iterations: opts.bootstrap,
        seed: 20261224,
      });
    }
    replayResult = { ...suite, summary, bootstrapAtMinusN0Ttft };
    for (const s of suite.samples) {
      allJsonl.push(JSON.stringify({ mode: 'replay', dataKind: 'fixture_only', ...s }));
    }
  }

  if (opts.mode === 'live' || opts.mode === 'both') {
    const livePairs = opts.mode === 'live' ? opts.pairs : opts.livePairs;
    const rawLive = await runLiveAbbaSampling({ pairs: livePairs });
    const summary = summarizeByRuntimeAndArm(rawLive.samples);
    liveResult = { ...rawLive, summary };
    for (const s of rawLive.samples) {
      allJsonl.push(JSON.stringify({ mode: 'live', dataKind: 'live', ...s }));
    }
  }

  let gateVerdict = null;
  if (opts.compare) {
    const baselineRaw = JSON.parse(readFileSync(opts.compare, 'utf8'));
    gateVerdict = evaluateCompareVerdict({
      mode: opts.mode,
      compareSource: opts.compareSource,
      baselineRaw,
      replaySummary: replayResult?.summary ?? null,
      liveSummary: liveResult?.summary ?? null,
      liveIsolationCheck: liveResult?.isolationCheck ?? null,
    });
    writeFileSync(
      resolve(opts.outDir, 'gate-verdict.json'),
      `${JSON.stringify(gateVerdict, null, 2)}\n`,
      'utf8',
    );
  }

  const generatedAt = new Date().toISOString();
  const reportMd = renderMarkdownReport({
    generatedAt,
    staticAudit,
    replay: replayResult,
    live: liveResult,
    gateVerdict,
    bootstrapIterations: opts.bootstrap,
  });

  writeFileSync(resolve(opts.outDir, 'samples.jsonl'), `${allJsonl.join('\n')}\n`, 'utf8');
  writeFileSync(
    resolve(opts.outDir, 'summary.json'),
    `${JSON.stringify(
      {
        generatedAt,
        staticAudit,
        replayDataKind: replayResult ? 'fixture_only' : null,
        replay: replayResult?.summary ?? null,
        liveDataKind: liveResult ? 'live' : null,
        liveIsolationCheck: liveResult?.isolationCheck ?? null,
        live: liveResult?.summary ?? null,
        gateVerdict,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(resolve(opts.outDir, 'baseline-report.md'), reportMd, 'utf8');

  console.log(
    JSON.stringify({
      ok: true,
      mode: opts.mode,
      outDir: opts.outDir,
      replaySamples: replayResult?.totalSamples ?? 0,
      liveSamples: liveResult?.samples.length ?? 0,
      gatePassed: gateVerdict ? gateVerdict.passed : null,
    }),
  );

  if (gateVerdict && !gateVerdict.passed) {
    process.exitCode = 2;
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
