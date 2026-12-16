// Replace the typed @query (or an empty range) without consuming surrounding text.
export function insertMention(text: string, start: number, end: number, token: string) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const leadingSpace = before && !/\s$/u.test(before) ? ' ' : '';
  const trailingSpace = /^\s/u.test(after) ? '' : ' ';
  const prefix = before + leadingSpace + token;
  // Undo removes only newly inserted spaces. The caret also skips a reused separator.
  return { value: prefix + trailingSpace + after, caret: prefix.length + 1, leadingSpace, trailingSpace };
}
