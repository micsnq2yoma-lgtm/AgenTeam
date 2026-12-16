import type { OpenTabResult } from '@/tab-workspace/useTabWorkspaceController';

import type { MeetingEnsureResponse } from '../../../shared/types/meeting';
import { meetingDrafts } from './meetingDrafts';
import type { MeetingTab } from './tabContract';
import type { MeetingOpenIntent } from './tabModule';

export interface AttachMeetingTabSidecarDeps {
  ensureSidecar: (
    sessionId: string,
    agentDir: string,
    tabId: string,
  ) => Promise<unknown>;
  reconcileTab: (sessionId: string, tabId: string) => Promise<boolean>;
}

export interface OpenAgentMeetingDeps extends AttachMeetingTabSidecarDeps {
  signal?: AbortSignal;
  ensureMeeting: () => Promise<MeetingEnsureResponse>;
  openTab: (intent: MeetingOpenIntent) => OpenTabResult<MeetingTab>;
  /** Used when the meeting Session has no persisted title yet. */
  fallbackTitle: string;
}

export type OpenAgentMeetingOutcome =
  | { ok: true; tab: MeetingTab }
  | { ok: false; error: unknown };

/**
 * Bind a meeting Tab to its Session Sidecar.
 *
 * Rust SidecarManager only routes Tab-scoped SSE/REST calls for owners it has
 * registered, so without this the meeting Tab can neither load its transcript
 * nor POST /api/meeting/send. Idempotent: re-attaching a healthy Tab is cheap
 * and heals a Tab left owner-less by an earlier failed open.
 */
export async function attachMeetingTabSidecar(
  tab: Pick<MeetingTab, 'id' | 'sessionId' | 'agentDir'>,
  deps: AttachMeetingTabSidecarDeps,
): Promise<void> {
  await deps.ensureSidecar(tab.sessionId, tab.agentDir, tab.id);
  if (!(await deps.reconcileTab(tab.sessionId, tab.id))) {
    throw new Error(
      `Rust refused owner reconcile for meeting session ${tab.sessionId} and tab ${tab.id}`,
    );
  }
}

/**
 * Ensure the resident Agent Meeting Session, open (or focus) its Tab, and
 * attach the Tab to the Session's Sidecar.
 */
export async function openAgentMeeting(
  deps: OpenAgentMeetingDeps,
): Promise<OpenAgentMeetingOutcome> {
  try {
    const ensured = await deps.ensureMeeting();
    // Returning to chat can supersede the asynchronous first open.
    deps.signal?.throwIfAborted();
    if (ensured.created) meetingDrafts.retirePreviousResident(ensured.sessionId);
    const opened = deps.openTab({
      sessionId: ensured.sessionId,
      agentDir: ensured.workspacePath,
      title: ensured.title || deps.fallbackTitle,
    });
    if (opened.kind === 'rejected') {
      throw new Error('Meeting Tab was rejected by the tab workspace');
    }
    await attachMeetingTabSidecar(opened.tab, deps);
    return { ok: true, tab: opened.tab };
  } catch (error) {
    return { ok: false, error };
  }
}
