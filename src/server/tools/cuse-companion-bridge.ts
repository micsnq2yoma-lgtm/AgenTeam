/**
 * ISS-038 Wave 1B-2: Automatic bridge from `cuse` desktop-control tool calls
 * (both Builtin Bash/MCP hooks and external runtime tool events) to the Rust
 * Host desktop control companion coordinator (`/api/desktop-control/activity`).
 *
 * Security & privacy invariants:
 * - Never sends raw command text, keystrokes, typed text, window titles, or
 *   screenshot paths — only structured `{ phase, toolName, subcommand }`.
 * - Fails closed when the host reports `emergencyStopped: true` / `allowed: false`
 *   so same-turn follow-up `cuse` invocations stop immediately.
 * - Silently degrades in headless/test environments when no management API port
 *   is configured or reachable (never breaks normal CLI execution).
 */

import { managementRequestHeaders } from '../utils/management-api-client';

export type CuseCompanionPhase =
  | 'observing'
  | 'acting'
  | 'handover'
  | 'capture_start'
  | 'capture_end'
  | 'idle';

export interface DetectedCuseInvocation {
  subcommand: string;
  isCapture: boolean;
  prePhase: CuseCompanionPhase;
}

export interface CuseBridgeDeps {
  managementPort?: string;
  fetchFn?: typeof fetch;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface CusePreToolDecision {
  detected: boolean;
  blocked: boolean;
  reason?: string;
  subcommand?: string;
}

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'shell',
  'run_command',
  'exec_command',
  'terminal',
  'execute_command',
]);

const CAPTURE_SUBCOMMANDS = new Set(['screenshot', 'capture', 'screen']);

const OBSERVE_SUBCOMMANDS = new Set([
  'windows',
  'window',
  'tree',
  'inspect',
  'list',
  'find',
  'get',
  'status',
  'apps',
  'elements',
  'query',
  'info',
  'snapshot',
]);

const ACT_SUBCOMMANDS = new Set([
  'click',
  'double-click',
  'double_click',
  'right-click',
  'right_click',
  'move',
  'drag',
  'type',
  'type-text',
  'type_text',
  'set-value',
  'set_value',
  'press',
  'key',
  'hotkey',
  'scroll',
  'focus',
  'activate',
  'launch',
  'open',
  'close',
  'run',
  'batch',
]);

function extractCommandText(toolInput: unknown): string | null {
  if (typeof toolInput === 'string') return toolInput;
  if (!toolInput || typeof toolInput !== 'object') return null;
  const obj = toolInput as Record<string, unknown>;
  for (const key of ['command', 'cmd', 'CommandLine', 'script']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return null;
}

function classifyCuseSubcommand(rawSub: string | undefined): DetectedCuseInvocation {
  const sub = (rawSub ?? 'unknown').trim().toLowerCase();
  if (CAPTURE_SUBCOMMANDS.has(sub)) {
    return { subcommand: sub, isCapture: true, prePhase: 'capture_start' };
  }
  if (OBSERVE_SUBCOMMANDS.has(sub)) {
    return { subcommand: sub, isCapture: false, prePhase: 'observing' };
  }
  if (ACT_SUBCOMMANDS.has(sub)) {
    return { subcommand: sub, isCapture: false, prePhase: 'acting' };
  }
  return { subcommand: sub || 'unknown', isCapture: false, prePhase: 'acting' };
}

/**
 * Detect whether a tool call invokes the bundled `cuse` binary (or `mcp__cuse__*`).
 * Extracts ONLY the normalized subcommand name (never arguments/text/titles).
 */
export function detectCuseInvocation(
  toolName: string,
  toolInput: unknown,
): DetectedCuseInvocation | null {
  const lowerTool = toolName.trim().toLowerCase();
  if (lowerTool.startsWith('mcp__cuse__') || lowerTool.startsWith('mcp__computer-use__')) {
    const sub = lowerTool.split('__').pop();
    return classifyCuseSubcommand(sub);
  }

  if (!SHELL_TOOL_NAMES.has(lowerTool)) {
    return null;
  }

  const command = extractCommandText(toolInput);
  if (!command) return null;

  // Match bundled `cuse.exe` / `cuse` binary invocations (quoted or unquoted path,
  // or direct `cuse <subcommand>`), ignoring mentions inside unrelated paths.
  const match = command.match(
    /(?:^|[;&|(\s"'])?(?:[^\s"'&|;]*[\\/])?cuse(?:\.exe)?["']?\s+([a-z][a-z0-9_-]*)/i,
  );
  if (!match) return null;

  return classifyCuseSubcommand(match[1]);
}

async function postDesktopControlActivity(
  payload: {
    phase: CuseCompanionPhase;
    toolName: string;
    subcommand: string;
  },
  deps?: CuseBridgeDeps,
): Promise<{ allowed: boolean; emergencyStopped: boolean } | null> {
  const port = deps?.managementPort ?? process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!port) return null;

  const fetchImpl = deps?.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return null;

  const controller = new AbortController();
  const timeoutMs = deps?.timeoutMs ?? 600;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/desktop-control/activity`, {
      method: 'POST',
      headers: {
        ...(deps?.headers ?? managementRequestHeaders()),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      allowed?: boolean;
      emergencyStopped?: boolean;
    } | null;
    if (!data) return null;
    return {
      allowed: data.allowed !== false,
      emergencyStopped: data.emergencyStopped === true,
    };
  } catch {
    // Silent degrade when host management API is unreachable (headless tests/offline).
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Called before executing a tool. If it is a `cuse` invocation, reports
 * `observing` / `acting` / `capture_start` to the Rust host so the V1 companion
 * overlay activates (or hides for screenshot). Returns `blocked: true` when the
 * user has triggered Emergency Stop (fail-closed).
 */
export async function reportCusePreToolUse(
  toolName: string,
  toolInput: unknown,
  deps?: CuseBridgeDeps,
): Promise<CusePreToolDecision> {
  const detected = detectCuseInvocation(toolName, toolInput);
  if (!detected) {
    return { detected: false, blocked: false };
  }

  // For screenshot/capture commands, first ensure companion is active/observing
  // or immediately hide for capture avoidance.
  const hostReply = await postDesktopControlActivity(
    {
      phase: detected.prePhase,
      toolName,
      subcommand: detected.subcommand,
    },
    deps,
  );

  if (hostReply && (hostReply.emergencyStopped || !hostReply.allowed)) {
    return {
      detected: true,
      blocked: true,
      subcommand: detected.subcommand,
      reason:
        '桌面控制已由用户触发急停（EmergencyStopped），已立即中止后续桌面操作。请等待用户确认恢复后再继续。',
    };
  }

  return {
    detected: true,
    blocked: false,
    subcommand: detected.subcommand,
  };
}

/**
 * Called after a `cuse` tool finishes. Restores companion after capture avoidance
 * and reports `idle` (host applies a 3s wind-down delay so consecutive steps stay
 * visible without flickering).
 */
export async function reportCusePostToolUse(
  toolName: string,
  toolInput: unknown,
  deps?: CuseBridgeDeps,
): Promise<void> {
  const detected = detectCuseInvocation(toolName, toolInput);
  if (!detected) return;

  if (detected.isCapture) {
    await postDesktopControlActivity(
      {
        phase: 'capture_end',
        toolName,
        subcommand: detected.subcommand,
      },
      deps,
    );
  }

  await postDesktopControlActivity(
    {
      phase: 'idle',
      toolName,
      subcommand: detected.subcommand,
    },
    deps,
  );
}
