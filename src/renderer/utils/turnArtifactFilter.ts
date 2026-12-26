import type { TurnFileEditItem } from './turnFileEdits';

const HTML_TEMPLATE = /^(?:template|.+\.(?:template|tpl))\.html$/i;
const PREVIEW_HELPER = /^(?:(?:build|check)\.(?:mjs|js)|(?:verify|screenshot)\.mjs)$/i;
const INTERNAL_NAME = /^(?:dispatch|brief|prompt|(?:prompt|resume)-.*)\.txt$/i;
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
  if (!name || name.startsWith('.') || INTERNAL_NAME.test(name) || TEMP_EXTENSION.test(name)) return false;
  if (HTML_TEMPLATE.test(name)) return false;
  return !parts.some((dir) => dir.startsWith('.') || /^(?:tmp|temp)$/i.test(dir));
}

// identityPath includes the target scope and folds Windows workspace paths.
// Templates also identify a build when the generated preview has no Write event.
export function visibleTurnArtifacts(files: readonly TurnFileEditItem[]): TurnFileEditItem[] {
  const previewDirs = new Set<string>();
  const candidates = files.filter((file) => file.status !== 'deleted').map((file) => {
    const path = file.identityPath;
    const dir = path.slice(0, Math.max(path.indexOf(':'), path.lastIndexOf('/')) + 1);
    const name = file.displayPath.split(/[\\/]/).pop() ?? '';
    if (HTML_TEMPLATE.test(name) || /^preview\.html$/i.test(name)) previewDirs.add(dir);
    return { file, dir, name };
  });
  return candidates
    .filter(({ file, dir, name }) => isUserFacingTurnArtifact(file.displayPath)
      && !(previewDirs.has(dir) && PREVIEW_HELPER.test(name)))
    .map(({ file }) => file);
}
