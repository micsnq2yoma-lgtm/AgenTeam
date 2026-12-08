import type { TabBase } from '@/tab-workspace/contracts';

export interface LauncherNavigationIntent {
  generation: number;
  /** Target launcher mode; `knowledge` focuses the knowledge-base manager. */
  mode: 'chat' | 'knowledge';
}

export interface LauncherTab extends TabBase<'launcher'> {
  /** Runtime-only projection of the selected workspace. */
  launcherWorkspacePath?: string | null;
  /** One-shot navigation intent consumed by Launcher (e.g. switch back from knowledge mode). */
  navigationIntent?: LauncherNavigationIntent;
}
