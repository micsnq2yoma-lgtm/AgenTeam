import { parser as markdownParser } from '@lezer/markdown';
import { sanitizeAssistantChannelText } from './assistantChannelText';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  QUOTE_REPLY_INSTRUCTION,
  leadingSystemReminders,
  escapeSystemReminderText,
  parseLeadingSystemReminder,
} from './systemReminder';

export const QUOTED_MESSAGE_TAG = 'QUOTED_MESSAGE';

/** Maximum characters stored inside the `<QUOTED_MESSAGE>` envelope for model context. */
const MAX_QUOTED_ENVELOPE_CHARS = 800;

/** Maximum characters kept for compact UI preview when normalizing whitespace. */
const MAX_QUOTED_PREVIEW_CHARS = 200;

export interface QuotedMessageReference {
  /** Target message ID in the current session */
  messageId: string;
  /** Role of the quoted message */
  role: 'user' | 'assistant';
  /** Optional display name of the quoted author (e.g. agent name or IM sender) */
  author?: string;
  /** Normalized preview snippet of the quoted message (may be empty if image-only) */
  preview: string;
  /** True when the quoted message contains image attachment(s) */
  hasImage?: boolean;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

/** Keep link labels and image alt text, including when destinations contain parentheses. */
function quotedPlainText(text: string): string {
  if (!/[*!_[`#>]/.test(text)) return text;
  // Older envelopes may already end partway through a destination.
  if (text.endsWith('…')) {
    text = text.replace(/!?\[([^[\]\n]*)\]\((?:file|https?):\/\/[^)\n]*$/i, '$1');
  }
  let result = '';
  let offset = 0;
  markdownParser.parse(text).iterate({
    enter(node) {
      if (node.from < offset) return false;
      let end = node.to;
      if (node.name === 'LinkMark') {
        const link = node.node.parent;
        // A standalone [label] is ordinary text, e.g. an IM attachment marker.
        if (!link || link.getChildren('LinkMark').length < 3) return;
        if (text[node.from] === ']') end = link.to;
      } else if (!['EmphasisMark', 'CodeMark', 'HeaderMark', 'QuoteMark'].includes(node.name)) {
        return;
      }
      result += text.slice(offset, node.from);
      offset = end;
    },
  });
  return result + text.slice(offset);
}

/** Collapse consecutive whitespace/newlines into single spaces and trim to maxLength. */
export function normalizeQuotedPreview(text: string, maxLength = MAX_QUOTED_PREVIEW_CHARS): string {
  const collapsed = quotedPlainText(text).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

/** Trim raw quoted body for model context while preserving readability. */
function trimQuotedBody(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_QUOTED_ENVELOPE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_QUOTED_ENVELOPE_CHARS - 1).trimEnd()}…`;
}

/**
 * Wrap a user's message with a `<system-reminder><QUOTED_MESSAGE ...>` envelope so
 * all 4 runtimes (Builtin / Antigravity / Codex / Claude Code) receive structured
 * reply context while keeping the visible user message text unpolluted.
 */
export function buildQuotedMessageEnvelope(
  quote: QuotedMessageReference,
  visibleUserMessage: string,
): string {
  const attrs: string[] = [
    `message_id="${escapeSystemReminderText(quote.messageId)}"`,
    `role="${quote.role === 'assistant' ? 'assistant' : 'user'}"`,
  ];
  const author = quote.author?.trim();
  if (author) {
    attrs.push(`author="${escapeSystemReminderText(author)}"`);
  }
  if (quote.hasImage) {
    attrs.push('has_image="true"');
  }

  const bodyText = trimQuotedBody(quote.preview);
  const escapedBody = bodyText ? escapeSystemReminderText(bodyText) : '';
  const openTag = `<${QUOTED_MESSAGE_TAG} ${attrs.join(' ')}>`;
  const closeTag = `</${QUOTED_MESSAGE_TAG}>`;

  const lines = [
    SYSTEM_REMINDER_OPEN,
    escapedBody ? `${openTag}\n${escapedBody}\n${closeTag}` : `${openTag}${closeTag}`,
    QUOTE_REPLY_INSTRUCTION,
    SYSTEM_REMINDER_CLOSE,
  ];

  const tail = visibleUserMessage.trim();
  return tail ? `${lines.join('\n')}\n\n${tail}` : lines.join('\n');
}

function parseQuotedTagFromBody(body: string): QuotedMessageReference | null {
  const tagRegex = new RegExp(
    `<${QUOTED_MESSAGE_TAG}\\b([^>]*)>([\\s\\S]*?)<\\/${QUOTED_MESSAGE_TAG}>`,
  );
  const match = body.match(tagRegex);
  if (!match) return null;

  const attrStr = match[1] ?? '';
  const innerRaw = match[2] ?? '';

  const readAttr = (name: string): string | undefined => {
    const attrMatch = attrStr.match(new RegExp(`\\b${name}="([^"]*)"`));
    return attrMatch ? decodeXmlEntities(attrMatch[1]) : undefined;
  };

  const messageId = readAttr('message_id')?.trim();
  if (!messageId) return null;

  const roleRaw = readAttr('role');
  const role: 'user' | 'assistant' = roleRaw === 'assistant' ? 'assistant' : 'user';
  const author = readAttr('author')?.trim() || undefined;
  const hasImage = readAttr('has_image') === 'true';
  const preview = normalizeQuotedPreview(decodeXmlEntities(innerRaw));

  return {
    messageId,
    role,
    ...(author ? { author } : {}),
    preview,
    ...(hasImage ? { hasImage: true } : {}),
  };
}

/**
 * Inspect leading `<system-reminder>` blocks of a raw user message and extract
 * the structured `QuotedMessageReference` if present. Returns null for ordinary
 * messages or legacy history without quote metadata.
 */
export function parseQuotedMessageReminder(
  raw: string | null | undefined,
): QuotedMessageReference | null {
  if (!raw) return null;
  for (const reminder of leadingSystemReminders(raw)) {
    const parsed = parseQuotedTagFromBody(reminder.body);
    if (parsed) return parsed;
  }

  return null;
}

export interface QuotableMessageLike {
  id: string;
  role: 'user' | 'assistant';
  content:
    | string
    | ReadonlyArray<{
        type: string;
        text?: string;
        tool?: {
          attachments?: ReadonlyArray<{
            kind?: string;
            mimeType?: string;
          }>;
        };
      }>;
  attachments?: ReadonlyArray<{
    name?: string;
    mimeType?: string;
    isImage?: boolean;
  }>;
  metadata?: {
    senderName?: string;
  };
}

/**
 * Build a clean `QuotedMessageReference` from any user or assistant message in chat history.
 * Strips leading `<system-reminder>` envelopes from quoted user messages so nested quotes
 * never leak raw XML tags.
 */
export function extractQuotedMessageReference(
  message: QuotableMessageLike,
  options?: { assistantLabel?: string },
): QuotedMessageReference {
  let rawText = '';
  let hasImage = false;

  if (message.role === 'user') {
    const contentText =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text ?? '')
            .join('\n');
    const reminder = parseLeadingSystemReminder(contentText);
    rawText = reminder.hasReminder ? reminder.visibleText : contentText;
    hasImage = Boolean(
      message.attachments?.some(
        (att) => att.isImage || Boolean(att.mimeType?.startsWith('image/')),
      ),
    );
    if (!rawText.trim() && !hasImage && message.attachments?.length) {
      rawText = message.attachments
        .map((att) => att.name?.trim())
        .filter((name): name is string => Boolean(name))
        .join(', ');
    }
  } else {
    if (typeof message.content === 'string') {
      rawText = sanitizeAssistantChannelText(message.content);
    } else {
      rawText = message.content
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => sanitizeAssistantChannelText(block.text ?? ''))
        .filter(Boolean)
        .join('\n\n');
      hasImage = message.content.some(
        (block) =>
          (block.type === 'tool_use' || block.type === 'server_tool_use') &&
          Boolean(
            block.tool?.attachments?.some(
              (att) => att.kind === 'image' || Boolean(att.mimeType?.startsWith('image/')),
            ),
          ),
      );
    }
  }

  const author =
    message.role === 'assistant'
      ? options?.assistantLabel?.trim() || undefined
      : message.metadata?.senderName?.trim() || undefined;

  return {
    messageId: message.id,
    role: message.role,
    ...(author ? { author } : {}),
    preview: normalizeQuotedPreview(rawText),
    ...(hasImage ? { hasImage: true } : {}),
  };
}
