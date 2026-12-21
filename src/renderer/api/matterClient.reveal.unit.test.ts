import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { openMatterDeliverable } from './matterClient';
import type { MatterDeliverable } from '../../shared/types/matter';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));

it('only reveals local files through the registered Rust reveal handler', async () => {
  for (const ext of ['txt', 'exe', 'bat', 'cmd', 'ps1', 'vbs', 'msi']) {
    const path = '/tmp/result.' + ext;
    await openMatterDeliverable({ kind: 'local_file', pathOrUrl: path } as MatterDeliverable);
    expect(ipc).toHaveBeenLastCalledWith('cmd_open_path_external', { fullPath: path, workspace: null });
  }
  expect(ipc).toHaveBeenCalledTimes(7);
  expect(readFileSync('src-tauri/src/lib.rs', 'utf8')).toContain('workspace_files::system_open::cmd_open_path_external,');
  expect(readFileSync('src-tauri/src/workspace_files/system_open.rs', 'utf8'))
    .toMatch(/fn cmd_open_path_external[\s\S]*?spawn_reveal/);
});
