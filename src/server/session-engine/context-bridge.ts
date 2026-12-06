import { dirname, resolve as resolvePath } from 'node:path';
import type {
  ExecutorKind,
  NativeThreadCursor,
  NativeThreadMap,
} from '../../shared/executionTarget';
import type { SessionMessage } from '../../shared/types/session-message';

export const DEFAULT_CONTEXT_PACK_MAX_TOKENS = 28_000;
export const DEFAULT_RECENT_FULL_TURNS = 8;

export interface TranscriptToolSummary {
  toolName: string;
  summary: string;
}

export interface TranscriptAttachmentRef {
  name: string;
  mimeType?: string;
  localPath: string;
}

export interface TranscriptTurnRecord {
  turnSeq: number;
  userText: string;
  assistantText?: string;
  toolSummaries?: TranscriptToolSummary[];
  attachments?: TranscriptAttachmentRef[];
  executor?: ExecutorKind;
  modelId?: string;
  timestamp?: string;
}

export interface ActiveTaskState {
  goalObjective?: string;
  goalStatus?: string;
  planItems?: Array<{ content: string; status: string }>;
}

export interface DeltaHandoffProjectorOptions {
  maxTokens?: number;
  recentFullTurns?: number;
}

export interface ContextProjectionInput {
  targetExecutor: ExecutorKind;
  currentTurnSeq: number;
  nativeSessions: NativeThreadMap;
  turns: readonly TranscriptTurnRecord[];
  activeTaskState?: ActiveTaskState;
}

export interface ContextProjectionResult {
  mode: 'same-engine-native' | 'initial-context-pack' | 'delta-resume';
  resumeNativeSessionId?: string;
  /**
   * Pure server-side prompt prefix prepended before sending to the executor.
   * Must NEVER be persisted as or concatenated into the UI user message bubble.
   */
  injectedPrefix?: string;
  /**
   * Deduplicated parent directories of referenced historical attachments,
   * suitable for `--add-dir` in `OfficialAgyAcpExecutor`.
   */
  attachmentDirectories: string[];
  estimatedTokens: number;
  syncedThroughTurnSeq: number;
}

