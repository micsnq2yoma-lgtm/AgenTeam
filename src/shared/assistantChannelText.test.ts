import { expect, it } from 'vitest';
import cases from './assistantChannelCases.json';
import { isSilentAssistantReplyText, sanitizeAssistantChannelText } from './silentReply';

it.each(cases)('cleans assistant output %s', (input, expected) => {
  const text = sanitizeAssistantChannelText(input);
  expect(isSilentAssistantReplyText(text) ? '' : text).toBe(expected);
});
