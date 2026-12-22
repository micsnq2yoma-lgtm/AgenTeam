import { describe, expect, it } from 'vitest';
import {
  buildQuotedMessageEnvelope,
  extractQuotedMessageReference,
  normalizeQuotedPreview,
  parseQuotedMessageReminder,
} from './quotedMessage';
import { channelPrefix } from './__fixtures__/channelQuote';
import { summarizeQueuedMessagePreview, parseLeadingSystemReminder } from './systemReminder';

describe('quotedMessage protocol', () => {
  it('round-trips a quoted assistant message and preserves clean visible user text', () => {
    const raw = buildQuotedMessageEnvelope(
      {
        messageId: 'assistant-42',
        role: 'assistant',
        author: '项目负责人',
        preview: '建议使用 <system-reminder> 封装 & 兼容 "4大Runtime"',
      },
      '这个方案很好，请直接实现。',
    );

    const parsed = parseQuotedMessageReminder(raw);
    expect(parsed).toEqual({
      messageId: 'assistant-42',
      role: 'assistant',
      author: '项目负责人',
      preview: '建议使用 <system-reminder> 封装 & 兼容 "4大Runtime"',
    });

    const reminder = parseLeadingSystemReminder(raw);
    expect(reminder.hasReminder).toBe(true);
    expect(reminder.visibleText).toBe('这个方案很好，请直接实现。');
  });

  it('round-trips image-only quoted messages', () => {
    const raw = buildQuotedMessageEnvelope(
      {
        messageId: 'user-img-1',
        role: 'user',
        preview: '',
        hasImage: true,
      },
      '帮我看下这张图里的报错',
    );

    expect(parseQuotedMessageReminder(raw)).toEqual({
      messageId: 'user-img-1',
      role: 'user',
      preview: '',
      hasImage: true,
    });
    expect(parseLeadingSystemReminder(raw).visibleText).toBe('帮我看下这张图里的报错');
  });

  it('extracts quoted metadata even when wrapped inside another leading system reminder', () => {
    const inner = buildQuotedMessageEnvelope(
      {
        messageId: 'msg-1',
        role: 'user',
        preview: '第一轮提问内容',
      },
      '基于第一轮继续追问',
    );
    const wrapped = `<system-reminder>\n<GOAL_CONTEXT>goal</GOAL_CONTEXT>\n</system-reminder>\n\n${inner}`;

    expect(parseQuotedMessageReminder(wrapped)).toEqual({
      messageId: 'msg-1',
      role: 'user',
      preview: '第一轮提问内容',
    });
    expect(parseLeadingSystemReminder(wrapped).visibleText).toBe('基于第一轮继续追问');
  });

  it('returns null for legacy messages without quote metadata', () => {
    expect(parseQuotedMessageReminder('普通历史消息')).toBeNull();
    expect(parseQuotedMessageReminder('<system-reminder><HEARTBEAT>ok</HEARTBEAT></system-reminder>\n\nhi')).toBeNull();
    expect(parseQuotedMessageReminder('')).toBeNull();
    expect(parseQuotedMessageReminder(undefined)).toBeNull();
  });

  it('strips prior quote envelopes when quoting a user message that itself had a quote', () => {
    const priorQuotedUserMessage = buildQuotedMessageEnvelope(
      {
        messageId: 'msg-old',
        role: 'assistant',
        preview: '更早的回答',
      },
      '这是我想被引用的真实用户提问',
    );

    const extracted = extractQuotedMessageReference({
      id: 'user-2',
      role: 'user',
      content: priorQuotedUserMessage,
    });

    expect(extracted).toEqual({
      messageId: 'user-2',
      role: 'user',
      preview: '这是我想被引用的真实用户提问',
    });
  });

  it('extracts assistant ContentBlock text, image flags, and author labels cleanly', () => {
    const extracted = extractQuotedMessageReference(
      {
        id: 'asst-7',
        role: 'assistant',
        content: [
          { type: 'thinking', text: 'hidden thinking' },
          { type: 'text', text: '第一段回答\n\n第二段回答' },
          {
            type: 'tool_use',
            tool: { attachments: [{ kind: 'image', mimeType: 'image/png' }] },
          },
        ],
      },
      { assistantLabel: '代码专家' },
    );

    expect(extracted).toEqual({
      messageId: 'asst-7',
      role: 'assistant',
      author: '代码专家',
      preview: '第一段回答 第二段回答',
      hasImage: true,
    });
  });

  it.each(['file:///C:/folder/', 'https://example.org/'])('removes Markdown destinations before clipping %s', base => {
    expect(normalizeQuotedPreview('[report.html](' + base + 'old…')).toBe('report.html');
    const destination = base + 'x'.repeat(300) + '(final).html';
    const text = '**See** [report.html](' + destination + ') and ![chart](chart.png) now';
    expect(normalizeQuotedPreview(text)).toBe('See report.html and chart now');
    expect(normalizeQuotedPreview(text + 'z'.repeat(250))).toBe('See report.html and chart now'.padEnd(199, 'z') + '…');
  });

  it('normalizes whitespace and truncates long previews cleanly', () => {
    const longText = 'A'.repeat(250);
    const preview = normalizeQuotedPreview(`  ${longText}\n\t  `, 20);
    expect(preview.length).toBeLessThanOrEqual(20);
    expect(preview.endsWith('…')).toBe(true);
  });
});

describe('channel quote boundary', () => {
  const quote = { messageId: 'm1', role: 'assistant', preview: 'earlier' } as const;
  const reply = buildQuotedMessageEnvelope(quote, 'reply');
  const raw = channelPrefix() + reply;
  const literal = '<system-reminder>literal</system-reminder>';

  it('reads the desktop quote', () => expect(parseQuotedMessageReminder(raw)).toEqual(quote));
  it('separates the reply', () => expect(parseLeadingSystemReminder(raw).visibleText).toBe('reply'));
  it('previews only the reply', () => expect(summarizeQueuedMessagePreview(raw)).toBe('reply'));

  it.each(['{"connection":{"source":"im"}}', '{"connection":{"source":"session_event"}}',
    '{}', '{"connection":{"source":"desktop"}', '{"source":"desktop"}',
  ])('keeps untrusted tails visible for %s', facts => {
    for (const prefix of ['', literal]) {
      const message = prefix + channelPrefix(facts) + reply;
      expect(parseQuotedMessageReminder(message)).toBeNull();
      expect(parseLeadingSystemReminder(message).visibleText).toBe(reply);
      expect(summarizeQueuedMessagePreview(message, { maxLength: 1000 })).toBe(reply);
    }
  });

  it.each([literal, literal + reply, reply.replace('message_id', 'bad_id'),
    reply.replace('The user', 'extra The user'), reply.replace('</system-reminder>', ''),
  ])('preserves noncanonical desktop input %#', tail => {
    expect(parseQuotedMessageReminder(channelPrefix() + tail)).toBeNull();
    expect(parseLeadingSystemReminder(channelPrefix() + tail).visibleText).toBe(tail);
  });

  it('stops after one desktop quote', () => {
    const message = channelPrefix() + buildQuotedMessageEnvelope(quote, literal);
    expect(parseLeadingSystemReminder(message).visibleText).toBe(literal);
  });
});