/**
 * Conservative CJK/Latin hybrid token estimator (~3.5 chars per token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.5);
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 16) return trimmed.slice(0, maxChars);
  return `${trimmed.slice(0, maxChars - 14)}...[truncated]`;
}

function collectAttachmentDirectories(
  turns: readonly TranscriptTurnRecord[],
): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const caseInsensitive = process.platform === 'win32';
  for (const turn of turns) {
    for (const attachment of turn.attachments ?? []) {
      const localPath = attachment.localPath?.trim();
      if (!localPath) continue;
      const parent = resolvePath(dirname(localPath));
      const key = caseInsensitive ? parent.toLowerCase() : parent;
      if (seen.has(key)) continue;
      seen.add(key);
      dirs.push(parent);
    }
  }
  return dirs;
}

function formatAttachments(attachments: readonly TranscriptAttachmentRef[] | undefined): string[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments
    .filter((att) => att.localPath?.trim())
    .map((att) => {
      const name = att.name?.trim() || 'attachment';
      const mime = att.mimeType?.trim() || 'application/octet-stream';
      return `[Attachment: ${name} | mime=${mime} | localPath=${att.localPath.trim()}]`;
    });
}

function formatActiveTaskState(state: ActiveTaskState | undefined): string {
  if (!state) return '';
  const lines: string[] = [];
  if (state.goalObjective?.trim()) {
    const status = state.goalStatus?.trim() ? ` (${state.goalStatus.trim()})` : '';
    lines.push(`Goal${status}: ${state.goalObjective.trim()}`);
  }
  if (state.planItems && state.planItems.length > 0) {
    lines.push('Plan:');
    for (const item of state.planItems) {
      lines.push(`- [${item.status}] ${item.content}`);
    }
  }
  if (lines.length === 0) return '';
  return ['<active-task-state>', ...lines, '</active-task-state>'].join('\n');
}

function formatFullTurn(turn: TranscriptTurnRecord): string {
  const lines: string[] = [`Turn ${turn.turnSeq}:`];
  lines.push(`User: ${turn.userText.trim()}`);
  for (const attLine of formatAttachments(turn.attachments)) {
    lines.push(attLine);
  }
  if (turn.toolSummaries && turn.toolSummaries.length > 0) {
    for (const tool of turn.toolSummaries) {
      lines.push(`[Tool ${tool.toolName}] ${truncateText(tool.summary, 240)}`);
    }
  }
  if (turn.assistantText?.trim()) {
    lines.push(`Assistant: ${turn.assistantText.trim()}`);
  }
  return lines.join('\n');
}

function formatCompactTurn(turn: TranscriptTurnRecord): string {
  const userBrief = truncateText(turn.userText.replace(/\s+/g, ' '), 180);
  const assistantBrief = turn.assistantText?.trim()
    ? truncateText(turn.assistantText.replace(/\s+/g, ' '), 240)
    : '';
  const toolBrief = (turn.toolSummaries ?? [])
    .slice(0, 4)
    .map((tool) => `[Tool ${tool.toolName}] ${truncateText(tool.summary, 80)}`)
    .join('; ');
  const attLines = formatAttachments(turn.attachments);

  const parts = [`Turn ${turn.turnSeq} | User: ${userBrief}`];
  if (toolBrief) parts.push(`Tools: ${toolBrief}`);
  if (assistantBrief) parts.push(`Assistant: ${assistantBrief}`);
  if (attLines.length > 0) parts.push(attLines.join(' '));
  return parts.join(' | ');
}

function trimBlocksToBudget(
  header: string,
  footer: string,
  taskStateBlock: string,
  turnBlocks: string[],
  maxTokens: number,
): string {
  const staticParts = [header, ...(taskStateBlock ? [taskStateBlock] : []), footer];
  let budgetLeft = Math.max(0, maxTokens - estimateTokens(staticParts.join('\n\n')));
  const keptFromEnd: string[] = [];

  // Prefer keeping the most recent turns within the token budget.
  for (let i = turnBlocks.length - 1; i >= 0; i -= 1) {
    const block = turnBlocks[i];
    const cost = estimateTokens(block) + 2;
    if (cost <= budgetLeft) {
      keptFromEnd.push(block);
      budgetLeft -= cost;
    } else if (keptFromEnd.length === 0 && budgetLeft > 64) {
      // Ensure at least the latest turn survives, truncated to fit.
      const maxChars = Math.max(64, Math.floor(budgetLeft * 3));
      keptFromEnd.push(truncateText(block, maxChars));
      budgetLeft = 0;
      break;
    } else {
      break;
    }
  }

  keptFromEnd.reverse();
  const body = [
    header,
    ...(taskStateBlock ? [taskStateBlock] : []),
    ...keptFromEnd,
    footer,
  ].join('\n\n');
  return body;
}

/**
 * Invalidate any heterogeneous native thread cursors whose `lastSyncedTurnSeq`
 * lies strictly after `rewindTurnSeq`, preventing "ghost memory" after rewind/fork.
 */
export function invalidateNativeCursorsAfterRewind(
  nativeSessions: NativeThreadMap | undefined,
  rewindTurnSeq: number,
): NativeThreadMap {
  if (!nativeSessions) return {};
  const next: NativeThreadMap = {};
  for (const [key, cursor] of Object.entries(nativeSessions) as Array<
    [ExecutorKind, NativeThreadCursor | undefined]
  >) {
    if (!cursor) continue;
    if (cursor.lastSyncedTurnSeq <= rewindTurnSeq) {
      next[key] = { ...cursor };
    }
  }
  return next;
}

/**
 * Update a single executor's native cursor inside `NativeThreadMap` immutably.
 */
export function mergeNativeThreadCursor(
  nativeSessions: NativeThreadMap | undefined,
  executor: ExecutorKind,
  nativeSessionId: string,
  lastSyncedTurnSeq: number,
  updatedAt = new Date().toISOString(),
): NativeThreadMap {
  const trimmedId = nativeSessionId.trim();
  if (!trimmedId) return { ...(nativeSessions ?? {}) };
  return {
    ...(nativeSessions ?? {}),
    [executor]: {
      nativeSessionId: trimmedId,
      lastSyncedTurnSeq,
      updatedAt,
    },
  };
}

