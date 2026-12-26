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
  return !parts.some((dir) => dir.startsWith('.') || /^(?:tmp|temp)$/i.test(dir));
}
