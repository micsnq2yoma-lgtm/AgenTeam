import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createMeetingDrafts, meetingDrafts } from './meetingDrafts';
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

    const draft = { text: 'pending', images: [], mentions: [] };
    meetingDrafts.set(tab().id, draft);
    meetingDrafts.set(tab().sessionId, draft);
    await lifecycle.afterDetach?.(tab(), 'user');
    expect(meetingDrafts.get(tab().id)).toBeUndefined();
    expect(meetingDrafts.get(tab().sessionId)).toBeUndefined();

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

describe('Meeting draft limits', () => {
  const draft = { text: 'draft', mentions: [], images: [{ id: '1', name: 'x.png', mimeType: 'image/png', data: 'YWJj' }] };

  it('evicts the least recently edited entry and releases bytes on replacement and deletion', () => {
    const cache = createMeetingDrafts(2, 8);
    cache.set('a', draft);
    cache.set('b', draft);
    cache.set('a', draft);
    cache.set('c', draft);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toEqual(draft);
    cache.delete('a');
    cache.set('d', draft);
    expect(cache.get('c')).toEqual(draft);
    expect(cache.get('d')).toEqual(draft);
  });

  it('limits total base64 bytes without mutating live drafts or evicting their text', () => {
    const cache = createMeetingDrafts(4, 8);
    cache.set('a', draft);
    cache.set('b', { ...draft, text: '' });
    cache.set('c', { ...draft, images: [...draft.images, ...draft.images] });
    expect(cache.get('a')).toEqual({ ...draft, images: [] });
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('c')?.images).toHaveLength(2);
    expect(draft.images).toHaveLength(1);
  });
});
