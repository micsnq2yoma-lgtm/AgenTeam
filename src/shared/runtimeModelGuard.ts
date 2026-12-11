import type { RuntimeSource, RuntimeType } from './types/runtime';

export interface ChatSendRuntimeGuardInput {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  model?: string | null;
  providerRoute?: unknown;
  providerEnv?: unknown;
}

export interface ChatSendRuntimeGuardResult {
  ok: boolean;
  reason?: string;
}

const NON_ANTIGRAVITY_MODEL_RE =
  /^(?:gpt-|o[134](?:-|$)|codex|deepseek-|qwen|kimi|moonshot|glm-|doubao|minimax|yi-)/i;

const NON_CODEX_MODEL_RE =
  /^(?:claude-|gemini-|antigravity|deepseek-|qwen|kimi|moonshot|glm-|doubao|minimax|yi-)/i;

const NON_CLAUDE_CODE_MODEL_RE =
  /^(?:gpt-|o[134](?:-|$)|codex|gemini-|antigravity|deepseek-|qwen|kimi|moonshot|glm-|doubao|minimax|yi-)/i;

function hasNonEmptyProviderPayload(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/**
 * Defensive server-side guard on `POST /chat/send`:
 * Prevents a model or provider payload belonging to one Runtime from being
 * silently routed to a mismatched active Sidecar Runtime (e.g. sending a
 * Codex `gpt-*` model or builtin `providerEnv` to an `antigravity` Sidecar).
 */
export function validateChatSendRuntimeCompatibility(
  input: ChatSendRuntimeGuardInput,
): ChatSendRuntimeGuardResult {
  const { runtime, runtimeSource, providerRoute, providerEnv } = input;
  const trimmedModel = typeof input.model === 'string' ? input.model.trim() : '';

  const isSystemCliExternal =
    runtime !== 'builtin' && runtimeSource !== 'managed-provider';

  if (isSystemCliExternal && (hasNonEmptyProviderPayload(providerRoute) || hasNonEmptyProviderPayload(providerEnv))) {
    return {
      ok: false,
      reason: `Provider route/environment cannot be sent to external "${runtime}" runtime${trimmedModel ? ` (model "${trimmedModel}")` : ''}. Switch the conversation runtime first.`,
    };
  }

  if (!trimmedModel || trimmedModel.toLowerCase() === 'default') {
    return { ok: true };
  }

  if (runtime === 'antigravity' && NON_ANTIGRAVITY_MODEL_RE.test(trimmedModel)) {
    return {
      ok: false,
      reason: `Model "${trimmedModel}" is incompatible with the active "antigravity" runtime. Switch the conversation runtime before sending.`,
    };
  }

  if (runtime === 'codex' && NON_CODEX_MODEL_RE.test(trimmedModel)) {
    return {
      ok: false,
      reason: `Model "${trimmedModel}" is incompatible with the active "codex" runtime. Switch the conversation runtime before sending.`,
    };
  }

  if (runtime === 'claude-code' && NON_CLAUDE_CODE_MODEL_RE.test(trimmedModel)) {
    return {
      ok: false,
      reason: `Model "${trimmedModel}" is incompatible with the active "claude-code" runtime. Switch the conversation runtime before sending.`,
    };
  }

  return { ok: true };
}
