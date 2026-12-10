import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { MeetingTab } from './tabContract';
import { createMeetingTabLifecycle } from './tabLifecycle';

const tab = (overrides: Partial<MeetingTab> = {}): MeetingTab => ({
  id: 'meeting-tab-1',
  view: 'meeting',
  title: 'Agent Meeting',
  agentDir: '/workspace/meeting',
  sessionId: 'meeting-session-1',
  ...overrides,
});

describe('Meeting tab close lifecycle', () => {
  it('runs background handoff, SSE stop, and exact owner release in Chat order', async () => {
    const calls: string[] = [];
    const lifecycle = createMeetingTabLifecycle({
      startBackgroundCompletion: vi.fn(async (sessionId) => {
        calls.push(`background:${sessionId}`);
        return { started: true };
      }),
      stopSseProxy: vi.fn(async (tabId) => {
        calls.push(`sse:${tabId}`);
      }),
      releaseTabSession: vi.fn(async (sessionId, tabId) => {
        calls.push(`release:${sessionId}:${tabId}`);
      }),
      stopLegacyTabSidecar: vi.fn(async (tabId) => {
        calls.push(`legacy:${tabId}`);
      }),
      log: vi.fn(),
    });

    await lifecycle.afterDetach?.(tab(), 'user');

    expect(calls).toEqual([
      'background:meeting-session-1',
      'sse:meeting-tab-1',
      'release:meeting-session-1:meeting-tab-1',
    ]);
  });

  it('falls back to stopLegacyTabSidecar only when exact release fails', async () => {
    const legacy = vi.fn(async () => {});
    const log = vi.fn();
    const lifecycle = createMeetingTabLifecycle({
      startBackgroundCompletion: vi.fn(async () => ({ started: false })),
      stopSseProxy: vi.fn(async () => {}),
      releaseTabSession: vi.fn(async () => {
        throw new Error('release failed');
      }),
      stopLegacyTabSidecar: legacy,
      log,
    });

    await lifecycle.afterDetach?.(tab(), 'user');

    expect(legacy).toHaveBeenCalledWith('meeting-tab-1');
    expect(log).toHaveBeenCalled();
  });

  it('wires App.tsx meeting tab lifecycle through createMeetingTabLifecycle', () => {
    const appSource = readFileSync(
      resolve(import.meta.dirname, '../../App.tsx'),
      'utf8',
    );
    expect(appSource).toContain('createMeetingTabLifecycle');
    expect(appSource).toMatch(/meeting:\s*meetingTabLifecycle/);
  });
});
