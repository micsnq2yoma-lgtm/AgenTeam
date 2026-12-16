import { describe, expect, it } from 'vitest';

import type { SessionMessage } from '../../shared/types/session-message';
import { buildMemoryUpdateTranscriptSummary, resolveMemoryUpdateInput } from './memory-update-summary';

function message(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  timestamp: string,
): SessionMessage {
  return { id, role, content, timestamp };
}

const messages: SessionMessage[] = [
  message('u1', 'user', 'old question', '2026-01-01T00:00:00.000Z'),
  message('a1', 'assistant', 'old answer', '2026-01-01T00:01:00.000Z'),
  message(
    'm',
    'user',
    '<system-reminder><MEMORY_UPDATE>maintain</MEMORY_UPDATE></system-reminder>',
    '2026-01-01T01:00:00.000Z',
  ),
  message('ok', 'assistant', 'MEMORY_UPDATE_OK', '2026-01-01T01:01:00.000Z'),
  message('hb', 'user', '<system-reminder><HEARTBEAT>hidden</HEARTBEAT></system-reminder>', '2026-01-01T02:00:00.000Z'),
  message('u2', 'user', 'new question', '2026-01-01T02:10:00.000Z'),
  message('a2', 'assistant', 'new answer', '2026-01-01T02:11:00.000Z'),
  message('cron', 'user', '<system-reminder><CRON_TASK>hidden</CRON_TASK></system-reminder>', '2026-01-01T02:12:00.000Z'),
];

describe('buildMemoryUpdateTranscriptSummary', () => {
  it('keeps only human turns after the last memory update', () => {
    const summary = buildMemoryUpdateTranscriptSummary(messages);
    expect(summary.text).toContain('User: new question');
    expect(summary.text).toContain('Assistant: new answer');
    expect(summary.text).not.toContain('old question');
    expect(summary.text).not.toContain('MEMORY_UPDATE_OK');
    expect(summary.text).not.toContain('HEARTBEAT');
    expect(summary.text).not.toContain('CRON_TASK');
    expect(summary.coveredThrough).toBe('2026-01-01T02:11:00.000Z');
    expect(summary.messageCount).toBe(2);
  });

  it('honors an explicit summary cutoff', () => {
    const summary = buildMemoryUpdateTranscriptSummary(messages, {
      since: '2026-01-01T02:11:00.000Z',
    });
    expect(summary.text).toBe('');
    expect(summary.coveredThrough).toBeUndefined();
  });

  it('keeps the most recent turns inside the character budget', () => {
    const summary = buildMemoryUpdateTranscriptSummary(messages, { maxChars: 30 });
    expect(summary.text).not.toContain('new question');
    expect(summary.text).toContain('new answer');
  });

  it('drops assistant replies to heartbeat/cron prompts and extracts text blocks from structured assistant content', () => {
    const structuredMessages: SessionMessage[] = [
      message('hb', 'user', '<system-reminder><HEARTBEAT>ping</HEARTBEAT></system-reminder>', '2026-01-01T03:00:00.000Z'),
      message('hb-a', 'assistant', 'HEARTBEAT_OK', '2026-01-01T03:00:05.000Z'),
      message('u3', 'user', 'remember we switched deploy region to ap-east-1', '2026-01-01T03:05:00.000Z'),
      message(
        'a3',
        'assistant',
        JSON.stringify([
          { type: 'thinking', thinking: 'internal chain of thought' },
          { type: 'tool_use', name: 'Read', input: { file_path: 'deploy.yaml' } },
          { type: 'text', text: 'Updated deploy region to ap-east-1.' },
        ]),
        '2026-01-01T03:05:30.000Z',
      ),
    ];

    const summary = buildMemoryUpdateTranscriptSummary(structuredMessages);
    expect(summary.text).toContain('User: remember we switched deploy region to ap-east-1');
    expect(summary.text).toContain('Assistant: Updated deploy region to ap-east-1.');
    expect(summary.text).not.toContain('HEARTBEAT_OK');
    expect(summary.text).not.toContain('internal chain of thought');
    expect(summary.text).not.toContain('tool_use');
    expect(summary.messageCount).toBe(2);
    expect(summary.coveredThrough).toBe('2026-01-01T03:05:30.000Z');
  });
});

it('skips the entire group transcript including assistant echoes and legacy rows', () => {
  const user = message('g', 'user', 'private group fact', '2026-12-01T00:00:00Z');
  const reply = message('r', 'assistant', 'echo', '2026-12-01T00:01:00Z');
  expect(buildMemoryUpdateTranscriptSummary([user, reply], { source: 'custom_plugin_group' }).text).toBe('');
  expect(buildMemoryUpdateTranscriptSummary([{ ...user, metadata: { source: 'telegram_group' } }, reply]).text).toBe('');
  expect(buildMemoryUpdateTranscriptSummary([user, reply], { source: 'weixin_private' }).text).toContain('private group fact');
});

it('gates only automatic memory updates on the origin transcript', async () => {
  const read = async () => ({ source: 'telegram_group', messages });
  expect(await resolveMemoryUpdateInput(true, read)).toEqual({ status: 'skipped', reason: 'no_incremental_transcript' });
  expect(await resolveMemoryUpdateInput(false, async () => { throw new Error('manual must not load origin'); }))
    .toEqual({ text: '', messageCount: 0 });
  expect(await resolveMemoryUpdateInput(true, async () => ({ source: 'telegram_private', messages })))
    .toMatchObject({ text: expect.stringContaining('question') });
});
