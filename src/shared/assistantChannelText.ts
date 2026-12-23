// Keep in sync with im/outbound_sanitize.rs and assistantChannelCases.json.
const envelope = /(?:<|&lt;)(system-reminder|agenteam-session-event|CHANNEL_CONTEXT|ADDITIONAL_METADATA)(?=\s|>|&gt;|$)/g;
const internal = /(?:<|&lt;)(?:agenteam-session-event|CHANNEL_CONTEXT|QUOTED_MESSAGE)\b/;

export function sanitizeAssistantChannelText(text: string): string {
  if (!text.includes('<') && !text.includes('&lt;')) return text;
  const lines = text.split('\n');
  const kept: string[] = [];
  let fence = '';
  let closing = '';
  let changed = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!closing) {
      const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[0];
      if (fence || marker) {
        if (!fence) fence = marker ?? '';
        else if (marker?.startsWith(fence) && marker === trimmed) fence = '';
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
      if (standalone && tag === 'ADDITIONAL_METADATA' && /^(?:<|&lt;)ADDITIONAL_METADATA(?:>|&gt;)\s*$/.test(tail)) {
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
