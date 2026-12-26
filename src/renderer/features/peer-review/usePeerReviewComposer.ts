import type { InitialMessage } from '../chat/tabContract';
import { snapshotReviewTeam } from './reviewTeam';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PeerReviewRoundMode,
  PeerReviewRun,
} from '../../../shared/types/peer-review';

import {
  getEmployeesSnapshot,
  listEmployees,
  subscribeEmployees,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { useConfig } from '@/hooks/useConfig';
import type { Message } from '@/types/chat';

import {
  cancelPeerReviewRun,
  createTabTransport,
  peerReviewErrorMessage,
  resumePeerReviewRun,
  startPeerReviewRun,
  type PeerReviewTransport,
} from './peerReviewClient';
import {
  buildPeerReviewContextPacket,
  buildSynthesizerSeat,
  evaluatePeerReviewSend,
  resolveAdvisoryTeamCandidates,
  getPeerReviewPreferences,
  updatePeerReviewPreferences,
  usePeerReviewPreferences,
  type AdvisoryTeamCandidate,
} from './peerReviewConfig';
import {
  isPeerReviewExecuting,
  peerReviewRunStore,
  useSessionPeerReviews,
} from './peerReviewRunStore';

export interface UsePeerReviewComposerOptions {
  sessionId: string | null | undefined;
  workspacePath: string | null | undefined;
  messages: readonly Pick<Message, 'role' | 'content'>[];
  currentRuntime?: string;
  currentProviderId?: string | null;
  currentModelId?: string | null;
  tabApi?: {
    apiGet: <T>(path: string) => Promise<T>;
    apiPost: <T>(path: string, body?: unknown) => Promise<T>;
  } | null;
  isColdReadOnlyPreview?: boolean;
  disabled?: boolean;
  materializeOwner?: () => Promise<{ sessionId: string }>;
  onError?: (message: string) => void;
}

export interface PeerReviewComposerState {
  ready: boolean;
  armed: boolean;
  pinned: boolean;
  roundMode: PeerReviewRoundMode;
  setupOpen: boolean;
  drawerOpen: boolean;
  linkedCandidate: AdvisoryTeamCandidate | null;
  candidates: AdvisoryTeamCandidate[];
  sessionRuns: readonly PeerReviewRun[];
  activeExecutingRun: PeerReviewRun | null;
  visibleProgressRun: PeerReviewRun | null;
  cancellingRunId: string | null;
  resumingRunId: string | null;
  toggleArmed: () => void;
  setArmed: (next: boolean) => void;
  setPinned: (next: boolean) => void;
  setRoundMode: (next: PeerReviewRoundMode) => void;
  openSetup: () => void;
  closeSetup: () => void;
  openDrawer: () => void;
  closeDrawer: () => void;
  linkTeam: (teamId: string, roundMode?: PeerReviewRoundMode, ids?: string[]) => void;
  startReviewForPrompt: (
    text: string,
    opts?: { launch?: InitialMessage['peerReview']; hasAttachments?: boolean; isDecisionTurn?: boolean },
  ) => Promise<'passthrough' | 'started' | 'rejected'>;
  cancelRun: (runId: string) => Promise<void>;
  resumeRun: (
    runId: string,
    mode: 'continue_synthesis' | 'retry_seat',
    retry?: { seatId?: string; target?: 'r1' | 'r2' | 'synthesis' },
  ) => Promise<void>;
  dismissProgressRun: (runId: string) => void;
}

/**
 * UI-agnostic state machine for One-Shot peer review, advisory team linking,
 * background run tracking, and D2-A stop/cancel actions.
 *
 * The bottom composer trigger button is intentionally decoupled so any button
 * style can plug into `toggleArmed` / `armed` / `pinned`.
 */
export function usePeerReviewComposer(
  options: UsePeerReviewComposerOptions,
): PeerReviewComposerState {
  const {
    sessionId,
    workspacePath,
    messages,
    currentRuntime,
    currentProviderId,
    currentModelId,
    tabApi,
    isColdReadOnlyPreview = false,
    onError, materializeOwner,
  } = options;
  const { t } = useTranslation('chat');
  const { projects, config } = useConfig();
  const agents = config?.agents;
  const prefs = usePeerReviewPreferences();

  const [ready, setReady] = useState(false);
  const [pinAfterSetup, setPinAfterSetup] = useState(false);
  const [employees, setEmployees] = useState<readonly EmployeeRecord[]>([]);
  const [armed, setArmedState] = useState<boolean>(prefs.pinned);
  const [setupOpen, setSetupOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [cancellingRunId, setCancellingRunId] = useState<string | null>(null);
  const [resumingRunId, setResumingRunId] = useState<string | null>(null);
  const [dismissedRunIds, setDismissedRunIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    let active = true;
    void listEmployees()
      .then((list) => {
        if (active) setEmployees(list);
      })
      .catch(() => undefined)
      .finally(() => { if (active) setReady(true); });
    const unsub = subscribeEmployees(() => {
      if (active) setEmployees(getEmployeesSnapshot());
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  // Load existing runs on session mount; unmounting the Tab never cancels a run.
  useEffect(() => {
    if (!sessionId || !workspacePath) return;
    void peerReviewRunStore.loadSession(sessionId, workspacePath).catch(() => undefined);
  }, [sessionId, workspacePath]);

  const candidates = useMemo(
    () =>
      resolveAdvisoryTeamCandidates({
        projects: Array.isArray(projects) ? projects : [],
        agents: Array.isArray(agents) ? agents : [],
        employees: Array.isArray(employees) ? employees : [],
      }),
    [agents, employees, projects],
  );

  const linkedCandidate = useMemo(() => {
    if (!prefs.linkedTeamId) return null;
    return (
      candidates.find(
        (item) => item.teamId === prefs.linkedTeamId || item.projectId === prefs.linkedTeamId,
      ) ?? null
    );
  }, [candidates, prefs.linkedTeamId]);

  const sessionRuns = useSessionPeerReviews(sessionId);

  const activeExecutingRun = useMemo(() => {
    for (let i = sessionRuns.length - 1; i >= 0; i -= 1) {
      if (isPeerReviewExecuting(sessionRuns[i])) return sessionRuns[i];
    }
    return null;
  }, [sessionRuns]);

  const visibleProgressRun = useMemo(() => {
    if (activeExecutingRun) return activeExecutingRun;
    for (let i = sessionRuns.length - 1; i >= 0; i -= 1) {
      const run = sessionRuns[i];
      if (dismissedRunIds.has(run.runId)) continue;
      if (
        (run.phase === 'wait_for_user' && run.interruptedFrom != null) ||
        run.phase === 'failed' ||
        run.phase === 'cancelled'
      ) {
        return run;
      }
    }
    return null;
  }, [activeExecutingRun, dismissedRunIds, sessionRuns]);

  const withTransport = useCallback(
    async <T,>(runKey: string, work: (transport: PeerReviewTransport) => Promise<T>): Promise<T> => {
      if (tabApi && !isColdReadOnlyPreview) {
        return work(createTabTransport(tabApi));
      }
      if (!sessionId || !workspacePath) {
        throw new Error(t('peerReview.failed'));
      }
      return peerReviewRunStore.withCompanion(runKey, sessionId, workspacePath, work);
    },
    [isColdReadOnlyPreview, sessionId, t, tabApi, workspacePath],
  );

  const setArmed = useCallback(
    (next: boolean) => {
      if (next && !linkedCandidate) {
        setSetupOpen(true);
        setArmedState(false);
        return;
      }
      if (!next) updatePeerReviewPreferences({ pinned: false });
      setArmedState(next);
      if (!next) {
        setDrawerOpen(false);
      }
    },
    [linkedCandidate],
  );

  const toggleArmed = useCallback(() => {
    if (armed) {
      updatePeerReviewPreferences({ pinned: false });
      setArmedState(false);
      setDrawerOpen(false);
      return;
    }
    if (!linkedCandidate) {
      setSetupOpen(true);
      return;
    }
    setArmedState(true);
  }, [armed, linkedCandidate]);

  const setPinned = useCallback((next: boolean) => {
    if (next && !linkedCandidate) {
      setPinAfterSetup(true);
      setSetupOpen(true);
      return;
    }
    updatePeerReviewPreferences({ pinned: next });
    if (next) {
      setArmedState(true);
    }
  }, [linkedCandidate]);

  const setRoundMode = useCallback((next: PeerReviewRoundMode) => {
    updatePeerReviewPreferences({ roundMode: next });
  }, []);

  const linkTeam = useCallback((teamId: string, roundMode?: PeerReviewRoundMode, ids?: string[]) => {
    updatePeerReviewPreferences({
      linkedTeamId: teamId,
      ...(ids && { seatsByTeam: { ...getPeerReviewPreferences().seatsByTeam, [teamId]: ids } }),
      ...(pinAfterSetup ? { pinned: true } : {}),
      ...(roundMode ? { roundMode } : {}),
    });
    setPinAfterSetup(false);
    setDrawerOpen(false);
    setSetupOpen(false);
    setArmedState(true);
  }, [pinAfterSetup]);

  const startReviewForPrompt = useCallback(
    async (
      text: string,
      opts?: { launch?: InitialMessage['peerReview']; hasAttachments?: boolean; isDecisionTurn?: boolean },
    ): Promise<'passthrough' | 'started' | 'rejected'> => {
      const check = evaluatePeerReviewSend({
        armed: armed || !!opts?.launch || !!activeExecutingRun,
        isDecisionTurn: opts?.isDecisionTurn,
        hasAttachments: opts?.hasAttachments === true,
        activeExecutingRun,
      });
      if (check.kind === 'passthrough') return 'passthrough';
      if (check.kind === 'reject') {
        onError?.(t(check.reasonKey));
        return 'rejected';
      }
      if (!linkedCandidate || (opts?.launch && opts.launch.teamId !== linkedCandidate.teamId)) {
        onError?.(t('peerReview.failed'));
        setSetupOpen(true);
        return 'rejected';
      }
      if (!sessionId || !workspacePath) {
        onError?.(t('peerReview.failed'));
        return 'rejected';
      }

      try {
        const ownerId = materializeOwner ? (await materializeOwner()).sessionId : sessionId;
        const idempotencyKey = `pr-${ownerId}-${crypto.randomUUID()}`;
        const candidate = await snapshotReviewTeam(linkedCandidate);
        const synthesizerSeat = buildSynthesizerSeat({
          candidate,
          fallbackRuntime: currentRuntime,
          fallbackProviderId: currentProviderId,
          fallbackModelId: currentModelId,
          fallbackName: t('peerReview.setup.lead'),
        });
        const contextPacket = buildPeerReviewContextPacket(text, messages);

        const res = await withTransport(idempotencyKey, (transport) =>
          startPeerReviewRun(transport, {
            request: {
              callerSessionId: ownerId,
              idempotencyKey,
              teamId: linkedCandidate.teamId,
              roundMode: opts?.launch?.roundMode ?? prefs.roundMode,
              seats: candidate.snapshot.seats,
              selectedSeatEmployeeIds: candidate.snapshot.seats.map(s => s.employeeId),
            },
            contextPacket,
            advisoryTeamWorkspacePath: linkedCandidate.workspacePath,
            callerWorkspacePath: workspacePath,
            synthesizerSeat,
          }),
        );
        peerReviewRunStore.follow(res.run, workspacePath);
        if (!prefs.pinned) {
          setArmedState(false);
        }
        setDrawerOpen(false);
        return 'started';
      } catch (error) {
        onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
        return 'rejected';
      }
    },
    [
      activeExecutingRun,
      armed,
      currentModelId,
      currentProviderId,
      currentRuntime,
      linkedCandidate,
      messages,
      materializeOwner,
      onError,
      prefs.pinned,
      prefs.roundMode,
      sessionId,
      t,
      withTransport,
      workspacePath,
    ],
  );

  const cancelRun = useCallback(
    async (runId: string) => {
      if (cancellingRunId === runId) return;
      setCancellingRunId(runId);
      try {
        const res = await withTransport(runId, (transport) =>
          cancelPeerReviewRun(transport, runId),
        );
        peerReviewRunStore.publish(res.run);
      } catch (error) {
        onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
      } finally {
        setCancellingRunId((cur) => (cur === runId ? null : cur));
      }
    },
    [cancellingRunId, onError, t, withTransport],
  );

  const resumeRun = useCallback(
    async (
      runId: string,
      mode: 'continue_synthesis' | 'retry_seat',
      retry?: { seatId?: string; target?: 'r1' | 'r2' | 'synthesis' },
    ) => {
      if (resumingRunId === runId || !linkedCandidate || !workspacePath) return;
      setResumingRunId(runId);
      try {
        const synthesizerSeat = buildSynthesizerSeat({
          candidate: linkedCandidate,
          fallbackRuntime: currentRuntime,
          fallbackProviderId: currentProviderId,
          fallbackModelId: currentModelId,
          fallbackName: t('peerReview.setup.lead'),
        });
        const contextPacket = buildPeerReviewContextPacket('', messages);
        const next = await withTransport(runId, (transport) =>
          resumePeerReviewRun(transport, runId, {
            mode,
            retrySeatId: retry?.seatId,
            retryTarget: retry?.target,
            contextPacket,
            advisoryTeamWorkspacePath: linkedCandidate.workspacePath,
            callerWorkspacePath: workspacePath,
            synthesizerSeat,
          }),
        );
        peerReviewRunStore.follow(next, workspacePath);
      } catch (error) {
        onError?.(peerReviewErrorMessage(error, t('peerReview.failed')));
      } finally {
        setResumingRunId((cur) => (cur === runId ? null : cur));
      }
    },
    [
      currentModelId,
      currentProviderId,
      currentRuntime,
      linkedCandidate,
      messages,
      onError,
      resumingRunId,
      t,
      withTransport,
      workspacePath,
    ],
  );

  const dismissProgressRun = useCallback((runId: string) => {
    setDismissedRunIds((prev) => {
      const next = new Set(prev);
      next.add(runId);
      return next;
    });
  }, []);

  return {
    ready,
    armed,
    pinned: prefs.pinned,
    roundMode: prefs.roundMode,
    setupOpen,
    drawerOpen,
    linkedCandidate,
    candidates,
    sessionRuns,
    activeExecutingRun,
    visibleProgressRun,
    cancellingRunId,
    resumingRunId,
    toggleArmed,
    setArmed,
    setPinned,
    setRoundMode,
    openSetup: () => setSetupOpen(true),
    closeSetup: () => { setPinAfterSetup(false); setSetupOpen(false); },
    openDrawer: () => setDrawerOpen(true),
    closeDrawer: () => setDrawerOpen(false),
    linkTeam,
    startReviewForPrompt,
    cancelRun,
    resumeRun,
    dismissProgressRun,
  };
}
