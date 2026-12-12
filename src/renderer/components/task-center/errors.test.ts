import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { extractErrorMessage, parseTaskError } from './errors';

describe('task-center errors', () => {
  afterEach(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('parses structured JSON TaskOpError payloads and Error instances without Error: prefix', () => {
    expect(
      parseTaskError(JSON.stringify({ code: 'invalid_state', message: 'custom failure' })),
    ).toEqual({
      code: 'invalid_state',
      message: 'custom failure',
    });
    expect(extractErrorMessage(new Error('offline'))).toBe('offline');
    expect(extractErrorMessage('credential_invalid')).toBe('credential_invalid');
  });

  it('maps raw CLI invalid-state errors into localized UI messages without leaking CLI commands', async () => {
    const cliError = new Error(
      "task is in state 'stopped'; inspect it before choosing 'agenteam task start 30ad2253-8218-4781-b0cb-4a7a234bf5d8' or 'agenteam task rerun 30ad2253-8218-4781-b0cb-4a7a234bf5d8'",
    );

    await i18n.changeLanguage('zh-CN');
    const zh = extractErrorMessage(cliError);
    expect(zh).toContain('已暂停');
    expect(zh).not.toContain('agenteam task');
    expect(zh).not.toContain('30ad2253-8218-4781-b0cb-4a7a234bf5d8');

    await i18n.changeLanguage('en-US');
    const en = extractErrorMessage(cliError);
    expect(en).toContain('Paused');
    expect(en).not.toContain('agenteam task');
  });

  it('maps rerun invalid-state, busy, and unresolved execution errors cleanly', async () => {
    await i18n.changeLanguage('zh-CN');
    expect(
      extractErrorMessage("rerun only valid from blocked/stopped/done/archived; current = 'running'"),
    ).toContain('进行中');
    expect(
      extractErrorMessage(
        'task 30ad2253 is stopping or changing scheduler state; retry after it settles',
      ),
    ).toContain('切换状态');
    expect(
      extractErrorMessage(
        'task 30ad2253 still has an unresolved stopping execution; retry stop before rerunning',
      ),
    ).toContain('尚未结束');
    expect(
      extractErrorMessage("task is in state 'done' and cannot be started directly"),
    ).toContain('已完成');
  });
});