function summarizeToolBlock(name: string, input: unknown): TranscriptToolSummary {
  const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const path =
    typeof record.file_path === 'string'
      ? record.file_path
      : typeof record.path === 'string'
        ? record.path
        : typeof record.Path === 'string'
          ? record.Path
          : undefined;
  const command =
    typeof record.command === 'string'
      ? record.command
      : typeof record.CommandLine === 'string'
        ? record.CommandLine
        : undefined;

  if (path) return { toolName: name, summary: path };
  if (command) return { toolName: name, summary: truncateText(command, 160) };
  return { toolName: name, summary: 'executed' };
}

export interface TranscriptContentBlock {
  type?: string;
  text?: string;
  tool?: {
    name?: string;
    input?: unknown;
    inputJson?: string;
  };
}

export type ProjectableSessionMessage = Omit<SessionMessage, 'content'> & {
  content: string | readonly TranscriptContentBlock[];
};

/**
 * Project persisted `SessionMessage[]` into structured `TranscriptTurnRecord[]`,
 * stripping bulky `Read` outputs while preserving user intent, final assistant
 * conclusions, concise tool summaries, and attachment references.
 */
export function projectTranscriptFromSessionMessages(
  messages: readonly ProjectableSessionMessage[],
): TranscriptTurnRecord[] {
  const turns: TranscriptTurnRecord[] = [];
  let current: TranscriptTurnRecord | null = null;
  let seq = 0;

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (current) turns.push(current);
      seq += 1;
      const userText = typeof msg.content === 'string'
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter((block): block is TranscriptContentBlock & { text: string } =>
                block.type === 'text' && typeof block.text === 'string',
              )
              .map((block) => block.text)
              .join('\n')
          : '';
      const attachments: TranscriptAttachmentRef[] = (msg.attachments ?? [])
        .filter((att) => typeof att.path === 'string' && att.path.trim().length > 0)
        .map((att) => ({
          name: att.name,
          mimeType: att.mimeType,
          localPath: att.path,
        }));
      current = {
        turnSeq: seq,
        userText,
        ...(attachments.length > 0 ? { attachments } : {}),
        timestamp: msg.timestamp,
      };
      continue;
    }

    if (msg.role === 'assistant' && current) {
      const assistantParts: string[] = [];
      const toolSummaries: TranscriptToolSummary[] = [...(current.toolSummaries ?? [])];

      if (typeof msg.content === 'string') {
        if (msg.content.trim()) assistantParts.push(msg.content.trim());
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            assistantParts.push(block.text.trim());
          } else if (block.type === 'tool_use' && block.tool?.name) {
            // Compress tool invocations to high-signal summaries; omit raw Read bodies.
            let parsedInput = block.tool.input;
            if (parsedInput === undefined && typeof block.tool.inputJson === 'string') {
              try {
                parsedInput = JSON.parse(block.tool.inputJson) as unknown;
              } catch {
                parsedInput = undefined;
              }
            }
            toolSummaries.push(summarizeToolBlock(block.tool.name, parsedInput));
          }
        }
      }

      if (assistantParts.length > 0) {
        current.assistantText = current.assistantText
          ? `${current.assistantText}\n${assistantParts.join('\n')}`
          : assistantParts.join('\n');
      }
      if (toolSummaries.length > 0) {
        current.toolSummaries = toolSummaries;
      }
    }
  }

  if (current) turns.push(current);
  return turns;
}

/**
 * Dual-track incremental context handoff projector for cross-runtime switching:
 * - Same engine up to date → zero injection (native context)
 * - Returning to a previously used engine (`A → B → A`) → native resume + `<cross-runtime-delta>`
 * - First switch to a new engine → structured `<cross-runtime-context-pack>` within token budget
 */
export class DeltaHandoffProjector {
  private readonly maxTokens: number;
  private readonly recentFullTurns: number;

