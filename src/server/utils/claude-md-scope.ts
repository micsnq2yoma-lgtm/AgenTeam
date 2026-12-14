import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { isDefaultAssistantWorkspacePath } from '../../shared/config-types';
import { resolveAgenteamDataDir } from './data-root';

/**
 * Managed project workspaces live under `~/.agenteam/projects/<name>`.
 *
 * The Claude Agent SDK discovers CLAUDE.md memory files by walking upward from
 * cwd. For these workspaces that walk reaches `~/.agenteam/CLAUDE.md`, the
 * assistant's own 8 KB operator instructions, and injects them into every
 * ordinary project session (and into the title generator, whose cwd is
 * `~/.agenteam/projects`). Those instructions belong to the assistant
 * workspace, not to the user's project.
 *
 * Returning the absolute path through the SDK `settings.claudeMdExcludes`
 * setting blocks only that ancestor file:
 * - `<cwd>/CLAUDE.md` and `<cwd>/.claude/rules/**` still load normally;
 * - `~/.agenteam/profile/USER.md` is injected by AgenTeam's own prompt layer,
 *   not by SDK memory discovery, so the user profile is unaffected;
 * - `~/.agenteam/projects/atmer` (the assistant's own workspace) is returned
 *   as an empty list, preserving its current behavior.
 *
 * Paths are emitted with forward slashes because the SDK matches exclusions
 * with picomatch, where backslashes are escape characters on Windows.
 */
export function resolveAncestorClaudeMdExcludes(
  cwd: string | null | undefined,
  homeDir?: string,
): string[] {
  const trimmedCwd = cwd?.trim();
  if (!trimmedCwd) return [];

  const resolvedCwd = resolve(trimmedCwd);
  const dataRoot = homeDir !== undefined
    ? resolve(homeDir, '.agenteam')
    : resolveAgenteamDataDir();
  const projectsRoot = resolve(dataRoot, 'projects');
  const relativeToProjects = relative(projectsRoot, resolvedCwd);
  const isManagedProjectPath = relativeToProjects === ''
    || (relativeToProjects !== '..'
      && !relativeToProjects.startsWith(`..${sep}`)
      && !isAbsolute(relativeToProjects));
  if (!isManagedProjectPath) return [];

  // The assistant's own workspace must keep loading its operator CLAUDE.md.
  if (isDefaultAssistantWorkspacePath(resolvedCwd)) return [];

  const assistantClaudeMd = join(dataRoot, 'CLAUDE.md');
  return [assistantClaudeMd.replace(/\\/g, '/')];
}
