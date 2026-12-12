// Shared error-parsing helper for Task Center surfaces.
//
// Rust's `TaskOpError` is serialized as a JSON-stringified `{code, message}`
// via `Display`; the renderer-facing Tauri commands then surface it as a
// plain string in the JS error channel. Every caller was running its own
// inline `JSON.parse` to pluck `message` — this consolidates the parser
// so any future code-based branching (`NotFound` vs `UpdateRejectedWhile
// Running` etc.) has a single place to grow.

import { i18n } from '@/i18n';

export interface TaskOpErrorShape {
  code?: string;
  message: string;
}

const KNOWN_TASK_STATES = new Set([
  'todo',
  'running',
  'verifying',
  'blocked',
  'stopped',
  'done',
  'archived',
  'deleted',
]);

const TASK_INVALID_STATE_RE = /^task is in state '([^']+)'(?:;|\s+and cannot be started)/i;
const TASK_RERUN_INVALID_STATE_RE = /^rerun only valid from [^;]+;\s*current\s*=\s*'([^']+)'/i;
const TASK_BUSY_RE = /^task\s+\S+\s+is stopping or changing scheduler state/i;
const TASK_UNRESOLVED_RE = /^task\s+\S+\s+(?:still )?has an unresolved\s+\S+\s+execution/i;

function localizeTaskState(state: string): string {
  const normalized = state.trim().toLowerCase();
  if (KNOWN_TASK_STATES.has(normalized)) {
    return i18n.t(`badges.status.${normalized}`, { ns: 'task', defaultValue: state });
  }
  return state;
}

function humanizeTaskErrorMessage(rawMessage: string): string {
  const message = rawMessage.trim().replace(/^Error:\s*/i, '');

  const invalidState = message.match(TASK_INVALID_STATE_RE);
  if (invalidState) {
    return i18n.t('tasks.errors.invalidState', {
      ns: 'task',
      state: localizeTaskState(invalidState[1]),
      defaultValue: `This task is currently ${invalidState[1]} and cannot be started directly. Refresh and try again.`,
    });
  }

  const rerunInvalid = message.match(TASK_RERUN_INVALID_STATE_RE);
  if (rerunInvalid) {
    return i18n.t('tasks.errors.rerunInvalidState', {
      ns: 'task',
      state: localizeTaskState(rerunInvalid[1]),
      defaultValue: `This task is currently ${rerunInvalid[1]} and cannot be rerun. Refresh and try again.`,
    });
  }

  if (TASK_BUSY_RE.test(message)) {
    return i18n.t('tasks.errors.busy', {
      ns: 'task',
      defaultValue: 'This task is changing state. Please try again in a moment.',
    });
  }

  if (TASK_UNRESOLVED_RE.test(message)) {
    return i18n.t('tasks.errors.unresolvedExecution', {
      ns: 'task',
      defaultValue: 'The previous run has not finished stopping yet. Please try again shortly.',
    });
  }

  return message;
}

/**
 * Parse a thrown value from a Tauri `cmd_task_*` command or Admin API call.
 * Returns a structured object when the payload is a TaskOpError JSON string;
 * otherwise wraps the raw message in `{ message }`.
 */
export function parseTaskError(e: unknown): TaskOpErrorShape {
  const raw = e instanceof Error ? e.message : String(e);
  try {
    const parsed = JSON.parse(raw) as { code?: string; message?: string };
    if (parsed && typeof parsed.message === 'string') {
      return { code: parsed.code, message: parsed.message };
    }
  } catch {
    /* not JSON — fall through */
  }
  return { message: raw };
}

/** Convenience: return a user-friendly, localized error message string. */
export function extractErrorMessage(e: unknown): string {
  return humanizeTaskErrorMessage(parseTaskError(e).message);
}
