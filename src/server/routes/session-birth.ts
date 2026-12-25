import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import type { SessionMetadata } from '../types/session';

export interface PreparedSessionBirthValidationInput {
  origin?: SessionMetadata['origin'];
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerExecutionIdentity?: SessionMetadata['providerExecutionIdentity'];
  providerId?: string;
  model?: string;
}

export type PreparedSessionBirthValidationResult =
  | { ok: true }
  | { ok: false; status: 400; error: string };

/**
 * Validates whether a `POST /sessions` (or `/api/session/birth`) request with
 * `prepareForFirstUserMessage: true` is allowed to create a `prepared` session
 * metadata row before the first user turn is admitted.
 *
 * Allowed desktop prepared births:
 * 1. Runtime-backed managed provider (e.g. Managed Codex) with `providerExecutionIdentity`.
 * 2. External CLI runtimes (`antigravity` / `claude-code` / `codex` system-cli).
 * 3. Builtin runtime with an explicit `providerId` or `model` override.
 */
export function validatePreparedSessionBirth(
  input: PreparedSessionBirthValidationInput,
): PreparedSessionBirthValidationResult {
  if (input.origin?.kind !== 'desktop') {
    return {
      ok: false,
      status: 400,
      error: 'Prepared session birth is only supported for desktop sessions.',
    };
  }
  if (input.providerExecutionIdentity) {
    return { ok: true };
  }
  if (input.runtimeSource === 'managed-provider') {
    return {
      ok: false,
      status: 400,
      error: 'Prepared session birth requires providerExecutionIdentity.',
    };
  }
  if (
    input.runtime === 'antigravity' ||
    input.runtime === 'claude-code' ||
    input.runtime === 'codex'
  ) {
    return { ok: true };
  }
  if (
    input.runtime === 'builtin' &&
    Boolean(input.providerId?.trim() || input.model?.trim())
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 400,
    error:
      'Prepared session birth requires an explicit runtime or provider/model identity.',
  };
}
