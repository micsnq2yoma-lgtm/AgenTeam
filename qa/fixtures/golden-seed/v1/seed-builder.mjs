#!/usr/bin/env node
/**
 * ISS-022 PR C — Golden Seed v1 Synthetic Fixture Builder.
 *
 * Generates 100% synthetic, sanitized QA sandbox fixtures for AgenTeam.
 * NEVER reads from or copies real `~/.agenteam`.
 *
 * Modes:
 * - `blank`: Clean first-launch sandbox with minimal isolation markers and
 *   safe `config.json` (global shortcut disabled, IM disabled).
 * - `full`: Rich regression seed covering:
 *   1. Standalone `projects.json` array (NOT embedded in `config.json`) with
 *      Team T1 (`id != agentId`, Chinese+space workspace, 4 employees),
 *      Team T2 (1 same-name employee + 1 hidden team + 1 deleted tombstone).
 *   2. `employees.json` (version: 1) covering all 4 runtimes (`builtin`,
 *      `claude-code`, `codex`, `antigravity`) and session override / inherit /
 *      cross-runtime deferred states.
 *   3. `sessions.json` + `sessions-v2/*.jsonl` (SHA-256 checksummed V2 batches):
 *      long conversation, wide Markdown tables/code blocks, 38 identical Bash
 *      tool calls + mixed tool calls, plus 70 unclosed `streaming` sessions +
 *      3 active excluded sessions (regresses R-15 64-item pagination truncation).
 *   4. Special workspace files: `测试报告（浦江）[2026版].docx`, `A B(2).pdf`,
 *      same-name folder, 64 KiB text (regresses #262 / #265).
 *   5. `config.json`: full `globalSummonShortcut` disabled object (R-10),
 *      `shareUserProfile: false`, all IM channels `enabled: false`, and unique
 *      per-run Canary watermark.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const GOLDEN_SEED_SCHEMA_VERSION = 1;
export const UNCLOSED_STREAMING_SESSION_COUNT = 70;
export const ACTIVE_EXCLUDED_SESSION_COUNT = 3;
export const IDENTICAL_BASH_TOOL_CALL_COUNT = 38;
export const LARGE_TEXT_SAMPLE_BYTES = 64 * 1024;

function normalizePathForCompare(inputPath) {
  const normalized = normalize(resolve(inputPath)).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathsOverlap(pathA, pathB) {
  const a = normalizePathForCompare(pathA);
  const b = normalizePathForCompare(pathB);
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

/**
 * Resolve the deepest existing ancestor via realpathSync so symlinks/junctions
 * in parent directories cannot bypass the overlap guard against real `~/.agenteam`.
 */
function resolveWithExistingAncestor(targetPath) {
  const abs = resolve(targetPath);
  let probe = abs;
  const tailSegments = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tailSegments.unshift(probe.slice(parent.length).replace(/^[\\/]+/, ''));
    probe = parent;
  }
  const realBase = existsSync(probe) ? realpathSync(probe) : probe;
  return tailSegments.length > 0 ? join(realBase, ...tailSegments) : realBase;
}

/**
 * Fail-closed guard ensuring Golden Seed NEVER writes into real `~/.agenteam`.
 */
export function assertSafeSeedTargetDir(targetDir, options = {}) {
  const home = options.homeDir ?? homedir();
  if (typeof targetDir !== 'string' || targetDir.trim().length === 0) {
    throw new Error('Seed targetDir must be a non-empty string.');
  }
  const trimmed = targetDir.trim();
  if (/^\\\\|^\/\//.test(trimmed)) {
    throw new Error(`Seed targetDir must not be a UNC path: ${trimmed}`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`Seed targetDir must be an absolute path: ${trimmed}`);
  }
  if (existsSync(trimmed) && lstatSync(trimmed).isSymbolicLink()) {
    throw new Error(`Seed targetDir must not be a symbolic link: ${trimmed}`);
  }

  const resolvedTarget = resolveWithExistingAncestor(trimmed);
  for (const forbidden of [join(home, '.agenteam')]) {
    const resolvedForbidden = resolveWithExistingAncestor(forbidden);
    if (pathsOverlap(resolvedTarget, resolvedForbidden)) {
      throw new Error(
        `Refusing to write Golden Seed into real user state directory (${resolvedForbidden}): ${resolvedTarget}`,
      );
    }
  }
  return resolvedTarget;
}

