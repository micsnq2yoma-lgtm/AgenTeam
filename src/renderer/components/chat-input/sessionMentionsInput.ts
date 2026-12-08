/**
 * Pure helpers for managing human-readable `@AgentName` mentions inside
 * `SimpleChatInput` while transparently serializing back to `@Session-id:<id>`
 * wire tokens before sending or persisting drafts.
 */

import {
  findSessionMentions,
  formatShortSessionId,
  sessionMentionToken,
} from '../../../shared/sessionMentions';
import type { ResolvedSessionMentionMeta } from '@/utils/sessionMentionMeta';
import type { ParsedFileMention } from './fileMentions';

export interface SessionMentionBinding {
  sessionId: string;
  /** Exact visible token inserted into the textarea (e.g. `@项目负责人`). */
  displayToken: string;
  /** Human-readable Agent name without leading `@`. */
  name: string;
  /** Optional owning Team display name for tooltip / disambiguation. */
  teamName?: string;
}

export interface ParsedInputSessionMention {
  /** Exact raw slice currently in the textarea (`@项目负责人` or `@Session-id:<id>`). */
  raw: string;
  sessionId: string;
  /** Display label shown on the chip (resolved Agent name or 8-char fallback ID). */
  name: string;
  teamName?: string;
  /** True when the raw textarea text is still an unhydrated `@Session-id:<id>`. */
  isRawToken: boolean;
  start: number;
  end: number;
}

export type CombinedInputMentionSegment =
  | { type: 'text'; text: string; start: number; end: number }
  | { type: 'file'; mention: ParsedFileMention }
  | { type: 'agent'; mention: ParsedInputSessionMention };

