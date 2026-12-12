import { randomUUID } from 'crypto';

import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import { AntigravityRuntime } from '../runtimes/antigravity';
import { ClaudeCodeRuntime } from '../runtimes/claude-code';
import { CodexRuntime } from '../runtimes/codex';
import type {
  AgentRuntime,
  ResolvedImagePayload,
  RuntimeProcess,
  SessionStartOptions,
} from '../runtimes/types';

/**
 * One-shot image turn through an installed CLI runtime.
 *
 * The builtin vision helper drives the Claude Agent SDK with a provider env.
 * External runtimes own their own process and credentials, so the same request
 * is expressed as a fresh, tool-free, single-turn session and torn down as soon
 * as the turn settles — the same contract auto-title uses for its utility turn.
 */

/** Every built-in tool name, stripped so an injected tool_use has nothing to run. */
const VISION_DISALLOWED_TOOLS = [
  'Task',
  'Bash',
  'BashOutput',
  'KillShell',
  'Glob',
  'Grep',
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'TodoWrite',
  'SlashCommand',
  'ExitPlanMode',
  'AskUserQuestion',
];

/**
 * Least-privilege mode per runtime for a pure image-description turn:
 * - Claude Code: tools are stripped from context, so the bypass mode is moot.
 * - Codex: `suggest` is its read-only sandbox with untrusted approvals.
 * - Antigravity: `plan` keeps the turn read-only.
 */
function visionPermissionMode(runtimeType: RuntimeType): string {
  switch (runtimeType) {
    case 'claude-code':
      return 'fullAgency';
    case 'codex':
      return 'suggest';
    case 'antigravity':
      return 'plan';
    default:
      return 'plan';
  }
}

function createFreshRuntime(runtimeType: RuntimeType): AgentRuntime {
  switch (runtimeType) {
    case 'claude-code':
      return new ClaudeCodeRuntime();
    case 'codex':
      return new CodexRuntime();
    case 'antigravity':
      return new AntigravityRuntime();
    default:
      throw new Error(`Runtime '${runtimeType}' cannot run image understanding.`);
  }
}

export function buildVisionRuntimeSessionOptions(input: {
  runtimeType: RuntimeType;
  runtimeSource?: RuntimeSource;
  model: string;
  workspacePath: string;
  systemPrompt: string;
  prompt: string;
  images: ResolvedImagePayload[];
  sessionId: string;
  clientUserMessageId: string;
}): SessionStartOptions {
  return {
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    // Codex only acknowledges a turn after its process exists; the runner
    // sends the image turn through sendMessage once startSession resolves.
    ...(input.runtimeType === 'codex'
      ? {}
      : {
          initialTurn: {
            message: input.prompt,
            clientUserMessageId: input.clientUserMessageId,
            images: input.images,
          },
        }),
    systemPromptAppend: input.systemPrompt,
    ...(input.model ? { model: input.model } : {}),
    permissionMode: visionPermissionMode(input.runtimeType),
    // Claude Code honours the stripped tool list; Codex and Antigravity are
    // bounded by the read-only mode above.
    disallowedTools: VISION_DISALLOWED_TOOLS,
    maxTurns: 1,
    // Placeholder: this utility turn supplies its own system prompt and
    // permission mode, so scenario-driven branches never fire.
    scenario: { type: 'desktop' },
    ...(input.runtimeType === 'codex'
      ? {
          runtimeSource: input.runtimeSource,
          // Managed Codex has an isolated CODEX_HOME; an explicit empty set
          // means this utility process receives no workspace MCP injection.
          ...(input.runtimeSource === 'managed-provider'
            ? {
                mcpServers: [],
                reasoningEffort: 'low',
                ephemeral: true,
              }
            : {}),
        }
      : {}),
  };
}

export interface RunVisionThroughRuntimeOptions {
  runtimeType: RuntimeType;
  runtimeSource?: RuntimeSource;
  model: string;
  workspacePath: string;
  systemPrompt: string;
  prompt: string;
  images: ResolvedImagePayload[];
  deadlineMs: number;
  /** Test seam: build the runtime without spawning a CLI. */
  createRuntime?: (runtimeType: RuntimeType) => AgentRuntime;
}

