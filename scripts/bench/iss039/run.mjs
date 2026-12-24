#!/usr/bin/env node
/**
 * ISS-039 Stage 1 — Reproducible 3-Arm (N0 / N1 / AT) & Offline Replay Benchmark CLI.
 *
 * Usage:
 *   node scripts/bench/iss039/run.mjs --mode replay --pairs 35 --out-dir <dir>
 *   node scripts/bench/iss039/run.mjs --mode live --pairs 5 --out-dir <dir>
 *   node scripts/bench/iss039/run.mjs --mode both --pairs 35 --live-pairs 2 --out-dir <dir>
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === '--pairs' && argv[i + 1]) opts.pairs = Number(argv[++i]);
    else if (arg === '--live-pairs' && argv[i + 1]) opts.livePairs = Number(argv[++i]);
    else if (arg === '--bootstrap' && argv[i + 1]) opts.bootstrap = Number(argv[++i]);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
  }
  return opts;
}

function buildPairedDeltas(samples, runtimeGroup, baseArm, candArm, selector) {
  const byPair = new Map();
  for (const s of samples) {
    if (s.runtimeGroup !== runtimeGroup) continue;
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

function renderMarkdownReport({ generatedAt, staticAudit, replay, live, bootstrapIterations }) {
  const lines = [];
  lines.push('# ISS-039 Stage 1 — 隔离三臂基准评测与冻结基线报告');
  lines.push('');
  lines.push(`- **生成时间**：${generatedAt}`);
  lines.push(`- **基线范围**：Wave 0（PR \`#515\`）已合入主干；零生产核心修改`);
  lines.push('- **计量纪律**：缺测严格标 `NA`，实测零值严格保留 `0`，绝不以静态估算冒充实测；`codex-managed` 与 `codex-system-cli` 严格分组；`aux_title_gen` 独立分账。');
  lines.push('');

  lines.push('## 一、当前 `origin/main` 静态载荷与架构核查');
  lines.push('');
  lines.push('| 核查项 | 当前实测事实 | 对应 Wave 1 靶点 |');
  lines.push('|---|---|---|');
  lines.push(`| \`src/server/system-prompt.ts\` 源码体量 | ${staticAudit.systemPromptSourceBytes} B | 固定桌面追加基线参考 |`);
  lines.push(`| \`claude-code\` 传参现状 | \`pluginDirs\`: ${staticAudit.claudeCode.passesPluginDirs}，\`mcpConfigPath\`: ${staticAudit.claudeCode.passesMcpConfigPath} | 按需 MCP / 传参核对 |`);
  lines.push(`| \`antigravity\` 空目录选模退避序列 | \`[${staticAudit.antigravity.retryDelaysMs.join(', ')}]\` ms（单次上限 **${staticAudit.antigravity.totalBackoffMs} ms**） | 空目录退避与预热优化 |`);
  lines.push(`| 内置 \`bundled-skills/\` Markdown 索引 | ${staticAudit.antigravity.bundledSkillsMdFiles} 个文件，合计 **${staticAudit.antigravity.bundledSkillsMdBytes} B** | 短技能描述瘦身 |`);
  lines.push(`| \`title-generator.ts\` 现状 | 系统提示词 ${staticAudit.titleGenerator.systemPromptBytes ?? 'NA'} B，禁用内置工具 ${staticAudit.titleGenerator.disallowedToolCount} 项，\`aux_title_gen\` 分账: ${staticAudit.titleGenerator.reportsAuxTitleGen}，外部新起进程: ${staticAudit.titleGenerator.spawnsFreshExternalProcess} | 同模型轻量化与分账验证 |`);
  lines.push('');

  if (replay) {
    lines.push(`## 二、离线回放基线（\`mode=replay\`，每组 ${replay.pairsPerGroup} 对，覆盖 S1–S5，${bootstrapIterations.toLocaleString()} 次分层配对重抽）`);
    lines.push('');
    lines.push('> 注：本节为基于 Wave 0 真实埋点契约的确定性离线回放数据，用于验证统计口径与回归门禁，不替代真网实测。');
    lines.push('');
    lines.push('| Runtime 分组 | 臂 | 样本数 | 通过率 | TTFT P50 (ms) | TTFT P95 (ms) | Total P95 (ms) | 单位成功任务费 (USD) | `aux_title_gen` 均费 (USD) | Cache Read Ratio | 隔离干净 |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const rt of RUNTIME_GROUPS) {
      for (const arm of ['N0', 'N1', 'AT']) {
        const s = replay.summary[rt]?.[arm];
        if (!s) continue;
        lines.push(
          `| \`${rt}\` | \`${arm}\` | ${s.sampleCount} | ${s.qualityPassRate === null ? 'NA' : `${(s.qualityPassRate * 100).toFixed(0)}%`} | ${formatMetric(s.ttftP50Ms, 1)} | ${formatMetric(s.ttftP95Ms, 1)} | ${formatMetric(s.totalLatencyP95Ms, 1)} | ${formatMetric(s.costPerSuccessfulTaskUsd, 5)} | ${formatMetric(s.avgAuxTitleGenUsd, 5)} | ${s.cacheReadRatio === null ? 'NA' : `${(s.cacheReadRatio * 100).toFixed(1)}%`} | ${s.isolationClean ? 'YES' : 'NO'} |`,
        );
      }
    }
    lines.push('');
    lines.push('### 回放配对 Bootstrap 95% CI（`AT - N0` TTFT 增量，ms）');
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

  if (live) {
    lines.push(`## 三、本机隔离真网 ABBA 实测（\`mode=live\`，请求 ${live.pairsRequested} 对，硬封顶 ${live.maxLivePairs} 对）`);
    lines.push('');
    lines.push(`- **本机环境探测**：\`claude\`: \`${live.envProbes.claude ?? 'NA'}\` | \`codex\`: \`${live.envProbes.codex ?? 'NA'}\` | \`agy\`: \`${live.envProbes.agy ?? 'NA'}\` | \`AgenTeam.exe\`: \`${live.envProbes.agenteamExe ?? 'NA'}\``);
    lines.push(`- **进程与目录隔离**：\`isolationClean=${live.isolationClean}\`（全部子进程按 PID 清理，未写 \`~/.agenteam\`）`);
    lines.push('');
    lines.push('| Runtime 分组 | 臂 | 样本数 | 成功数 | TTFT P50 (ms) | Total P95 (ms) | 单位成功任务费 (USD) | NA / 不可测原因 |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---|');
    for (const rt of RUNTIME_GROUPS) {
      for (const arm of ['N0', 'N1', 'AT']) {
        const s = live.summary[rt]?.[arm];
        if (!s) continue;
        const reasons = [
          ...new Set(
            live.samples
              .filter((x) => x.runtimeGroup === rt && x.arm === arm && x.naReason)
              .map((x) => x.naReason),
          ),
        ];
        lines.push(
          `| \`${rt}\` | \`${arm}\` | ${s.sampleCount} | ${s.successCount} | ${formatMetric(s.ttftP50Ms, 1)} | ${formatMetric(s.totalLatencyP95Ms, 1)} | ${formatMetric(s.costPerSuccessfulTaskUsd, 5)} | ${reasons.length > 0 ? reasons.join(', ') : '-'} |`,
        );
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
      allJsonl.push(JSON.stringify({ mode: 'replay', ...s }));
    }
  }

  if (opts.mode === 'live' || opts.mode === 'both') {
    const livePairs = opts.mode === 'live' ? opts.pairs : opts.livePairs;
    const rawLive = await runLiveAbbaSampling({ pairs: livePairs });
    const summary = summarizeByRuntimeAndArm(rawLive.samples);
    liveResult = { ...rawLive, summary };
    for (const s of rawLive.samples) {
      allJsonl.push(JSON.stringify({ mode: 'live', ...s }));
    }
  }

  const generatedAt = new Date().toISOString();
  const reportMd = renderMarkdownReport({
    generatedAt,
    staticAudit,
    replay: replayResult,
    live: liveResult,
    bootstrapIterations: opts.bootstrap,
  });

  writeFileSync(resolve(opts.outDir, 'samples.jsonl'), `${allJsonl.join('\n')}\n`, 'utf8');
  writeFileSync(
    resolve(opts.outDir, 'summary.json'),
    `${JSON.stringify({ generatedAt, staticAudit, replay: replayResult?.summary ?? null, live: liveResult?.summary ?? null }, null, 2)}\n`,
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
    }),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
