import { describe, expect, it } from 'vitest';
import cases from './assistantChannelCases.json';
import {
  isSilentAssistantReplyText,
  sanitizeAssistantChannelText,
  sanitizeAssistantStreamingText,
  stripAssistantProtocolEnvelopes,
} from './silentReply';

const REAL_GEMINI_LEAK_SAMPLE = [
  '已完成 PR #512 的代码审查与回归验证，结论如下：',
  '',
  '1. 核心链路无 P0/P1 缺陷。',
  '2. 代码中提到的 `<USER_REQUEST>` 与 `<CHANNEL_CONTEXT>` 说明保留。',
  'user',
  '<USER_REQUEST>',
  '&lt;system-reminder>',
  '&lt;agenteam-session-event version="1" type="send.request" event_id="evt-1">',
  '&lt;CHANNEL_CONTEXT version="1">{"connection":{"source":"im"}}&lt;/CHANNEL_CONTEXT>',
  '&lt;/agenteam-session-event>',
  '&lt;/system-reminder>',
  '</USER_REQUEST>',
  '<ADDITIONAL_METADATA>',
  'The current local time is: 2026-12-23T15:36:03-08:00.',
  '</ADDITIONAL_METADATA>',
].join('\n');

it.each(cases)('cleans assistant output %s', (input, expected) => {
  const text = sanitizeAssistantChannelText(input);
  expect(isSilentAssistantReplyText(text) ? '' : text).toBe(expected);
});

describe('BUG-1 protocol leak sanitization (complete & streaming)', () => {
  it('strips forged gemini-4-neon user/USER_REQUEST/CHANNEL_CONTEXT tail while keeping inline code mentions', () => {
    const expected = [
      '已完成 PR #512 的代码审查与回归验证，结论如下：',
      '',
      '1. 核心链路无 P0/P1 缺陷。',
      '2. 代码中提到的 `<USER_REQUEST>` 与 `<CHANNEL_CONTEXT>` 说明保留。',
    ].join('\n');

    expect(sanitizeAssistantChannelText(REAL_GEMINI_LEAK_SAMPLE)).toBe(expected);
    expect(stripAssistantProtocolEnvelopes(REAL_GEMINI_LEAK_SAMPLE)).toBe(expected);
  });

  it('preserves fenced code blocks and inline code discussing protocol tags', () => {
    const fenced = [
      '示例协议格式：',
      '```xml',
      'user',
      '<USER_REQUEST>',
      '<system-reminder><CHANNEL_CONTEXT version="1">demo</CHANNEL_CONTEXT></system-reminder>',
      '</USER_REQUEST>',
      '```',
      '请勿在正文直接输出 `<USER_REQUEST>`。',
    ].join('\n');

    expect(sanitizeAssistantChannelText(fenced)).toBe(fenced);
    expect(sanitizeAssistantStreamingText(fenced)).toBe(fenced);
  });

  it('hides partial streaming protocol tag prefixes outside code fences without hiding fenced ones', () => {
    expect(sanitizeAssistantStreamingText('正文完成。\nuser\n<USER_RE')).toBe('正文完成。');
    expect(sanitizeAssistantStreamingText('正文完成。\n<USER_RE')).toBe('正文完成。');
    expect(sanitizeAssistantStreamingText('正文完成。\n<CHANNEL_CON')).toBe('正文完成。');
    expect(sanitizeAssistantStreamingText('正文完成。\n&lt;system-rem')).toBe('正文完成。');
    expect(sanitizeAssistantStreamingText('正文完成。\n<agenteam-sess')).toBe('正文完成。');
    expect(sanitizeAssistantStreamingText('正文完成。\n<ADDITIONAL_META')).toBe('正文完成。');

    const fencedPartial = '```xml\n<USER_RE';
    expect(sanitizeAssistantStreamingText(fencedPartial)).toBe(fencedPartial);
  });

  it('preserves standalone <NO_REPLY> when stripping forged protocol envelopes', () => {
    const sample = '<NO_REPLY>\nuser\n<USER_REQUEST>\n&lt;system-reminder>leak&lt;/system-reminder>\n</USER_REQUEST>';
    const stripped = stripAssistantProtocolEnvelopes(sample);
    expect(stripped).toBe('<NO_REPLY>');
    expect(isSilentAssistantReplyText(stripped)).toBe(true);
  });

  it('truncates trailing text after malformed ADDITIONAL_METADATA without closing angle bracket (Rust parity)', () => {
    const rawSample = 'first\n<ADDITIONAL_METADATA\nleak\n</ADDITIONAL_METADATA>\nafter';
    const spacedSample = 'first\n<ADDITIONAL_METADATA \nleak\n</ADDITIONAL_METADATA>\nafter';
    const escapedSample = 'first\n&lt;ADDITIONAL_METADATA\nleak\n&lt;/ADDITIONAL_METADATA&gt;\nafter';
    expect(sanitizeAssistantChannelText(rawSample)).toBe('first');
    expect(sanitizeAssistantChannelText(spacedSample)).toBe('first');
    expect(sanitizeAssistantChannelText(escapedSample)).toBe('first');
  });
});
