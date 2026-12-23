/** Also handles legacy rows read before typed metadata normalization. */
export function isHiddenOrEphemeralSession(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const session = row as Record<string, unknown>;
  const origin = session.origin as Record<string, unknown> | null | undefined;
  return session.hidden === true || session.ephemeral === true
    || session.sessionKind === 'ephemeral' || session.source === 'ephemeral'
    || origin?.kind === 'ephemeral' || origin?.surface === 'ephemeral';
}
