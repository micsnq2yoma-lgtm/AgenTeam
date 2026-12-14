/**
 * Shared utilities for logging system
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { ensureDirSync } from './utils/fs-utils';
import { resolveAgenteamDataDir } from './utils/data-root';

export function getAgenteamDir(): string {
  return resolveAgenteamDataDir();
}

export function getLogsDir(): string {
  return join(resolveAgenteamDataDir(), 'logs');
}

/**
 * Ensure logs directory exists
 */
export function ensureLogsDir(): void {
  const agenteamDir = getAgenteamDir();
  const logsDir = getLogsDir();
  if (!existsSync(agenteamDir)) {
    ensureDirSync(agenteamDir);
  }
  if (!existsSync(logsDir)) {
    ensureDirSync(logsDir);
  }
}
