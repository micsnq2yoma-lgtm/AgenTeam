/**
 * Adapter-level executor/model failure guard shared across runtimes.
 *
 * Strictly enforces ISS-021 Redline 6:
 * - Intercepts explicit adapter/executor construction or placeholder-model
 *   failures so they are NEVER misclassified as `status=complete` (no fake
 *   "task completed" notification, no healthy linger settlement, no Goal/Task
 *   advancement, no false success send.result).
 * - NEVER flags legitimate zero-text pure tool turns as failures.
 */

import { isInlineMediaBudgetExceededError } from './media-budget-guard';

export class AntigravityModelBlockedError extends Error {
  readonly code = 'MODEL_BLOCKED' as const;
  readonly modelId: string;

  constructor(modelId: string, detail?: string) {
    const suffix = detail ? `（${detail}）` : '';
    super(`模型不可用 · 请重试：${modelId}${suffix}`);
    this.name = 'AntigravityModelBlockedError';
    this.modelId = modelId;
  }
}

export class AntigravityResumeCatalogEmptyError extends Error {
  readonly code = 'RESUME_CATALOG_EMPTY' as const;
  readonly modelId: string;

  constructor(modelId: string) {
    super(`Antigravity 恢复会话模型目录为空（${modelId}，ACP -32602）`);
    this.name = 'AntigravityResumeCatalogEmptyError';
    this.modelId = modelId;
  }
}

export interface AdapterExecutorFailure {
  kind: 'model_blocked' | 'inline_media_budget' | 'interrupted';
  reason: string;
}

const MODEL_BLOCKED_PATTERNS: readonly RegExp[] = [
  /failed to construct executor\s*:\s*unknown model key\s+MODEL_PLACEHOLDER_[A-Z0-9_]+/i,
  /unknown model key\s+MODEL_PLACEHOLDER_[A-Z0-9_]+/i,
  /MODEL_PLACEHOLDER_[A-Z0-9_]+.*model not found/i,
  /^\s*⚠\s*failed to construct executor\b/i,
  /failed to construct executor\s*:\s*unknown model key/i,
  /Antigravity\s*模型目录尚未就绪/i,
  /^模型不可用\s*[·:：]/i,
];

/**
 * Detect whether a runtime's terminal output is actually an adapter-level
 * executor construction or unavailable-model diagnostic disguised as normal
 * assistant text.
 *
 * Returns `null` for legitimate empty-text tool turns (`text.trim() === ''`).
 */
export function detectAdapterExecutorFailure(input: {
  text: string;
  toolCount: number;
}): AdapterExecutorFailure | null {
  const trimmed = input.text.trim();
  // Redline 6: never misclassify legitimate 0-char pure tool turns.
  if (!trimmed) {
    return null;
  }
  // Only inspect short single-diagnostic responses when no real tool work ran,
  // or explicit executor-construction diagnostics.
  if (input.toolCount > 0) {
    return null;
  }
  for (const pattern of MODEL_BLOCKED_PATTERNS) {
    if (pattern.test(trimmed)) {
      return {
        kind: 'model_blocked',
        reason: trimmed.slice(0, 240),
      };
    }
  }
  if (
    trimmed.length <= 2000 &&
    /(?:agent executor error|mediaresolve:|request inline media budget exceeded|request media exceeds limit)/i.test(
      trimmed,
    ) &&
    isInlineMediaBudgetExceededError(trimmed)
  ) {
    return {
      kind: 'inline_media_budget',
      reason: trimmed.slice(0, 240),
    };
  }
  return null;
}
