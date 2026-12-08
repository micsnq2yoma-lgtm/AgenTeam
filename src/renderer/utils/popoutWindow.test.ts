import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const isTauriMock = vi.hoisted(() => vi.fn(() => true));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@/utils/browserMock', () => ({
  isTauriEnvironment: isTauriMock,
}));

import {
  buildPopoutTabId,
  focusMainSessionWindow,
  openSessionPopoutWindow,
  parsePopoutWindowParams,
} from './popoutWindow';

describe('popoutWindow utilities', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    isTauriMock.mockReturnValue(true);
  });

  it('parses valid popout query parameters', () => {
    expect(
      parsePopoutWindowParams(
        '?popout=1&sessionId=sess-123&projectId=proj-1&agentDir=%2Ftmp%2Fdemo',
      ),
    ).toEqual({
      sessionId: 'sess-123',
      projectId: 'proj-1',
      agentDir: '/tmp/demo',
    });

    expect(parsePopoutWindowParams('?popout=true&sessionId=%20sess-2%20')).toEqual({
      sessionId: 'sess-2',
    });
  });

  it('returns null when popout flag or sessionId is missing', () => {
    expect(parsePopoutWindowParams('')).toBeNull();
    expect(parsePopoutWindowParams('?sessionId=sess-1')).toBeNull();
    expect(parsePopoutWindowParams('?popout=0&sessionId=sess-1')).toBeNull();
    expect(parsePopoutWindowParams('?popout=1&sessionId=   ')).toBeNull();
  });

  it('builds deterministic tabId preferring chat-popout window labels', () => {
    expect(buildPopoutTabId('sess-1', 'chat-popout-sess-1')).toBe('chat-popout-sess-1');
    expect(buildPopoutTabId('sess-1', 'main')).toBe('chat-popout-sess-1');
    expect(buildPopoutTabId(' sess-2 ', undefined)).toBe('chat-popout-sess-2');
  });

  it('invokes cmd_open_session_window in Tauri environment', async () => {
    invokeMock.mockResolvedValueOnce({ label: 'chat-popout-s1', reused: false });

    const res = await openSessionPopoutWindow({
      sessionId: 's1',
      projectId: 'p1',
      agentDir: '/repo/demo',
      title: 'Team / Lead',
      x: 320,
      y: 140,
    });

    expect(res).toEqual({ label: 'chat-popout-s1', reused: false });
    expect(invokeMock).toHaveBeenCalledWith('cmd_open_session_window', {
      sessionId: 's1',
      projectId: 'p1',
      agentDir: '/repo/demo',
      title: 'Team / Lead',
      x: 320,
      y: 140,
    });
  });

  it('invokes cmd_focus_main_session in Tauri environment and no-ops outside Tauri', async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    await focusMainSessionWindow({ sessionId: 's1', projectId: 'p1', agentDir: '/repo/demo' });
    expect(invokeMock).toHaveBeenCalledWith('cmd_focus_main_session', {
      sessionId: 's1',
      projectId: 'p1',
      agentDir: '/repo/demo',
    });

    invokeMock.mockReset();
    isTauriMock.mockReturnValue(false);
    expect(await openSessionPopoutWindow({ sessionId: 's1' })).toBeNull();
    await focusMainSessionWindow({ sessionId: 's1' });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
