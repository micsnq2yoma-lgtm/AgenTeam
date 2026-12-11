import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  INTRODUCTION_FILE_PATH,
  isIntroductionAbsentError,
  isLegacyDefaultIntroduction,
  resolveWelcomeScenario,
  shouldShowIntroductionOverlay,
  useIntroductionContent,
  type IntroductionReader,
} from './useIntroductionContent';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useIntroductionContent', () => {
  let readFile: ReturnType<typeof vi.fn<IntroductionReader>>;

  beforeEach(() => {
    readFile = vi.fn<IntroductionReader>();
  });

  it('reads INTRODUCTION.md through the workspace-relative path', () => {
    expect(INTRODUCTION_FILE_PATH).toBe('INTRODUCTION.md');
  });

  it('does not re-read when only unrelated render state changes', async () => {
    const first = deferred<string | null>();
    readFile.mockReturnValueOnce(first.promise);

    const { result, rerender } = renderHook(
      ({ sessionId }) => {
        void sessionId;
        return useIntroductionContent('/workspace', 0, readFile);
      },
      { initialProps: { sessionId: 'pending-tab' } },
    );

    expect(readFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve('# Welcome');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Welcome'));

    rerender({ sessionId: 'real-session' });

    expect(result.current).toBe('# Welcome');
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('keeps the current content visible while refreshing the same workspace', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    readFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ refreshKey }) => useIntroductionContent('/workspace', refreshKey, readFile),
      { initialProps: { refreshKey: 0 } },
    );

    await act(async () => {
      first.resolve('# Old');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Old'));

    rerender({ refreshKey: 1 });

    expect(readFile).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('# Old');

    await act(async () => {
      second.resolve('# New');
      await second.promise;
    });
    await waitFor(() => expect(result.current).toBe('# New'));
  });

  it('keeps the current content visible when a same-workspace refresh fails transiently', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    readFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ refreshKey }) => useIntroductionContent('/workspace', refreshKey, readFile),
      { initialProps: { refreshKey: 0 } },
    );

    await act(async () => {
      first.resolve('# Old');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Old'));

    rerender({ refreshKey: 1 });

    await act(async () => {
      second.reject(new Error('temporary IPC failure'));
      await second.promise.catch(() => undefined);
    });

    expect(result.current).toBe('# Old');
  });

  it('clears the current content when the workspace reader resolves to missing', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    readFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ refreshKey }) => useIntroductionContent('/workspace', refreshKey, readFile),
      { initialProps: { refreshKey: 0 } },
    );

    await act(async () => {
      first.resolve('# Old');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Old'));

    rerender({ refreshKey: 1 });

    await act(async () => {
      second.resolve(null);
      await second.promise;
    });
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('clears stale content only when switching workspaces', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    readFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ agentDir }) => useIntroductionContent(agentDir, 0, readFile),
      { initialProps: { agentDir: '/workspace-a' } },
    );

    await act(async () => {
      first.resolve('# Workspace A');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Workspace A'));

    rerender({ agentDir: '/workspace-b' });

    await waitFor(() => expect(result.current).toBeNull());
    expect(readFile).toHaveBeenLastCalledWith('INTRODUCTION.md');

    await act(async () => {
      second.resolve('# Workspace B');
      await second.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Workspace B'));
  });

  it('ignores stale reads from a previous workspace', async () => {
    const first = deferred<string | null>();
    const second = deferred<string | null>();
    readFile
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { result, rerender } = renderHook(
      ({ agentDir }) => useIntroductionContent(agentDir, 0, readFile),
      { initialProps: { agentDir: '/workspace-a' } },
    );

    rerender({ agentDir: '/workspace-b' });

    await act(async () => {
      first.resolve('# Stale');
      await first.promise;
    });
    expect(result.current).toBeNull();

    await act(async () => {
      second.resolve('# Current');
      await second.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Current'));
  });

  it('keeps content for equivalent workspace path identities', async () => {
    const first = deferred<string | null>();
    readFile.mockReturnValueOnce(first.promise);

    const { result, rerender } = renderHook(
      ({ agentDir }) => useIntroductionContent(agentDir, 0, readFile),
      { initialProps: { agentDir: 'C:\\Users\\me\\project\\' } },
    );

    await act(async () => {
      first.resolve('# Windows');
      await first.promise;
    });
    await waitFor(() => expect(result.current).toBe('# Windows'));

    rerender({ agentDir: 'C:/Users/me/project' });

    expect(result.current).toBe('# Windows');
    expect(readFile).toHaveBeenCalledTimes(1);
  });
});

describe('isIntroductionAbsentError', () => {
  it.each([
    new Error('File not found'),
    new Error('Not a regular file'),
    new Error('File type not supported'),
    new Error('File too large to preview (max 2 MB)'),
    new Error('File is not valid UTF-8: invalid utf-8 sequence'),
    'File not found',
  ])('maps expected preview absence errors to null content', (error) => {
    expect(isIntroductionAbsentError(error)).toBe(true);
  });

  it('does not swallow transient read failures', () => {
    expect(isIntroductionAbsentError(new Error('temporary IPC failure'))).toBe(false);
  });
});

describe('shouldShowIntroductionOverlay', () => {
  const base = {
    content: '# Welcome',
    historyMessageCount: 0,
    hasStreamingMessage: false,
    isSessionLoading: false,
    isLoading: false,
    sessionState: 'idle',
    showStartupOverlay: false,
  };

  it('shows welcome overlay for a fully idle empty session even without INTRODUCTION.md', () => {
    expect(shouldShowIntroductionOverlay(base)).toBe(true);
    expect(shouldShowIntroductionOverlay({ ...base, content: null })).toBe(true);
  });

  it.each([
    ['existing history', { historyMessageCount: 1 }],
    ['cross-Runtime continuation with earlier segments above', { isContinuation: true }],
    ['streaming assistant message', { hasStreamingMessage: true }],
    ['session restore loading', { isSessionLoading: true }],
    ['turn loading', { isLoading: true }],
    ['starting session', { sessionState: 'starting' }],
    ['running session', { sessionState: 'running' }],
    ['startup overlay still visible', { showStartupOverlay: true }],
  ])('hides while %s', (_name, patch) => {
    expect(shouldShowIntroductionOverlay({ ...base, ...patch })).toBe(false);
  });
});

describe('isLegacyDefaultIntroduction', () => {
  it('treats empty, bundled default, and legacy 小 T templates as default', () => {
    expect(isLegacyDefaultIntroduction(null)).toBe(true);
    expect(isLegacyDefaultIntroduction('   \n  ')).toBe(true);
    expect(isLegacyDefaultIntroduction('<!-- agenteam-default-introduction -->\n# AgenTeam')).toBe(true);
    expect(isLegacyDefaultIntroduction('# 小 T · 与你一同进化的 Agent\n\n嗨，我是小 T。')).toBe(true);
    expect(isLegacyDefaultIntroduction('# 助手\n\n开启「主动模式」后会定时联系你。')).toBe(true);
    expect(isLegacyDefaultIntroduction('# Agent 名称\n\n在这里编写使用指南，用户打开新对话时将看到此内容。')).toBe(true);
  });

  it('preserves user-authored custom INTRODUCTION.md content', () => {
    expect(isLegacyDefaultIntroduction('# 麻醉科科研团队\n\n欢迎提交临床试验设计需求。')).toBe(false);
  });
});

describe('resolveWelcomeScenario', () => {
  it('matches built-in template IDs first', () => {
    expect(resolveWelcomeScenario({ templateId: 'project-execution' })).toBe('project-execution');
    expect(resolveWelcomeScenario({ templateId: 'advisory-team' })).toBe('advisory');
    expect(resolveWelcomeScenario({ templateId: 'advisor' })).toBe('advisory');
  });

  it('falls back to team and employee name matching', () => {
    expect(resolveWelcomeScenario({ teamName: '项目执行团队', employeeName: '项目负责人' })).toBe('project-execution');
    expect(resolveWelcomeScenario({ teamName: '架构顾问团', employeeName: '首席架构师' })).toBe('advisory');
    expect(resolveWelcomeScenario({ teamName: '日常工作区', employeeName: '执行助手' })).toBe('general');
  });
});
