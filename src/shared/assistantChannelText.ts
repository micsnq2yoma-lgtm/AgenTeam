// Keep in sync with im/outbound_sanitize.rs and assistantChannelCases.json.
const envelope = /(?:<|&lt;)(system-reminder|agenteam-session-event|CHANNEL_CONTEXT|ADDITIONAL_METADATA)(?=\s|>|&gt;|$)/g;
const internal = /(?:<|&lt;)(?:agenteam-session-event|CHANNEL_CONTEXT|QUOTED_MESSAGE)\b/;

export const SILENT_REPLY_TOKENS = ['NO_REPLY', '<NO_REPLY>'] as const;

function nextFence(fence: string, trimmed: string): string {
  const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[0];
  if (!fence) return marker ?? '';
  return marker?.startsWith(fence) && marker === trimmed ? '' : fence;
}

/** Only the last unfinished line may be a prefix. Preserve all other whitespace. */
export function stripTrailingSilentReply(text: string, streaming = false): string {
  let end = text.trimEnd().length;
  let partial = streaming;
  let changed = false;
  while (end) {
    const start = text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end).trimStart();
    if (!SILENT_REPLY_TOKENS.some(token => partial ? token.startsWith(line) : token === line)) break;
    changed = true;
    partial = false;
    end = text.slice(0, start).trimEnd().length;
  }
  if (!changed) return text;
  const body = text.slice(0, end);
  let fence = '';
  for (const line of body.split('\n')) fence = nextFence(fence, line.trim());
  return fence ? text : body;
}

export function sanitizeAssistantChannelText(text: string): string {
  return stripTrailingSilentReply(stripAssistantProtocolEnvelopes(text));
}

const STREAMING_ENVELOPE_PREFIXES = [
  '<USER_REQUEST>',
  '&lt;USER_REQUEST>',
  '&lt;USER_REQUEST&gt;',
  '<system-reminder>',
  '&lt;system-reminder>',
  '&lt;system-reminder&gt;',
  '<agenteam-session-event',
  '&lt;agenteam-session-event',
  '<CHANNEL_CONTEXT',
  '&lt;CHANNEL_CONTEXT',
  '<ADDITIONAL_METADATA>',
  '&lt;ADDITIONAL_METADATA>',
  '&lt;ADDITIONAL_METADATA&gt;',
] as const;

const USER_REQUEST_PREFIXES = [
  '<USER_REQUEST>',
  '&lt;USER_REQUEST>',
  '&lt;USER_REQUEST&gt;',
] as const;

/**
 * Streaming-safe protocol envelope stripper.
 * Runs complete envelope stripping first, then temporarily hides an unfinished
 * trailing protocol open-tag prefix outside code fences so partial tags like
 * `\nuser\n<USER_RE` or `<CHANNEL_CON` never flash in desktop bubbles.
 */
export function stripAssistantStreamingProtocolEnvelopes(text: string): string {
  const stripped = stripAssistantProtocolEnvelopes(text);
  if (!stripped.includes('<') && !stripped.includes('&lt;')) return stripped;
  const lines = stripped.split('\n');
  let fence = '';
  for (let i = 0; i < lines.length - 1; i += 1) {
    fence = nextFence(fence, lines[i].trim());
  }
  if (fence) return stripped;
  const lastTrimmed = lines[lines.length - 1].trim();
  if (lastTrimmed.length < 2) return stripped;
  if (!STREAMING_ENVELOPE_PREFIXES.some(prefix => prefix.startsWith(lastTrimmed))) {
    return stripped;
  }
  const kept = lines.slice(0, -1);
  if (USER_REQUEST_PREFIXES.some(prefix => prefix.startsWith(lastTrimmed))) {
    while (kept.length && !kept.at(-1)?.trim()) kept.pop();
    if (kept.at(-1)?.trim() === 'user') kept.pop();
  }
  return kept.join('\n').trimEnd();
}

export function sanitizeAssistantStreamingText(text: string): string {
  return stripTrailingSilentReply(stripAssistantStreamingProtocolEnvelopes(text), true);
}

/**
 * Strip leaked protocol envelopes (`\nuser\n<USER_REQUEST>`, `<system-reminder>`,
 * `<agenteam-session-event>`, `<CHANNEL_CONTEXT>`, `<ADDITIONAL_METADATA>`)
 * outside fenced/inline code while preserving standalone `<NO_REPLY>` sentinels.
 */
export function stripAssistantProtocolEnvelopes(text: string): string {
  if (!text.includes('<') && !text.includes('&lt;')) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let fence = '';
  let closing = '';
  let changed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!closing) {
      const previous = fence;
      fence = nextFence(fence, trimmed);
      if (previous || fence) {
        kept.push(line);
        continue;
      }
      if (/^(?:<|&lt;)USER_REQUEST(?:>|&gt;)$/.test(trimmed)) {
        while (kept.length && !kept.at(-1)?.trim()) kept.pop();
        if (kept.at(-1)?.trim() === 'user') kept.pop();
        changed = true;
        break;
      }
    }
    // Mask inline code without changing offsets in the original line.
    const scan = line.replace(/`+[^`]*`+/g, span => ' '.repeat(span.length));
    let rest = line;
    let view = scan;
    let visible = '';
    let removed = !!closing;
    while (view) {
      if (closing) {
        const end = new RegExp(closing).exec(view);
        if (!end) { rest = ''; break; }
        const offset = end.index + end[0].length;
        rest = rest.slice(offset);
        view = view.slice(offset);
        closing = '';
        continue;
      }
      envelope.lastIndex = 0;
      const match = envelope.exec(view);
      if (!match) break;
      const tag = match[1];
      const close = '(?:<|&lt;)/' + tag + '(?:>|&gt;)';
      const tail = view.slice(match.index);
      const standalone = !rest.slice(0, match.index).trim();
      const paired = new RegExp(close).test(tail);
      const plainReminder = tag === 'system-reminder' && !internal.test(tail)
        && !/^(?:<|&lt;)system-reminder(?:>|&gt;)?\s*$/.test(tail);
      if ((!standalone && !paired) || plainReminder) {
        const offset = match.index + match[0].length;
        visible += rest.slice(0, offset);
        rest = rest.slice(offset);
        view = view.slice(offset);
        continue;
      }
      changed = removed = true;
      if (standalone && tag === 'ADDITIONAL_METADATA' && plainTag(tail) === tag) {
        return kept.join('\n').trimEnd();
      }
      visible += rest.slice(0, match.index);
      closing = close;
      rest = rest.slice(match.index);
      view = tail;
    }
    visible += rest;
    if (!removed || visible.trim()) kept.push(visible);
  }
  return changed ? kept.join('\n').trimEnd() : text;
}

function plainTag(s: string): string {
  let trimmed = s.trim();
  if (trimmed.startsWith('&lt;')) trimmed = trimmed.slice(4);
  else if (trimmed.startsWith('<')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('&gt;')) trimmed = trimmed.slice(0, -4);
  else if (trimmed.endsWith('>')) trimmed = trimmed.slice(0, -1);
  return trimmed;
}