  constructor(options: DeltaHandoffProjectorOptions = {}) {
    this.maxTokens = options.maxTokens ?? DEFAULT_CONTEXT_PACK_MAX_TOKENS;
    this.recentFullTurns = options.recentFullTurns ?? DEFAULT_RECENT_FULL_TURNS;
  }

  project(input: ContextProjectionInput): ContextProjectionResult {
    const { targetExecutor, currentTurnSeq, nativeSessions, turns, activeTaskState } = input;
    const orderedTurns = turns
      .filter((turn) => turn.turnSeq <= currentTurnSeq)
      .sort((a, b) => a.turnSeq - b.turnSeq);

    const cursor = nativeSessions[targetExecutor];
    const hasNativeCursor = Boolean(cursor?.nativeSessionId?.trim());

    // Case 1: Same engine, already synced through currentTurnSeq → zero injection.
    if (hasNativeCursor && cursor!.lastSyncedTurnSeq >= currentTurnSeq) {
      return {
        mode: 'same-engine-native',
        resumeNativeSessionId: cursor!.nativeSessionId,
        attachmentDirectories: [],
        estimatedTokens: 0,
        syncedThroughTurnSeq: currentTurnSeq,
      };
    }

    // No prior completed turns yet → fresh start without synthetic wrapper.
    if (orderedTurns.length === 0 || currentTurnSeq <= 0) {
      return {
        mode: hasNativeCursor ? 'same-engine-native' : 'initial-context-pack',
        ...(hasNativeCursor ? { resumeNativeSessionId: cursor!.nativeSessionId } : {}),
        attachmentDirectories: [],
        estimatedTokens: 0,
        syncedThroughTurnSeq: 0,
      };
    }

    const taskStateBlock = formatActiveTaskState(activeTaskState);

    // Case 2: Returning to an engine with a prior native thread (`A → B → A`) → delta-only handoff.
    if (hasNativeCursor && cursor!.lastSyncedTurnSeq < currentTurnSeq) {
      const missingTurns = orderedTurns.filter((turn) => turn.turnSeq > cursor!.lastSyncedTurnSeq);
      if (missingTurns.length === 0) {
        return {
          mode: 'same-engine-native',
          resumeNativeSessionId: cursor!.nativeSessionId,
          attachmentDirectories: [],
          estimatedTokens: 0,
          syncedThroughTurnSeq: currentTurnSeq,
        };
      }
      const fromSeq = missingTurns[0].turnSeq;
      const toSeq = missingTurns[missingTurns.length - 1].turnSeq;
      const header = `<cross-runtime-delta from-turn="${fromSeq}" to-turn="${toSeq}">`;
      const footer = '</cross-runtime-delta>';
      const turnBlocks = missingTurns.map((turn) => formatFullTurn(turn));
      const injectedPrefix = trimBlocksToBudget(
        header,
        footer,
        taskStateBlock,
        turnBlocks,
        this.maxTokens,
      );
      return {
        mode: 'delta-resume',
        resumeNativeSessionId: cursor!.nativeSessionId,
        injectedPrefix,
        attachmentDirectories: collectAttachmentDirectories(missingTurns),
        estimatedTokens: estimateTokens(injectedPrefix),
        syncedThroughTurnSeq: currentTurnSeq,
      };
    }

    // Case 3: First switch into a new engine → full structured context pack within budget.
    const recentStartIndex = Math.max(0, orderedTurns.length - this.recentFullTurns);
    const turnBlocks = orderedTurns.map((turn, index) =>
      index >= recentStartIndex ? formatFullTurn(turn) : formatCompactTurn(turn),
    );
    const header = `<cross-runtime-context-pack turns="1..${currentTurnSeq}">`;
    const footer = '</cross-runtime-context-pack>';
    const injectedPrefix = trimBlocksToBudget(
      header,
      footer,
      taskStateBlock,
      turnBlocks,
      this.maxTokens,
    );
    return {
      mode: 'initial-context-pack',
      injectedPrefix,
      attachmentDirectories: collectAttachmentDirectories(orderedTurns),
      estimatedTokens: estimateTokens(injectedPrefix),
      syncedThroughTurnSeq: currentTurnSeq,
    };
  }
}
