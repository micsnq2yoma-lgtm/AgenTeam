/**
 * Workspace folder for files AgenTeam writes on the user's behalf: tool and
 * model outputs, files dropped into the composer, IM attachments, speech and
 * document conversions, cross-conversation handoff copies.
 *
 * New files always go to `agenteam_files/`. Workspaces created before the
 * rename had `myagents_files/`; the desktop app moves it to the new name once
 * at startup (Rust `workspace_files::legacy_files_dir`). Old conversations
 * still name the old folder, so read paths fall back to the new one
 * (`movedWorkspaceFilesPath`) and checks that recognise the folder accept both.
 */
export const WORKSPACE_FILES_DIR = 'agenteam_files';

/** The pre-rename name, recognised for references written before the move. */
export const LEGACY_WORKSPACE_FILES_DIR = 'myagents_files';

/**
 * For an absolute or relative path through the old folder, the same path
 * through the new folder (last occurrence, either separator). Callers try it
 * only after the original path is missing.
 */
export function movedWorkspaceFilesPath(path: string): string | undefined {
  const match = /(^|[\\/])myagents_files(?=[\\/]|$)(?!.*[\\/]myagents_files(?:[\\/]|$))/.exec(path);
  if (!match) return undefined;
  const start = match.index + match[1].length;
  return `${path.slice(0, start)}${WORKSPACE_FILES_DIR}${path.slice(start + LEGACY_WORKSPACE_FILES_DIR.length)}`;
}

/** Both names, current first, for checks that recognise the folder. */
export const WORKSPACE_FILES_DIRS = [WORKSPACE_FILES_DIR, LEGACY_WORKSPACE_FILES_DIR] as const;

/** `.gitignore` pattern added when AgenTeam first writes into the folder. */
export const WORKSPACE_FILES_GITIGNORE_PATTERN = `${WORKSPACE_FILES_DIR}/`;
