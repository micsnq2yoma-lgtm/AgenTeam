/**
 * Workspace folder for files AgenTeam writes on the user's behalf: tool and
 * model outputs, files dropped into the composer, IM attachments, speech and
 * document conversions, cross-conversation handoff copies.
 *
 * New files always go to `agenteam_files/`. Workspaces created before the
 * rename keep their `myagents_files/` folder untouched: references to it in
 * old conversations stay valid, and every check that recognises the folder by
 * name accepts both. Nothing is moved between the two.
 */
export const WORKSPACE_FILES_DIR = 'agenteam_files';

/** The upstream name; read-only compatibility for existing workspaces. */
export const LEGACY_WORKSPACE_FILES_DIR = 'myagents_files';

/** Both names, current first, for checks that recognise the folder. */
export const WORKSPACE_FILES_DIRS = [WORKSPACE_FILES_DIR, LEGACY_WORKSPACE_FILES_DIR] as const;

/** `.gitignore` pattern added when AgenTeam first writes into the folder. */
export const WORKSPACE_FILES_GITIGNORE_PATTERN = `${WORKSPACE_FILES_DIR}/`;
