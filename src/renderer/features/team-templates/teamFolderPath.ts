import { join } from '@tauri-apps/api/path';
import { exists } from '@tauri-apps/plugin-fs';

import { getAgenteamDataDir } from '@/utils/appDataDir';

/** Destination for a new team folder: `<dir>/<name>`, then `<name>-2` … on collision. */
export async function findAvailablePath(dir: string, name: string): Promise<string> {
  const first = await join(dir, name);
  if (!(await exists(first))) return first;
  for (let i = 2; i <= 100; i++) {
    const candidate = await join(dir, `${name}-${i}`);
    if (!(await exists(candidate))) return candidate;
  }
  return join(dir, `${name}-${Date.now()}`);
}

export async function resolveDefaultParentDir(): Promise<string> {
  try {
    return await join(await getAgenteamDataDir(), 'projects');
  } catch {
    return '';
  }
}
