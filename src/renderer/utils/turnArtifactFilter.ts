import type { TurnFileEditItem } from './turnFileEdits';

const HTML_TEMPLATE = /^(?:template|.+\.(?:template|tpl))\.html$/i;
const PROCESS_SCRIPT = /^(?:(?:build|check)\.(?:mjs|js)|(?:verify|screenshot)\.mjs)$/i;
const INTERNAL_DIR = /^(?:tmp|temp|memory|scratch|inbox-refs|__pycache__|node_modules)$/i;
const INTERNAL_NAME = /^(?:(?:claude|agents|01-identity|02-soul|03-user|04-memory|blocked-and-queued|profile-task|profile-report|task)\.md|goal-objective\.txt)$/i;
const INTERNAL_NOTE = /^(?:(?:brief|prompt|dispatch|receipt|handoff)(?:\d+(?:[-_].*)?|[-_].*)?|.*[-_](?:brief|prompt|dispatch|receipt|handoff)|resume[-_].*)\.(?:md|txt)$/i;
const TEMP_EXTENSION = /\.(?:tmp|bak|log|lock)$/i;

// Use displayPath so a workspace hosted under .agenteam still shows its own
// deliverables. Nested dot directories (including .agenteam/inbox-refs) are internal.
export function isUserFacingTurnArtifact(displayPath: string): boolean {
  const parts: string[] = [];
  for (const part of displayPath.split(/[\\/]+/)) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }

  const name = parts.pop();
  if (!name || name.startsWith('.')) return false;
  if (INTERNAL_NAME.test(name) || INTERNAL_NOTE.test(name) || PROCESS_SCRIPT.test(name)) return false;
  if (HTML_TEMPLATE.test(name) || TEMP_EXTENSION.test(name)) return false;
  return !parts.some((dir) => dir.startsWith('.') || INTERNAL_DIR.test(dir));
}

export function visibleTurnArtifacts(files: readonly TurnFileEditItem[]): TurnFileEditItem[] {
  return files.filter((file) => file.status !== 'deleted' && isUserFacingTurnArtifact(file.displayPath));
}