export async function runVisionThroughRuntime(
  options: RunVisionThroughRuntimeOptions,
): Promise<string> {
  const runtime = (options.createRuntime ?? createFreshRuntime)(options.runtimeType);
  const sessionId = randomUUID();
  // Codex requires an explicit caller-owned root-turn identity; the other
  // runtimes ignore it but keeping one shape avoids runtime-specific branches.
  const clientUserMessageId = randomUUID();
  const sessionOptions = buildVisionRuntimeSessionOptions({
    runtimeType: options.runtimeType,
    runtimeSource: options.runtimeSource,
    model: options.model,
    workspacePath: options.workspacePath,
    systemPrompt: options.systemPrompt,
    prompt: options.prompt,
    images: options.images,
    sessionId,
    clientUserMessageId,
  });

  let collected = '';
  let resolved = false;
  let failure: string | undefined;
  let handle: RuntimeProcess | null = null;
  let handleStopped = false;
  let settle!: (text: string | null) => void;
  const resultPromise = new Promise<string | null>((resolve) => {
    settle = (text) => {
      if (resolved) return;
      resolved = true;
      resolve(text);
    };
  });

  const startPromise = runtime.startSession(sessionOptions, (event) => {
    // Events can still stream after the deadline won; they must not re-settle.
    if (resolved) return;
    if (event.kind === 'text_delta') {
      collected += event.text;
    } else if (event.kind === 'turn_complete') {
      const text = collected.trim() ? collected : (event.result ?? '');
      const completed = event.status === undefined || event.status === 'completed';
      if (!completed) failure = event.error ?? `Turn ended with status '${event.status}'.`;
      settle(completed && text.trim() ? text : null);
    } else if (event.kind === 'session_complete') {
      if (event.subtype === 'success') {
        settle(collected.trim() ? collected : event.result);
      } else {
        failure = `Session ended with subtype '${event.subtype}'.`;
        settle(null);
      }
    } else if (event.kind === 'permission_request') {
      // The turn should never need a tool. If it does, settle with whatever
      // streamed and let cleanup kill the process rather than deadlock.
      settle(collected.trim() ? collected : null);
    }
  });

  startPromise.then((process) => {
    handle = process;
    if (resolved) {
      handleStopped = true;
      void runtime.stopSession(process).catch(() => {});
      return;
    }
    if (options.runtimeType === 'codex') {
      // The prompt waits for the process so a slow handshake cannot outlive
      // the deadline with no handle to stop.
      void runtime.sendMessage(process, options.prompt, options.images, {
        clientUserMessageId,
      }).catch((error: unknown) => {
        failure = error instanceof Error ? error.message : String(error);
        settle(null);
      });
    }
  }).catch((error: unknown) => {
    failure = error instanceof Error ? error.message : String(error);
    settle(null);
  });

  const remainingMs = Math.max(0, options.deadlineMs - Date.now());
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    deadline = setTimeout(() => {
      failure = 'timed out';
      settle(null);
      resolve(null);
    }, remainingMs);
  });

  const text = await Promise.race([resultPromise, timeoutPromise]);
  if (deadline) clearTimeout(deadline);
  // Mark the attempt finished so a handle that resolves during the teardown
  // grace window is stopped by the `startPromise.then` guard above.
  resolved = true;

  if (handle) {
    if (!handleStopped) {
      try { await runtime.stopSession(handle); } catch { /* already gone */ }
    }
  } else {
    const lateHandle = await Promise.race([
      startPromise.catch(() => null),
      new Promise<RuntimeProcess | null>((resolve) => setTimeout(() => resolve(null), 5_000)),
    ]);
    // A handle that arrived while we waited was already stopped by the
    // `startPromise.then` guard; only stop one that raced past it.
    if (lateHandle && lateHandle !== handle) {
      try { await runtime.stopSession(lateHandle); } catch { /* already gone */ }
    }
  }

  const trimmed = text?.trim();
  if (!trimmed) {
    throw new Error(
      failure
        ? `${runtimeTypeLabel(options.runtimeType)} could not analyze the image: ${failure}`
        : `${runtimeTypeLabel(options.runtimeType)} returned no text.`,
    );
  }
  return trimmed;
}

export function runtimeTypeLabel(runtimeType: RuntimeType): string {
  switch (runtimeType) {
    case 'antigravity':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    case 'claude-code':
      return 'Claude Code';
    default:
      return runtimeType;
  }
}
