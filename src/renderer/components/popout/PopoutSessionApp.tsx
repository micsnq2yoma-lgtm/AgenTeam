import { uniqueActiveEmployee } from '../../../shared/activeEmployee';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  getSessionDetails,
  updateSession,
  type SessionMetadata,
} from '@/api/sessionClient';
import {
  ensureSessionSidecar,
  releaseSessionSidecar,
} from '@/api/tauriClient';
import ChatBootOverlay from '@/components/ChatBootOverlay';
import PopoutTitleBar from '@/components/popout/PopoutTitleBar';
import { getAgentById } from '@/config/services/agentConfigService';
import { listEmployees, type EmployeeRecord } from '@/config/services/employeeService';
import TabProvider from '@/context/TabProvider';
import { useConfig } from '@/hooks/useConfig';
import { isTauriEnvironment } from '@/utils/browserMock';
import {
  createInitialMainWindowPresentation,
  reduceMainWindowPresentation,
  type MainWindowPresentation,
} from '@/utils/mainWindowPresentation';
import {
  buildPopoutTabId,
  focusMainSessionWindow,
  type PopoutWindowParams,
} from '@/utils/popoutWindow';
import { getSessionDisplayText } from '@/utils/taskCenterUtils';
import { resolveTeamDisplayName } from '../../../shared/projectDisplayName';
import { workspacePathsEqual } from '../../../shared/workspacePath';

const Chat = lazy(() => import('@/pages/Chat'));

interface PopoutSessionAppProps {
  params: PopoutWindowParams;
  windowLabel?: string;
}

type SidecarAttachState =
  | { status: 'ready'; sessionId: string; agentDir: string; retrySeq: number }
  | { status: 'error'; sessionId: string; agentDir: string; retrySeq: number; message: string };

type MetaLookupState =
  | { status: 'done'; sessionId: string; retrySeq: number; error: string | null };

