import { existsSync, readFileSync } from 'node:fs';
import {
  isMailAuthorizedTask,
  type MailAccessPolicyLike,
} from '../session-core/mail-task-guard';

export interface MailTaskGuardActivation {
  active: boolean;
  reason: 'authorized' | 'config_unreadable_fail_closed' | 'not_authorized';
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function tryReadJsonObject(filePath: string): { ok: true; value: Record<string, unknown> } | { ok: false } {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(stripBom(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/**
 * Evaluate whether the unattended mail-task tool guard must be active for a
 * cron Task turn directly from disk. Fails CLOSED (active = true) whenever
 * `config.json` exists but cannot be read or parsed, so a transient corruption
 * or stale `.bak` can never reopen the full tool surface.
 */
export function evaluateMailTaskGuardActivation(
  taskId: string | undefined | null,
  configPath: string,
): MailTaskGuardActivation {
  const id = taskId?.trim();
  if (!id) {
    return { active: false, reason: 'not_authorized' };
  }
  const hasPrimary = existsSync(configPath);
  const bakPath = `${configPath}.bak`;
  const hasBak = existsSync(bakPath);
  if (!hasPrimary && !hasBak) {
    return { active: false, reason: 'not_authorized' };
  }
  if (hasPrimary) {
    const primary = tryReadJsonObject(configPath);
    if (!primary.ok) {
      // P1-1R: if the primary config exists but is corrupt/unreadable, never
      // fall back to a potentially stale `.bak` that might return not_authorized.
      return { active: true, reason: 'config_unreadable_fail_closed' };
    }
    return isMailAuthorizedTask(id, primary.value as { mailAccessPolicy?: MailAccessPolicyLike })
      ? { active: true, reason: 'authorized' }
      : { active: false, reason: 'not_authorized' };
  }
  if (hasBak) {
    const backup = tryReadJsonObject(bakPath);
    if (backup.ok) {
      return isMailAuthorizedTask(id, backup.value as { mailAccessPolicy?: MailAccessPolicyLike })
        ? { active: true, reason: 'authorized' }
        : { active: false, reason: 'not_authorized' };
    }
  }
  return { active: true, reason: 'config_unreadable_fail_closed' };
}
