import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { meetingDrafts } from './meetingDrafts';
import { describe, expect, it, vi } from 'vitest';

import type { MeetingEnsureResponse } from '../../../shared/types/meeting';
import type { OpenTabResult } from '@/tab-workspace/useTabWorkspaceController';
import type { MeetingTab } from './tabContract';
import type { MeetingOpenIntent } from './tabModule';
import {
  attachMeetingTabSidecar,
  openAgentMeeting,
  type AttachMeetingTabSidecarDeps,
} from './openMeeting';

const meetingTab = (overrides: Partial<MeetingTab> = {}): MeetingTab => ({
  id: 'meeting-tab-1',
  view: 'meeting',
  title: '智能体会议',
  agentDir: '/workspace/agent-meeting',
  sessionId: 'meeting-session-1',
  ...overrides,
});

const ensured: MeetingEnsureResponse = {
  sessionId: 'meeting-session-1',
  workspacePath: '/workspace/agent-meeting',
  title: '智能体会议',
  created: false,
};

function createDeps() {
  const calls: string[] = [];
  const deps = {
    ensureSidecar: vi.fn(async (sessionId: string, agentDir: string, tabId: string) => {
      calls.push(`ensure:${sessionId}:${agentDir}:${tabId}`);
    }),
    reconcileTab: vi.fn(async (sessionId: string, tabId: string) => {
      calls.push(`reconcile:${sessionId}:${tabId}`);
      return true;
    }),
    ensureMeeting: vi.fn(async () => ensured),
    openTab: vi.fn((intent: MeetingOpenIntent): OpenTabResult<MeetingTab> => {
      calls.push(`open:${intent.sessionId}`);
      return { kind: 'created', tab: meetingTab(intent) };
    }),
    fallbackTitle: '智能体会议',
  };
  return { deps, calls };
}

describe('openAgentMeeting', () => {
  it('retires drafts from the previous resident only when ensure creates a fresh meeting', async () => {
    const { deps } = createDeps();
    meetingDrafts.set('retired', { text: 'old', images: [], mentions: [] });
    await openAgentMeeting(deps);
    expect(meetingDrafts.get('retired')?.text).toBe('old');
    deps.ensureMeeting.mockResolvedValueOnce({ ...ensured, sessionId: 'fresh', created: true });
    await openAgentMeeting(deps);
    expect(meetingDrafts.get('retired')).toBeUndefined();
  });

  it('opens the meeting Tab and attaches its Session Sidecar before returning', async () => {
    const { deps, calls } = createDeps();

    const outcome = await openAgentMeeting(deps);

    expect(outcome).toEqual({ ok: true, tab: meetingTab() });
    expect(deps.openTab).toHaveBeenCalledWith({
      sessionId: 'meeting-session-1',
      agentDir: '/workspace/agent-meeting',
      title: '智能体会议',
    });
    // Order matters: the Tab must exist and own the Sidecar before SSE/REST
    // callers can resolve Rust SidecarManager.
    expect(calls).toEqual([
      'open:meeting-session-1',
      'ensure:meeting-session-1:/workspace/agent-meeting:meeting-tab-1',
      'reconcile:meeting-session-1:meeting-tab-1',
    ]);
  });

  it('does not steal focus when the user returns to chat during ensure', async () => {
    const { deps } = createDeps();
    const controller = new AbortController();
    const opening = openAgentMeeting({ ...deps, signal: controller.signal });
    controller.abort();
    await opening;
    expect(deps.openTab).not.toHaveBeenCalled();
    expect(deps.ensureSidecar).not.toHaveBeenCalled();
  });

  it('falls back to the localized title when the Session has none', async () => {
    const { deps } = createDeps();
    deps.ensureMeeting.mockResolvedValueOnce({ ...ensured, title: '' });

    await openAgentMeeting({ ...deps, fallbackTitle: 'fallback' });

    expect(deps.openTab).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'fallback' }),
    );
  });

  it('reports failure and skips the Sidecar when the Tab workspace rejects the open', async () => {
    const { deps } = createDeps();
    deps.openTab.mockReturnValueOnce({ kind: 'rejected', reason: 'unregistered' });

    const outcome = await openAgentMeeting(deps);

    expect(outcome.ok).toBe(false);
    expect(deps.ensureSidecar).not.toHaveBeenCalled();
  });

  it('reports failure when Rust refuses the owner reconcile', async () => {
    const { deps } = createDeps();
    deps.reconcileTab.mockResolvedValueOnce(false);

    const outcome = await openAgentMeeting(deps);

    expect(outcome.ok).toBe(false);
    expect(outcome.ok ? null : String(outcome.error)).toContain(
      'Rust refused owner reconcile',
    );
  });

  it('reports failure when the meeting Session cannot be ensured', async () => {
    const { deps } = createDeps();
    deps.ensureMeeting.mockRejectedValueOnce(new Error('ensure failed'));

    const outcome = await openAgentMeeting({ ...deps, fallbackTitle: 'fallback' });

    expect(outcome.ok).toBe(false);
    expect(deps.openTab).not.toHaveBeenCalled();
  });
});

describe('attachMeetingTabSidecar', () => {
  const tab = meetingTab();
  const baseDeps = (): AttachMeetingTabSidecarDeps => ({
    ensureSidecar: vi.fn(async () => undefined),
    reconcileTab: vi.fn(async () => true),
  });

  it('ensures then reconciles the exact Tab owner', async () => {
    const deps = baseDeps();

    await attachMeetingTabSidecar(tab, deps);

    expect(deps.ensureSidecar).toHaveBeenCalledWith(
      'meeting-session-1',
      '/workspace/agent-meeting',
      'meeting-tab-1',
    );
    expect(deps.reconcileTab).toHaveBeenCalledWith('meeting-session-1', 'meeting-tab-1');
  });

  it('throws when the Sidecar cannot be ensured', async () => {
    const deps = baseDeps();
    deps.ensureSidecar = vi.fn(async () => {
      throw new Error('sidecar down');
    });

    await expect(attachMeetingTabSidecar(tab, deps)).rejects.toThrow('sidecar down');
    expect(deps.reconcileTab).not.toHaveBeenCalled();
  });
});

describe('App wiring', () => {
  it('opens the Agent Meeting through the sidecar-attaching helper', () => {
    const appSource = readFileSync(
      resolve(import.meta.dirname, '../../App.tsx'),
      'utf8',
    );
    expect(appSource).toContain('openAgentMeeting(');
    expect(appSource).toContain('attachMeetingTabSidecar(');
  });
});
