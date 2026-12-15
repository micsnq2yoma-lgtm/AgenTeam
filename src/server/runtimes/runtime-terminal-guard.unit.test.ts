import { describe, expect, it } from 'vitest';
import {
  AntigravityModelBlockedError,
  AntigravityResumeCatalogEmptyError,
  detectAdapterExecutorFailure,
} from './runtime-terminal-guard';

describe('runtime-terminal-guard (ISS-021 P0-3)', () => {
  it('intercepts MODEL_PLACEHOLDER_M533 executor construction failure so it is never treated as complete', () => {
    const res = detectAdapterExecutorFailure({
      text: '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M533: model not found',
      toolCount: 0,
    });
    expect(res).not.toBeNull();
    expect(res?.kind).toBe('model_blocked');
    expect(res?.reason).toContain('MODEL_PLACEHOLDER_M533');
  });

  it('never flags legitimate zero-text pure tool turns (Redline 6)', () => {
    expect(detectAdapterExecutorFailure({ text: '', toolCount: 2 })).toBeNull();
    expect(detectAdapterExecutorFailure({ text: '   \n  ', toolCount: 1 })).toBeNull();
    expect(detectAdapterExecutorFailure({ text: '', toolCount: 0 })).toBeNull();
  });

  it('does not flag turns that already executed real business tools or normal prose discussing the error', () => {
    expect(
      detectAdapterExecutorFailure({
        text: '日志中提到了 failed to construct executor 的历史报错，已修复。',
        toolCount: 3,
      }),
    ).toBeNull();
    expect(
      detectAdapterExecutorFailure({
        text: '昨天排查发现旧版本出现过 failed to construct executor，现在已经解决。',
        toolCount: 0,
      }),
    ).toBeNull();
  });

  it('produces structured ModelBlocked and ResumeCatalogEmpty errors', () => {
    const blocked = new AntigravityModelBlockedError('gemini-4-neon', 'ACP -32602');
    expect(blocked.code).toBe('MODEL_BLOCKED');
    expect(blocked.modelId).toBe('gemini-4-neon');
    expect(blocked.message).toContain('模型不可用');

    const empty = new AntigravityResumeCatalogEmptyError('gemini-4-neon');
    expect(empty.code).toBe('RESUME_CATALOG_EMPTY');
    expect(empty.modelId).toBe('gemini-4-neon');
  });

  it('intercepts streamed Antigravity inline media budget executor failure as inline_media_budget', () => {
    const res = detectAdapterExecutorFailure({
      text: 'agent executor error: generating and executing: resolving message[44] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824',
      toolCount: 0,
    });
    expect(res).not.toBeNull();
    expect(res?.kind).toBe('inline_media_budget');
    expect(res?.reason).toContain('request inline media budget exceeded');
  });
});
