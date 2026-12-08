import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  getSessionDetails,
  updateSession,
  type SessionMetadata,
} from '@/api/sessionClient';
import ChatBootOverlay from '@/components/ChatBootOverlay';
import PopoutTitleBar from '@/components/popout/PopoutTitleBar';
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
import { workspacePathsEqual } from '../../../shared/workspacePath';

const Chat = lazy(() => import('@/pages/Chat'));

interface PopoutSessionAppProps {
  params: PopoutWindowParams;
  windowLabel?: string;
}

function getWorkspaceLeafName(path: string | undefined): string {
  if (!path) return '';
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) ?? path;
}

export default function PopoutSessionApp({
  params,
  windowLabel,
}: PopoutSessionAppProps) {
  const { t } = useTranslation('chat');
  const { projects } = useConfig();

  const [sessionId, setSessionId] = useState(params.sessionId);
  const [sessionMeta, setSessionMeta] = useState<SessionMetadata | null>(null);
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
        if (!cancelled && meta) {
          setSessionMeta(meta);
        }
      })
      .catch(() => {
        // Session metadata load failure falls back to URL params.
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  const resolvedAgentDir = useMemo(() => {
    if (sessionMeta?.agentDir) return sessionMeta.agentDir;
    if (params.agentDir) return params.agentDir;
    if (params.projectId) {
      const byId = projects.find((project) => project.id === params.projectId);
      if (byId?.path) return byId.path;
    }
    return '';
  }, [params.agentDir, params.projectId, projects, sessionMeta]);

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
    const bound = employeeState.records.find((emp) => emp.activeSessionId === sessionId);
    return bound?.name?.trim() || null;
  }, [employeeState, matchedProject?.id, sessionId]);

  const teamName = useMemo(
    () =>
      matchedProject?.displayName?.trim()
      || matchedProject?.name?.trim()
      || getWorkspaceLeafName(resolvedAgentDir),
    [matchedProject?.displayName, matchedProject?.name, resolvedAgentDir],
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

  const handleRenameSession = useCallback(
    (nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      setLiveTitle(trimmed);
      void updateSession(sessionId, { title: trimmed })
        .then((updated) => {
          if (updated) {
            setSessionMeta(updated);
          }
        })
        .catch(() => {});
    },
    [sessionId],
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
      className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--paper-elevated)] text-[var(--ink)]"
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
        {resolvedAgentDir ? (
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
          <ChatBootOverlay />
        )}
      </div>
    </div>
  );
}
