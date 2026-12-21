import { describe, expect, it } from 'vitest';
import {
  isSilentAssistantReplyPrefix,
  isSilentAssistantReplyText,
} from './silentReply';

it('accepts repeated whitespace-separated tokens and a live suffix only', () => {
  expect(isSilentAssistantReplyText('<NO_REPLY>\n NO_REPLY')).toBe(true);
  expect(isSilentAssistantReplyPrefix('<NO_REPLY>\n<NO_')).toBe(true);
  expect(isSilentAssistantReplyText('<NO_REPLY>\nreport')).toBe(false);
});

describe('shared silentReply sentinel predicates', () => {
  it('matches exact NO_REPLY and <NO_REPLY> ignoring surrounding whitespace', () => {
    expect(isSilentAssistantReplyText('NO_REPLY')).toBe(true);
    expect(isSilentAssistantReplyText('<NO_REPLY>')).toBe(true);
    expect(isSilentAssistantReplyText('  <NO_REPLY>\n ')).toBe(true);
    expect(isSilentAssistantReplyText('\tNO_REPLY\r\n')).toBe(true);
  });

  it('does not match prose discussing or quoting the sentinel', () => {
    expect(isSilentAssistantReplyText('')).toBe(false);
    expect(isSilentAssistantReplyText('   ')).toBe(false);
    expect(isSilentAssistantReplyText('不要显示 <NO_REPLY>')).toBe(false);
    expect(isSilentAssistantReplyText('输出 `<NO_REPLY>` 即可')).toBe(false);
    expect(isSilentAssistantReplyText('<NO_REPLY> extra')).toBe(false);
    expect(isSilentAssistantReplyText('no_reply')).toBe(false);
  });

  it('matches strict streaming prefixes of NO_REPLY and <NO_REPLY>', () => {
    expect(isSilentAssistantReplyPrefix('<')).toBe(true);
    expect(isSilentAssistantReplyPrefix('<NO_')).toBe(true);
    expect(isSilentAssistantReplyPrefix('<NO_REPLY>')).toBe(true);
    expect(isSilentAssistantReplyPrefix('NO_')).toBe(true);
    expect(isSilentAssistantReplyPrefix('NO_REPLY')).toBe(true);
    expect(isSilentAssistantReplyPrefix('')).toBe(false);
    expect(isSilentAssistantReplyPrefix('<NO_REPLY> trailing')).toBe(false);
    expect(isSilentAssistantReplyPrefix('你好')).toBe(false);
  });
});