function encodeTranscriptBatchLine(batch) {
  const body = JSON.stringify(batch);
  const checksum = createHash('sha256').update(body).digest('hex');
  return `{"batch":${body},"checksum":"${checksum}"}\n`;
}

function encodeTranscriptV2(sessionId, batches) {
  const header = {
    kind: 'session-transcript',
    version: 2,
    sessionId,
    generation: 'g1',
    baseRevision: 0,
    baseline: false,
  };
  const lines = [`${JSON.stringify(header)}\n`];
  for (const batch of batches) {
    lines.push(encodeTranscriptBatchLine(batch));
  }
  return lines.join('');
}

function createSafeBaseConfig(canaryWatermark, agents = []) {
  return {
    schemaVersion: 1,
    autoStart: false,
    osNotifications: false,
    notificationSound: false,
    notificationBadge: false,
    shareUserProfile: false,
    // R-10: explicit full object with enabled=false so global hotkey never registers in QA.
    globalSummonShortcut: {
      enabled: false,
      accelerator: 'CmdOrCtrl+Shift+M',
    },
    // Real production IM bot config keys (src/shared/config-types.ts & im/config_store.rs)
    imBotConfigs: [],
    agents,
    qaCanaryWatermark: canaryWatermark,
  };
}

function writeJson(filePath, data) {
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function buildLongConversationBatches(sessionId, baseIso) {
  const operations = [];
  const wideTable = [
    '| 指标维度 | 基线值 (v0.8.13) | 候选值 (v0.8.15) | 阈值红线 | 状态 | 备注说明（超宽列防溢出回归测试） |',
    '| --- | --- | --- | --- | --- | --- |',
    '| 首屏渲染 P95 | 412ms | 288ms | <= 500ms | PASS | 隔离沙箱零外网回放验证 |',
    '| 滚动漂移 500ms | 18px | 0.5px | <= 2px | PASS | 连续采样帧间无跳动 |',
    '| 卡片高度极差 | 24px | 0px | <= 2px | PASS | 3 列矩阵等高基线 |',
  ].join('\n');

  const wideCodeBlock = [
    '```typescript',
    'export function verifyLongLineHorizontalOverflowBoundary(a: number, b: number, c: number, d: number, e: number): string {',
    '  return `deterministic-synthetic-payload-${a}-${b}-${c}-${d}-${e}-0123456789abcdef0123456789abcdef0123456789abcdef`;',
    '}',
    '```',
  ].join('\n');

  for (let i = 1; i <= 12; i += 1) {
    const turnId = `turn-long-${i}`;
    operations.push({
      kind: 'message-create',
      message: {
        id: `msg-long-u-${i}`,
        role: 'user',
        turnId,
        transcriptState: 'complete',
        timestamp: baseIso,
        content: `合成长对话第 ${i} 轮：请核对表格与代码块在窄窗与宽窗下的渲染边界。`,
      },
    });
    const assistantBody =
      i === 6
        ? `第 ${i} 轮宽表格回归样本：\n\n${wideTable}\n\n${wideCodeBlock}`
        : `第 ${i} 轮合成回复：确认布局、字号与滚动锚定处于稳定态（轮次 #${i}）。`;
    operations.push({
      kind: 'message-create',
      message: {
        id: `msg-long-a-${i}`,
        role: 'assistant',
        turnId,
        transcriptState: 'complete',
        timestamp: baseIso,
        content: [{ id: `blk-long-a-${i}`, type: 'text', text: assistantBody, isComplete: true }],
      },
    });
  }

  return [
    {
      id: `${sessionId}-b1`,
      mode: 'delta',
      fromRevision: 1,
      revision: 1,
      operations,
    },
  ];
}

function buildToolHeavyBatches(sessionId, baseIso) {
  const toolBlocks = [];

  for (let i = 1; i <= IDENTICAL_BASH_TOOL_CALL_COUNT; i += 1) {
    toolBlocks.push({
      id: `blk-bash-${i}`,
      type: 'tool_use',
      tool: {
        id: `tool-bash-${i}`,
        name: 'Bash',
        input: { command: `echo "qa-synthetic-check-${i}"` },
        result: `qa-synthetic-check-${i}\n`,
        isLoading: false,
        isError: false,
      },
    });
  }

  const mixedTools = [
    { id: 'tool-mix-read', name: 'Read', input: { path: '测试报告（浦江）[2026版].docx' }, result: '[synthetic preview]' },
    { id: 'tool-mix-grep', name: 'Grep', input: { pattern: 'QA-CANARY' }, result: '1 match' },
    { id: 'tool-mix-edit', name: 'Edit', input: { path: 'notes.md' }, result: 'ok' },
    { id: 'tool-mix-list', name: 'ListDir', input: { path: '.' }, result: '4 entries' },
  ];
  for (const item of mixedTools) {
    toolBlocks.push({
      id: `blk-${item.id}`,
      type: 'tool_use',
      tool: {
        id: item.id,
        name: item.name,
        input: item.input,
        result: item.result,
        isLoading: false,
        isError: false,
      },
    });
  }

  toolBlocks.push({
    id: 'blk-tools-summary',
    type: 'text',
    text: '已完成 38 次连续 Bash 工具调用与 4 次混合工具调用的合成回放。',
    isComplete: true,
  });

  return [
    {
      id: `${sessionId}-b1`,
      mode: 'delta',
      fromRevision: 1,
      revision: 1,
      operations: [
        {
          kind: 'message-create',
          message: {
            id: 'msg-tools-u-1',
            role: 'user',
            turnId: 'turn-tools-1',
            transcriptState: 'complete',
            timestamp: baseIso,
            content: '执行 38 次同类 Bash 检查并混合 Read/Grep/Edit/ListDir。',
          },
        },
        {
          kind: 'message-create',
          message: {
            id: 'msg-tools-a-1',
            role: 'assistant',
            turnId: 'turn-tools-1',
            transcriptState: 'complete',
            timestamp: baseIso,
            content: toolBlocks,
          },
        },
      ],
    },
  ];
}

function buildUnclosedStreamingBatches(sessionId, baseIso, label) {
  return [
    {
      id: `${sessionId}-b1`,
      mode: 'delta',
      fromRevision: 1,
      revision: 1,
      operations: [
        {
          kind: 'message-create',
          message: {
            id: `${sessionId}-u1`,
            role: 'user',
            turnId: `${sessionId}-t1`,
            transcriptState: 'complete',
            timestamp: baseIso,
            content: `合成中断恢复测试：${label}`,
          },
        },
        {
          kind: 'message-create',
          message: {
            id: `${sessionId}-a1`,
            role: 'assistant',
            turnId: `${sessionId}-t1`,
            transcriptState: 'streaming',
            timestamp: baseIso,
            content: [
              {
                id: `${sessionId}-blk-1`,
                type: 'text',
                text: `未闭合流式输出占位（${label}）...`,
                isComplete: false,
              },
            ],
          },
        },
        {
          kind: 'turn-update',
          turn: {
            id: `${sessionId}-t1`,
            rootUserMessageId: `${sessionId}-u1`,
            startedAt: baseIso,
            status: 'running',
          },
        },
      ],
    },
  ];
}

function createWorkspaceSpecialFiles(workspaceDir, canaryWatermark) {
  mkdirSync(workspaceDir, { recursive: true });

  // 1. Chinese + full-width parentheses + brackets docx placeholder
  const docxPath = join(workspaceDir, '测试报告（浦江）[2026版].docx');
  writeFileSync(
    docxPath,
    Buffer.from(`PK\x03\x04SYNTHETIC-DOCX-FIXTURE-${canaryWatermark}`, 'utf8'),
  );

  // 2. Spaces + ASCII parentheses PDF minimal header
  const pdfPath = join(workspaceDir, 'A B(2).pdf');
  writeFileSync(
    pdfPath,
    Buffer.from(
      `%PDF-1.4\n% Synthetic QA Fixture (${canaryWatermark})\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n`,
      'utf8',
    ),
  );

  // 3. Same-name directory colliding with docx basename
  const sameNameDir = join(workspaceDir, '测试报告（浦江）[2026版]');
  mkdirSync(sameNameDir, { recursive: true });
  writeFileSync(
    join(sameNameDir, 'README.txt'),
    `Synthetic same-name folder fixture (${canaryWatermark})\n`,
    'utf8',
  );

  // 4. Exact 64 KiB text file (regresses #262 / #265)
  const largeTextPath = join(workspaceDir, 'large-64kb-sample.txt');
  const line = `QA-SYNTHETIC-64KB-LINE-${canaryWatermark.slice(0, 16)}-0123456789abcdef\n`;
  const repeatCount = Math.ceil(LARGE_TEXT_SAMPLE_BYTES / Buffer.byteLength(line, 'utf8'));
  const exact64k = Buffer.from(line.repeat(repeatCount), 'utf8').subarray(0, LARGE_TEXT_SAMPLE_BYTES);
  writeFileSync(largeTextPath, exact64k);

  return {
    docxPath,
    pdfPath,
    sameNameDir,
    largeTextPath,
  };
}

/**
 * Build Golden Seed v1 into `targetDir`.
 *
 * @param {object} options
 * @param {string} options.targetDir - Isolated sandbox root directory.
 * @param {'blank'|'full'} [options.mode='full']
 * @param {string} [options.canaryId] - Optional deterministic canary ID for tests.
 * @param {string} [options.homeDir] - Optional override for home dir guard testing.
 */
export function buildGoldenSeed(options) {
  const { targetDir, mode = 'full', canaryId, homeDir } = options;
  if (mode !== 'blank' && mode !== 'full') {
    throw new Error(`Unsupported Golden Seed mode "${mode}". Expected "blank" or "full".`);
  }

  const safeRoot = assertSafeSeedTargetDir(targetDir, { homeDir });
  mkdirSync(safeRoot, { recursive: true });

  const canaryWatermark = canaryId ?? `QA-CANARY-${randomBytes(8).toString('hex')}`;
  const createdAt = '2026-12-14T00:00:00.000Z';

  // Always write isolation marker + safe config.json
  const marker = {
    schemaVersion: GOLDEN_SEED_SCHEMA_VERSION,
    synthetic: true,
    mode,
    canaryWatermark,
    createdAt,
  };
  writeJson(join(safeRoot, '.qa-sandbox-marker.json'), marker);

  const config = createSafeBaseConfig(canaryWatermark);
  writeJson(join(safeRoot, 'config.json'), config);

  if (mode === 'blank') {
    return {
      targetDir: safeRoot,
      mode,
      canaryWatermark,
      counts: {
        projects: 0,
        employees: 0,
        sessions: 0,
        unclosedStreamingSessions: 0,
        activeExcludedSessions: 0,
      },
    };
  }

  // Full mode
  const workspacesRoot = join(safeRoot, 'workspaces');
  const t1Workspace = join(workspacesRoot, '研发一组 测试项目');
  const t2Workspace = join(workspacesRoot, '专项二组 协作空间');
  const hiddenWorkspace = join(workspacesRoot, '隐藏归档空间');
  mkdirSync(t2Workspace, { recursive: true });
  mkdirSync(hiddenWorkspace, { recursive: true });

  const specialFiles = createWorkspaceSpecialFiles(t1Workspace, canaryWatermark);

  // Rewrite config.json with real agents[] carrying empty channels: [] (zero active IM bots)
  const fullConfig = createSafeBaseConfig(canaryWatermark, [
    {
      id: 'agent-qa-t1',
      name: '研发一组（合成团队）',
      workspacePath: t1Workspace,
      enabled: false,
      channels: [],
    },
    {
      id: 'agent-qa-t2',
      name: '专项二组（同名对照）',
      workspacePath: t2Workspace,
      enabled: false,
      channels: [],
    },
  ]);
  writeJson(join(safeRoot, 'config.json'), fullConfig);

  // 1. Standalone projects.json (intentionally NOT inside config.json)
  // Aligned with `Project` interface (src/shared/config-types.ts:665-718):
  // required `providerId` + `permissionMode`, hidden team via `hidden` + `hiddenAt`.
  const projects = [
    {
      id: 'proj-qa-t1',
      agentId: 'agent-qa-t1',
      name: '研发一组（合成团队）',
      path: t1Workspace,
      providerId: 'mock-anthropic',
      permissionMode: 'auto',
      model: 'claude-sonnet-4-6',
      isAgent: true,
      createdAt,
      updatedAt: createdAt,
      hidden: false,
    },
    {
      id: 'proj-qa-t2',
      agentId: 'agent-qa-t2',
      name: '专项二组（同名对照）',
      path: t2Workspace,
      providerId: 'mock-openai',
      permissionMode: 'plan',
      model: 'gpt-5.4',
      isAgent: true,
      createdAt,
      updatedAt: createdAt,
      hidden: false,
    },
    {
      id: 'proj-qa-hidden',
      agentId: 'agent-qa-hidden',
      name: '隐藏测试团队',
      path: hiddenWorkspace,
      providerId: null,
      permissionMode: null,
      isAgent: true,
      createdAt,
      updatedAt: createdAt,
      hidden: true,
      hiddenAt: '2026-12-13T12:00:00.000Z',
    },
  ];
  writeJson(join(safeRoot, 'projects.json'), projects);

  // 2. employees.json (version: 1) covering 4 runtimes + override/inherit/cross-runtime deferred
  const employees = [
    {
      id: 'emp-qa-t1-leader',
      teamAgentId: 'agent-qa-t1',
      name: '李明',
      roleTitle: '团队负责人',
      defaultTarget: {
        runtime: 'builtin',
        providerId: 'mock-anthropic',
        model: 'claude-sonnet-4-6',
        reasoningEffort: 'medium',
      },
      permissionMode: 'fullAgency',
      activeSessionId: 'sess-qa-long-conv',
      archivedSessionIds: [],
      createdAt,
      updatedAt: createdAt,
    },
    {
      id: 'emp-qa-t1-cc',
      teamAgentId: 'agent-qa-t1',
      name: '陈晓',
      roleTitle: '前端工程',
      // No defaultTarget -> tests inherit from team default
      permissionMode: 'auto',
      activeSessionId: 'sess-qa-tool-heavy',
      archivedSessionIds: [],
      createdAt,
      updatedAt: createdAt,
    },
    {
      id: 'emp-qa-t1-codex',
      teamAgentId: 'agent-qa-t1',
      name: '王磊',
      roleTitle: '内核工程',
      defaultTarget: {
        runtime: 'codex',
        providerId: 'mock-openai',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
      },
      permissionMode: 'auto',
      activeSessionId: 'sess-qa-codex-main',
      archivedSessionIds: [],
      createdAt,
      updatedAt: createdAt,
    },
    {
      id: 'emp-qa-t1-agy',
      teamAgentId: 'agent-qa-t1',
      name: '赵敏',
      roleTitle: '质量验收',
      defaultTarget: {
        runtime: 'antigravity',
        providerId: 'mock-antigravity',
        model: 'gemini-4-neon',
        reasoningEffort: 'medium',
      },
      permissionMode: 'auto',
      activeSessionId: 'sess-qa-agy-deferred',
      archivedSessionIds: ['sess-qa-agy-origin'],
      createdAt,
      updatedAt: createdAt,
    },
    {
      id: 'emp-qa-t2-same-name',
      teamAgentId: 'agent-qa-t2',
      name: '李明',
      roleTitle: '专项负责',
      defaultTarget: {
        runtime: 'claude-code',
        providerId: 'mock-anthropic',
        model: 'claude-opus-4-6',
        reasoningEffort: 'high',
      },
      permissionMode: 'plan',
      activeSessionId: 'sess-qa-t2-main',
      archivedSessionIds: [],
      createdAt,
      updatedAt: createdAt,
    },
  ];
  writeJson(join(safeRoot, 'employees.json'), {
    version: 1,
    employees,
    // Real deletion tombstones contract (src/server/employees/employee-store.ts:58-59)
    deletedEmployeeIds: ['emp-qa-t2-deleted'],
    deletedSessionIds: ['sess-qa-t2-deleted'],
  });

  // 3. sessions.json + sessions-v2/*.jsonl
  const sessionsV2Dir = join(safeRoot, 'sessions-v2');
  mkdirSync(sessionsV2Dir, { recursive: true });

  const sessions = [
    {
      transcriptFormat: 2,
      id: 'sess-qa-long-conv',
      agentDir: t1Workspace,
      title: '长对话与宽表格回归验证',
      createdAt,
      lastActiveAt: '2026-12-14T08:00:00.000Z',
      unifiedSession: true,
      employeeId: 'emp-qa-t1-leader',
      // Session override: differs from employee.defaultTarget (claude-sonnet-4-6)
      // Aligned with real ExecutionTarget schema (src/shared/executionTarget.ts:34-40)
      runtime: 'builtin',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'high',
      activeTarget: {
        executor: 'claude-sdk',
        providerId: 'mock-deepseek',
        modelId: 'deepseek-v4-pro',
        reasoningEffort: 'high',
      },
    },
    {
      transcriptFormat: 2,
      id: 'sess-qa-tool-heavy',
      agentDir: t1Workspace,
      title: '38 次同类 Bash 与混合工具调用',
      createdAt,
      lastActiveAt: '2026-12-14T07:55:00.000Z',
      unifiedSession: true,
      employeeId: 'emp-qa-t1-cc',
      runtime: 'claude-code',
      model: 'claude-sonnet-4-6',
    },
    {
      transcriptFormat: 2,
      id: 'sess-qa-codex-main',
      agentDir: t1Workspace,
      title: 'Codex 运行时基线会话',
      createdAt,
      lastActiveAt: '2026-12-14T07:50:00.000Z',
      unifiedSession: true,
      employeeId: 'emp-qa-t1-codex',
      runtime: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
    },
    {
      transcriptFormat: 2,
      id: 'sess-qa-agy-deferred',
      agentDir: t1Workspace,
      title: 'Antigravity 跨 Runtime 延迟接续',
      createdAt,
      lastActiveAt: '2026-12-14T07:45:00.000Z',
      unifiedSession: true,
      employeeId: 'emp-qa-t1-agy',
      runtime: 'antigravity',
      model: 'gemini-4-neon',
      reasoningEffort: 'medium',
      continuationOf: {
        sourceSessionId: 'sess-qa-agy-origin',
        sourceRuntime: 'builtin',
        deferred: true,
      },
    },
    {
      transcriptFormat: 2,
      id: 'sess-qa-t2-main',
      agentDir: t2Workspace,
      title: '专项二组同名员工对照会话',
      createdAt,
      lastActiveAt: '2026-12-14T07:40:00.000Z',
      unifiedSession: true,
      employeeId: 'emp-qa-t2-same-name',
      runtime: 'claude-code',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    },
  ];

  writeFileSync(
    join(sessionsV2Dir, 'sess-qa-long-conv.jsonl'),
    encodeTranscriptV2('sess-qa-long-conv', buildLongConversationBatches('sess-qa-long-conv', createdAt)),
    'utf8',
  );
  writeFileSync(
    join(sessionsV2Dir, 'sess-qa-tool-heavy.jsonl'),
    encodeTranscriptV2('sess-qa-tool-heavy', buildToolHeavyBatches('sess-qa-tool-heavy', createdAt)),
    'utf8',
  );
  for (const simpleId of ['sess-qa-codex-main', 'sess-qa-agy-deferred', 'sess-qa-t2-main']) {
    writeFileSync(
      join(sessionsV2Dir, `${simpleId}.jsonl`),
      encodeTranscriptV2(simpleId, [
        {
          id: `${simpleId}-b1`,
          mode: 'delta',
          fromRevision: 1,
          revision: 1,
          operations: [
            {
              kind: 'message-create',
              message: {
                id: `${simpleId}-u1`,
                role: 'user',
                turnId: `${simpleId}-t1`,
                transcriptState: 'complete',
                timestamp: createdAt,
                content: `合成会话 ${simpleId} 初始消息`,
              },
            },
            {
              kind: 'message-create',
              message: {
                id: `${simpleId}-a1`,
                role: 'assistant',
                turnId: `${simpleId}-t1`,
                transcriptState: 'complete',
                timestamp: createdAt,
                content: [{ id: `${simpleId}-blk-1`, type: 'text', text: `合成回复 ${simpleId}`, isComplete: true }],
              },
            },
          ],
        },
      ]),
      'utf8',
    );
  }

  // R-15: 70 unclosed streaming sessions (> 64 pagination page size)
  const unclosedStreamingIds = [];
  for (let i = 1; i <= UNCLOSED_STREAMING_SESSION_COUNT; i += 1) {
    const id = `sess-qa-stale-${String(i).padStart(3, '0')}`;
    unclosedStreamingIds.push(id);
    sessions.push({
      transcriptFormat: 2,
      id,
      agentDir: t1Workspace,
      title: `未闭合流式会话 #${i}`,
      createdAt,
      lastActiveAt: `2026-12-14T06:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      unifiedSession: true,
      runtime: i % 4 === 0 ? 'antigravity' : i % 4 === 1 ? 'builtin' : i % 4 === 2 ? 'claude-code' : 'codex',
      model: 'claude-sonnet-4-6',
    });
    writeFileSync(
      join(sessionsV2Dir, `${id}.jsonl`),
      encodeTranscriptV2(id, buildUnclosedStreamingBatches(id, createdAt, `stale-${i}`)),
      'utf8',
    );
  }

  // R-15: 3 active excluded sessions (must remain untouched by reconcile-stale when passed as excludeIds)
  const activeExcludedIds = [];
  for (let i = 1; i <= ACTIVE_EXCLUDED_SESSION_COUNT; i += 1) {
    const id = `sess-qa-active-excl-${String(i).padStart(2, '0')}`;
    activeExcludedIds.push(id);
    sessions.push({
      transcriptFormat: 2,
      id,
      agentDir: t1Workspace,
      title: `活跃排除会话 #${i}`,
      createdAt,
      lastActiveAt: `2026-12-14T08:05:0${i}.000Z`,
      unifiedSession: true,
      runtime: 'builtin',
      model: 'claude-sonnet-4-6',
    });
    writeFileSync(
      join(sessionsV2Dir, `${id}.jsonl`),
      encodeTranscriptV2(id, buildUnclosedStreamingBatches(id, createdAt, `active-excluded-${i}`)),
      'utf8',
    );
  }

  writeJson(join(safeRoot, 'sessions.json'), sessions);

  // Record manifest of seed metadata for harness consumers
  const seedSummary = {
    schemaVersion: GOLDEN_SEED_SCHEMA_VERSION,
    mode,
    canaryWatermark,
    workspaces: {
      t1Workspace,
      t2Workspace,
    },
    specialFiles,
    unclosedStreamingIds,
    activeExcludedIds,
  };
  writeJson(join(safeRoot, '.qa-seed-manifest.json'), seedSummary);

  return {
    targetDir: safeRoot,
    mode,
    canaryWatermark,
    workspaces: { t1Workspace, t2Workspace },
    specialFiles,
    unclosedStreamingIds,
    activeExcludedIds,
    counts: {
      projects: projects.length,
      employees: employees.length,
      sessions: sessions.length,
      unclosedStreamingSessions: unclosedStreamingIds.length,
      activeExcludedSessions: activeExcludedIds.length,
    },
  };
}

function parseCliArgs(argv) {
  const args = {
    targetDir: null,
    mode: 'full',
    canaryId: undefined,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    switch (token) {
      case '--target':
      case '-t':
        args.targetDir = argv[++i];
        break;
      case '--mode':
      case '-m':
        args.mode = argv[++i];
        break;
      case '--canary-id':
        args.canaryId = argv[++i];
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        console.log(
          'Usage: node qa/fixtures/golden-seed/v1/seed-builder.mjs --target <dir> [--mode blank|full] [--canary-id <id>] [--json]',
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (!cli.targetDir) {
      throw new Error('--target <dir> is required.');
    }
    const result = buildGoldenSeed({
      targetDir: cli.targetDir,
      mode: cli.mode,
      canaryId: cli.canaryId,
    });
    if (cli.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `[golden-seed-v1] built mode=${result.mode} at ${result.targetDir} (sessions=${result.counts.sessions}, canary=${result.canaryWatermark})`,
      );
    }
  } catch (error) {
    console.error(`[golden-seed-v1] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