const PRECEDING_BOUNDARY_RE = /^[\s([{"'「『（【《,，。;；:：]$/u;
const FOLLOWING_BOUNDARY_RE = /^[\s)\]}"'」』）】》,，。;；!?！？:：]$/u;

function sanitizeDisplayName(name: string): string {
  return name.replace(/[\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * Pick an unambiguous `@<name>` display token for `sessionId` given the
 * bindings already active in the current composer.
 */
export function buildAgentDisplayToken(
  name: string,
  existingBindings: readonly SessionMentionBinding[],
  sessionId: string,
  teamName?: string,
): string {
  const existingSame = existingBindings.find((b) => b.sessionId === sessionId);
  if (existingSame) return existingSame.displayToken;

  const cleanName = sanitizeDisplayName(name) || formatShortSessionId(sessionId);
  const cleanTeam = teamName ? sanitizeDisplayName(teamName) : '';
  const conflict = (candidate: string) =>
    existingBindings.some(
      (b) => b.displayToken === candidate && b.sessionId !== sessionId,
    );

  const primary = `@${cleanName}`;
  if (!conflict(primary)) return primary;

  if (cleanTeam) {
    const withTeam = `@${cleanName}(${cleanTeam})`;
    if (!conflict(withTeam)) return withTeam;
  }

  const withShortId = `@${cleanName}(${formatShortSessionId(sessionId)})`;
  if (!conflict(withShortId)) return withShortId;

  return sessionMentionToken(sessionId);
}

/** Register or update a binding for `sessionId` without duplicating entries. */
export function upsertSessionMentionBinding(
  existingBindings: readonly SessionMentionBinding[],
  entry: { sessionId: string; name: string; teamName?: string },
): { binding: SessionMentionBinding; bindings: SessionMentionBinding[] } {
  const cleanName = sanitizeDisplayName(entry.name) || formatShortSessionId(entry.sessionId);
  const cleanTeam = entry.teamName ? sanitizeDisplayName(entry.teamName) : undefined;
  const displayToken = buildAgentDisplayToken(
    cleanName,
    existingBindings,
    entry.sessionId,
    cleanTeam,
  );
  const binding: SessionMentionBinding = {
    sessionId: entry.sessionId,
    displayToken,
    name: cleanName,
    teamName: cleanTeam,
  };
  const idx = existingBindings.findIndex((b) => b.sessionId === entry.sessionId);
  if (idx === -1) {
    return { binding, bindings: [...existingBindings, binding] };
  }
  const prev = existingBindings[idx];
  if (
    prev.displayToken === binding.displayToken &&
    prev.name === binding.name &&
    prev.teamName === binding.teamName
  ) {
    return { binding: prev, bindings: existingBindings as SessionMentionBinding[] };
  }
  const next = [...existingBindings];
  next[idx] = binding;
  return { binding, bindings: next };
}

function isTokenBoundaryValid(text: string, start: number, end: number): boolean {
  if (start > 0 && !PRECEDING_BOUNDARY_RE.test(text[start - 1])) {
    return false;
  }
  if (end < text.length && !FOLLOWING_BOUNDARY_RE.test(text[end])) {
    return false;
  }
  return true;
}

/**
 * Scan textarea text for both bound `@AgentName` mentions and any raw
 * `@Session-id:<id>` mentions (e.g. freshly pasted or prefilled before metadata resolves).
 */
export function parseInputSessionMentions(
  text: string,
  bindings: readonly SessionMentionBinding[],
  resolveMeta?: (sessionId: string) => ResolvedSessionMentionMeta | null,
): ParsedInputSessionMention[] {
  if (!text || !text.includes('@')) return [];

  const found: ParsedInputSessionMention[] = [];
  const occupied: Array<{ start: number; end: number }> = [];
  const overlaps = (start: number, end: number) =>
    occupied.some((span) => start < span.end && end > span.start);

  // 1. Raw `@Session-id:<id>` tokens take exact precedence.
  for (const rawSpan of findSessionMentions(text)) {
    const resolved = resolveMeta?.(rawSpan.sessionId);
    const bound = bindings.find((b) => b.sessionId === rawSpan.sessionId);
    const name =
      (resolved && resolved.source !== 'fallback' ? resolved.name : undefined) ??
      bound?.name ??
      formatShortSessionId(rawSpan.sessionId);
    const teamName = resolved?.teamName ?? bound?.teamName;
    found.push({
      raw: rawSpan.raw,
      sessionId: rawSpan.sessionId,
      name,
      teamName,
      isRawToken: true,
      start: rawSpan.start,
      end: rawSpan.end,
    });
    occupied.push({ start: rawSpan.start, end: rawSpan.end });
  }

  // 2. Bound `@AgentName` display tokens (longest token first to avoid prefix shadowing).
  if (bindings.length > 0) {
    const ordered = [...bindings]
      .filter((b) => b.displayToken.startsWith('@') && !b.displayToken.startsWith('@Session-id:'))
      .sort((a, b) => b.displayToken.length - a.displayToken.length);

    for (const binding of ordered) {
      const token = binding.displayToken;
      let searchFrom = 0;
      while (searchFrom < text.length) {
        const idx = text.indexOf(token, searchFrom);
        if (idx === -1) break;
        const end = idx + token.length;
        if (!overlaps(idx, end) && isTokenBoundaryValid(text, idx, end)) {
          const resolved = resolveMeta?.(binding.sessionId);
          found.push({
            raw: token,
            sessionId: binding.sessionId,
            name:
              (resolved && resolved.source !== 'fallback' ? resolved.name : undefined) ??
              binding.name,
            teamName: resolved?.teamName ?? binding.teamName,
            isRawToken: false,
            start: idx,
            end,
          });
          occupied.push({ start: idx, end });
        }
        searchFrom = idx + 1;
      }
    }
  }

  found.sort((a, b) => a.start - b.start);
  return found;
}

/**
 * Convert visible composer text (`@AgentName`) back into the canonical wire
 * format (`@Session-id:<id>`) for backend delivery and draft persistence.
 */
export function serializeInputWithSessionMentions(
  text: string,
  bindings: readonly SessionMentionBinding[],
): string {
  if (!text || bindings.length === 0 || !text.includes('@')) return text;
  const mentions = parseInputSessionMentions(text, bindings);
  const displayMentions = mentions.filter((m) => !m.isRawToken);
  if (displayMentions.length === 0) return text;

  let result = '';
  let cursor = 0;
  for (const mention of displayMentions) {
    result += text.slice(cursor, mention.start);
    result += sessionMentionToken(mention.sessionId);
    cursor = mention.end;
  }
  result += text.slice(cursor);
  return result;
}

/**
 * Replace any raw `@Session-id:<id>` tokens whose metadata is already known
 * with readable `@AgentName` tokens and register their bindings.
 * Unknown/fallback IDs are left intact until metadata arrives (or forever if deleted).
 */
export function hydrateRawSessionMentions(
  text: string,
  existingBindings: readonly SessionMentionBinding[],
  resolveMeta: (sessionId: string) => ResolvedSessionMentionMeta | null,
  caret?: number | null,
): {
  text: string;
  bindings: SessionMentionBinding[];
  changed: boolean;
  nextCaret?: number;
} {
  if (!text || !text.includes('@Session-id:')) {
    return {
      text,
      bindings: existingBindings as SessionMentionBinding[],
      changed: false,
      nextCaret: caret ?? undefined,
    };
  }
  const rawSpans = findSessionMentions(text);
  if (rawSpans.length === 0) {
    return {
      text,
      bindings: existingBindings as SessionMentionBinding[],
      changed: false,
      nextCaret: caret ?? undefined,
    };
  }

  let nextBindings = [...existingBindings];
  let out = '';
  let cursor = 0;
  let changed = false;
  let adjustedCaret = typeof caret === 'number' ? caret : undefined;

  for (const span of rawSpans) {
    const meta = resolveMeta(span.sessionId);
    const knownName = meta && meta.source !== 'fallback' ? meta.name : undefined;
    if (!knownName) continue;

    const { binding, bindings } = upsertSessionMentionBinding(nextBindings, {
      sessionId: span.sessionId,
      name: knownName,
      teamName: meta?.teamName,
    });
    nextBindings = bindings;

    if (binding.displayToken === span.raw) continue;

    out += text.slice(cursor, span.start);
    out += binding.displayToken;
    const delta = binding.displayToken.length - span.raw.length;
    if (typeof adjustedCaret === 'number' && typeof caret === 'number') {
      if (caret >= span.end) {
        adjustedCaret += delta;
      } else if (caret > span.start) {
        adjustedCaret = out.length;
      }
    }
    cursor = span.end;
    changed = true;
  }

  if (!changed) {
    return {
      text,
      bindings: existingBindings as SessionMentionBinding[],
      changed: false,
      nextCaret: caret ?? undefined,
    };
  }

  out += text.slice(cursor);
  return {
    text: out,
    bindings: nextBindings,
    changed: true,
    nextCaret: adjustedCaret,
  };
}

/**
 * When the user presses Backspace with a collapsed caret immediately at the
 * end of an Agent mention token, return that mention so it can be deleted atomically.
 */
export function findAtomicSessionMentionBeforeCaret(
  caret: number,
  mentions: readonly ParsedInputSessionMention[],
): ParsedInputSessionMention | null {
  for (const mention of mentions) {
    if (mention.end === caret) return mention;
  }
  return null;
}

/**
 * Merge file/folder mentions and Agent mentions into a single ordered list of
 * non-overlapping segments for the textarea inline highlight backdrop.
 */
export function mergeInputMentionSegments(
  text: string,
  fileMentions: readonly ParsedFileMention[],
  agentMentions: readonly ParsedInputSessionMention[],
): CombinedInputMentionSegment[] {
  if (fileMentions.length === 0 && agentMentions.length === 0) {
    return text ? [{ type: 'text', text, start: 0, end: text.length }] : [];
  }

  type Tagged =
    | { kind: 'agent'; start: number; end: number; mention: ParsedInputSessionMention }
    | { kind: 'file'; start: number; end: number; mention: ParsedFileMention };

  const all: Tagged[] = [
    ...agentMentions.map((mention) => ({
      kind: 'agent' as const,
      start: mention.start,
      end: mention.end,
      mention,
    })),
    ...fileMentions.map((mention) => ({
      kind: 'file' as const,
      start: mention.start,
      end: mention.end,
      mention,
    })),
  ].sort((a, b) => a.start - b.start || (a.kind === 'agent' ? -1 : 1));

  const segments: CombinedInputMentionSegment[] = [];
  let cursor = 0;

  for (const item of all) {
    if (item.start < cursor) continue;
    if (item.start > cursor) {
      segments.push({
        type: 'text',
        text: text.slice(cursor, item.start),
        start: cursor,
        end: item.start,
      });
    }
    if (item.kind === 'agent') {
      segments.push({ type: 'agent', mention: item.mention });
    } else {
      segments.push({ type: 'file', mention: item.mention });
    }
    cursor = item.end;
  }

  if (cursor < text.length) {
    segments.push({
      type: 'text',
      text: text.slice(cursor),
      start: cursor,
      end: text.length,
    });
  }

  return segments;
}