export default function PopoutSessionApp({
  params,
  windowLabel,
}: PopoutSessionAppProps) {
  const { t } = useTranslation('chat');
  const { config, projects } = useConfig();

  const [sessionId, setSessionId] = useState(params.sessionId);
  const [sessionMeta, setSessionMeta] = useState<SessionMetadata | null>(null);
  const [bootRetrySeq, setBootRetrySeq] = useState(0);
  const [metaLookupState, setMetaLookupState] = useState<MetaLookupState | null>(null);
  const [sidecarAttachState, setSidecarAttachState] = useState<SidecarAttachState | null>(null);
  const [employeeState, setEmployeeState] = useState<{
    projectId: string;
    records: EmployeeRecord[];
  } | null>(null);
  const [liveTitle, setLiveTitle] = useState<string | null>(null);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [windowPresentation, setWindowPresentation] =
    useState<MainWindowPresentation>(() =>
      createInitialMainWindowPresentation(
        typeof document === 'undefined'
          ? true
          : document.visibilityState !== 'hidden',
      ),
    );

  const tabId = useMemo(
    () => buildPopoutTabId(params.sessionId, windowLabel),
    [params.sessionId, windowLabel],
  );

  // Sync document visibility to Chat's windowPresentation contract.
  useEffect(() => {
    const syncVisibility = () => {
      const available = document.visibilityState !== 'hidden';
      setWindowPresentation((prev) => reduceMainWindowPresentation(prev, available));
    };
    document.addEventListener('visibilitychange', syncVisibility);
    return () => document.removeEventListener('visibilitychange', syncVisibility);
  }, []);

  // Load persisted session metadata so we know agentDir and real title even if URL omitted them.
  useEffect(() => {
    let cancelled = false;
    void getSessionDetails(sessionId)
      .then((meta) => {
        if (cancelled) return;
        if (meta) {
          setSessionMeta(meta);
          setMetaLookupState({ status: 'done', sessionId, retrySeq: bootRetrySeq, error: null });
        } else {
          setMetaLookupState({
            status: 'done',
            sessionId,
            retrySeq: bootRetrySeq,
            error: `Session metadata not found for ${sessionId}`,
          });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setMetaLookupState({ status: 'done', sessionId, retrySeq: bootRetrySeq, error: message });
      });
    return () => {
      cancelled = true;
    };
  }, [bootRetrySeq, sessionId]);

  const resolvedAgentDir = useMemo(() => {
    if (sessionMeta?.agentDir) return sessionMeta.agentDir;
    if (params.agentDir) return params.agentDir;
    if (params.projectId) {
      const byId = projects.find((project) => project.id === params.projectId);
      if (byId?.path) return byId.path;
    }
    return '';
  }, [params.agentDir, params.projectId, projects, sessionMeta]);

  // Attach this popout window's Tab owner to the session sidecar BEFORE mounting
  // TabProvider so Rust SidecarManager registers `SidecarOwner::Tab(tabId)` and
  // SSE proxy / REST lookups succeed immediately without hanging on "AI 启动中".
  useEffect(() => {
    if (!sessionId || !resolvedAgentDir) return;
    let cancelled = false;
    let ownerAcquired = false;

    void ensureSessionSidecar(sessionId, resolvedAgentDir, 'tab', tabId)
      .then(() => {
        if (cancelled) {
          void releaseSessionSidecar(sessionId, 'tab', tabId);
          return;
        }
        ownerAcquired = true;
        setSidecarAttachState({
          status: 'ready',
          sessionId,
          agentDir: resolvedAgentDir,
          retrySeq: bootRetrySeq,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setSidecarAttachState({
          status: 'error',
          sessionId,
          agentDir: resolvedAgentDir,
          retrySeq: bootRetrySeq,
          message,
        });
      });

    return () => {
      cancelled = true;
      if (ownerAcquired) {
        void releaseSessionSidecar(sessionId, 'tab', tabId);
      }
    };
  }, [bootRetrySeq, resolvedAgentDir, sessionId, tabId]);

  const isSidecarReady = Boolean(
    resolvedAgentDir
    && sidecarAttachState?.status === 'ready'
    && sidecarAttachState.sessionId === sessionId
    && sidecarAttachState.agentDir === resolvedAgentDir
    && sidecarAttachState.retrySeq === bootRetrySeq,
  );

  const bootError = useMemo(() => {
    if (
      resolvedAgentDir
      && sidecarAttachState?.status === 'error'
      && sidecarAttachState.sessionId === sessionId
      && sidecarAttachState.agentDir === resolvedAgentDir
      && sidecarAttachState.retrySeq === bootRetrySeq
    ) {
      return sidecarAttachState.message;
    }
    if (
      !resolvedAgentDir
      && metaLookupState?.status === 'done'
      && metaLookupState.sessionId === sessionId
      && metaLookupState.retrySeq === bootRetrySeq
      && metaLookupState.error
    ) {
      return metaLookupState.error;
    }
    return null;
  }, [bootRetrySeq, metaLookupState, resolvedAgentDir, sessionId, sidecarAttachState]);

  const handleRetryBoot = useCallback(() => {
    setBootRetrySeq((prev) => prev + 1);
  }, []);

  const matchedProject = useMemo(() => {
    if (params.projectId) {
      const byId = projects.find((project) => project.id === params.projectId);
      if (byId) return byId;
    }
    if (resolvedAgentDir) {
      return projects.find((project) =>
        workspacePathsEqual(project.path, resolvedAgentDir),
      );
    }
    return undefined;
  }, [params.projectId, projects, resolvedAgentDir]);

  // Load workspace employees so bound agent rows display their canonical member name.
  useEffect(() => {
    const projectId = matchedProject?.id;
    if (!projectId) {
      return;
    }
    let cancelled = false;
    void listEmployees(projectId)
      .then((records) => {
        if (!cancelled) {
          setEmployeeState({ projectId, records });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setEmployeeState({ projectId, records: [] });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [matchedProject?.id]);

  const boundEmployeeName = useMemo(() => {
    if (!matchedProject?.id || employeeState?.projectId !== matchedProject.id) {
      return null;
    }
    const bound = uniqueActiveEmployee(employeeState.records, sessionId);
    return bound?.name?.trim() || null;
  }, [employeeState, matchedProject?.id, sessionId]);

  const matchedAgent = useMemo(
    () =>
      config && matchedProject?.agentId
        ? getAgentById(config, matchedProject.agentId)
        : undefined,
    [config, matchedProject],
  );

  const teamName = useMemo(
    () =>
      resolveTeamDisplayName({
        project: matchedProject,
        agent: matchedAgent,
        workspacePath: resolvedAgentDir,
      }),
    [matchedAgent, matchedProject, resolvedAgentDir],
  );

  const sessionTitle = useMemo(() => {
    if (liveTitle?.trim()) return liveTitle.trim();
    if (boundEmployeeName) return boundEmployeeName;
    if (sessionMeta) return getSessionDisplayText(sessionMeta);
    return t('shell.currentChatFallback');
  }, [boundEmployeeName, liveTitle, sessionMeta, t]);

  // Keep native OS taskbar/window title in sync with team + session name.
  useEffect(() => {
    const fullTitle = teamName ? `${teamName} / ${sessionTitle}` : sessionTitle;
    document.title = fullTitle;
    if (!isTauriEnvironment()) return;
    void getCurrentWebviewWindow()
      .setTitle(fullTitle)
      .catch(() => {});
  }, [sessionTitle, teamName]);

  const handleTitleChange = useCallback((nextTitle: string) => {
    const trimmed = nextTitle.trim();
    if (trimmed) {
      setLiveTitle(trimmed);
    }
  }, []);

  const renameSequence = useRef(0);
  useEffect(() => () => { renameSequence.current += 1; }, [sessionId]);
  const handleRenameSession = useCallback(
    (nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      const sequence = ++renameSequence.current;
      const projectId = matchedProject?.id;
      void updateSession(sessionId, { title: trimmed, titleSource: 'user' })
        .then(updated => updated ?? getSessionDetails(sessionId))
        .catch(() => getSessionDetails(sessionId))
        .then(async updated => {
          const records = projectId ? await listEmployees(projectId) : [];
          if (renameSequence.current !== sequence) return;
          if (updated) setSessionMeta(updated);
          setLiveTitle(updated?.title ?? null);
          if (projectId) setEmployeeState({ projectId, records });
        })
        .catch(error => console.warn('[Popout] Failed to reload renamed session', error));
    },
    [sessionId, matchedProject?.id],
  );

  const handleSessionIdChange = useCallback(async (nextSessionId: string) => {
    const trimmed = nextSessionId.trim();
    if (trimmed && trimmed !== sessionId) {
      setSessionId(trimmed);
    }
    return true;
  }, [sessionId]);

  const handleFocusMain = useCallback(() => {
    void focusMainSessionWindow({
      sessionId,
      projectId: matchedProject?.id ?? params.projectId,
      agentDir: resolvedAgentDir || undefined,
    });
  }, [matchedProject?.id, params.projectId, resolvedAgentDir, sessionId]);

  const handleToggleAlwaysOnTop = useCallback(() => {
    const nextPinned = !alwaysOnTop;
    setAlwaysOnTop(nextPinned);
    if (!isTauriEnvironment()) return;
    void getCurrentWebviewWindow()
      .setAlwaysOnTop(nextPinned)
      .catch(() => {
        setAlwaysOnTop(!nextPinned);
      });
  }, [alwaysOnTop]);

  const handleCloseWindow = useCallback(() => {
    if (!isTauriEnvironment()) {
      window.close();
      return;
    }
    void getCurrentWebviewWindow().close().catch(() => {});
  }, []);

  const noopGenerating = useCallback(() => {}, []);
  const noopUnread = useCallback(() => {}, []);
  const claimNoop = useCallback(() => () => {}, []);

  return (
    <div
      data-popout-window="true"
      data-always-on-top={alwaysOnTop ? 'true' : undefined}
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--paper-elevated)] text-[var(--ink)]"
    >
      <PopoutTitleBar
        teamName={teamName}
        projectIcon={matchedProject?.icon}
        sessionTitle={sessionTitle}
        alwaysOnTop={alwaysOnTop}
        onFocusMain={handleFocusMain}
        onToggleAlwaysOnTop={handleToggleAlwaysOnTop}
        onClose={handleCloseWindow}
      />

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {isSidecarReady ? (
          <TabProvider
            tabId={tabId}
            agentDir={resolvedAgentDir}
            sessionId={sessionId}
            sessionTitle={sessionTitle}
            sidecarConfigDisposition="adopt"
            isActive={true}
            onGeneratingChange={noopGenerating}
            onTitleChange={handleTitleChange}
            onUnreadChange={noopUnread}
            onSessionIdChange={handleSessionIdChange}
            claimSessionOpeningTransition={claimNoop}
          >
            <Suspense fallback={<ChatBootOverlay />}>
              <Chat
                hideHeader={true}
                windowPresentation={windowPresentation}
                sidecarConfigDisposition="adopt"
                sessionTitle={sessionTitle}
                onRenameSession={handleRenameSession}
              />
            </Suspense>
          </TabProvider>
        ) : (
          <ChatBootOverlay show error={bootError} onRetry={handleRetryBoot} />
        )}
      </div>
    </div>
  );
}
