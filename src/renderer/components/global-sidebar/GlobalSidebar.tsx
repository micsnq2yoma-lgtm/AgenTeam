import { DispatchPanel } from '../DispatchPanel';
import { invoke } from '@tauri-apps/api/core';
import { isManagedTeamWorkspacePath, resolveManagedProjectsRoot } from '@/utils/managedWorkspace';
import { isSessionOwnerBlocker } from '@/utils/sessionOwnerBlocker';
import { selectUsableAgentWorkspaceRecords } from '../../../shared/agentWorkspaceIdentity';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import {
  AlertIcon,
  MemoryBrainIcon,
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  FolderOpenIcon,
  GanttIcon,
  GridIcon,
  LoaderIcon,
  PinIcon,
  PinOffIcon,
  RefreshIcon,
  UndoIcon,
  SlidersIcon,
  SquarePenIcon,
  StarIcon,
  TrashIcon,
  CloseIcon,
} from '@/components/icons';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { track } from '@/analytics';
import brandMark from '@/assets/brand/agenteam-mark.svg';
import ministerHeadMark from '@/assets/brand/minister-head.png';
import { deleteSession as deleteSessionById, getSessions, updateSession, type SessionMetadata } from '@/api/sessionClient';
import { resolveContinuationTail } from '../../../shared/sessionContinuation';
import {
  findDuplicateEmployeeInTeam,
  formatDuplicateEmployeeNameError,
} from '../../../shared/employeeName';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import type { RuntimeSource, RuntimeType } from '../../../shared/types/runtime';
import { createEmployee, type EmployeeRecord } from '@/config/services/employeeService';
import {
  provisionEmployeeSession,
  runtimePermissionForTemplate,
} from '@/features/team-templates/templateProvisioner';
import { SidebarBrandElectric } from './SidebarBrandElectric';
import {
  CreateTeamMemberModal,
  type CreateTeamMemberSubmitPayload,
} from './CreateTeamMemberModal';
import ConfirmDialog from '@/components/ConfirmDialog';
import { SidebarResizeHandle } from './SidebarResizeHandle';
import { APP_SHELL_POPOVER_CHROME } from '@/components/global-sidebar/appShellPopoverChrome';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import SessionStatsModal from '@/components/SessionStatsModal';
import SessionContextMenu from '@/components/SessionContextMenu';
import SessionTagBadge from '@/components/SessionTagBadge';
import { EmployeeCapsule, getSidebarTailMinWidthClass } from './EmployeeCapsule';
import {
  clampHoverPreviewPosition,
  notifyHoverPreviewOpened,
  SessionHoverPreviewCard,
  SIDEBAR_HOVER_PREVIEW_DELAY_MS,
  SIDEBAR_HOVER_PREVIEW_LEAVE_GRACE_MS,
  subscribeHoverPreviewPeer,
  type HoverPreviewPosition,
  type HoverPreviewRect,
  type HoverPreviewStatusTone,
} from './SessionHoverPreviewCard';
import { useEmployeeCapsules, type Capsule } from '@/api/employeeCapsules';
import { requestMatterFocus } from '@/features/project-management/matterFocus';
import TabActivityIndicator from '@/components/TabActivityIndicator';
import { useSessionActivity, type SessionActivity } from '@/hooks/useSessionActivity';
import { registerPassiveWorkspaceSessionDemand } from '@/hooks/taskCenterStore';
import Tip from '@/components/Tip';
import {
  ArchiveIcon,
  CapabilitiesIcon,
  ChevronRightIcon,
  ListFilterIcon,
  MoreIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
  TasksIcon,
  TeamIcon,
  MessageCircleIcon,
  FolderIcon,
} from '@/components/icons';
import { useToast } from '@/components/Toast';
import { NewAgentPanel } from '@/components/launcher';
import type { NewAgentCreatedMeta } from '@/components/launcher/NewAgentPanel';
import WorkspaceIcon from '@/components/launcher/WorkspaceIcon';
import { sortLauncherProjects } from '@/components/launcher/workspaceSort';
import { MenuItem } from '@/components/ui/MenuItem';
import { Popover } from '@/components/ui/Popover';
import { isLeaderEmployee } from './leaderEmployee';
import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
  isProjectActiveForUser,
  isProjectArchived,
  isProjectVisibleToUser,
  isSystemPresetProject,
  type Project,
} from '@/config/types';
import {
  getAgentById,
  setAgentEnabledForLifecycle,
  stopAgentChannelsForLifecycle,
} from '@/config/services/agentConfigService';
import {
  archiveProject,
  unarchiveProject,
} from '@/config/services/projectService';
import {
  getDefaultTeamLeaderRoleTitle,
  getDefaultTeamMemberRoleTitle,
  setSessionAsTeamLeader,
  unsetTeamLeader,
} from '@/config/services/teamLeaderService';
import { resolveTeamDisplayName } from '@/../shared/projectDisplayName';
import { useConfig } from '@/hooks/useConfig';
import {
  applyOptimisticEmployeeNameForSession,
  refreshEmployees,
  useDeletedEmployeeSessions,
  useEmployees,
} from '@/hooks/useEmployees';
import { toggleShowAutomationSessions, useShowAutomationSessions } from '@/hooks/useShowAutomationSessions';
import { useSessionDeletion } from '@/context/SessionDeletionContext';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useGlobalSidebarTaskCenterData, type SessionTag, type TaskCenterData } from '@/hooks/useTaskCenterData';
import { ensureWorkspaceSessions, resolveSessionTagsWithActivity } from '@/hooks/taskCenterStore';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';
import type { Tab, InitialMessage } from '@/types/tab';
import { isSupportedLocale } from '../../../shared/i18n';
import { isAutomationHistoryOrigin } from '../../../shared/session-origin';
import { normalizeWorkspacePathIdentity, workspacePathsEqual } from '../../../shared/workspacePath';
import {
  createTeamOwnershipContext,
  employeeTeamId,
  isSessionOwnedByTeam,
  projectIdentityIds,
} from '../../../shared/teamOwnership';
import {
  DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
  GLOBAL_SIDEBAR_BUTTON_TRANSITION_MS,
  GLOBAL_SIDEBAR_DRAG_TRANSITION_MS,
  getShowAutomationSessions,
  loadGlobalSidebarPreference,
  loadSidebarWorkspaceMode,
  pruneRemovedWorkspaceKeys,
  resolveGlobalSidebarMode,
  resolveSidebarWorkspaceModeForView,
  saveGlobalSidebarPreference,
  saveSidebarWorkspaceMode,
  resolveExpandedTeamCardKeys,
  resolveExpandedWorkspaceKeys,
  type GlobalSidebarPreferenceV1,
  type SidebarWorkspaceMode,
} from '@/utils/globalSidebarPreference';
import { isGroupPeer } from '../../../shared/imGroupPeer';
import { collectArchivedEmployeeSessionIds, isSessionVisible } from '@/utils/sessionVisibility';
import { countActiveRules } from '@/features/task-center/automationDisplay';
import { taskList } from '@/api/taskCenter';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isTauriEnvironment } from '@/utils/browserMock';
import { openSessionPopoutWindow } from '@/utils/popoutWindow';
import { formatTime, getSessionDisplayText } from '@/utils/taskCenterUtils';
import { getFullSessionDisplayText } from '@/utils/sessionDisplay';
import { copyPlainText } from '@/utils/clipboard';
import { OverflowNameTooltip } from '@/components/workspace-tree/OverflowNameTooltip';
import SidebarPluginIconStack from './SidebarPluginIconStack';
import AccountEntry from '@/features/account/AccountEntry';

/** A search hit inside an earlier continuation segment opens the chain tail. */
async function resolveSearchSessionTarget(session: SessionMetadata): Promise<SessionMetadata> {
  try {
    const all = await getSessions(session.agentDir, { includeContinued: true });
    const tailId = resolveContinuationTail(all, session.id);
    return all.find((item) => item.id === tailId) ?? session;
  } catch {
    return session;
  }
}

const loadHistorySearchOverlayContent = () => import('@/components/HistorySearchOverlayContent');
const HistorySearchOverlayContent = lazy(loadHistorySearchOverlayContent);
const WorkspaceConfigPanel = lazy(() => import('@/components/WorkspaceConfigPanel'));

const SESSION_PAGE_SIZE = 5;
export const SIDEBAR_HISTORY_FOLD_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const HISTORY_CLOCK_REFRESH_MS = 5 * 60 * 1000;
const AUTO_RAIL_QUERY = '(max-width: 1080px)';
const EMPTY_TAGS: SessionTag[] = [];
const WORKSPACE_BRANCH_TRANSITION_MS = 200;
const FLYOUT_FOCUS_ENTRY_SELECTOR = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function isPointerWithinBounds(
  bounds: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>,
  clientX: number,
  clientY: number,
): boolean {
  return bounds.right > bounds.left
    && bounds.bottom > bounds.top
    && clientX >= bounds.left
    && clientX < bounds.right
    && clientY >= bounds.top
    && clientY < bounds.bottom;
}

function sessionTime(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Sidebar-only order: pins first, then running sessions, then each partition's own canonical time. */
export function sortWorkspaceSessions(
  sessions: readonly SessionMetadata[],
  activity?: ReadonlyMap<string, SessionActivity>,
): SessionMetadata[] {
  return [...sessions].sort((a, b) => {
    const aPinned = Boolean(a.pinnedAt);
    const bPinned = Boolean(b.pinnedAt);
    if (aPinned !== bPinned) return bPinned ? 1 : -1;
    if (!aPinned && activity) {
      const aRunning = activity.get(a.id) === 'running';
      const bRunning = activity.get(b.id) === 'running';
      if (aRunning !== bRunning) return bRunning ? 1 : -1;
    }
    const primary = aPinned
      ? sessionTime(b.pinnedAt) - sessionTime(a.pinnedAt)
      : sessionTime(b.lastActiveAt) - sessionTime(a.lastActiveAt);
    if (primary !== 0) return primary;
    return a.id.localeCompare(b.id);
  });
}

export interface WorkspaceSessionPartition {
  recent: SessionMetadata[];
  earlier: SessionMetadata[];
}

function isLiveSidebarSession(
  activity: SessionActivity | undefined,
  tags: readonly SessionTag[] = EMPTY_TAGS,
  capsule?: Capsule,
): boolean {
  return activity === 'running' || activity === 'waiting_for_user'
    || capsule?.status === 'working' || capsule?.status === 'needs_you'
    || resolveSessionTagsWithActivity(tags, activity).some(tag => tag.type === 'background');
}

function visibleRecentSessions(
  sessions: SessionMetadata[],
  liveIds: ReadonlySet<string>,
  limit: number,
): SessionMetadata[] {
  if (sessions.length <= limit) return sessions;
  // Reserve live slots before taking idle rows, preserving the existing sort order.
  const liveCount = sessions.reduce((count, session) => count + Number(liveIds.has(session.id)), 0);
  const idleLimit = Math.max(0, limit - liveCount);
  let idleCount = 0;
  return sessions.filter(session => liveIds.has(session.id) || ++idleCount <= idleLimit);
}

export function isHistoricalSidebarSession(
  session: SessionMetadata,
  nowMs: number,
  options?: {
    activeSessionId?: string | null;
    activity?: ReadonlyMap<string, SessionActivity>;
    unreadNotificationCount?: number;
    hasActiveTabAttention?: boolean;
  },
): boolean {
  if (session.pinnedAt) return false;
  if (options?.activeSessionId && session.id === options.activeSessionId) return false;
  if (options?.hasActiveTabAttention) return false;
  if ((options?.unreadNotificationCount ?? 0) > 0) return false;
  const status = options?.activity?.get(session.id);
  // An unread completion must stay reachable until the user opens it.
  if (status === 'completed' || isLiveSidebarSession(status)) return false;
  const lastActiveMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : Number.NaN;
  if (!Number.isFinite(lastActiveMs)) return false;
  return nowMs - lastActiveMs > SIDEBAR_HISTORY_FOLD_AGE_MS;
}

export function partitionWorkspaceSessions(
  sessions: readonly SessionMetadata[],
  nowMs: number,
  options?: {
    activeSessionId?: string | null;
    activity?: ReadonlyMap<string, SessionActivity>;
    sessionNotificationBadgeCounts?: ReadonlyMap<string, number>;
    attentionSessionIds?: ReadonlySet<string>;
  },
): WorkspaceSessionPartition {
  const recent: SessionMetadata[] = [];
  const earlier: SessionMetadata[] = [];
  for (const session of sessions) {
    if (isHistoricalSidebarSession(session, nowMs, {
      activeSessionId: options?.activeSessionId,
      activity: options?.activity,
      unreadNotificationCount: options?.sessionNotificationBadgeCounts?.get(session.id) ?? 0,
      hasActiveTabAttention: options?.attentionSessionIds?.has(session.id) ?? false,
    })) {
      earlier.push(session);
    } else {
      recent.push(session);
    }
  }
  return { recent, earlier };
}

export type CapabilitySection = 'skills' | 'plugins' | 'mcp';

interface GlobalSidebarProps {
  tabs: readonly Tab[];
  activeTab: Tab | undefined;
  activeWorkspacePath: string | null;
  sessionNotificationBadgeCounts?: ReadonlyMap<string, number>;
  onNewTab: () => void;
  onOpenTaskCenter: () => void;
  /** 智能体团队: the pixel office of every project. */
  onOpenTeamOffice?: () => void;
  /** 智能体会议: resident multi-agent group chat. */
  onOpenMeeting?: () => void | boolean | Promise<void | boolean>;
  /** Switch back to 智能体会话 mode (leaves meeting view when currently on it). */
  onSwitchToChatMode?: () => void;
  /** 知识库: Launcher knowledge manager surface. */
  onOpenKnowledge?: () => void;
  /** 项目管理: Gantt / Kanban board & reminder workspace. */
  onOpenProjectManagement?: () => void;
  /** Dynamic badge count of active core project items visible in the default Project Management view. */
  projectManagementAlertCount?: number;
  /** Optional override for running scheduled tasks micro-indicator. */
  runningTaskCount?: number;
  /** Optional override for knowledge center document/item count micro-indicator. */
  knowledgeItemCount?: number;
  onOpenCapabilities: (section?: CapabilitySection) => void;
  onOpenSettings: () => void;
  /** 聊天机器人: its own page, not a Settings section. */
  onOpenBots?: () => void;
  onNewTaskInWorkspace?: (project: Project) => Promise<boolean> | boolean;
  onOpenWorkspace: (
    project: Project,
    initialMessage?: InitialMessage,
    entryIntent?: 'open_workspace' | 'workspace_init',
  ) => Promise<boolean>;
  onOpenSession: (session: SessionMetadata, project: Project) => Promise<boolean>;
  onBeforeRemoveProject?: (project: Project) => Promise<void>;
  onRenameSession: (sessionId: string, title: string) => Promise<SessionMetadata | null>;
  historyTagIntent?: { id: number; tag: string } | null;
  onHistoryTagIntentConsumed?: (id: number) => void;
  /** The single New Agent panel is owned here but opened from App-level entry
   *  points too (launcher workspace selector), so its open state is lifted. */
  newAgentPanelOpen: boolean;
  onNewAgentPanelOpenChange: (open: boolean) => void;
}

function useForcedRail(): boolean {
  const [forced, setForced] = useState(() => (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(AUTO_RAIL_QUERY).matches
  ));

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(AUTO_RAIL_QUERY);
    const onChange = (event: MediaQueryListEvent) => setForced(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return forced;
}

function useNestedInteractionCleanup(onOpenChange: (open: boolean) => void): void {
  const onOpenChangeRef = useRef(onOpenChange);
  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);
  useEffect(() => () => onOpenChangeRef.current(false), []);
}

interface SidebarNavButtonProps {
  icon: ReactNode;
  label: string;
  expanded: boolean;
  active?: boolean;
  disabled?: boolean;
  hasPopup?: 'menu';
  ariaExpanded?: boolean;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

/**
 * One 16px slot on the sidebar icon axis. At rest it shows the row's identity
 * (workspace avatar / group icon); on hover or keyboard focus the disclosure
 * chevron takes its place, so expandable rows do not spend a second leading
 * column on an arrow that only matters while pointing at the row.
 */
function SidebarDisclosureSlot({
  expanded,
  group,
  children,
}: {
  expanded: boolean;
  group: 'workspace' | 'archived';
  children: ReactNode;
}) {
  // Row hover reveals for the whole workspace row (including its actions);
  // keyboard focus reveals only via focus-visible on the toggle itself, so a
  // mouse click does not leave the avatar replaced by a chevron.
  const reveal = group === 'workspace'
    ? 'group-hover/workspace:opacity-100 group-focus-visible/disclosure:opacity-100'
    : 'group-hover/disclosure:opacity-100 group-focus-visible/disclosure:opacity-100';
  const conceal = group === 'workspace'
    ? 'group-hover/workspace:opacity-0 group-focus-visible/disclosure:opacity-0'
    : 'group-hover/disclosure:opacity-0 group-focus-visible/disclosure:opacity-0';
  return (
    <span className="relative flex h-4 w-4 shrink-0 items-center justify-center" data-global-sidebar-disclosure-slot>
      <span className={`flex items-center justify-center transition-opacity duration-150 motion-reduce:transition-none ${conceal}`}>
        {children}
      </span>
      <ChevronRightIcon
        className={`absolute inset-0 h-4 w-4 text-[var(--ink-muted)] opacity-0 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none ${reveal} ${expanded ? 'rotate-90' : ''}`}
        data-global-sidebar-disclosure-chevron
      />
    </span>
  );
}

function SidebarNavButton({
  icon,
  label,
  expanded,
  active,
  disabled,
  hasPopup,
  ariaExpanded,
  onClick,
}: SidebarNavButtonProps) {
  const button = (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-haspopup={hasPopup}
      aria-expanded={ariaExpanded}
      aria-current={active ? 'page' : undefined}
      aria-label={label}
      className={`global-sidebar-row relative flex items-center text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
        expanded ? 'h-8 w-full' : 'h-10 w-10'
      } ${
        active
          ? 'bg-[var(--selected-bg)] text-[var(--ink)]'
          : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
      } ${disabled ? 'cursor-not-allowed opacity-45' : ''}`}
      data-global-sidebar-nav-button
    >
      <span className="absolute left-3 flex h-4 w-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="global-sidebar-copy global-sidebar-nav-label global-sidebar-label min-w-0 truncate text-left" aria-hidden={!expanded}>
        {label}
      </span>
    </button>
  );
  return (
    <Tip
      label={label}
      position="right"
      disabled={expanded}
      className={`global-sidebar-nav-tip ${expanded ? 'w-full' : 'w-10'}`}
    >
      {button}
    </Tip>
  );
}

/**
 * Own one visual shell from the opening click through lazy-content readiness.
 * Suspense only swaps the interior, so the cold path cannot replay the
 * backdrop and panel entrance animations when the search content resolves.
 */
function HistorySearchOverlayFrame({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  useCloseLayer(() => {
    onClose();
    return true;
  }, 200);

  // This App-wide overlay is declared by GlobalSidebar, which precedes the
  // active Tab workspace in DOM order. WKWebView paints macOS overflow
  // scrollbars in a separate composited layer, so keeping the backdrop in that
  // earlier subtree lets a later Tab scrollbar overpaint it despite z-index.
  // Portalling the stable shell to body makes it a root-level, later paint
  // surface while preserving the same Suspense and close-layer lifetimes.
  return createPortal(
    <OverlayBackdrop
      onClose={onClose}
      className="z-[200]"
      style={{ animation: 'overlayFadeIn 140ms ease-out' }}
    >
      <div
        data-history-search-overlay-panel
        className="glass-panel flex h-[85vh] w-full max-w-5xl flex-col"
        style={{ padding: '2vh 2vw', animation: 'overlayPanelIn 160ms ease-out' }}
      >
        {children}
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}

function HistorySearchOverlayFallback({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('app');

  return (
    <>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-lg font-semibold text-[var(--ink)]">{t('historyOverlay.title')}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('historyOverlay.exitSearch')}
          className="rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>
      <div className="flex h-8 items-center justify-between gap-4">
        <div
          aria-hidden="true"
          className="flex items-center gap-1"
          data-history-search-fallback-filters
        >
          <span className="rounded-full bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)]">
            {t('historyOverlay.filters.all')}
          </span>
          <span className="rounded-full px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)]">
            {t('historyOverlay.filters.favorite')}
          </span>
        </div>
        <div
          className="flex h-full w-[30%] min-w-72 shrink-0 items-center justify-between gap-3 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 text-[var(--ink-muted)]/50"
          data-history-search-fallback-compact
        >
          <span className="truncate text-sm">{t('historyOverlay.searchPlaceholder')}</span>
          <SearchIcon className="h-3.5 w-3.5 shrink-0" />
        </div>
      </div>
      <div aria-busy="true" className="flex min-h-0 flex-1 items-center justify-center">
        <LoaderIcon className="h-4 w-4 animate-spin text-[var(--ink-muted)]/50" />
      </div>
    </>
  );
}

export default memo(function GlobalSidebar({
  tabs,
  activeTab,
  activeWorkspacePath,
  sessionNotificationBadgeCounts,
  onOpenTaskCenter,
  onOpenMeeting,
  onSwitchToChatMode,
  onOpenKnowledge,
  onOpenProjectManagement,
  projectManagementAlertCount = 0,
  runningTaskCount: runningTaskCountProp,
  onOpenCapabilities,
  onOpenSettings,
  onNewTaskInWorkspace,
  onOpenWorkspace,
  onOpenSession,
  onBeforeRemoveProject,
  onRenameSession,
  historyTagIntent,
  onHistoryTagIntentConsumed,
  newAgentPanelOpen,
  onNewAgentPanelOpenChange,
}: GlobalSidebarProps) {
  const { t, i18n } = useTranslation('app');
  const { t: tLauncher } = useTranslation('launcher');
  const toast = useToast();
  const deleteSession = useSessionDeletion();
  const toastRef = useRef(toast);
  useEffect(() => {
    toastRef.current = toast;
  }, [toast]);
  const {
    config,
    projects,
    isLoading: projectsLoading,
    error: projectsError,
    addProject,
    removeProject,
    patchProject,
    touchProject,
    refreshConfig,
  } = useConfig();
  const { openPathExternal } = useWorkspaceFileService(null);
  const forceRail = useForcedRail();
  const [preference, setPreference] = useState<GlobalSidebarPreferenceV1>(() => {
    if (typeof window === 'undefined') return DEFAULT_GLOBAL_SIDEBAR_PREFERENCE;
    return loadGlobalSidebarPreference();
  });
  const preferenceRef = useRef(preference);
  const showAutomationSessions = useShowAutomationSessions();
  const [sessionLimits, setSessionLimits] = useState<Record<string, number>>({});
  const [earlierSessionLimits, setEarlierSessionLimits] = useState<Record<string, number>>({});
  const [expandedEarlierWorkspaces, setExpandedEarlierWorkspaces] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const employees = useEmployees();
  const previousEmployeeRefreshKeyRef = useRef(`${projects.length}:${activeTab?.id ?? ''}`);

  useEffect(() => {
    const nextKey = `${projects.length}:${activeTab?.id ?? ''}`;
    if (previousEmployeeRefreshKeyRef.current === nextKey) return;
    previousEmployeeRefreshKeyRef.current = nextKey;
    void refreshEmployees();
  }, [projects.length, activeTab?.id]);

  useEffect(() => {
    const handleTitleOrEmployeeChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; title?: string } | undefined>).detail;
      const renamedSessionId = detail?.sessionId?.trim();
      const renamedTitle = detail?.title?.trim();
      if (renamedSessionId && renamedTitle) {
        applyOptimisticEmployeeNameForSession(renamedSessionId, renamedTitle);
      }
      void refreshEmployees({ force: true });
    };
    window.addEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, handleTitleOrEmployeeChanged);
    return () => {
      window.removeEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, handleTitleOrEmployeeChanged);
    };
  }, []);

  const handleRenameSession = useCallback(
    (sessionId: string, title: string): Promise<SessionMetadata | null> => {
      const promise = onRenameSession(sessionId, title);
      void promise
        .then((updated) => {
          if (!updated) return;
          const nextTitle = updated.title?.trim() || title.trim();
          if (nextTitle) {
            applyOptimisticEmployeeNameForSession(sessionId, nextTitle);
          }
          void refreshEmployees({ force: true });
        })
        .catch(() => {
          // Rejection is handled by the caller dialog; avoid unhandled rejection here.
        });
      return promise;
    },
    [onRenameSession],
  );

  useEffect(() => {
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, HISTORY_CLOCK_REFRESH_MS);
    return () => window.clearInterval(interval);
  }, []);
  const [searchOpen, setSearchOpen] = useState(false);
  const [flyoutOpen, setFlyoutOpen] = useState(false);
  const previousActiveTabIdRef = useRef(activeTab?.id ?? null);
  const activeTabIdRef = useRef(activeTab?.id ?? null);
  activeTabIdRef.current = activeTab?.id ?? null;
  const resourceSurfaceInteractionGenerationRef = useRef(0);
  const openNestedLayerKeysRef = useRef(new Set<string>());
  const flyoutTriggerRef = useRef<HTMLButtonElement | null>(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const flyoutPointerInsideRef = useRef(false);
  const flyoutTriggerPointerInsideRef = useRef(false);
  const childLayerReturnFocusRef = useRef<HTMLElement | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [recentlyCreatedWorkspaceKey, setRecentlyCreatedWorkspaceKey] = useState<string | null>(null);
  const [projectToRemove, setProjectToRemove] = useState<Project | null>(null);
  const [deleteManagedFolder, setDeleteManagedFolder] = useState(true);
  const [managedProjectsRoot, setManagedProjectsRoot] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void resolveManagedProjectsRoot().then((root) => {
      if (!cancelled) setManagedProjectsRoot(root);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const [agentWorkspacePath, setAgentWorkspacePath] = useState<string | null>(null);
  const [pendingDeleteSession, setPendingDeleteSession] = useState<SessionMetadata | null>(null);
  const [statsSession, setStatsSession] = useState<SessionMetadata | null>(null);
  const [createMemberProject, setCreateMemberProject] = useState<Project | null>(null);
  const activeView = activeTab?.view;
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  const [workspaceMode, setWorkspaceMode] = useState<SidebarWorkspaceMode>(() => (
    activeView !== undefined
      ? resolveSidebarWorkspaceModeForView(activeView)
      : loadSidebarWorkspaceMode()
  ));
  const workspaceModeRef = useRef(workspaceMode);
  workspaceModeRef.current = workspaceMode;
  const prevActiveViewRef = useRef<string | undefined>(activeView);
  const modeToggleSeqRef = useRef(0);
  const [isModeFlipping, setIsModeFlipping] = useState(false);
  const modeFlipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerModeFlip = useCallback(() => {
    setIsModeFlipping(true);
    if (modeFlipTimerRef.current !== null) clearTimeout(modeFlipTimerRef.current);
    modeFlipTimerRef.current = setTimeout(() => {
      setIsModeFlipping(false);
      modeFlipTimerRef.current = null;
    }, 620);
  }, []);
  useEffect(() => () => {
    if (modeFlipTimerRef.current !== null) clearTimeout(modeFlipTimerRef.current);
  }, []);
  useEffect(() => {
    if (activeView === undefined) return;
    const derivedMode = resolveSidebarWorkspaceModeForView(activeView);
    if (prevActiveViewRef.current === activeView) {
      // Reconcile stale persisted mode on startup when the real active tab disagrees.
      if (loadSidebarWorkspaceMode() !== derivedMode) {
        saveSidebarWorkspaceMode(derivedMode);
      }
      return;
    }
    prevActiveViewRef.current = activeView;
    modeToggleSeqRef.current += 1;
    if (workspaceModeRef.current === derivedMode) return;
    workspaceModeRef.current = derivedMode;
    setWorkspaceMode(derivedMode);
    saveSidebarWorkspaceMode(derivedMode);
    triggerModeFlip();
  }, [activeView, triggerModeFlip]);
  const [searchExpandedWorkspaceKey, setSearchExpandedWorkspaceKey] = useState<string | null>(null);
  const pinInFlightRef = useRef(new Set<string>());
  const archiveInFlightRef = useRef(new Set<string>());
  const childLayerOpen = newAgentPanelOpen
    || projectToRemove !== null
    || agentWorkspacePath !== null
    || pendingDeleteSession !== null
    || statsSession !== null
    || createMemberProject !== null;
  const childLayerOpenRef = useRef(childLayerOpen);
  childLayerOpenRef.current = childLayerOpen;
  const previousChildLayerOpenRef = useRef(childLayerOpen);

  const updatePreference = useCallback((update: (current: GlobalSidebarPreferenceV1) => GlobalSidebarPreferenceV1) => {
    // This event/effect commit path is the sole sidebar-layout preference writer.
    // Advance the transaction ref synchronously so batched actions merge the latest
    // choice; storage IO must never run inside a replayable React state updater.
    // Always merge the authoritative `showAutomationSessions` value from the
    // shared store so sidebar layout writes never clobber toggles from other views.
    const next = update(preferenceRef.current);
    if (next === preferenceRef.current) return true;
    preferenceRef.current = next;
    setPreference(next);
    try {
      return saveGlobalSidebarPreference(window.localStorage, {
        ...next,
        showAutomationSessions: getShowAutomationSessions(),
      });
    } catch (error) {
      console.warn('[GlobalSidebar] Sidebar storage is unavailable:', error);
      return false;
    }
  }, []);

  const sortedProjects = useMemo(
    () => sortLauncherProjects(selectUsableAgentWorkspaceRecords(projects, []).projects.filter(isProjectVisibleToUser)),
    [projects],
  );
  const activeProjects = useMemo(
    () => sortedProjects.filter(isProjectActiveForUser),
    [sortedProjects],
  );
  const archivedProjects = useMemo(
    () => sortedProjects
      .filter(isProjectArchived)
      .sort((a, b) => (Date.parse(b.archivedAt ?? '') || 0) - (Date.parse(a.archivedAt ?? '') || 0)),
    [sortedProjects],
  );
  const activeWorkspacePaths = useMemo(
    () => activeProjects.map((project) => project.path),
    [activeProjects],
  );
  const withSearchExpandedKey = useCallback((baseKeys: string[]) => {
    if (!searchExpandedWorkspaceKey) return baseKeys;
    if (baseKeys.includes(searchExpandedWorkspaceKey)) return baseKeys;
    const validKeySet = new Set(activeWorkspacePaths.map(normalizeWorkspacePathIdentity));
    if (!validKeySet.has(searchExpandedWorkspaceKey)) return baseKeys;
    return [...baseKeys, searchExpandedWorkspaceKey];
  }, [activeWorkspacePaths, searchExpandedWorkspaceKey]);
  const chatExpandedWorkspaceKeys = useMemo(
    () => withSearchExpandedKey(resolveExpandedWorkspaceKeys(preference, activeWorkspacePaths)),
    [activeWorkspacePaths, preference, withSearchExpandedKey],
  );
  const meetingExpandedWorkspaceKeys = useMemo(
    () => withSearchExpandedKey(resolveExpandedTeamCardKeys(preference, activeWorkspacePaths)),
    [activeWorkspacePaths, preference, withSearchExpandedKey],
  );
  const taskCenterData = useGlobalSidebarTaskCenterData(activeWorkspacePaths, searchOpen);
  const activity = useSessionActivity();
  const needsActivityWorkspaceMetadata = useMemo(() => {
    const known = new Set(taskCenterData.sessions.map((session) => session.id));
    for (const tab of tabs) {
      if (tab.view === 'chat' && tab.sessionId) known.add(tab.sessionId);
    }
    return [...activity].some(
      ([id, status]) => status !== 'error' && !known.has(id),
    );
  }, [activity, tabs, taskCenterData.sessions]);

  useEffect(() => {
    if (!needsActivityWorkspaceMetadata) return;
    // Collapsed projects can have no history loaded yet. Demand their metadata
    // through the existing store until every active Session can be placed.
    const release = activeProjects.map((project) => registerPassiveWorkspaceSessionDemand(project.path));
    return () => release.forEach((dispose) => dispose());
  }, [activeProjects, needsActivityWorkspaceMetadata]);

  useEffect(() => {
    if (projectsLoading) return;
    updatePreference((current) => pruneRemovedWorkspaceKeys(current, activeProjects.map((project) => project.path)));
  }, [activeProjects, projectsLoading, updatePreference]);

  const effectiveMode = resolveGlobalSidebarMode(preference.preferredMode, forceRail);
  const expanded = effectiveMode === 'expanded';
  const [sidebarMotion, setSidebarMotion] = useState<'expand' | 'collapse' | null>(null);
  const [motionSource, setMotionSource] = useState<'button' | 'drag'>('button');
  const [isDragActive, setIsDragActive] = useState(false);
  const [expandedWorkspaceMounted, setExpandedWorkspaceMounted] = useState(expanded);
  const handleResizeStart = useCallback(() => {
    setMotionSource('drag');
    setSidebarMotion(null);
  }, []);
  useEffect(() => {
    if (forceRail) setMotionSource('button');
  }, [forceRail]);
  const handleWidthCommit = useCallback((expandedWidth: number) => {
    const saved = updatePreference((current) => ({ ...current, expandedWidth }));
    if (!saved) toastRef.current.warning(t('globalSidebar.resizeSaveFailed'));
  }, [t, updatePreference]);
  const handleDragCollapse = useCallback(() => {
    if (forceRail) return;
    setMotionSource('drag');
    setSidebarMotion(null);
    updatePreference((current) => (
      current.preferredMode === 'rail' ? current : { ...current, preferredMode: 'rail' }
    ));
  }, [forceRail, updatePreference]);
  const handleDragExpand = useCallback((expandedWidth: number) => {
    if (forceRail) return;
    setMotionSource('drag');
    setSidebarMotion(null);
    updatePreference((current) => ({
      ...current,
      preferredMode: 'expanded',
      expandedWidth,
    }));
  }, [forceRail, updatePreference]);

  useEffect(() => {
    if (expanded || isDragActive) {
      setExpandedWorkspaceMounted(true);
      return;
    }
    if (openNestedLayerKeysRef.current.size > 0 || childLayerOpenRef.current) {
      setExpandedWorkspaceMounted(false);
      return;
    }
    const durationMs = motionSource === 'drag'
      ? GLOBAL_SIDEBAR_DRAG_TRANSITION_MS
      : GLOBAL_SIDEBAR_BUTTON_TRANSITION_MS;
    const timeout = window.setTimeout(() => {
      setExpandedWorkspaceMounted(false);
    }, durationMs);
    return () => window.clearTimeout(timeout);
  }, [expanded, isDragActive, motionSource]);

  const clearFlyoutTimers = useCallback(() => {
    if (openTimerRef.current) clearTimeout(openTimerRef.current);
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    openTimerRef.current = null;
    closeTimerRef.current = null;
  }, []);

  useEffect(() => clearFlyoutTimers, [clearFlyoutTimers]);

  const openFlyoutNow = useCallback(() => {
    clearFlyoutTimers();
    setSearchOpen(false);
    resourceSurfaceInteractionGenerationRef.current += 1;
    setFlyoutOpen(true);
  }, [clearFlyoutTimers]);

  const scheduleFlyoutOpen = useCallback(() => {
    if (expanded || flyoutOpen) return;
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    openTimerRef.current = setTimeout(() => {
      setSearchOpen(false);
      resourceSurfaceInteractionGenerationRef.current += 1;
      setFlyoutOpen(true);
    }, 125);
  }, [expanded, flyoutOpen]);

  const scheduleFlyoutClose = useCallback(() => {
    if (expanded) return;
    if (openTimerRef.current) clearTimeout(openTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      if (openNestedLayerKeysRef.current.size > 0 || childLayerOpenRef.current) return;
      const flyout = flyoutRef.current;
      if (!flyout || typeof document === 'undefined') return;
      if (flyoutPointerInsideRef.current || flyoutTriggerPointerInsideRef.current) return;
      const active = document.activeElement;
      if (active && (flyout.contains(active) || flyoutTriggerRef.current?.contains(active))) return;
      setFlyoutOpen(false);
    }, 220);
  }, [expanded]);

  const handleFlyoutPointerLeave = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = flyoutRef.current?.getBoundingClientRect();
    if (bounds && isPointerWithinBounds(bounds, event.clientX, event.clientY)) {
      flyoutPointerInsideRef.current = true;
      clearFlyoutTimers();
      return;
    }
    flyoutPointerInsideRef.current = false;
    scheduleFlyoutClose();
  }, [clearFlyoutTimers, scheduleFlyoutClose]);

  const handleFlyoutPointerEnter = useCallback(() => {
    flyoutPointerInsideRef.current = true;
    clearFlyoutTimers();
  }, [clearFlyoutTimers]);

  const handleFlyoutTriggerPointerEnter = useCallback(() => {
    flyoutTriggerPointerInsideRef.current = true;
    scheduleFlyoutOpen();
  }, [scheduleFlyoutOpen]);

  const handleFlyoutTriggerPointerLeave = useCallback(() => {
    flyoutTriggerPointerInsideRef.current = false;
    scheduleFlyoutClose();
  }, [scheduleFlyoutClose]);

  const handleFlyoutTriggerFocus = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    if (event.relatedTarget && flyoutRef.current?.contains(event.relatedTarget as Node)) {
      clearFlyoutTimers();
      return;
    }
    openFlyoutNow();
  }, [clearFlyoutTimers, openFlyoutNow]);

  const handleNestedInteractionChange = useCallback((key: string, open: boolean) => {
    if (open) openNestedLayerKeysRef.current.add(key);
    else openNestedLayerKeysRef.current.delete(key);
    if (!open) scheduleFlyoutClose();
  }, [scheduleFlyoutClose]);

  useEffect(() => {
    const wasOpen = previousChildLayerOpenRef.current;
    previousChildLayerOpenRef.current = childLayerOpen;
    if (childLayerOpen && closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    } else if (wasOpen && !childLayerOpen) {
      scheduleFlyoutClose();
    }
  }, [childLayerOpen, scheduleFlyoutClose]);

  const closeFlyout = useCallback((restoreFocus = false) => {
    clearFlyoutTimers();
    openNestedLayerKeysRef.current.clear();
    flyoutPointerInsideRef.current = false;
    flyoutTriggerPointerInsideRef.current = false;
    resourceSurfaceInteractionGenerationRef.current += 1;
    setFlyoutOpen(false);
    if (restoreFocus) flyoutTriggerRef.current?.focus();
  }, [clearFlyoutTimers]);

  useEffect(() => {
    const activeTabId = activeTab?.id ?? null;
    const activeTabChanged = previousActiveTabIdRef.current !== activeTabId;
    previousActiveTabIdRef.current = activeTabId;
    if (!activeTabChanged) return;
    setSearchOpen(false);
    closeFlyout();
  }, [activeTab?.id, closeFlyout]);

  useCloseLayer(() => {
    if (!flyoutOpen) return false;
    closeFlyout(true);
    return true;
  }, flyoutOpen ? 240 : -1);

  useEffect(() => {
    if (expanded && flyoutOpen) closeFlyout();
  }, [closeFlyout, expanded, flyoutOpen]);

  const handleToggleMode = useCallback(() => {
    if (forceRail) return;
    setMotionSource('button');
    setSidebarMotion(expanded ? 'collapse' : 'expand');
    updatePreference((current) => ({
      ...current,
      preferredMode: current.preferredMode === 'expanded' ? 'rail' : 'expanded',
    }));
  }, [expanded, forceRail, updatePreference]);

  useEffect(() => {
    if (forceRail) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event) || event.altKey || event.shiftKey) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'b') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      event.preventDefault();
      handleToggleMode();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [forceRail, handleToggleMode]);

  const handleSelectWorkspaceMode = useCallback((nextMode: SidebarWorkspaceMode) => {
    if (workspaceModeRef.current === nextMode) {
      if (nextMode === 'meeting' && activeViewRef.current !== 'meeting') {
        void onOpenMeeting?.();
      } else if (nextMode === 'chat' && activeViewRef.current === 'meeting') {
        onSwitchToChatMode?.();
      }
      return;
    }
    const toggleSeq = modeToggleSeqRef.current + 1;
    modeToggleSeqRef.current = toggleSeq;
    workspaceModeRef.current = nextMode;
    setWorkspaceMode(nextMode);
    saveSidebarWorkspaceMode(nextMode);
    triggerModeFlip();
    if (nextMode === 'meeting') {
      const rollbackIfStaleFailure = () => {
        if (modeToggleSeqRef.current !== toggleSeq) return;
        if (activeViewRef.current === 'meeting') return;
        workspaceModeRef.current = 'chat';
        setWorkspaceMode('chat');
        saveSidebarWorkspaceMode('chat');
        triggerModeFlip();
      };
      const outcome = onOpenMeeting?.();
      if (outcome === false) {
        rollbackIfStaleFailure();
      } else if (outcome && typeof (outcome as Promise<void | boolean>).then === 'function') {
        void (outcome as Promise<void | boolean>).then(
          (opened) => {
            if (opened === false) rollbackIfStaleFailure();
          },
          () => {
            rollbackIfStaleFailure();
          },
        );
      }
    } else {
      onSwitchToChatMode?.();
    }
  }, [onOpenMeeting, onSwitchToChatMode, triggerModeFlip]);

  const handleToggleWorkspaceMode = useCallback(() => {
    const nextMode: SidebarWorkspaceMode = workspaceMode === 'chat' ? 'meeting' : 'chat';
    handleSelectWorkspaceMode(nextMode);
  }, [handleSelectWorkspaceMode, workspaceMode]);

  const handleToggleWorkspace = useCallback((project: Project) => {
    const key = normalizeWorkspacePathIdentity(project.path);
    if (workspaceMode === 'chat') {
      if (searchExpandedWorkspaceKey === key) {
        setSearchExpandedWorkspaceKey(null);
      }
      updatePreference((current) => {
        const collapsed = new Set(current.collapsedWorkspaceKeys);
        if (collapsed.has(key)) collapsed.delete(key);
        else collapsed.add(key);
        return { ...current, collapsedWorkspaceKeys: [...collapsed] };
      });
      return;
    }
    const wasSearchExpandedOnly =
      searchExpandedWorkspaceKey === key
      && !(preferenceRef.current.expandedTeamCardKeys ?? []).includes(key);
    if (searchExpandedWorkspaceKey === key) {
      setSearchExpandedWorkspaceKey(null);
    }
    if (wasSearchExpandedOnly) {
      // Collapsing a search-auto-expanded team restores the persisted collapsed state.
      return;
    }
    updatePreference((current) => {
      const keys = new Set(current.expandedTeamCardKeys ?? []);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      return { ...current, expandedTeamCardKeys: [...keys] };
    });
  }, [searchExpandedWorkspaceKey, updatePreference, workspaceMode]);

  const rememberChildLayerOrigin = useCallback((origin?: HTMLElement | null) => {
    childLayerReturnFocusRef.current = origin ?? flyoutTriggerRef.current;
  }, []);

  const restoreChildLayerFocus = useCallback(() => {
    const target = childLayerReturnFocusRef.current;
    childLayerReturnFocusRef.current = null;
    if (target?.isConnected) target.focus();
    else flyoutTriggerRef.current?.focus();
  }, []);

  const handleLoadMore = useCallback((project: Project, total: number, visible: number) => {
    const key = normalizeWorkspacePathIdentity(project.path);
    setSessionLimits((current) => ({
      ...current,
      [key]: Math.min(visible + SESSION_PAGE_SIZE, total),
    }));
  }, []);

  const handleToggleEarlier = useCallback((project: Project) => {
    const key = normalizeWorkspacePathIdentity(project.path);
    setExpandedEarlierWorkspaces((current) => ({
      ...current,
      [key]: !current[key],
    }));
  }, []);

  const handleLoadMoreEarlier = useCallback((project: Project, total: number) => {
    const key = normalizeWorkspacePathIdentity(project.path);
    setEarlierSessionLimits((current) => ({
      ...current,
      [key]: Math.min((current[key] ?? SESSION_PAGE_SIZE) + SESSION_PAGE_SIZE, total),
    }));
  }, []);

  const handleOpenNewAgentPanel = useCallback((origin?: HTMLElement | null) => {
    // Same child-layer contract as the other sidebar dialogs: return focus to
    // the entry inside the flyout so it stays open and the new row is visible.
    rememberChildLayerOrigin(origin);
    onNewAgentPanelOpenChange(true);
  }, [onNewAgentPanelOpenChange, rememberChildLayerOrigin]);

  // The created-row flash is a one-shot cue; clear it after the CSS animation.
  useEffect(() => {
    if (!recentlyCreatedWorkspaceKey) return;
    const timer = setTimeout(() => setRecentlyCreatedWorkspaceKey(null), 1600);
    return () => clearTimeout(timer);
  }, [recentlyCreatedWorkspaceKey]);

  const handleOpenTaskCenter = useCallback(() => {
    track('task_center_open', {});
    onOpenTaskCenter();
  }, [onOpenTaskCenter]);

  const handleTogglePin = useCallback(async (project: Project) => {
    if (isProjectArchived(project) || pinInFlightRef.current.has(project.id)) return;
    pinInFlightRef.current.add(project.id);
    try {
      const latest = projects.find((candidate) => candidate.id === project.id) ?? project;
      await patchProject(project.id, { pinnedAt: latest.pinnedAt ? undefined : new Date().toISOString() });
    } catch (error) {
      console.error('[GlobalSidebar] Failed to toggle workspace pin:', error);
      toastRef.current.warning(tLauncher('toasts.pinFailed'));
    } finally {
      pinInFlightRef.current.delete(project.id);
    }
  }, [patchProject, projects, tLauncher]);

  const handleArchive = useCallback(async (project: Project) => {
    if (archiveInFlightRef.current.has(project.id)) return;
    archiveInFlightRef.current.add(project.id);
    try {
      const latest = projects.find((candidate) => candidate.id === project.id) ?? project;
      const agent = latest.agentId ? getAgentById(config, latest.agentId) : undefined;
      const wasEnabled = agent?.enabled === true;
      const archived = await archiveProject(latest.id, { agentEnabledBeforeArchive: wasEnabled });
      if (!archived) throw new Error(`Project ${latest.id} not found`);
      if (agent && wasEnabled) await setAgentEnabledForLifecycle(agent.id, false);
      if (agent) await stopAgentChannelsForLifecycle(agent);
      await refreshConfig();
      toastRef.current.success(tLauncher('toasts.workspaceArchived'));
    } catch (error) {
      console.error('[GlobalSidebar] Failed to archive workspace:', error);
      toastRef.current.warning(tLauncher('toasts.archiveFailed'));
    } finally {
      archiveInFlightRef.current.delete(project.id);
    }
  }, [config, projects, refreshConfig, tLauncher]);

  const handleUnarchive = useCallback(async (project: Project) => {
    if (archiveInFlightRef.current.has(project.id)) return;
    archiveInFlightRef.current.add(project.id);
    try {
      const latest = projects.find((candidate) => candidate.id === project.id) ?? project;
      const shouldRestoreAgent = latest.archivedAgentEnabledBeforeArchive === true;
      const restored = await unarchiveProject(latest.id);
      if (!restored) throw new Error(`Project ${latest.id} not found`);
      if (shouldRestoreAgent && latest.agentId) {
        try {
          await setAgentEnabledForLifecycle(latest.agentId, true);
        } catch (error) {
          await archiveProject(latest.id, {
            archivedAtIso: latest.archivedAt,
            agentEnabledBeforeArchive: true,
          });
          throw error;
        }
      }
      await refreshConfig();
      toastRef.current.success(tLauncher('toasts.workspaceUnarchived'));
    } catch (error) {
      console.error('[GlobalSidebar] Failed to unarchive workspace:', error);
      toastRef.current.warning(tLauncher('toasts.unarchiveFailed'));
    } finally {
      archiveInFlightRef.current.delete(project.id);
    }
  }, [projects, refreshConfig, tLauncher]);

  const handleOpenFolder = useCallback(async (project: Project) => {
    try {
      await openPathExternal({ fullPath: project.path, workspace: project.path });
    } catch (error) {
      console.error('[GlobalSidebar] Failed to open workspace folder:', error);
      toastRef.current.error(tLauncher('toasts.openFolderFailed'));
    }
  }, [openPathExternal, tLauncher]);

  const canDeleteManagedFolder = Boolean(
    projectToRemove
      && !isSystemPresetProject(projectToRemove)
      && isManagedTeamWorkspacePath(projectToRemove.path, managedProjectsRoot),
  );

  const handleConfirmRemoveProject = useCallback(async () => {
    if (!projectToRemove) return;
    const target = projectToRemove;
    const shouldDeleteLocalFolder =
      !isSystemPresetProject(target)
      && isManagedTeamWorkspacePath(target.path, managedProjectsRoot)
      && deleteManagedFolder;

    setProjectToRemove(null);
    try {
      const agent = target.agentId ? getAgentById(config, target.agentId) : undefined;
      if (agent) {
        await stopAgentChannelsForLifecycle(agent).catch(() => {});
      }
      if (onBeforeRemoveProject) {
        await onBeforeRemoveProject(target).catch(() => {});
      }
      // "Remove from list" keeps local data so a later re-import can restore
      // the original Project/Agent identity; managed folder deletion starts
      // fresh and must not reuse the dead team's identity.
      await removeProject(target.id, { preserveIdentity: !shouldDeleteLocalFolder });
      if (shouldDeleteLocalFolder) {
        try {
          await invoke('cmd_remove_bot_workspace', {
            workspacePath: target.path,
            teamAgentId: target.agentId ?? target.id,
          });
        } catch (error) {
          console.error('[GlobalSidebar] Failed to clean up managed team folder:', error);
          toastRef.current.warning(tLauncher('toasts.removeWorkspaceFolderFailed'));
        }
      }
    } finally {
      restoreChildLayerFocus();
    }
  }, [
    config,
    deleteManagedFolder,
    managedProjectsRoot,
    onBeforeRemoveProject,
    projectToRemove,
    removeProject,
    restoreChildLayerFocus,
    tLauncher,
  ]);

  const [createTeamPickerOpen, setCreateTeamPickerOpen] = useState(false);
  const createTeamPickerRef = useRef<HTMLDivElement | null>(null);
  const createSessionBtnRef = useRef<HTMLButtonElement | null>(null);
  const creatingDefaultTeamRef = useRef(false);

  const defaultCreateTeam = useMemo<Project | null>(() => {
    if (activeProjects.length === 0) return null;
    if (activeWorkspacePath) {
      const activeMatch = activeProjects.find((project) => workspacePathsEqual(project.path, activeWorkspacePath));
      if (activeMatch) return activeMatch;
    }
    const configuredDefault = config?.defaultWorkspacePath;
    if (configuredDefault) {
      const configuredMatch = activeProjects.find((project) => workspacePathsEqual(project.path, configuredDefault));
      if (configuredMatch) return configuredMatch;
    }
    return activeProjects[0] ?? null;
  }, [activeProjects, activeWorkspacePath, config?.defaultWorkspacePath]);

  const defaultCreateTeamName = defaultCreateTeam
    ? resolveTeamDisplayName({ project: defaultCreateTeam })
    : t('globalSidebar.defaultTeamFallback');

  const [activeRuleCount, setActiveRuleCount] = useState(0);
  const runningTaskCount = Math.max(0, runningTaskCountProp ?? activeRuleCount);
  useEffect(() => {
    if (runningTaskCountProp !== undefined || !isTauriEnvironment()) return;
    const controller = new AbortController();
    let sequence = 0;
    const refresh = () => {
      const request = ++sequence;
      void taskList({}).then(tasks => {
        if (!controller.signal.aborted && request === sequence) setActiveRuleCount(countActiveRules(tasks));
      }).catch(() => {});
    };
    window.addEventListener('automation-rules-changed', refresh, { signal: controller.signal });
    for (const event of ['task:created', 'task:updated', 'task:deleted', 'task:status-changed']) {
      void listenWithCleanup(event, refresh, controller.signal);
    }
    refresh();
    return () => controller.abort();
  }, [runningTaskCountProp]);

  useEffect(() => {
    if (!createTeamPickerOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        createTeamPickerRef.current?.contains(target)
        || createSessionBtnRef.current?.contains(target)
      ) {
        return;
      }
      setCreateTeamPickerOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setCreateTeamPickerOpen(false);
        createSessionBtnRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [createTeamPickerOpen]);

  const handleNewTaskInWorkspace = useCallback(async (project: Project) => {
    const sourceActiveTabId = activeTabIdRef.current;
    const interactionGeneration = resourceSurfaceInteractionGenerationRef.current;
    const opened = onNewTaskInWorkspace
      ? await onNewTaskInWorkspace(project)
      : await onOpenWorkspace(project, undefined, 'open_workspace');
    if (opened) {
      void touchProject(project.id).catch(() => {});
      if (
        activeTabIdRef.current === sourceActiveTabId
        && resourceSurfaceInteractionGenerationRef.current === interactionGeneration
      ) {
        closeFlyout();
      }
    }
  }, [closeFlyout, onNewTaskInWorkspace, onOpenWorkspace, touchProject]);

  const handleCreateSessionInProject = useCallback(async (project: Project) => {
    setCreateTeamPickerOpen(false);
    if (workspaceModeRef.current !== 'chat') {
      handleSelectWorkspaceMode('chat');
    }
    await handleNewTaskInWorkspace(project);
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.FOCUS_LAUNCHER_INPUT));
  }, [handleNewTaskInWorkspace, handleSelectWorkspaceMode]);

  const handleCreateDefaultTeamAndSession = useCallback(async () => {
    if (creatingDefaultTeamRef.current) return;
    creatingDefaultTeamRef.current = true;
    try {
      const displayName = t('globalSidebar.defaultTeamFallback');
      const managedRoot = await resolveManagedProjectsRoot().catch(() => null);
      const baseRoot = managedRoot ? managedRoot.replace(/[\\/]+$/, '') : '/Users/me/.agenteam/projects';
      const separator = baseRoot.includes('\\') ? '\\' : '/';
      const destPath = `${baseRoot}${separator}default-team-${Date.now()}`;
      if (isTauriEnvironment()) {
        await invoke('cmd_prepare_team_folder', {
          destPath,
          adoptExisting: false,
          assistantTemplateId: DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
        });
      }
      const createdProject = await addProject(destPath, {
        displayName,
        templateId: DEFAULT_BUNDLED_WORKSPACE_TEMPLATE_ID,
        templateSource: 'builtin',
        agentDefaults: { permissionMode: 'fullAgency' },
      });
      if (createdProject) {
        await handleCreateSessionInProject(createdProject);
      }
    } catch (error) {
      console.error('[GlobalSidebar] Failed to auto-create default team:', error);
      toastRef.current.error(t('globalSidebar.createDefaultTeamFailed'));
    } finally {
      creatingDefaultTeamRef.current = false;
    }
  }, [addProject, handleCreateSessionInProject, t]);

  const handleCreateSessionClick = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    if (event.shiftKey && activeProjects.length > 0) {
      setCreateTeamPickerOpen((open) => !open);
      return;
    }
    setCreateTeamPickerOpen(false);
    if (defaultCreateTeam) {
      void handleCreateSessionInProject(defaultCreateTeam);
      return;
    }
    void handleCreateDefaultTeamAndSession();
  }, [activeProjects.length, defaultCreateTeam, handleCreateDefaultTeamAndSession, handleCreateSessionInProject]);

  const handleOpenWorkspace = useCallback(async (
    project: Project,
    initialMessage?: InitialMessage,
    entryIntent: 'open_workspace' | 'workspace_init' = 'open_workspace',
  ) => {
    const sourceActiveTabId = activeTabIdRef.current;
    const interactionGeneration = resourceSurfaceInteractionGenerationRef.current;
    const opened = await onOpenWorkspace(project, initialMessage, entryIntent);
    if (opened) {
      void touchProject(project.id).catch(() => {});
      if (
        activeTabIdRef.current === sourceActiveTabId
        && resourceSurfaceInteractionGenerationRef.current === interactionGeneration
      ) {
        closeFlyout();
      }
    }
  }, [closeFlyout, onOpenWorkspace, touchProject]);

  const handleOpenSession = useCallback(async (
    session: SessionMetadata,
    project: Project,
    resolveTarget?: (session: SessionMetadata) => Promise<SessionMetadata>,
  ) => {
    const sourceActiveTabId = activeTabIdRef.current;
    const interactionGeneration = resourceSurfaceInteractionGenerationRef.current;
    try {
      const target = resolveTarget ? await resolveTarget(session) : session;
      const opened = await onOpenSession(target, project);
      if (!opened) return;
      // A newly activated target already closes through the active-Tab
      // projection above. This success fallback covers same-Tab navigation,
      // where the authoritative active identity does not change. Correlate it
      // to the original interaction generation so an old ensure completion
      // cannot dismiss a flyout the user has since reopened.
      if (
        activeTabIdRef.current === sourceActiveTabId
        && resourceSurfaceInteractionGenerationRef.current === interactionGeneration
      ) {
        setSearchOpen(false);
        closeFlyout();
      }
      void touchProject(project.id).catch(() => {});
    } catch (error) {
      // Navigation rejection keeps the resource surface available for retry.
      console.error('[GlobalSidebar] Failed to open Session:', error);
    }
  }, [closeFlyout, onOpenSession, touchProject]);


  const handleRequestCreateMember = useCallback((project: Project, origin?: HTMLElement | null) => {
    rememberChildLayerOrigin(origin);
    setCreateMemberProject(project);
  }, [rememberChildLayerOrigin]);

  const handleCreateTeamMemberSubmit = useCallback(async (payload: CreateTeamMemberSubmitPayload) => {
    const project = createMemberProject;
    if (!project) return;
    const teamAgentId = project.agentId ?? project.id;
    const trimmedName = payload.name.trim();

    if (findDuplicateEmployeeInTeam(employees, projectIdentityIds(project), trimmedName)) {
      throw new Error(formatDuplicateEmployeeNameError(trimmedName));
    }

    const teamAgent = project.agentId ? getAgentById(config, project.agentId) : undefined;
    const rawTargetRuntime = payload.defaultTarget?.runtime?.trim() ?? '';
    const rawTargetProviderId = payload.defaultTarget?.providerId?.trim() ?? '';

    let effectiveRuntime: RuntimeType = 'builtin';
    let effectiveRuntimeSource: RuntimeSource | undefined;
    let effectiveProviderId = payload.defaultTarget?.providerId;
    let effectiveModel = payload.defaultTarget?.model;

    if (rawTargetRuntime === 'antigravity' || rawTargetProviderId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      effectiveRuntime = 'antigravity';
      effectiveRuntimeSource = 'system-cli';
    } else if (rawTargetRuntime === 'claude-code' || rawTargetProviderId === CLAUDE_CODE_CLI_PROVIDER_ID) {
      effectiveRuntime = 'claude-code';
      effectiveRuntimeSource = 'system-cli';
    } else if (rawTargetProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      effectiveRuntime = 'codex';
      effectiveRuntimeSource = 'managed-provider';
    } else if (rawTargetRuntime === 'codex' || rawTargetProviderId === SYSTEM_CODEX_PROVIDER_ID) {
      effectiveRuntime = 'codex';
      effectiveRuntimeSource = 'system-cli';
    } else if (!payload.defaultTarget) {
      const agentRuntime = teamAgent?.runtime;
      const agentProviderId = teamAgent?.providerId?.trim() ?? '';
      const agentManagedCodex =
        agentProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID
        || (agentRuntime === 'codex' && teamAgent?.runtimeConfig?.source === 'managed-provider');
      if (agentRuntime === 'antigravity' || agentProviderId === ANTIGRAVITY_CLI_PROVIDER_ID) {
        effectiveRuntime = 'antigravity';
        effectiveRuntimeSource = 'system-cli';
      } else if (agentRuntime === 'claude-code' || agentProviderId === CLAUDE_CODE_CLI_PROVIDER_ID) {
        effectiveRuntime = 'claude-code';
        effectiveRuntimeSource = 'system-cli';
      } else if (agentManagedCodex) {
        effectiveRuntime = 'codex';
        effectiveRuntimeSource = 'managed-provider';
        effectiveProviderId = agentProviderId || CODEX_SUBSCRIPTION_PROVIDER_ID;
        effectiveModel = teamAgent?.model?.trim() || teamAgent?.runtimeConfig?.model?.trim() || undefined;
      } else if (agentRuntime === 'codex' || agentProviderId === SYSTEM_CODEX_PROVIDER_ID) {
        effectiveRuntime = 'codex';
        effectiveRuntimeSource = 'system-cli';
      }
    }

    const mappedNativePermission = runtimePermissionForTemplate(
      payload.permissionMode,
      effectiveRuntime,
      effectiveRuntimeSource,
    );

    const sessionForMember = await provisionEmployeeSession({
      agentDir: project.path,
      name: trimmedName,
      runtime: effectiveRuntime,
      providerId: effectiveProviderId,
      model: effectiveModel,
      permissionMode: payload.permissionMode,
    });

    try {
      await createEmployee({
        teamAgentId,
        name: trimmedName,
        roleTitle: payload.roleTitle,
        defaultTarget: payload.defaultTarget,
        permissionMode: mappedNativePermission,
        activeSessionId: sessionForMember.id,
      });
    } catch (error) {
      try {
        await deleteSessionById(sessionForMember.id);
      } catch {
        // Best-effort orphan session cleanup; preserve the original error.
      }
      throw error;
    }

    taskCenterData.actions.applySessionMetadata(sessionForMember);
    taskCenterData.actions.refreshSessions();
    const workspaceKey = normalizeWorkspacePathIdentity(project.path);
    updatePreference((current) => {
      const keys = new Set(current.expandedTeamCardKeys ?? []);
      keys.add(workspaceKey);
      return { ...current, expandedTeamCardKeys: [...keys] };
    });
    setCreateMemberProject(null);
    await handleOpenSession(sessionForMember, project);
  }, [config, createMemberProject, employees, handleOpenSession, taskCenterData.actions, updatePreference]);

  const handleNewAgentCreated = useCallback((project: Project, meta?: NewAgentCreatedMeta) => {
    setRecentlyCreatedWorkspaceKey(normalizeWorkspacePathIdentity(project.path));
    if (meta?.leadSession) {
      childLayerReturnFocusRef.current = null;
      void handleOpenSession(meta.leadSession, project);
    }
  }, [handleOpenSession]);

  const handleConfirmDeleteSession = useCallback(async () => {
    if (!pendingDeleteSession) return;
    const target = pendingDeleteSession;
    setPendingDeleteSession(null);
    try {
      const result = await deleteSession(target.id);
      if (result.deleted) toastRef.current.success(tLauncher('rightRail.deleted'));
      else if (isSessionOwnerBlocker(result.reason)) {
                toastRef.current.warning(tLauncher(`common:sessionDeletion.${result.reason}`));
            } else if (result.reason === 'in-use') toastRef.current.warning(tLauncher('rightRail.deleteBlockedByOwner'));
      else if (result.reason === 'transition-in-progress') toastRef.current.warning(tLauncher('rightRail.deleteTransitionInProgress'));
      else if (result.reason === 'activity-unavailable') toastRef.current.warning(tLauncher('rightRail.deleteActivityUnavailable'));
      else toastRef.current.error(tLauncher('rightRail.deleteFailedRetry'));
    } catch (error) {
      console.error('[GlobalSidebar] Failed to delete session:', error);
      toastRef.current.error(tLauncher('rightRail.deleteFailed'));
    } finally {
      restoreChildLayerFocus();
    }
  }, [deleteSession, pendingDeleteSession, restoreChildLayerFocus, tLauncher]);

  const handleToggleFavorite = useCallback(async (session: SessionMetadata) => {
    const success = await taskCenterData.actions.setSessionFavorite(session.id, !session.favorite);
    if (!success) toastRef.current.error(tLauncher('rightRail.favoriteFailedRetry'));
  }, [tLauncher, taskCenterData.actions]);

  const handleToggleSessionPin = useCallback(async (session: SessionMetadata) => {
    const mutationSequence = taskCenterData.actions.beginSessionMetadataMutation(session.id);
    try {
      const updated = await updateSession(session.id, { pinned: !session.pinnedAt });
      if (!updated) throw new Error('Session no longer exists.');
      taskCenterData.actions.applySessionMetadata(updated, mutationSequence);
    } catch (error) {
      console.error('[GlobalSidebar] Failed to update Session pinned state:', error);
      toastRef.current.error(tLauncher('rightRail.sessionPinFailedRetry'));
    }
  }, [tLauncher, taskCenterData.actions]);

  const handleToggleTeamLeader = useCallback(async (
    session: SessionMetadata,
    project: Project,
    employee?: EmployeeRecord,
  ) => {
    const teamAgentId = project.agentId ?? project.id;
    if (!teamAgentId) return;
    const leaderRoleTitle = getDefaultTeamLeaderRoleTitle(i18n.language);
    const memberRoleTitle = getDefaultTeamMemberRoleTitle(i18n.language);
    const mutationSequence = taskCenterData.actions.beginSessionMetadataMutation(session.id, 'global');
    try {
      const sessionsById = new Map(taskCenterData.sessions.map((item) => [item.id, item]));
      const result = employee && isLeaderEmployee(employee)
        ? await unsetTeamLeader({
            employee,
            session,
            memberRoleTitle,
          })
        : await setSessionAsTeamLeader({
            teamAgentId,
            teamAgentIds: projectIdentityIds(project),
            session,
            existingEmployee: employee ?? null,
            teamEmployees: employees,
            sessionsById,
            leaderRoleTitle,
            memberRoleTitle,
          });
      for (const updatedSession of result.updatedSessions) {
        taskCenterData.actions.applySessionMetadata(updatedSession, mutationSequence);
      }
      if (result.updatedSessions.length > 1) {
        taskCenterData.actions.refreshSessions();
      }
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
          detail: { sessionId: session.id, source: 'global-sidebar-team-leader' },
        }),
      );
    } catch (error) {
      console.error('[GlobalSidebar] Failed to update team leader state:', error);
      toastRef.current.error(tLauncher('rightRail.teamLeaderFailedRetry'));
    }
  }, [employees, i18n.language, tLauncher, taskCenterData.actions, taskCenterData.sessions]);

  const handleCopySessionId = useCallback(async (session: SessionMetadata) => {
    try {
      await copyPlainText(`SessionID: ${session.id}`);
      toastRef.current.success(tLauncher('rightRail.copySessionIdSuccess'));
    } catch (error) {
      console.error('[GlobalSidebar] copy session id failed:', error);
      toastRef.current.error(tLauncher('rightRail.copyFailed'));
    }
  }, [tLauncher]);

  const handleSearchOpen = useCallback(() => {
    if (!isTauriEnvironment()) return;
    closeFlyout();
    resourceSurfaceInteractionGenerationRef.current += 1;
    setSearchOpen(true);
  }, [closeFlyout]);

  const handleSearchClose = useCallback(() => {
    resourceSurfaceInteractionGenerationRef.current += 1;
    setSearchOpen(false);
    if (historyTagIntent) onHistoryTagIntentConsumed?.(historyTagIntent.id);
  }, [historyTagIntent, onHistoryTagIntentConsumed]);

  useEffect(() => {
    if (!historyTagIntent || !isTauriEnvironment()) return;
    void loadHistorySearchOverlayContent();
    closeFlyout();
    resourceSurfaceInteractionGenerationRef.current += 1;
    setSearchOpen(true);
  }, [closeFlyout, historyTagIntent]);

  const isKnowledgeActive = activeTab?.view === 'launcher'
    && (activeTab.launcherMode === 'knowledge' || activeTab.navigationIntent?.mode === 'knowledge');
  const isProjectManagementActive = activeView === 'projectmanagement';
  const searchAvailable = isTauriEnvironment();
  const isWindows = typeof navigator !== 'undefined'
    && navigator.platform.toLowerCase().includes('win');
  const tree = (
    <WorkspaceTree
      workspaceMode={workspaceMode}
      isModeFlipping={isModeFlipping}
      fadeBottom={expanded}
      showSearchTrigger={expanded}
      searchAvailable={searchAvailable}
      searchOpen={searchOpen}
      onSearchOpen={handleSearchOpen}
      onSearchPreload={() => { void loadHistorySearchOverlayContent(); }}
      projects={activeProjects}
      archivedProjects={archivedProjects}
      projectsLoading={projectsLoading}
      projectsError={projectsError}
      employees={employees}
      taskCenterData={taskCenterData}
      tabs={tabs}
      activity={activity}
      onMatter={(id) => {
        requestMatterFocus(id);
        onOpenProjectManagement?.();
      }}
      activeTab={activeTab}
      activeWorkspacePath={activeWorkspacePath}
      chatExpandedWorkspaceKeys={chatExpandedWorkspaceKeys}
      meetingExpandedWorkspaceKeys={meetingExpandedWorkspaceKeys}
      sessionLimits={sessionLimits}
      earlierSessionLimits={earlierSessionLimits}
      expandedEarlierWorkspaces={expandedEarlierWorkspaces}
      nowMs={nowMs}
      showAutomationSessions={showAutomationSessions}
      sessionView={preference.sessionView}
      archivedExpanded={archivedExpanded}
      sessionNotificationBadgeCounts={sessionNotificationBadgeCounts}
      onToggleWorkspace={handleToggleWorkspace}
      onRetryProjects={() => { void refreshConfig(); }}
      onLoadMore={handleLoadMore}
      onToggleEarlier={handleToggleEarlier}
      onLoadMoreEarlier={handleLoadMoreEarlier}
      onToggleArchived={() => setArchivedExpanded((value) => !value)}
      onSetSessionView={(sessionView) => updatePreference((current) => ({ ...current, sessionView }))}
      onToggleAutomation={() => { toggleShowAutomationSessions(); }}
      onCreateAgent={handleOpenNewAgentPanel}
      recentlyCreatedWorkspaceKey={recentlyCreatedWorkspaceKey}
      onOpenWorkspace={handleNewTaskInWorkspace}
      onCreateMember={handleRequestCreateMember}
      onOpenSession={handleOpenSession}
      onTogglePin={handleTogglePin}
      onAgentSettings={(project, origin) => {
        rememberChildLayerOrigin(origin);
        setAgentWorkspacePath(project.path);
      }}
      onArchive={handleArchive}
      onUnarchive={handleUnarchive}
      onOpenFolder={handleOpenFolder}
      onRemove={(project, origin) => {
        rememberChildLayerOrigin(origin);
        setDeleteManagedFolder(true);
        setProjectToRemove(project);
      }}
      onToggleFavorite={handleToggleFavorite}
      onToggleSessionPin={(session) => { void handleToggleSessionPin(session); }}
      onToggleTeamLeader={(session, project, employee) => { void handleToggleTeamLeader(session, project, employee); }}
      onRenameSession={handleRenameSession}
      onCopySessionId={(session) => { void handleCopySessionId(session); }}
      onShowStats={(session, origin) => {
        rememberChildLayerOrigin(origin);
        setStatsSession(session);
      }}
      onDeleteSession={(session, origin) => {
        rememberChildLayerOrigin(origin);
        setPendingDeleteSession(session);
      }}
      onNestedInteractionChange={handleNestedInteractionChange}
    />
  );

  return (
    <>
      <aside
        aria-label={t('globalSidebar.navigation')}
        data-global-sidebar-mode={effectiveMode}
        data-global-sidebar-motion={sidebarMotion ?? undefined}
        data-global-sidebar-motion-source={motionSource}
        data-global-sidebar-titlebar-follow={isWindows ? 'full' : 'toggle-slot'}
        data-global-sidebar-toggle-visible={!forceRail && !expanded ? 'true' : 'false'}
        data-global-sidebar-tabbar-toggle={!isWindows && !forceRail && !expanded ? 'true' : 'false'}
        // The outer resize strip must beat page-local workspace layers (40/50),
        // while App dialogs (200+) still block the entire shell.
        className={`global-sidebar relative z-[60] flex h-screen shrink-0 flex-col [--global-sidebar-surface:var(--global-sidebar-bg)] text-[var(--ink)] ${
          expanded ? 'w-[var(--global-sidebar-expanded-width)]' : 'w-[var(--global-sidebar-rail-width)]'
        }`}
      >
        <SidebarResizeHandle
          expanded={expanded}
          forceRail={forceRail}
          width={preference.expandedWidth}
          onCommit={handleWidthCommit}
          onStart={handleResizeStart}
          onDragCollapse={handleDragCollapse}
          onDragExpand={handleDragExpand}
          onDragActiveChange={setIsDragActive}
        />
        <div className="relative shrink-0" data-global-sidebar-header>
          <div
            className={`custom-titlebar ${isWindows && expanded ? 'h-3' : 'h-11'} shrink-0`}
            data-global-sidebar-titlebar-spacer
            data-tauri-drag-region
          />

          <div
            className="custom-titlebar global-sidebar-brand-row relative flex h-14 shrink-0 items-center"
            data-global-sidebar-brand-row
            data-tauri-drag-region
          >
            <SidebarBrandElectric
              expanded={expanded}
              searchAvailable={searchAvailable}
              committedWidth={preference.expandedWidth}
              brandMarkSrc={brandMark}
              wordmarkSlot={(content) => (
                <span
                  className="theme-product-wordmark global-sidebar-copy min-w-0 truncate text-sm font-medium"
                  aria-hidden={!expanded}
                  data-global-sidebar-brand-name
                >
                  {content}
                </span>
              )}
            />
            {searchAvailable && (
              <Tip label={t('globalSidebar.search')} position="right" disabled={searchOpen} className="global-sidebar-search-slot">
                <button
                  type="button"
                  onPointerEnter={() => { void loadHistorySearchOverlayContent(); }}
                  onFocus={() => { void loadHistorySearchOverlayContent(); }}
                  onClick={handleSearchOpen}
                  aria-label={t('globalSidebar.search')}
                  aria-haspopup="dialog"
                  aria-expanded={searchOpen}
                  aria-hidden={expanded}
                  inert={expanded}
                  data-no-drag
                  className={`global-sidebar-row global-sidebar-action-button flex items-center justify-center transition-[color,background-color,opacity] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    expanded ? 'pointer-events-none opacity-0' : ''
                  } ${
                    searchOpen
                      ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                  }`}
                  data-global-sidebar-search-trigger
                >
                  <SearchIcon className="h-4 w-4" />
                </button>
              </Tip>
            )}
          </div>

          {!forceRail && !expanded && (
            <div
              className={`absolute ${
                isWindows
                  ? 'left-4 top-1.5'
                  : 'left-[var(--global-sidebar-toggle-left)] top-1.5'
              }`}
            >
              <Tip label={t('globalSidebar.expand')} position="bottom">
                <button
                  type="button"
                  onClick={handleToggleMode}
                  className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  aria-label={t('globalSidebar.expand')}
                  data-global-sidebar-toggle
                  data-no-drag
                >
                  <SidebarIcon className="h-4 w-4" data-global-sidebar-toggle-icon />
                </button>
              </Tip>
            </div>
          )}
        </div>

        {/* Always shown when expanded; history search needs the desktop backend,
            so the browser preview shows it disabled instead of hiding it. */}
        <nav
          className={`shrink-0 ${expanded ? 'px-3 pb-0 pt-0' : 'global-sidebar-rail-stack pb-1 pt-0'}`}
          data-global-sidebar-primary-nav
        >
          {expanded ? (
            <div className="global-sidebar-nav-tray flex flex-col" data-global-sidebar-nav-tray>
              <div
                role="tablist"
                aria-label={t('globalSidebar.modeSwitchLabel')}
                data-global-sidebar-mode-switch
                data-workspace-mode={workspaceMode}
                className={`global-sidebar-mode-segmented w-full ${isModeFlipping ? 'is-flipping' : ''}`}
              >
                <span
                  aria-hidden="true"
                  data-global-sidebar-mode-slider
                  data-workspace-mode={workspaceMode}
                  className="global-sidebar-mode-seg-slider pointer-events-none motion-reduce:transition-none"
                  style={{ transform: workspaceMode === 'meeting' ? 'translateX(100%)' : 'translateX(0%)' }}
                />
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceMode === 'chat'}
                  onClick={() => handleSelectWorkspaceMode('chat')}
                  data-global-sidebar-mode-tab="chat"
                  className="global-sidebar-mode-seg-btn text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <MessageCircleIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('globalSidebar.modeChatShort')}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={workspaceMode === 'meeting'}
                  aria-current={workspaceMode === 'meeting' && activeView === 'meeting' ? 'page' : undefined}
                  onClick={() => handleSelectWorkspaceMode('meeting')}
                  data-global-sidebar-meeting-button
                  data-global-sidebar-mode-tab="meeting"
                  className="global-sidebar-mode-seg-btn text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <TeamIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('globalSidebar.modeMeetingShort')}</span>
                </button>
              </div>

              <div
                aria-label={t('globalSidebar.primaryNavLabel')}
                className="global-sidebar-nav-stream mt-[11px]"
                data-global-sidebar-nav-cards
              >
                <button
                  ref={createSessionBtnRef}
                  type="button"
                  onClick={handleCreateSessionClick}
                  aria-label={t('globalSidebar.createSession')}
                  aria-haspopup={activeProjects.length > 0 ? 'menu' : undefined}
                  aria-expanded={activeProjects.length > 0 ? createTeamPickerOpen : undefined}
                  title={t('globalSidebar.createSessionHint')}
                  data-global-sidebar-nav-button
                  data-global-sidebar-nav-card="create-session"
                  className="global-sidebar-nav-row is-create focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <SquarePenIcon className="global-sidebar-nav-row-icon shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">{t('globalSidebar.createSession')}</span>
                  <span
                    className="global-sidebar-nav-meta"
                    data-global-sidebar-create-target
                  >
                    {defaultCreateTeamName}
                  </span>
                </button>

                {createTeamPickerOpen && activeProjects.length > 0 && (
                  <div
                    ref={createTeamPickerRef}
                    role="menu"
                    aria-label={t('globalSidebar.pickTeamHeading')}
                    data-global-sidebar-create-team-picker
                    className="global-sidebar-shift-popover"
                  >
                    <div className="flex items-center justify-between px-2 pb-1.5 pt-1 text-xs font-semibold text-[var(--ink-muted)]">
                      <span>{t('globalSidebar.pickTeamHeading')}</span>
                      <span>{t('globalSidebar.pickTeamShiftHint')}</span>
                    </div>
                    <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                      {activeProjects.map((project) => (
                        <button
                          key={project.id}
                          type="button"
                          role="menuitem"
                          onClick={() => { void handleCreateSessionInProject(project); }}
                          data-global-sidebar-pick-team={project.id}
                          className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                        >
                          <WorkspaceIcon icon={project.icon} size={14} className="shrink-0" />
                          <span className="min-w-0 flex-1 truncate">{resolveTeamDisplayName({ project })}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => onOpenProjectManagement?.()}
                  disabled={!onOpenProjectManagement}
                  aria-current={isProjectManagementActive ? 'page' : undefined}
                  aria-label={t('globalSidebar.projectManagement')}
                  title={t('globalSidebar.projectManagement')}
                  data-global-sidebar-nav-button
                  data-global-sidebar-nav-card="project-management"
                  className={`global-sidebar-nav-row focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    !onOpenProjectManagement ? 'cursor-not-allowed opacity-45' : ''
                  }`}
                >
                  <GanttIcon className="global-sidebar-nav-row-icon shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">{t('globalSidebar.projectManagement')}</span>
                  {projectManagementAlertCount > 0 && (
                    <span
                      className="global-sidebar-nav-meta"
                      data-global-sidebar-pm-badge
                    >
                      <span className="global-sidebar-nav-dot global-sidebar-nav-dot-accent" aria-hidden="true" />
                      <span>{projectManagementAlertCount > 99 ? '99+' : projectManagementAlertCount}</span>
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleOpenTaskCenter}
                  aria-current={activeView === 'taskcenter' ? 'page' : undefined}
                  aria-label={t('globalSidebar.tasks')}
                  title={t('globalSidebar.tasks')}
                  data-global-sidebar-nav-button
                  data-global-sidebar-nav-card="tasks"
                  className="global-sidebar-nav-row focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                >
                  <TasksIcon className="global-sidebar-nav-row-icon shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">{t('globalSidebar.tasks')}</span>
                  {runningTaskCount > 0 && (
                    <span
                      className="global-sidebar-nav-meta"
                      data-global-sidebar-tasks-badge
                    >
                      <span className="global-sidebar-nav-dot global-sidebar-nav-dot-success" aria-hidden="true" />
                      <span>{runningTaskCount > 99 ? '99+' : runningTaskCount}</span>
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onOpenKnowledge?.()}
                  disabled={!onOpenKnowledge}
                  aria-current={isKnowledgeActive ? 'page' : undefined}
                  aria-label={t('globalSidebar.knowledge')}
                  title={t('globalSidebar.knowledge')}
                  data-global-sidebar-nav-button
                  data-global-sidebar-nav-card="knowledge"
                  className={`global-sidebar-nav-row focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    !onOpenKnowledge ? 'cursor-not-allowed opacity-45' : ''
                  }`}
                >
                  <MemoryBrainIcon className="global-sidebar-nav-row-icon shrink-0" aria-hidden="true" />
                  <span className="min-w-0 truncate">{t('globalSidebar.knowledge')}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <SidebarNavButton
                expanded={false}
                active={workspaceMode === 'meeting' && activeView === 'meeting'}
                icon={workspaceMode === 'chat' ? <TeamIcon className="h-4 w-4" /> : <MessageCircleIcon className="h-4 w-4" />}
                label={workspaceMode === 'chat' ? t('globalSidebar.meeting') : t('globalSidebar.agentChat')}
                onClick={handleToggleWorkspaceMode}
              />
              <SidebarNavButton
                expanded={false}
                active={false}
                icon={<SquarePenIcon className="h-4 w-4" />}
                label={t('globalSidebar.createSession')}
                onClick={() => {
                  if (defaultCreateTeam) {
                    void handleCreateSessionInProject(defaultCreateTeam);
                  } else {
                    void handleCreateDefaultTeamAndSession();
                  }
                }}
              />
              <SidebarNavButton
                expanded={false}
                active={isProjectManagementActive}
                disabled={!onOpenProjectManagement}
                icon={<GanttIcon className="h-4 w-4" />}
                label={t('globalSidebar.projectManagement')}
                onClick={() => onOpenProjectManagement?.()}
              />
              <SidebarNavButton
                expanded={false}
                active={activeView === 'taskcenter'}
                icon={<TasksIcon className="h-4 w-4" />}
                label={t('globalSidebar.tasks')}
                onClick={handleOpenTaskCenter}
              />
              <SidebarNavButton
                expanded={false}
                active={isKnowledgeActive}
                disabled={!onOpenKnowledge}
                icon={<MemoryBrainIcon className="h-4 w-4" />}
                label={t('globalSidebar.knowledge')}
                onClick={() => onOpenKnowledge?.()}
              />
            </>
          )}
        </nav>

        {expanded && <div className="mx-3 mb-3 mt-2 h-px shrink-0 bg-[var(--line)]" aria-hidden="true" data-global-sidebar-divider />}
        <div className="relative min-h-0 flex-1" data-global-sidebar-workspace-shell>
          {expandedWorkspaceMounted && (
            <div
              className="absolute inset-y-0 left-0 w-[var(--global-sidebar-expanded-width)]"
              aria-hidden={!expanded}
              inert={!expanded}
              data-global-sidebar-workspace-region
            >
              {tree}
            </div>
          )}
          {!expanded && (
            <div
              className="global-sidebar-rail-stack absolute inset-0 min-h-0 pt-3"
              data-global-sidebar-workspace-rail
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) return;
                if (!flyoutOpen) return;
                if (event.key === 'Tab' && !event.shiftKey) {
                  const entry = flyoutRef.current?.querySelector<HTMLElement>(FLYOUT_FOCUS_ENTRY_SELECTOR);
                  if (!entry) return;
                  event.preventDefault();
                  entry.focus();
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeFlyout(true);
                }
              }}
            >
              <div
                onPointerEnter={handleFlyoutTriggerPointerEnter}
                onPointerLeave={handleFlyoutTriggerPointerLeave}
                onFocusCapture={handleFlyoutTriggerFocus}
                onBlurCapture={scheduleFlyoutClose}
              >
                <button
                  ref={flyoutTriggerRef}
                  type="button"
                  onClick={openFlyoutNow}
                  aria-label={t('globalSidebar.workspaces')}
                  aria-expanded={flyoutOpen}
                  className={`global-sidebar-row flex h-9 w-10 items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    activeWorkspacePath
                      ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                      : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                  }`}
                >
                  <FolderIcon className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
          {expanded && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-6"
              style={{
                background: 'linear-gradient(to bottom, var(--global-sidebar-bg-a0), var(--global-sidebar-bg))',
              }}
              data-global-sidebar-workspace-fade
            />
          )}
        </div>

        {expanded && (
          <div
            className="mx-3 h-px shrink-0 bg-[var(--line)] opacity-70"
            aria-hidden="true"
            data-global-sidebar-footer-divider
          />
        )}

        <div
          className={`shrink-0 ${expanded ? 'px-3 pt-2 pb-2.5' : 'global-sidebar-rail-stack pb-2 pt-3'}`}
          data-global-sidebar-footer-actions
        >
          <div
            className={expanded
              ? 'global-sidebar-account-row sidebar-dynamic-island flex h-9 w-full items-center gap-1.5'
              : 'global-sidebar-account-row flex flex-col items-start gap-1'}
            data-global-sidebar-account-row
            data-global-sidebar-dynamic-island={expanded ? '' : undefined}
          >
            <div className={expanded ? 'order-1 flex shrink-0 items-center' : 'order-3 flex w-10'}>
              <AccountEntry
                expanded={false}
                appearance={expanded ? 'island' : 'default'}
                onOpenSurface={() => {
                  closeFlyout();
                }}
              />
            </div>
            <div className={expanded ? 'order-2 flex min-w-0 flex-1' : 'order-1 flex w-10'}>
              <Tip
                label={t('globalSidebar.capabilities')}
                position="right"
                disabled={expanded}
                className={expanded ? 'flex min-w-0 flex-1' : 'flex w-10'}
              >
                <button
                  type="button"
                  onClick={() => onOpenCapabilities()}
                  aria-current={activeView === 'capabilities' || activeView === 'bots' ? 'page' : undefined}
                  aria-label={t('globalSidebar.capabilities')}
                  data-island-active={expanded && (activeView === 'capabilities' || activeView === 'bots') ? 'true' : undefined}
                  className={expanded
                    ? 'sidebar-island-plugins global-sidebar-row relative inline-flex h-[34px] min-w-0 flex-1 items-center justify-center gap-2 rounded-full px-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]'
                    : `global-sidebar-row relative flex h-9 w-10 items-center justify-center text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                        activeView === 'capabilities' || activeView === 'bots'
                          ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                          : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                      }`}
                  data-global-sidebar-plugins-trigger
                  data-global-sidebar-footer-button={expanded ? '' : undefined}
                >
                  {expanded ? (
                    <>
                      <SidebarPluginIconStack />
                      <span
                        className="sidebar-island-plugin-label shrink-0 whitespace-nowrap"
                        data-global-sidebar-plugins-label
                      >
                        {t('globalSidebar.capabilities')}
                      </span>
                    </>
                  ) : (
                    <CapabilitiesIcon className="h-4 w-4" />
                  )}
                </button>
              </Tip>
            </div>
            <div className={expanded ? 'order-3 flex shrink-0' : 'order-2 flex w-10'}>
              <Tip
                label={t('globalSidebar.settings')}
                position={expanded ? 'top' : 'right'}
                className={expanded ? 'flex' : 'flex w-10'}
              >
                <button
                  type="button"
                  onClick={() => onOpenSettings()}
                  aria-current={activeView === 'settings' ? 'page' : undefined}
                  aria-label={t('globalSidebar.settings')}
                  data-island-active={expanded && activeView === 'settings' ? 'true' : undefined}
                  className={expanded
                    ? 'sidebar-island-settings global-sidebar-row relative inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]'
                    : `global-sidebar-row relative flex h-8 w-10 items-center justify-center text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                        activeView === 'settings'
                          ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                          : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                      }`}
                  data-global-sidebar-settings-trigger
                  data-global-sidebar-footer-button={expanded ? '' : undefined}
                >
                  <SettingsIcon className={expanded ? 'sidebar-island-settings-icon h-[18px] w-[18px]' : 'h-[18px] w-[18px]'} />
                </button>
              </Tip>
            </div>
          </div>
        </div>
      </aside>

      {!expanded && flyoutOpen && (
        <div
          ref={flyoutRef}
          className={`fixed bottom-28 left-[calc(var(--global-sidebar-rail-width)+var(--space-2))] top-32 z-[240] w-[var(--global-sidebar-flyout-width)] [--global-sidebar-surface:var(--paper-elevated)] ${APP_SHELL_POPOVER_CHROME}`}
          data-global-sidebar-flyout
          onPointerEnter={handleFlyoutPointerEnter}
          onPointerLeave={handleFlyoutPointerLeave}
          onFocusCapture={clearFlyoutTimers}
          onBlurCapture={scheduleFlyoutClose}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event)) return;
            if (event.key === 'Tab' && event.shiftKey) {
              const entry = flyoutRef.current?.querySelector<HTMLElement>(FLYOUT_FOCUS_ENTRY_SELECTOR);
              if (event.target !== entry || !flyoutTriggerRef.current) return;
              event.preventDefault();
              flyoutTriggerRef.current.focus();
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              closeFlyout(true);
            }
          }}
        >
          {tree}
        </div>
      )}

      {newAgentPanelOpen && (
        <NewAgentPanel
          onClose={() => {
            onNewAgentPanelOpenChange(false);
            // Launcher-opened panels never registered an origin; only restore ours.
            if (childLayerReturnFocusRef.current) restoreChildLayerFocus();
          }}
          onCreated={handleNewAgentCreated}
        />
      )}

      {projectToRemove && (
        <ConfirmDialog
          title={isSystemPresetProject(projectToRemove)
            ? tLauncher('dialogs.hideDefaultWorkspace')
            : tLauncher('dialogs.removeWorkspace')}
          message={isSystemPresetProject(projectToRemove)
            ? tLauncher('dialogs.hideWorkspaceMessage', { name: resolveTeamDisplayName({ project: projectToRemove, agent: projectToRemove.agentId ? getAgentById(config, projectToRemove.agentId) : undefined }) })
            : canDeleteManagedFolder
              ? tLauncher('dialogs.removeManagedWorkspaceMessage', { name: resolveTeamDisplayName({ project: projectToRemove, agent: projectToRemove.agentId ? getAgentById(config, projectToRemove.agentId) : undefined }) })
              : tLauncher('dialogs.removeWorkspaceMessage', { name: resolveTeamDisplayName({ project: projectToRemove, agent: projectToRemove.agentId ? getAgentById(config, projectToRemove.agentId) : undefined }) })}
          confirmText={isSystemPresetProject(projectToRemove) ? tLauncher('dialogs.hide') : tLauncher('dialogs.remove')}
          confirmVariant="danger"
          onConfirm={handleConfirmRemoveProject}
          onCancel={() => {
            setProjectToRemove(null);
            restoreChildLayerFocus();
          }}
        >
          {canDeleteManagedFolder && (
            <label className="mt-3 flex cursor-pointer select-none items-center gap-2 text-sm text-[var(--ink)]">
              <input
                type="checkbox"
                checked={deleteManagedFolder}
                onChange={(e) => setDeleteManagedFolder(e.target.checked)}
                className="h-4 w-4 rounded border-[var(--line-strong)] accent-[var(--accent)]"
                data-remove-workspace-delete-folder
              />
              <span>{tLauncher('dialogs.deleteLocalManagedFolderLabel')}</span>
            </label>
          )}
        </ConfirmDialog>
      )}

      {pendingDeleteSession && (
        <ConfirmDialog
          title={tLauncher('rightRail.deleteDialogTitle')}
          message={tLauncher('rightRail.deleteDialogMessage', { title: getSessionDisplayText(pendingDeleteSession) })}
          confirmText={tLauncher('rightRail.delete')}
          confirmVariant="danger"
          onConfirm={handleConfirmDeleteSession}
          onCancel={() => {
            setPendingDeleteSession(null);
            restoreChildLayerFocus();
          }}
        />
      )}

      {statsSession && (
        <SessionStatsModal
          sessionId={statsSession.id}
          sessionTitle={getSessionDisplayText(statsSession)}
          onClose={() => {
            setStatsSession(null);
            restoreChildLayerFocus();
          }}
        />
      )}

      {agentWorkspacePath && (
        <Suspense fallback={null}>
          <WorkspaceConfigPanel
            agentDir={agentWorkspacePath}
            initialTab="agent"
            onClose={() => {
              setAgentWorkspacePath(null);
              restoreChildLayerFocus();
            }}
            onRequestInit={() => {
              const project = activeProjects.find((candidate) => workspacePathsEqual(candidate.path, agentWorkspacePath));
              setAgentWorkspacePath(null);
              childLayerReturnFocusRef.current = null;
              if (project) void handleOpenWorkspace(project, { text: '/init' }, 'workspace_init');
            }}
          />
        </Suspense>
      )}

      {createMemberProject && (
        <CreateTeamMemberModal
          open
          teamName={resolveTeamDisplayName({ project: createMemberProject })}
          onClose={() => {
            setCreateMemberProject(null);
            restoreChildLayerFocus();
          }}
          onSubmit={handleCreateTeamMemberSubmit}
        />
      )}

      {searchOpen && (
        <HistorySearchOverlayFrame onClose={handleSearchClose}>
          <Suspense fallback={<HistorySearchOverlayFallback onClose={handleSearchClose} />}>
            <HistorySearchOverlayContent
              projects={activeProjects}
              taskCenterData={taskCenterData}
              onClose={handleSearchClose}
              onOpenSession={(session, project) => {
                setSearchExpandedWorkspaceKey(normalizeWorkspacePathIdentity(project.path));
                void handleOpenSession(session, project, resolveSearchSessionTarget);
              }}
              onRenameSession={handleRenameSession}
              tagIntent={historyTagIntent}
              onTagIntentConsumed={onHistoryTagIntentConsumed}
            />
          </Suspense>
        </HistorySearchOverlayFrame>
      )}
    </>
  );
});

interface WorkspaceTreeProps {
  workspaceMode: SidebarWorkspaceMode;
  isModeFlipping: boolean;
  fadeBottom: boolean;
  projects: Project[];
  archivedProjects: Project[];
  projectsLoading: boolean;
  projectsError: string | null;
  employees: readonly EmployeeRecord[];
  taskCenterData: TaskCenterData;
  tabs: readonly Tab[];
  activeTab: Tab | undefined;
  activeWorkspacePath: string | null;
  chatExpandedWorkspaceKeys: string[];
  meetingExpandedWorkspaceKeys: string[];
  sessionLimits: Record<string, number>;
  earlierSessionLimits: Record<string, number>;
  expandedEarlierWorkspaces: Record<string, boolean>;
  nowMs: number;
  showAutomationSessions: boolean;
  sessionView: 'all' | 'favorites';
  archivedExpanded: boolean;
  onMatter: (id: string) => void;
  activity: ReadonlyMap<string, SessionActivity>;
  sessionNotificationBadgeCounts?: ReadonlyMap<string, number>;
  onToggleWorkspace: (project: Project) => void;
  onRetryProjects: () => void;
  onLoadMore: (project: Project, total: number, visible: number) => void;
  onToggleEarlier: (project: Project) => void;
  onLoadMoreEarlier: (project: Project, total: number) => void;
  onToggleArchived: () => void;
  onSetSessionView: (view: 'all' | 'favorites') => void;
  onToggleAutomation: () => void;
  onCreateAgent: (origin?: HTMLElement | null) => void;
  recentlyCreatedWorkspaceKey: string | null;
  onOpenWorkspace: (project: Project) => void;
  onCreateMember: (project: Project, origin?: HTMLElement | null) => void;
  onOpenSession: (session: SessionMetadata, project: Project) => void;
  onTogglePin: (project: Project) => void;
  onAgentSettings: (project: Project, origin?: HTMLElement | null) => void;
  onArchive: (project: Project) => void;
  onUnarchive: (project: Project) => void;
  onOpenFolder: (project: Project) => void;
  onRemove: (project: Project, origin?: HTMLElement | null) => void;
  onToggleFavorite: (session: SessionMetadata) => void;
  onToggleSessionPin: (session: SessionMetadata) => void;
  onToggleTeamLeader: (session: SessionMetadata, project: Project, employee?: EmployeeRecord) => void;
  onRenameSession: (sessionId: string, title: string) => Promise<SessionMetadata | null>;
  onCopySessionId: (session: SessionMetadata) => void;
  onShowStats: (session: SessionMetadata, origin?: HTMLElement | null) => void;
  onDeleteSession: (session: SessionMetadata, origin?: HTMLElement | null) => void;
  onNestedInteractionChange: (key: string, open: boolean) => void;
  showSearchTrigger?: boolean;
  searchAvailable?: boolean;
  searchOpen?: boolean;
  onSearchOpen?: () => void;
  onSearchPreload?: () => void;
}

function WorkspaceSessionBranch({
  expanded,
  classicLayout = false,
  leaderContent,
  hasTreeContent = true,
  children,
}: {
  expanded: boolean;
  classicLayout?: boolean;
  leaderContent?: ReactNode;
  hasTreeContent?: boolean;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(expanded);
  const [revealReady, setRevealReady] = useState(expanded);
  const branchRef = useRef<HTMLDivElement | null>(null);
  const visuallyExpanded = expanded && revealReady;

  // Keep the Session subtree mounted only for the closing transition. Opening
  // mounts content first, then reveals it on the next animation frame so CSS
  // receives a real 0fr → 1fr pair to interpolate. All state changes happen
  // in scheduled callbacks, keeping the effect itself free of cascading state.
  useEffect(() => {
    let revealFrame: number | undefined;
    if (expanded) {
      const mountTimer = window.setTimeout(() => {
        setRendered(true);
        revealFrame = window.requestAnimationFrame(() => {
          // Establish the mounted 0fr layout before switching to 1fr. This
          // one-shot read prevents React/browser batching from coalescing both
          // states into one paint and silently dropping the transition.
          branchRef.current?.getBoundingClientRect();
          setRevealReady(true);
        });
      }, 0);
      return () => {
        window.clearTimeout(mountTimer);
        if (revealFrame !== undefined) window.cancelAnimationFrame(revealFrame);
      };
    }
    const timeout = window.setTimeout(() => {
      setRendered(false);
      setRevealReady(false);
    }, WORKSPACE_BRANCH_TRANSITION_MS);
    return () => window.clearTimeout(timeout);
  }, [expanded]);

  return (
    <div
      ref={branchRef}
      role="group"
      aria-hidden={!expanded}
      inert={!expanded}
      data-global-sidebar-workspace-branch
      data-state={visuallyExpanded ? 'open' : 'closed'}
      className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${
        visuallyExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
      }`}
    >
      <div
        className={`min-h-0 overflow-hidden transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none ${
          visuallyExpanded ? 'translate-y-0 opacity-100' : '-translate-y-1 opacity-0'
        }`}
      >
        {rendered && (
          classicLayout ? (
            leaderContent ? (
              <>
                <div className="ml-2 flex flex-col gap-0.5 pt-0.5" data-global-sidebar-leader-section>
                  {leaderContent}
                </div>
                {hasTreeContent && (
                  <div className="ml-2 global-sidebar-branches flex flex-col gap-0.5" data-global-sidebar-member-tree>
                    {children}
                  </div>
                )}
              </>
            ) : (
              <div className="ml-6 flex flex-col gap-0.5 border-l border-[var(--line-subtle)] pl-[calc(1rem-1px)]">
                {children}
              </div>
            )
          ) : (
            <div className="global-sidebar-team-sublist" data-global-sidebar-team-sublist>
              {leaderContent ? (
                <>
                  <div className="flex flex-col gap-0.5" data-global-sidebar-leader-section>
                    {leaderContent}
                  </div>
                  {hasTreeContent && (
                    <div className="global-sidebar-branches flex flex-col gap-0.5" data-global-sidebar-member-tree>
                      {children}
                    </div>
                  )}
                </>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {children}
                </div>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function WorkspaceTree({
  workspaceMode,
  isModeFlipping,
  fadeBottom,
  showSearchTrigger = false,
  searchAvailable = false,
  searchOpen = false,
  onSearchOpen,
  onSearchPreload,
  projects,
  archivedProjects,
  projectsLoading,
  projectsError,
  employees,
  taskCenterData,
  tabs,
  activeTab,
  activeWorkspacePath,
  chatExpandedWorkspaceKeys,
  meetingExpandedWorkspaceKeys,
  sessionLimits,
  earlierSessionLimits,
  expandedEarlierWorkspaces,
  nowMs,
  showAutomationSessions,
  sessionView,
  archivedExpanded,
  activity,
  onMatter,
  sessionNotificationBadgeCounts,
  onToggleWorkspace,
  onRetryProjects,
  onLoadMore,
  onToggleEarlier,
  onLoadMoreEarlier,
  onToggleArchived,
  onSetSessionView,
  onToggleAutomation,
  onCreateAgent,
  recentlyCreatedWorkspaceKey,
  onOpenWorkspace,
  onCreateMember,
  onOpenSession,
  onTogglePin,
  onAgentSettings,
  onArchive,
  onUnarchive,
  onOpenFolder,
  onRemove,
  onToggleFavorite,
  onToggleSessionPin,
  onToggleTeamLeader,
  onRenameSession,
  onCopySessionId,
  onShowStats,
  onDeleteSession,
  onNestedInteractionChange,
}: WorkspaceTreeProps) {
  const { t } = useTranslation('app');
  const { t: tLauncher } = useTranslation('launcher');
  const chatExpandedSet = useMemo(() => new Set(chatExpandedWorkspaceKeys), [chatExpandedWorkspaceKeys]);
  const meetingExpandedSet = useMemo(() => new Set(meetingExpandedWorkspaceKeys), [meetingExpandedWorkspaceKeys]);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const viewMenuRef = useRef<HTMLButtonElement | null>(null);
  const workspaceRefs = useRef(new Map<string, HTMLDivElement>());

  const ownershipContext = useMemo(
    () => createTeamOwnershipContext(projects, employees),
    [employees, projects],
  );

  const deletedSessions = useDeletedEmployeeSessions();
  const ownedSessions = useMemo(() => {
    const projectByPath = new Map<string, typeof projects[number]>();
    for (const project of projects) {
      const pathKey = normalizeWorkspacePathIdentity(project.path);
      if (pathKey && !projectByPath.has(pathKey)) projectByPath.set(pathKey, project);
    }
    return taskCenterData.sessions.filter((session) => {
      const project = projectByPath.get(normalizeWorkspacePathIdentity(session.agentDir));
      if (!project) return false;
      return isSessionOwnedByTeam(session, project, ownershipContext, deletedSessions);
    });
  }, [deletedSessions, ownershipContext, projects, taskCenterData.sessions]);

  const { employeesByActiveSessionId, archivedEmployeeSessionIds } = useMemo(() => {
    const byActive = new Map<string, EmployeeRecord>();
    const liveEmployees = employees.filter((emp) => {
      const teamId = employeeTeamId(emp);
      return !teamId || ownershipContext.liveTeamIds.has(teamId);
    });
    const ambiguous = new Set<string>();
    for (const emp of liveEmployees) {
      const sid = emp.activeSessionId;
      if (!sid || ambiguous.has(sid)) continue;
      if (byActive.has(sid)) {
        byActive.delete(sid);
        ambiguous.add(sid);
      } else {
        byActive.set(sid, emp);
      }
    }
    return {
      employeesByActiveSessionId: byActive,
      archivedEmployeeSessionIds: collectArchivedEmployeeSessionIds(liveEmployees),
    };
  }, [employees, ownershipContext]);

  const sessionsByWorkspace = useMemo(() => {
    const map = new Map<string, SessionMetadata[]>();
    const visibilityPolicy = { showAutomationSessions, archivedEmployeeSessionIds };
    for (const session of ownedSessions) {
      if (!isSessionVisible(session, visibilityPolicy)) continue;
      const owner = employeesByActiveSessionId.get(session.id);
      if (isGroupPeer(session) && !owner) continue;
      if (sessionView === 'favorites' && !session.favorite) continue;
      const key = normalizeWorkspacePathIdentity(session.agentDir);
      const list = map.get(key) ?? [];
      list.push(session);
      map.set(key, list);
    }
    for (const [key, list] of map) {
      map.set(key, sortWorkspaceSessions(list, activity));
    }
    return map;
  }, [activity, employeesByActiveSessionId, archivedEmployeeSessionIds, ownedSessions, sessionView, showAutomationSessions]);

  const activeSessionId = activeTab?.view === 'chat' ? activeTab.sessionId : null;
  const activityByWorkspace = useMemo(() => {
    const workspaceBySession = new Map<string, string>();
    for (const tab of tabs) {
      if (tab.view === 'chat' && tab.sessionId) workspaceBySession.set(tab.sessionId, tab.agentDir);
    }
    for (const session of ownedSessions) {
      workspaceBySession.set(session.id, session.agentDir);
    }
    // A completion marker must lead to a row the user can find, so sessions
    // filtered out of the list (hidden automation, archived turns) stay silent.
    const listed = new Set([...sessionsByWorkspace.values()].flat().map((session) => session.id));
    const filteredOut = new Set(ownedSessions.filter((session) => !listed.has(session.id)).map((session) => session.id));
    const summary = new Map<string, { running: boolean; waiting: number; completed: boolean }>();
    for (const [id, status] of activity) {
      const workspace = workspaceBySession.get(id);
      if (!workspace || (status !== 'running' && status !== 'waiting_for_user' && status !== 'completed')) continue;
      if (status === 'completed' && (id === activeSessionId || filteredOut.has(id))) continue;
      const key = normalizeWorkspacePathIdentity(workspace);
      const current = summary.get(key) ?? { running: false, waiting: 0, completed: false };
      if (status === 'waiting_for_user') current.waiting += 1;
      else if (status === 'running') current.running = true;
      else if (status === 'completed') current.completed = true;
      summary.set(key, current);
    }
    return summary;
  }, [activeSessionId, activity, ownedSessions, sessionsByWorkspace, tabs]);

  const activeWorkspaceKey = activeWorkspacePath
    ? normalizeWorkspacePathIdentity(activeWorkspacePath)
    : null;
  const capsules = useEmployeeCapsules(employees);
  const { attentionSessionIds, liveIds } = useMemo(() => {
    const liveIds = new Set<string>();
    for (const session of ownedSessions) {
      const unreadCompletion = activity.get(session.id) === 'completed' && session.id !== activeSessionId;
      if (unreadCompletion || isLiveSidebarSession(
        activity.get(session.id),
        taskCenterData.sessionTagsMap.get(session.id),
        employeesByActiveSessionId.has(session.id) ? capsules[session.id] : undefined,
      )) liveIds.add(session.id);
    }
    const ids = new Set(liveIds);
    for (const tab of tabs) {
      if (tab.view === 'chat' && tab.sessionId && (tab.isGenerating || tab.hasUnread)) {
        ids.add(tab.sessionId);
        if (tab.isGenerating) liveIds.add(tab.sessionId);
      }
    }
    return { attentionSessionIds: ids, liveIds };
  }, [activeSessionId, activity, capsules, employeesByActiveSessionId, ownedSessions, tabs, taskCenterData.sessionTagsMap]);

  useEffect(() => {
    if (!activeWorkspaceKey) return;
    const workspaceNode = workspaceRefs.current.get(activeWorkspaceKey);
    if (typeof workspaceNode?.scrollIntoView === 'function') {
      workspaceNode.scrollIntoView({ block: 'nearest' });
    }
  }, [activeWorkspaceKey]);

  useEffect(() => {
    if (!recentlyCreatedWorkspaceKey) return;
    const workspaceNode = workspaceRefs.current.get(recentlyCreatedWorkspaceKey);
    if (typeof workspaceNode?.scrollIntoView === 'function') {
      workspaceNode.scrollIntoView({ block: 'nearest' });
    }
  }, [recentlyCreatedWorkspaceKey]);

  const setViewMenu = useCallback((open: boolean) => {
    setViewMenuOpen(open);
    onNestedInteractionChange('view-options', open);
  }, [onNestedInteractionChange]);
  useNestedInteractionCleanup((open) => onNestedInteractionChange('view-options', open));

  const renderWorkspaceFaceContent = (
    faceMode: SidebarWorkspaceMode,
    faceExpandedSet: ReadonlySet<string>,
    isActiveFace: boolean,
  ) => (
    <>
      {projects.map((project, index) => {
        const key = normalizeWorkspacePathIdentity(project.path);
        const sessions = sessionsByWorkspace.get(key) ?? [];
        const { recent, earlier } = partitionWorkspaceSessions(sessions, nowMs, {
          activeSessionId,
          activity,
          sessionNotificationBadgeCounts,
          attentionSessionIds,
        });
        const limit = sessionLimits[key] ?? SESSION_PAGE_SIZE;
        const earlierLimit = earlierSessionLimits[key] ?? SESSION_PAGE_SIZE;
        const earlierExpanded = Boolean(expandedEarlierWorkspaces[key]);
        const workspaceSessionState = taskCenterData.workspaceSessionStates.get(key);
        const isActiveWorkspaceContext = activeWorkspaceKey === key;
        const isLoadingEmpty = Boolean(workspaceSessionState?.isLoading && sessions.length === 0);
        const isLeaderSession = (session: SessionMetadata) =>
          isLeaderEmployee(employeesByActiveSessionId.get(session.id));
        const leaderSessions = isLoadingEmpty
          ? []
          : [...recent, ...earlier].filter(isLeaderSession);
        const memberRecent = leaderSessions.length > 0
          ? recent.filter((session) => !isLeaderSession(session))
          : recent;
        const visibleRecent = visibleRecentSessions(memberRecent, liveIds, limit);
        const hiddenRecentCount = memberRecent.length - visibleRecent.length;
        const memberEarlier = leaderSessions.length > 0
          ? earlier.filter((session) => !isLeaderSession(session))
          : earlier;
        const hasExpandedMore = sessionLimits[key] !== undefined;
        const earlierFoldedIntoLoadMore = hiddenRecentCount > 0
          && memberEarlier.length > 0
          && !hasExpandedMore
          && !earlierExpanded;
        const loadMoreCount = earlierFoldedIntoLoadMore
          ? hiddenRecentCount + memberEarlier.length
          : hiddenRecentCount;
        // Chat labels start 3rem from the list edge. Tree controls share the
        // members' 2rem branch indent, while plain rows already inherit it.
        const pagingInset = faceMode === 'meeting' ? 'pl-[30px]' : leaderSessions.length ? 'pl-10' : 'pl-2';
        const pagingClassName = `flex h-8 w-full items-center gap-2 rounded-lg ${pagingInset} pr-3 text-sm font-normal text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]`;
        const hasTreeContent = leaderSessions.length === 0
          || Boolean(workspaceSessionState?.error)
          || memberRecent.length > 0
          || memberEarlier.length > 0;
        const teamAgentId = project.agentId ?? project.id;
        const renderSessionRow = (session: SessionMetadata, isLeader = false) => {
          const boundEmployee = employeesByActiveSessionId.get(session.id);
          const canToggleTeamLeader = Boolean(teamAgentId)
            && !isAutomationHistoryOrigin(session.origin, {
              cronTaskId: session.cronTaskId,
              source: session.source,
            });
          return (
            <SessionRow
              key={session.id}
              session={session}
              employee={boundEmployee}
              capsule={boundEmployee ? capsules[session.id] : undefined}
              onMatter={onMatter}
              isLeader={isLeader}
              project={project}
              activity={activity.get(session.id)}
              active={activeTab?.view === 'chat' && activeTab.sessionId === session.id}
              tags={taskCenterData.sessionTagsMap.get(session.id) ?? EMPTY_TAGS}
              unreadNotificationCount={sessionNotificationBadgeCounts?.get(session.id) ?? 0}
              deleteProtected={taskCenterData.deleteProtectedSessionIds.has(session.id)}
              onOpen={() => onOpenSession(session, project)}
              onToggleFavorite={() => onToggleFavorite(session)}
              onTogglePin={() => onToggleSessionPin(session)}
              onToggleTeamLeader={
                canToggleTeamLeader
                  ? () => onToggleTeamLeader(session, project, boundEmployee)
                  : undefined
              }
              onRenameSession={onRenameSession}
              onCopySessionId={() => onCopySessionId(session)}
              onShowStats={(origin) => onShowStats(session, origin)}
              onDelete={(origin) => onDeleteSession(session, origin)}
              onSessionMutationStart={taskCenterData.actions.beginSessionMetadataMutation}
              onSessionUpdated={taskCenterData.actions.applySessionMetadata}
              onGlobalTagChange={taskCenterData.actions.refreshSessions}
              onMenuOpenChange={(open) => onNestedInteractionChange(`session:${session.id}`, open)}
            />
          );
        };
        const teamActivity = activityByWorkspace.get(key);
        const primarySession = leaderSessions[0] ?? recent[0] ?? earlier[0];
        const runningSession = sessions.find((session) => activity.get(session.id) === 'running');
        const runningMemberName = runningSession
          ? (employeesByActiveSessionId.get(runningSession.id)?.name
            || getSessionDisplayText(runningSession)
            || t('globalSidebar.untitledSession'))
          : null;
        const summaryLead = runningMemberName ? `${runningMemberName} 运行中…` : null;
        const summaryText = (runningSession?.lastMessagePreview
          ?? primarySession?.lastMessagePreview
          ?? '').trim() || (runningMemberName ? '' : '点击开始与项目负责人对话');
        const latestActiveAt = sessions.reduce<string | null>((latest, session) => {
          if (!session.lastActiveAt) return latest;
          if (!latest) return session.lastActiveAt;
          return Date.parse(session.lastActiveAt) > Date.parse(latest) ? session.lastActiveAt : latest;
        }, null);
        const handleOpenTeamCard = () => {
          if (primarySession) {
            onOpenSession(primarySession, project);
          } else {
            onOpenWorkspace(project);
          }
        };
        return (
          <div
            key={project.id}
            className={faceMode === 'meeting' ? 'mb-1 global-sidebar-mode-stagger-item' : 'global-sidebar-mode-stagger-item'}
            style={
              isActiveFace && isModeFlipping
                ? ({ '--stagger-index': Math.min(index, 8) } as React.CSSProperties)
                : undefined
            }
            ref={isActiveFace ? (node) => {
              if (node) workspaceRefs.current.set(key, node);
              else workspaceRefs.current.delete(key);
            } : undefined}
          >
            {faceMode === 'chat' ? (
              <ClassicWorkspaceRow
                project={project}
                expanded={faceExpandedSet.has(key)}
                active={isActiveWorkspaceContext && !activeSessionId}
                isGenerating={teamActivity?.running ?? false}
                waitingCount={teamActivity?.waiting ?? 0}
                hasCompleted={teamActivity?.completed ?? false}
                recentlyCreated={recentlyCreatedWorkspaceKey === key}
                actionTipPosition={index === 0 ? 'bottom' : 'top'}
                onToggle={() => onToggleWorkspace(project)}
                onOpenWorkspace={() => onOpenWorkspace(project)}
                onTogglePin={() => onTogglePin(project)}
                onAgentSettings={(origin) => onAgentSettings(project, origin)}
                onArchive={() => onArchive(project)}
                onOpenFolder={() => onOpenFolder(project)}
                onRemove={(origin) => onRemove(project, origin)}
                onMenuOpenChange={(open) => onNestedInteractionChange(`workspace:${project.id}`, open)}
              />
            ) : (
              <WorkspaceRow
                project={project}
                expanded={faceExpandedSet.has(key)}
                active={isActiveWorkspaceContext}
                isGenerating={teamActivity?.running ?? false}
                waitingCount={teamActivity?.waiting ?? 0}
                hasCompleted={teamActivity?.completed ?? false}
                memberCount={sessions.length}
                summaryLead={summaryLead}
                summaryText={summaryText}
                latestActiveAt={latestActiveAt}
                recentlyCreated={recentlyCreatedWorkspaceKey === key}
                actionTipPosition={index === 0 ? 'bottom' : 'top'}
                onOpenCard={handleOpenTeamCard}
                onToggle={() => onToggleWorkspace(project)}
                onCreateMember={(origin) => onCreateMember(project, origin)}
                onTogglePin={() => onTogglePin(project)}
                onAgentSettings={(origin) => onAgentSettings(project, origin)}
                onArchive={() => onArchive(project)}
                onOpenFolder={() => onOpenFolder(project)}
                onRemove={(origin) => onRemove(project, origin)}
                onMenuOpenChange={(open) => onNestedInteractionChange(`workspace:${project.id}`, open)}
              />
            )}
            {isActiveFace && faceExpandedSet.has(key) && teamAgentId && (
              <DispatchPanel key={teamAgentId} teamId={teamAgentId} />
            )}
            <WorkspaceSessionBranch
              expanded={faceExpandedSet.has(key)}
              classicLayout={faceMode === 'chat'}
              leaderContent={
                leaderSessions.length > 0
                  ? leaderSessions.map((session) => renderSessionRow(session, true))
                  : undefined
              }
              hasTreeContent={hasTreeContent}
            >
              {isLoadingEmpty ? (
                <div className="flex flex-col gap-0.5 py-1" data-global-sidebar-session-placeholder>
                  {[0, 1, 2].map((item) => (
                    <div key={item} className="h-8" aria-hidden="true" />
                  ))}
                </div>
              ) : (
                <>
                  {workspaceSessionState?.error && (
                    <div className="my-1 rounded-lg border border-dashed border-[var(--line)] px-3 py-2">
                      <div className="flex items-center gap-2 text-xs text-[var(--warning)]">
                        <AlertIcon className="h-3.5 w-3.5" />
                        <span className="min-w-0 flex-1 truncate">{workspaceSessionState.error}</span>
                        <button
                          type="button"
                          onClick={() => ensureWorkspaceSessions([project.path], true)}
                          className="rounded-md p-1 hover:bg-[var(--paper-inset)]"
                          aria-label={tLauncher('rightRail.retry')}
                        >
                          <RefreshIcon className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                  {sessions.length === 0 && !workspaceSessionState?.error ? (
                    <p className="px-3 py-2 text-xs text-[var(--ink-muted)]">
                      {sessionView === 'favorites'
                        ? tLauncher('rightRail.emptyFavorites')
                        : t('globalSidebar.emptyWorkspaceSessions')}
                    </p>
                  ) : (
                    <>
                      {visibleRecent.map((session) => renderSessionRow(session))}
                      {hiddenRecentCount > 0 && (
                        <button
                          type="button"
                          onClick={() => onLoadMore(project, memberRecent.length, visibleRecent.length)}
                          className={pagingClassName}
                          data-global-sidebar-load-more
                        >
                          <span className="min-w-0 flex-1 truncate text-left">{t('globalSidebar.loadMore')}</span>
                          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-[var(--ink-muted)]">
                            <span>{t('globalSidebar.earlierCount', { count: loadMoreCount })}</span>
                            <ChevronDownIcon className="h-3 w-3 shrink-0" />
                          </span>
                        </button>
                      )}
                      {memberEarlier.length > 0 && !earlierFoldedIntoLoadMore && (
                        <div className={memberRecent.length > 0 ? 'mt-0.5' : undefined} data-global-sidebar-earlier-section>
                          <button
                            type="button"
                            onClick={() => onToggleEarlier(project)}
                            aria-expanded={earlierExpanded}
                            className={pagingClassName}
                            data-global-sidebar-earlier-toggle
                          >
                            <span className="min-w-0 flex-1 truncate text-left">{t('globalSidebar.earlier')}</span>
                            <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-[var(--ink-muted)]">
                              <span>
                                {earlierExpanded
                                  ? t('globalSidebar.earlierCollapse')
                                  : t('globalSidebar.earlierCount', { count: memberEarlier.length })}
                              </span>
                              <ChevronDownIcon
                                className={`h-3 w-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${
                                  earlierExpanded ? 'rotate-180' : ''
                                }`}
                              />
                            </span>
                          </button>
                          {earlierExpanded && (
                            <div className="flex flex-col gap-0.5" data-global-sidebar-earlier-list>
                              {memberEarlier.slice(0, earlierLimit).map((session) => renderSessionRow(session))}
                              {earlierLimit < memberEarlier.length && (
                                <button
                                  type="button"
                                  onClick={() => onLoadMoreEarlier(project, memberEarlier.length)}
                                  className={pagingClassName}
                                  data-global-sidebar-earlier-load-more
                                >
                                  <span className="min-w-0 flex-1 truncate text-left">{t('globalSidebar.loadMore')}</span>
                                  <span className="inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-[var(--ink-muted)]">
                                    <span>{t('globalSidebar.earlierCount', { count: memberEarlier.length - earlierLimit })}</span>
                                    <ChevronDownIcon className="h-3 w-3 shrink-0" />
                                  </span>
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </WorkspaceSessionBranch>
          </div>
        );
      })}

      {archivedProjects.length > 0 && (
        <div className="pt-2">
          <button
            type="button"
            onClick={onToggleArchived}
            aria-expanded={archivedExpanded}
            className="group/disclosure flex h-8 w-full items-center gap-3 rounded-lg pl-4 pr-3 text-sm text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            data-global-sidebar-archived-toggle
          >
            <SidebarDisclosureSlot expanded={archivedExpanded} group="archived">
              <ArchiveIcon className="h-4 w-4" />
            </SidebarDisclosureSlot>
            <span className="global-sidebar-label min-w-0 flex-1 truncate text-left">{t('globalSidebar.archived')}</span>
            <span className="text-xs tabular-nums text-[var(--ink-muted)]">{archivedProjects.length}</span>
          </button>
          {archivedExpanded && (
            <div className="ml-6 border-l border-[var(--line-subtle)] pl-1.5">
              {archivedProjects.map((project) => (
                <ArchivedWorkspaceRow
                  key={project.id}
                  project={project}
                  onUnarchive={() => onUnarchive(project)}
                  onAgentSettings={(origin) => onAgentSettings(project, origin)}
                  onOpenFolder={() => onOpenFolder(project)}
                  onRemove={(origin) => onRemove(project, origin)}
                  onMenuOpenChange={(open) => onNestedInteractionChange(`archived:${project.id}`, open)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </>
  );

  const showPlaceholderState = projectsLoading || Boolean(projectsError) || (projects.length === 0 && archivedProjects.length === 0);

  return (
    <section className="relative flex h-full min-h-0 flex-col" aria-label={t('globalSidebar.workspaces')}>
      <div className="flex h-8 shrink-0 items-center gap-0.5 pl-6 pr-2" data-global-sidebar-workspace-header>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--ink)]">
          {t('globalSidebar.workspaceSection')}
        </h2>
        {showSearchTrigger && (
          <Tip label={t('globalSidebar.search')} position="bottom" align="end" disabled={searchOpen || !searchAvailable}>
            <button
              type="button"
              disabled={!searchAvailable}
              title={searchAvailable ? undefined : t('about.desktopOnly', { ns: 'settings' })}
              onPointerEnter={onSearchPreload}
              onFocus={onSearchPreload}
              onClick={onSearchOpen}
              aria-label={t('globalSidebar.search')}
              aria-haspopup="dialog"
              aria-expanded={searchOpen}
              className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
                searchOpen
                  ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                  : 'text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]'
              }`}
              data-global-sidebar-search-trigger
            >
              <SearchIcon className="h-3.5 w-3.5" />
            </button>
          </Tip>
        )}
        <Tip label={t('globalSidebar.workspaceViewOptions')} position="bottom" align="end" disabled={viewMenuOpen}>
          <button
            ref={viewMenuRef}
            type="button"
            onClick={() => setViewMenu(!viewMenuOpen)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            aria-label={t('globalSidebar.workspaceViewOptions')}
          >
            <ListFilterIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
        <Popover
          open={viewMenuOpen}
          onClose={() => setViewMenu(false)}
          anchorRef={viewMenuRef}
          placement="bottom-end"
          className="global-sidebar-nested-layer w-56 py-1"
        >
          <MenuItem
            icon={sessionView === 'all' ? <CheckIcon className="h-3.5 w-3.5" /> : <GridIcon className="h-3.5 w-3.5" />}
            label={t('globalSidebar.allSessions')}
            active={sessionView === 'all'}
            onClick={() => { onSetSessionView('all'); setViewMenu(false); }}
          />
          <MenuItem
            icon={sessionView === 'favorites' ? <CheckIcon className="h-3.5 w-3.5" /> : <StarIcon className="h-3.5 w-3.5" />}
            label={t('globalSidebar.favoriteSessions')}
            active={sessionView === 'favorites'}
            onClick={() => { onSetSessionView('favorites'); setViewMenu(false); }}
          />
          <MenuItem
            icon={showAutomationSessions ? <EyeIcon className="h-3.5 w-3.5" /> : <EyeOffIcon className="h-3.5 w-3.5" />}
            label={showAutomationSessions
              ? t('globalSidebar.hideAutomationHistory')
              : t('globalSidebar.showAutomationHistory')}
            onClick={() => { onToggleAutomation(); setViewMenu(false); }}
          />
        </Popover>
        <Tip label={tLauncher('newAgentPanel.title')} position="bottom" align="end">
          <button
            type="button"
            onClick={(event) => onCreateAgent(event.currentTarget)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            aria-label={tLauncher('newAgentPanel.title')}
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
      </div>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-8 z-10 h-2"
        style={{
          background: 'linear-gradient(to bottom, var(--global-sidebar-bg), var(--global-sidebar-bg-a0))',
        }}
        data-global-sidebar-workspace-fade-top
      />

      {showPlaceholderState ? (
        <div
          className={`min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pt-2 ${fadeBottom ? 'pb-6' : 'pb-3'}`}
          role="tree"
          style={{ scrollbarGutter: 'stable' }}
        >
          {projectsLoading ? (
            <div className="space-y-2 px-1 py-2" aria-label={t('common.loading')}>
              {[0, 1, 2].map((item) => (
                <div key={item} className="h-8 animate-pulse rounded-lg bg-[var(--paper-inset)]/70 motion-reduce:animate-none" />
              ))}
            </div>
          ) : projectsError ? (
            <div className="mx-1 my-2 rounded-lg border border-dashed border-[var(--line)] px-3 py-3">
              <div className="flex items-center gap-2 text-xs text-[var(--warning)]">
                <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 flex-1">{projectsError}</span>
                <button
                  type="button"
                  onClick={onRetryProjects}
                  className="rounded-md p-1 hover:bg-[var(--paper-inset)]"
                  aria-label={tLauncher('rightRail.retry')}
                >
                  <RefreshIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <div className="px-2 py-2" data-global-sidebar-empty-projects>
              <button
                type="button"
                onClick={(event) => onCreateAgent(event.currentTarget)}
                data-global-sidebar-empty-team-cta
                className="flex h-11 w-full items-center justify-center gap-1.5 rounded-xl border-[1.5px] border-dashed border-[#cfc6b8] bg-white/30 px-3 text-sm font-medium text-[var(--ink)] transition-colors hover:border-solid hover:border-[var(--accent-warm)] hover:bg-[#efe6de] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] dark:border-[var(--line-strong)] dark:bg-[var(--paper-inset)]/40 dark:hover:border-solid dark:hover:border-[var(--accent-warm)] dark:hover:bg-[var(--paper-elevated)]"
              >
                <PlusIcon className="h-4 w-4 text-[var(--accent-warm)]" />
                <span className="global-sidebar-label">{t('globalSidebar.emptyCreateTeam')}</span>
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          className="global-sidebar-mode-stage min-h-0 flex-1"
          data-global-sidebar-mode-stage={workspaceMode}
        >
          <div
            className="global-sidebar-mode-flipper"
            data-sidebar-mode-flipper
            data-workspace-mode={workspaceMode}
          >
            {(['chat', 'meeting'] as const).map((faceMode) => {
              const isActiveFace = workspaceMode === faceMode;
              const shouldMountContent = isActiveFace || isModeFlipping;
              const faceExpandedSet = faceMode === 'chat' ? chatExpandedSet : meetingExpandedSet;
              return (
                <div
                  key={faceMode}
                  data-sidebar-face={faceMode}
                  data-global-sidebar-workspace-list={isActiveFace ? '' : undefined}
                  aria-hidden={!isActiveFace}
                  inert={!isActiveFace}
                  role={isActiveFace ? 'tree' : undefined}
                  className={`global-sidebar-mode-face global-sidebar-mode-face-${faceMode} overscroll-contain px-2 pt-2 ${fadeBottom ? 'pb-6' : 'pb-3'} ${isActiveFace && isModeFlipping ? 'is-entering' : ''}`}
                  style={{ scrollbarGutter: 'stable' }}
                >
                  {shouldMountContent && renderWorkspaceFaceContent(faceMode, faceExpandedSet, isActiveFace)}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

interface ClassicWorkspaceRowProps {
  project: Project;
  expanded: boolean;
  active: boolean;
  isGenerating: boolean;
  waitingCount: number;
  hasCompleted: boolean;
  recentlyCreated: boolean;
  actionTipPosition: 'top' | 'bottom';
  onToggle: () => void;
  onOpenWorkspace: () => void;
  onTogglePin: () => void;
  onAgentSettings: (origin?: HTMLElement | null) => void;
  onArchive: () => void;
  onOpenFolder: () => void;
  onRemove: (origin?: HTMLElement | null) => void;
  onMenuOpenChange: (open: boolean) => void;
}

function ClassicWorkspaceRow({
  project,
  expanded,
  active,
  isGenerating,
  waitingCount,
  hasCompleted,
  recentlyCreated,
  actionTipPosition,
  onToggle,
  onOpenWorkspace,
  onTogglePin,
  onAgentSettings,
  onArchive,
  onOpenFolder,
  onRemove,
  onMenuOpenChange,
}: ClassicWorkspaceRowProps) {
  const { t } = useTranslation('app');
  const { t: tLauncher } = useTranslation('launcher');
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const displayName = resolveTeamDisplayName({ project });

  const setMenu = useCallback((open: boolean) => {
    setMenuOpen(open);
    onMenuOpenChange(open);
  }, [onMenuOpenChange]);
  useNestedInteractionCleanup(onMenuOpenChange);

  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      aria-current={active ? 'page' : undefined}
      className="global-sidebar-row global-sidebar-resource-row group/workspace relative flex h-8 select-none items-center transition-colors"
      data-menu-open={menuOpen || undefined}
      data-recently-created={recentlyCreated || undefined}
      data-global-sidebar-workspace-row
      onMouseDown={(event) => {
        if (event.button === 2) {
          event.preventDefault();
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        menuRef.current?.focus();
        setMenu(true);
      }}
    >
      <button
        type="button"
        onClick={onToggle}
        className="group/disclosure flex h-full min-w-0 flex-1 items-center gap-4 pl-4 pr-2 text-left text-sm text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
      >
        <SidebarDisclosureSlot expanded={expanded} group="workspace">
          <WorkspaceIcon icon={project.icon} size={16} />
        </SidebarDisclosureSlot>
        <span
          className="global-sidebar-label min-w-0 flex-1 truncate font-semibold"
          data-global-sidebar-workspace-title
        >
          {displayName}
        </span>
        <span
          className="flex h-full w-8 shrink-0 items-center justify-center"
          data-global-sidebar-workspace-activity
        >
          {!expanded && (waitingCount > 0 ? (
            <span
              role="img"
              aria-label={t('globalSidebar.activity.waitingWorkspace', { count: waitingCount })}
              title={t('globalSidebar.activity.waitingWorkspace', { count: waitingCount })}
              className="flex items-center gap-1 text-xs font-medium text-[var(--ink)]"
            >
              <WaitingActivityDot />
              <span aria-hidden="true">{waitingCount}</span>
            </span>
          ) : hasCompleted && !isGenerating ? (
            <CompletedUnreadDot data-workspace-completed-dot="true" />
          ) : <TabActivityIndicator isGenerating={isGenerating} />)}
        </span>
      </button>
      <div
        className={`global-sidebar-workspace-actions pointer-events-none absolute inset-y-0 right-0 flex items-center gap-1 pl-6 transition-opacity ${menuOpen ? 'opacity-100' : 'opacity-0 group-hover/workspace:opacity-100 group-focus-within/workspace:opacity-100'}`}
        data-global-sidebar-workspace-actions
      >
        <Tip label={tLauncher('workspaceCard.more')} position={actionTipPosition} align="end" disabled={menuOpen}>
          <button
            ref={menuRef}
            type="button"
            onClick={() => setMenu(!menuOpen)}
            className={`global-sidebar-action-button flex items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] ${menuOpen ? 'pointer-events-auto' : 'pointer-events-none group-hover/workspace:pointer-events-auto group-focus-within/workspace:pointer-events-auto'}`}
            aria-label={tLauncher('workspaceCard.more')}
          >
            <MoreIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
        <Tip label={t('globalSidebar.newChatHere')} position={actionTipPosition} align="end">
          <button
            type="button"
            onClick={onOpenWorkspace}
            className={`global-sidebar-action-button flex items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] ${menuOpen ? 'pointer-events-auto' : 'pointer-events-none group-hover/workspace:pointer-events-auto group-focus-within/workspace:pointer-events-auto'}`}
            aria-label={t('globalSidebar.newChatHere')}
          >
            <PlusIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
      </div>
      <Popover
        open={menuOpen}
        onClose={() => {
          setMenu(false);
          menuRef.current?.focus();
        }}
        anchorRef={menuRef}
        placement="bottom-end"
        className="global-sidebar-nested-layer w-44 py-1"
      >
        <MenuItem icon={<SlidersIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.agentSettings')} onClick={() => { setMenu(false); onAgentSettings(menuRef.current); }} />
        <MenuItem icon={<FolderOpenIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.openFolder')} onClick={() => { setMenu(false); onOpenFolder(); }} />
        <MenuItem
          icon={project.pinnedAt ? <PinOffIcon className="h-3.5 w-3.5" /> : <PinIcon className="h-3.5 w-3.5" />}
          label={project.pinnedAt ? tLauncher('workspaceCard.unpin') : tLauncher('workspaceCard.pin')}
          onClick={() => { setMenu(false); onTogglePin(); }}
        />
        <MenuItem icon={<ArchiveIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.archive')} onClick={() => { setMenu(false); onArchive(); }} />
        <MenuItem icon={<TrashIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.remove')} tone="danger" onClick={() => { setMenu(false); onRemove(menuRef.current); }} />
      </Popover>
    </div>
  );
}

function getTeamMorandiToneIndex(teamKey: string): number {
  let hash = 2166136261;
  for (let i = 0; i < teamKey.length; i += 1) {
    hash ^= teamKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 6;
}

interface WorkspaceRowProps {
  project: Project;
  expanded: boolean;
  active: boolean;
  isGenerating: boolean;
  waitingCount: number;
  hasCompleted: boolean;
  memberCount: number;
  summaryLead: string | null;
  summaryText: string;
  latestActiveAt: string | null;
  recentlyCreated: boolean;
  actionTipPosition: 'top' | 'bottom';
  onOpenCard: () => void;
  onToggle: () => void;
  onCreateMember: (origin?: HTMLElement | null) => void;
  onTogglePin: () => void;
  onAgentSettings: (origin?: HTMLElement | null) => void;
  onArchive: () => void;
  onOpenFolder: () => void;
  onRemove: (origin?: HTMLElement | null) => void;
  onMenuOpenChange: (open: boolean) => void;
}

function WorkspaceRow({
  project,
  expanded,
  active,
  isGenerating,
  waitingCount,
  hasCompleted,
  memberCount,
  summaryLead,
  summaryText,
  latestActiveAt,
  recentlyCreated,
  actionTipPosition,
  onOpenCard,
  onToggle,
  onCreateMember,
  onTogglePin,
  onAgentSettings,
  onArchive,
  onOpenFolder,
  onRemove,
  onMenuOpenChange,
}: WorkspaceRowProps) {
  const { t, i18n } = useTranslation('app');
  const { t: tLauncher } = useTranslation('launcher');
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const addMemberRef = useRef<HTMLButtonElement | null>(null);
  const displayName = resolveTeamDisplayName({ project });
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const morandiIndex = getTeamMorandiToneIndex(project.agentId ?? project.id ?? project.path);
  const formattedTime = latestActiveAt ? formatTime(latestActiveAt, new Date(), locale) : '';

  const setMenu = useCallback((open: boolean) => {
    setMenuOpen(open);
    onMenuOpenChange(open);
  }, [onMenuOpenChange]);
  useNestedInteractionCleanup(onMenuOpenChange);

  return (
    <div
      role="treeitem"
      aria-expanded={expanded}
      aria-current={active ? 'page' : undefined}
      className={`global-sidebar-team-card global-sidebar-row global-sidebar-resource-row group/workspace relative flex select-none items-center gap-2.5 rounded-xl px-2.5 py-2 transition-colors ${
        active ? 'is-active' : ''
      }`}
      data-menu-open={menuOpen || undefined}
      data-recently-created={recentlyCreated || undefined}
      data-global-sidebar-workspace-row
      onClick={onOpenCard}
      onMouseDown={(event) => {
        if (event.button === 2) {
          event.preventDefault();
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        menuRef.current?.focus();
        setMenu(true);
      }}
    >
      <div className="global-sidebar-team-avatar-wrap relative h-[38px] w-[38px] shrink-0">
        <div
          className="global-sidebar-team-avatar-circle relative h-[38px] w-[38px] overflow-hidden rounded-full"
          style={{ backgroundColor: `var(--team-card-morandi-${morandiIndex})` }}
          data-team-avatar-tone={morandiIndex}
        >
          <img
            src={ministerHeadMark}
            alt=""
            aria-hidden="true"
            className="global-sidebar-team-avatar-img pointer-events-none"
          />
        </div>
        <span
          className="global-sidebar-team-activity-slot"
          data-global-sidebar-workspace-activity
        >
          {isGenerating ? (
            <span
              className="global-sidebar-team-status-dot is-running"
              data-team-card-status="running"
              aria-hidden="true"
            />
          ) : waitingCount > 0 ? (
            <span
              role="img"
              aria-label={t('globalSidebar.activity.waitingWorkspace', { count: waitingCount })}
              title={t('globalSidebar.activity.waitingWorkspace', { count: waitingCount })}
              className="global-sidebar-team-status-dot is-waiting"
              data-team-card-status="waiting"
            />
          ) : hasCompleted ? (
            <span
              className="global-sidebar-team-status-dot is-done"
              data-team-card-status="done"
              aria-hidden="true"
            />
          ) : null}
        </span>
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-h-[20px] items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1">
            <span
              className="global-sidebar-label min-w-0 truncate text-sm font-semibold text-[var(--ink)]"
              data-global-sidebar-workspace-title
            >
              {displayName}
            </span>
            {project.pinnedAt && (
              <PinIcon
                className="h-3 w-3 shrink-0 text-[var(--accent)]"
                aria-hidden="true"
                data-global-sidebar-team-pinned
              />
            )}
          </div>

          <div className="relative flex h-5 min-w-[44px] shrink-0 items-center justify-end">
            <span
              className={`text-xs tabular-nums text-[var(--ink-muted)] transition-opacity ${
                menuOpen ? 'opacity-0' : 'opacity-100 group-hover/workspace:opacity-0 group-focus-within/workspace:opacity-0'
              }`}
              data-global-sidebar-team-time
            >
              {formattedTime}
            </span>
            <div
              className={`global-sidebar-workspace-actions pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-0.5 transition-opacity ${
                menuOpen
                  ? 'opacity-100'
                  : 'opacity-0 group-hover/workspace:opacity-100 group-focus-within/workspace:opacity-100'
              }`}
              data-global-sidebar-workspace-actions
            >
              <Tip label={tLauncher('workspaceCard.more')} position={actionTipPosition} align="end" disabled={menuOpen}>
                <button
                  ref={menuRef}
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setMenu(!menuOpen);
                  }}
                  className={`flex h-[22px] w-[22px] items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-elevated)] hover:text-[var(--ink)] ${
                    menuOpen
                      ? 'pointer-events-auto'
                      : 'pointer-events-none group-hover/workspace:pointer-events-auto group-focus-within/workspace:pointer-events-auto'
                  }`}
                  aria-label={tLauncher('workspaceCard.more')}
                >
                  <MoreIcon className="h-3.5 w-3.5" />
                </button>
              </Tip>
              <Tip label="新建成员" position={actionTipPosition} align="end">
                <button
                  ref={addMemberRef}
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setMenu(false);
                    onCreateMember(addMemberRef.current);
                  }}
                  className={`flex h-[22px] w-[22px] items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-elevated)] hover:text-[var(--ink)] ${
                    menuOpen
                      ? 'pointer-events-auto'
                      : 'pointer-events-none group-hover/workspace:pointer-events-auto group-focus-within/workspace:pointer-events-auto'
                  }`}
                  aria-label={t('globalSidebar.newChatHere')}
                  data-global-sidebar-team-add-member
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                </button>
              </Tip>
            </div>
          </div>
        </div>

        <div className="flex items-end justify-between gap-2">
          <div
            className="line-clamp-2 min-w-0 flex-1 text-xs leading-[1.42] text-[var(--ink-muted)]"
            data-global-sidebar-team-summary
          >
            {summaryLead && (
              <span className="mr-1 font-medium text-[var(--accent)]">
                {summaryLead}
              </span>
            )}
            <span>{summaryText}</span>
          </div>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setMenu(false);
              onToggle();
            }}
            aria-expanded={expanded}
            aria-label={expanded ? `收起 ${displayName} 成员列表` : `展开 ${displayName} 成员列表`}
            title={expanded ? '收起成员列表' : '展开成员列表'}
            data-global-sidebar-team-toggle
            className={`global-sidebar-team-member-pill inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border px-1.5 text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
              expanded ? 'is-expanded' : ''
            }`}
          >
            <span>{memberCount}</span>
            <ChevronDownIcon
              className={`h-2.5 w-2.5 transition-transform duration-200 motion-reduce:transition-none ${
                expanded ? 'rotate-180' : ''
              }`}
            />
          </button>
        </div>
      </div>

      <Popover
        open={menuOpen}
        onClose={() => {
          setMenu(false);
          menuRef.current?.focus();
        }}
        anchorRef={menuRef}
        placement="bottom-end"
        className="global-sidebar-nested-layer w-44"
      >
        <div className="py-1" onClick={(event) => event.stopPropagation()}>
          <MenuItem icon={<SlidersIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.agentSettings')} onClick={() => { setMenu(false); onAgentSettings(menuRef.current); }} />
          <MenuItem icon={<FolderOpenIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.openFolder')} onClick={() => { setMenu(false); onOpenFolder(); }} />
          <MenuItem
            icon={project.pinnedAt ? <PinOffIcon className="h-3.5 w-3.5" /> : <PinIcon className="h-3.5 w-3.5" />}
            label={project.pinnedAt ? tLauncher('workspaceCard.unpin') : tLauncher('workspaceCard.pin')}
            onClick={() => { setMenu(false); onTogglePin(); }}
          />
          <MenuItem icon={<ArchiveIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.archive')} onClick={() => { setMenu(false); onArchive(); }} />
          <MenuItem icon={<TrashIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.remove')} tone="danger" onClick={() => { setMenu(false); onRemove(menuRef.current); }} />
        </div>
      </Popover>
    </div>
  );
}

function WaitingActivityDot() {
  // B3: solid non-pulsing dot so waiting_for_user stays visually distinct from
  // the pulsing orange running dot; the date column keeps the "待确认" pill.
  return (
    <span
      aria-hidden="true"
      data-session-status-dot="waiting_for_user"
      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-warm)]"
    />
  );
}

function CompletedUnreadDot({ className = '', ...props }: {
  className?: string;
  'data-workspace-completed-dot'?: 'true';
  'data-session-status-dot'?: 'completed';
}) {
  const { t } = useTranslation('app');
  const label = t('globalSidebar.activity.completedUnread');
  return (
    <span
      {...props}
      role="img"
      aria-label={label}
      title={label}
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)] ${className}`}
    />
  );
}

interface SessionRowProps {
  capsule?: Capsule;
  onMatter: (id: string) => void;
  session: SessionMetadata;
  employee?: EmployeeRecord;
  isLeader?: boolean;
  project: Project;
  activity: SessionActivity | undefined;
  active: boolean;
  tags: SessionTag[];
  unreadNotificationCount: number;
  deleteProtected: boolean;
  onOpen: () => void;
  onPopout?: (position?: { x: number; y: number }) => void;
  onToggleFavorite: () => void;
  onTogglePin: () => void;
  onToggleTeamLeader?: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<SessionMetadata | null>;
  onCopySessionId: () => void;
  onShowStats: (origin?: HTMLElement | null) => void;
  onDelete: (origin?: HTMLElement | null) => void;
  onSessionMutationStart: (sessionId: string, scope?: 'session' | 'global') => number;
  onSessionUpdated: (session: SessionMetadata, mutationSequence: number) => boolean;
  onGlobalTagChange: () => void;
  onMenuOpenChange: (open: boolean) => void;
}

function SessionRow({
  capsule,
  onMatter,
  session,
  employee,
  isLeader = false,
  project,
  activity,
  active,
  tags,
  unreadNotificationCount,
  deleteProtected,
  onOpen,
  onPopout,
  onToggleFavorite,
  onTogglePin,
  onToggleTeamLeader,
  onRenameSession,
  onCopySessionId,
  onShowStats,
  onDelete,
  onSessionMutationStart,
  onSessionUpdated,
  onGlobalTagChange,
  onMenuOpenChange,
}: SessionRowProps) {
  const { t: tLauncher, i18n } = useTranslation('launcher');
  const { t } = useTranslation('app');
  const locale = isSupportedLocale(i18n.language) ? i18n.language : 'zh-CN';
  const [menuOpen, setMenuOpen] = useState(false);
  const [dragGhost, setDragGhost] = useState<{
    clientX: number;
    clientY: number;
    outside: boolean;
  } | null>(null);
  const displayTitle = employee?.name?.trim() || getSessionDisplayText(session);
  const fullTitle = employee?.name?.trim() || getFullSessionDisplayText(session);
  const teamLabel = resolveTeamDisplayName({ project });
  const resolvedTags = useMemo(
    () => resolveSessionTagsWithActivity(tags, activity),
    [tags, activity],
  );
  const waiting = activity === 'waiting_for_user';
  const completedUnread = activity === 'completed' && !active
    && capsule?.status !== 'needs_you' && capsule?.status !== 'error' && capsule?.status !== 'working';
  const statusLabel = activity
    ? t(`globalSidebar.activity.${completedUnread ? 'completedUnread' : activity}`)
    : unreadNotificationCount > 0
      ? tLauncher('rightRail.unreadNotifications', { count: unreadNotificationCount })
      : t('globalSidebar.activity.idle');
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const suppressNextClickRef = useRef(false);
  const hoverShowTimerRef = useRef<number | null>(null);
  const hoverHideTimerRef = useRef<number | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{
    position: HoverPreviewPosition;
    anchorRect: HoverPreviewRect;
    sidebarRect: { left: number; right: number };
    openedAt: Date;
  } | null>(null);

  const clearHoverTimers = useCallback(() => {
    if (hoverShowTimerRef.current !== null) {
      window.clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  }, []);

  const hideHoverPreviewNow = useCallback(() => {
    clearHoverTimers();
    setHoverPreview(null);
  }, [clearHoverTimers]);

  useCloseLayer(() => {
    if (!hoverPreview) return false;
    hideHoverPreviewNow();
    return true;
  }, 60);

  useEffect(() => {
    if (!hoverPreview) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposingEvent(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        hideHoverPreviewNow();
      }
    };
    const handleDismissOnScrollOrResize = () => {
      hideHoverPreviewNow();
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('scroll', handleDismissOnScrollOrResize, true);
    window.addEventListener('resize', handleDismissOnScrollOrResize);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleDismissOnScrollOrResize, true);
      window.removeEventListener('resize', handleDismissOnScrollOrResize);
    };
  }, [hoverPreview, hideHoverPreviewNow]);

  useEffect(() => {
    return subscribeHoverPreviewPeer(session.id, hideHoverPreviewNow);
  }, [session.id, hideHoverPreviewNow]);

  useEffect(() => {
    return clearHoverTimers;
  }, [clearHoverTimers]);

  const scheduleHoverPreview = useCallback(() => {
    if (active || menuOpen || dragGhost) return;
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
    if (hoverPreview) return;
    if (hoverShowTimerRef.current !== null) {
      window.clearTimeout(hoverShowTimerRef.current);
    }
    hoverShowTimerRef.current = window.setTimeout(() => {
      hoverShowTimerRef.current = null;
      const rowEl = rowRef.current;
      if (!rowEl) return;
      const rawAnchorRect = rowEl.getBoundingClientRect();
      const anchorRect: HoverPreviewRect = {
        top: rawAnchorRect.top,
        bottom: rawAnchorRect.bottom,
        left: rawAnchorRect.left,
        right: rawAnchorRect.right,
        width: rawAnchorRect.width,
        height: rawAnchorRect.height,
      };
      const sidebarEl = rowEl.closest('aside');
      const rawSidebarRect = sidebarEl?.getBoundingClientRect();
      const sidebarRect = rawSidebarRect
        ? { left: rawSidebarRect.left, right: rawSidebarRect.right }
        : { left: anchorRect.left, right: anchorRect.right };
      const position = clampHoverPreviewPosition({
        anchorRect,
        sidebarRect,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      notifyHoverPreviewOpened(session.id);
      setHoverPreview({ position, anchorRect, sidebarRect, openedAt: new Date() });
    }, SIDEBAR_HOVER_PREVIEW_DELAY_MS);
  }, [active, dragGhost, hoverPreview, menuOpen, session.id]);

  const scheduleHoverPreviewHide = useCallback(() => {
    if (hoverShowTimerRef.current !== null) {
      window.clearTimeout(hoverShowTimerRef.current);
      hoverShowTimerRef.current = null;
    }
    if (!hoverPreview) return;
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
    }
    hoverHideTimerRef.current = window.setTimeout(() => {
      hoverHideTimerRef.current = null;
      setHoverPreview(null);
    }, SIDEBAR_HOVER_PREVIEW_LEAVE_GRACE_MS);
  }, [hoverPreview]);

  const cancelHoverPreviewHide = useCallback(() => {
    if (hoverHideTimerRef.current !== null) {
      window.clearTimeout(hoverHideTimerRef.current);
      hoverHideTimerRef.current = null;
    }
  }, []);

  const setMenu = useCallback((open: boolean) => {
    if (open) hideHoverPreviewNow();
    setMenuOpen(open);
    onMenuOpenChange(open);
  }, [hideHoverPreviewNow, onMenuOpenChange]);
  useNestedInteractionCleanup(onMenuOpenChange);

  const hoverStatusTone: HoverPreviewStatusTone = capsule?.status === 'error' || activity === 'error'
    ? 'error'
    : capsule?.status === 'needs_you' || waiting
      ? 'waiting'
      : capsule?.status === 'working' || activity === 'running'
        ? 'running'
        : completedUnread || activity === 'completed'
          ? 'completed'
          : 'idle';
  const hoverStatusLabel = capsule
    ? t(`globalSidebar.capsule.${capsule.status}`, { count: capsule.count })
    : statusLabel;
  const hoverPreviewText = (session.lastMessagePreview ?? '').trim() || undefined;
  const visibleHoverPreview = !active && !menuOpen && !dragGhost ? hoverPreview : null;

  const triggerPopout = useCallback(
    (position?: { x: number; y: number }) => {
      if (onPopout) {
        onPopout(position);
        return;
      }
      void openSessionPopoutWindow({
        sessionId: session.id,
        projectId: project.id,
        agentDir: session.agentDir || project.path,
        title: teamLabel ? `${teamLabel} / ${displayTitle}` : displayTitle,
        x: position?.x,
        y: position?.y,
      });
    },
    [displayTitle, onPopout, project.id, project.path, session.agentDir, session.id, teamLabel],
  );

  const handleRowPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || menuOpen) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-global-sidebar-session-action-overlay]')) return;

      const startX = event.clientX;
      const startY = event.clientY;
      const sidebarEl = rowRef.current?.closest('aside');
      let dragging = false;

      const isOutsideSidebar = (clientX: number): boolean => {
        if (!sidebarEl) return false;
        const rect = sidebarEl.getBoundingClientRect();
        return clientX > rect.right + 16 || clientX < rect.left - 16;
      };

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!dragging) {
          const dist = Math.hypot(dx, dy);
          if (dist < 10) return;
          // Preserve vertical list scrolling; only engage popout drag when moving horizontally enough.
          if (Math.abs(dx) < Math.abs(dy) * 0.7) {
            cleanup();
            return;
          }
          dragging = true;
        }
        setDragGhost({
          clientX: moveEvent.clientX,
          clientY: moveEvent.clientY,
          outside: isOutsideSidebar(moveEvent.clientX),
        });
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
      };

      const onCancel = () => {
        cleanup();
        if (dragging) {
          setDragGhost(null);
        }
      };

      const onUp = (upEvent: PointerEvent) => {
        cleanup();
        if (!dragging) return;
        setDragGhost(null);
        suppressNextClickRef.current = true;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 0);
        if (isOutsideSidebar(upEvent.clientX)) {
          triggerPopout({
            x: Math.max(0, upEvent.screenX - 120),
            y: Math.max(0, upEvent.screenY - 24),
          });
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [menuOpen, triggerPopout],
  );

  return (
    <div
      ref={rowRef}
      role="treeitem"
      aria-current={active ? 'page' : undefined}
      className={
        isLeader && !active
          ? 'global-sidebar-row global-sidebar-leader-row group/session relative flex h-8 select-none items-center gap-1.5 pl-2 pr-1 text-[var(--ink)]'
          : `global-sidebar-row global-sidebar-resource-row group/session relative flex h-8 select-none items-center gap-1.5 pl-2 pr-1 transition-colors ${
              active ? 'text-[var(--ink)]' : 'text-[var(--ink-secondary)]'
            }`
      }
      data-menu-open={menuOpen || undefined}
      data-global-sidebar-session-row
      data-global-sidebar-leader-row={isLeader || undefined}
      data-session-activity={activity ?? (unreadNotificationCount > 0 ? 'unread' : 'idle')}
      onMouseEnter={scheduleHoverPreview}
      onMouseLeave={scheduleHoverPreviewHide}
      onPointerDown={(event) => {
        hideHoverPreviewNow();
        handleRowPointerDown(event);
      }}
      onMouseDown={(event) => {
        if (event.button === 2) {
          event.preventDefault();
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        menuRef.current?.focus();
        setMenu(true);
      }}
    >
      <button
        type="button"
        onClick={() => {
          if (suppressNextClickRef.current) return;
          hideHoverPreviewNow();
          onOpen();
        }}
        onFocus={(event) => {
          if (event.currentTarget.matches(':focus-visible')) {
            scheduleHoverPreview();
          }
        }}
        onBlur={scheduleHoverPreviewHide}
        onDoubleClick={(event) => {
          event.preventDefault();
          hideHoverPreviewNow();
          triggerPopout();
        }}
        aria-description={statusLabel}
        title={statusLabel}
        className="flex h-full w-full min-w-[44px] flex-1 items-center gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
      >
        <OverflowNameTooltip
          label={displayTitle}
          tooltipLabel={fullTitle}
          contentIsTruncated={displayTitle !== fullTitle}
          delayMs={1_000}
          className={`global-sidebar-label min-w-[44px] flex-1 truncate text-sm ${
            active || waiting
              ? 'font-semibold'
              : completedUnread
                ? 'font-semibold text-[var(--ink)]'
                : isLeader
                  ? 'font-medium'
                  : ''
          }`}
          data-global-sidebar-session-title
        />
        {(session.pinnedAt || resolvedTags.length > 0) && (
          <span className="global-sidebar-session-idle-tail inline-flex shrink-0 items-center gap-1.5">
            {session.pinnedAt && (
              <PinIcon
                role="img"
                aria-label={tLauncher('rightRail.pinned')}
                className="h-3 w-3 shrink-0 text-[var(--ink-muted)]"
                data-global-sidebar-session-pinned
              />
            )}
            {resolvedTags.map((tag, index) => <SessionTagBadge key={`${tag.type}-${index}`} tag={tag} />)}
          </span>
        )}
        {completedUnread && capsule && (
          <span className="global-sidebar-session-idle-tail ml-auto inline-flex shrink-0">
            <CompletedUnreadDot data-session-status-dot="completed" />
          </span>
        )}
        {!capsule && <span
          className={`ml-auto inline-flex items-center gap-1 text-xs tabular-nums text-[var(--ink-muted)] ${waiting ? 'min-w-0 max-w-[72px] shrink' : 'shrink-0 global-sidebar-session-idle-tail'}`}
          data-global-sidebar-session-date
          title={statusLabel}
        >
          {waiting ? (
            <span className="block truncate rounded bg-[var(--accent-warm-subtle)] px-1 font-medium text-[var(--ink)]">
              {t('globalSidebar.activity.waitingLabel')}
            </span>
          ) : unreadNotificationCount > 0 && !completedUnread ? (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent-warm-subtle)] px-1 font-semibold text-[var(--accent-warm)]">
              {unreadNotificationCount > 99 ? '99+' : unreadNotificationCount}
            </span>
          ) : (
            <span
              className={`inline-block whitespace-nowrap text-right ${getSidebarTailMinWidthClass(locale)}`}
              data-global-sidebar-session-date-text
            >
              {completedUnread && <CompletedUnreadDot data-session-status-dot="completed" className="mr-1 align-middle" />}
              {formatTime(session.lastActiveAt, new Date(), locale)}
            </span>
          )}
        </span>}
      </button>
      <EmployeeCapsule capsule={capsule} onSession={onOpen} onMatter={onMatter} />
      <div
        className="shrink-0 items-center justify-end gap-0.5"
        data-global-sidebar-session-action-overlay
      >
        <Tip label={tLauncher('rightRail.more')} align="end" disabled={menuOpen}>
          <button
            ref={menuRef}
            type="button"
            onClick={() => setMenu(!menuOpen)}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            aria-label={tLauncher('rightRail.more')}
          >
            <MoreIcon className="h-3.5 w-3.5" />
          </button>
        </Tip>
        <Tip
          label={session.favorite ? tLauncher('rightRail.unfavorite') : tLauncher('rightRail.favorite')}
          align="end"
          disabled={menuOpen}
        >
          <button
            type="button"
            onClick={onToggleFavorite}
            aria-pressed={Boolean(session.favorite)}
            aria-label={session.favorite ? tLauncher('rightRail.unfavorite') : tLauncher('rightRail.favorite')}
            className={`flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-[var(--paper-inset)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
              session.favorite ? 'text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
            }`}
            data-global-sidebar-session-favorite
          >
            <StarIcon className="h-3.5 w-3.5" fill={session.favorite ? 'currentColor' : 'none'} />
          </button>
        </Tip>
      </div>
      <SessionContextMenu
        open={menuOpen}
        onClose={() => {
          setMenu(false);
          menuRef.current?.focus();
        }}
        anchorRef={menuRef}
        session={session}
        displayTitle={displayTitle}
        deleteProtected={deleteProtected}
        onOpenInPopout={() => triggerPopout()}
        onCopySessionId={onCopySessionId}
        onToggleFavorite={onToggleFavorite}
        onTogglePin={onTogglePin}
        isTeamLeader={isLeader}
        onToggleTeamLeader={onToggleTeamLeader}
        onRenameSession={onRenameSession}
        onShowStats={onShowStats}
        onDelete={onDelete}
        onSessionMutationStart={onSessionMutationStart}
        onSessionUpdated={onSessionUpdated}
        onGlobalTagChange={onGlobalTagChange}
      />
      {visibleHoverPreview && (
        <SessionHoverPreviewCard
          title={displayTitle}
          teamName={teamLabel}
          statusLabel={hoverStatusLabel}
          statusTone={hoverStatusTone}
          previewText={hoverPreviewText}
          relativeTime={formatTime(session.lastActiveAt, visibleHoverPreview.openedAt, locale)}
          jumpLabel={t('globalSidebar.hoverPreview.jumpToSession')}
          position={visibleHoverPreview.position}
          anchorRect={visibleHoverPreview.anchorRect}
          sidebarRect={visibleHoverPreview.sidebarRect}
          onJump={() => {
            hideHoverPreviewNow();
            onOpen();
          }}
          onMouseEnter={cancelHoverPreviewHide}
          onMouseLeave={scheduleHoverPreviewHide}
        />
      )}
      {dragGhost && typeof document !== 'undefined' && createPortal(
        <div
          data-global-sidebar-popout-drag-ghost
          data-drag-outside={dragGhost.outside ? 'true' : 'false'}
          style={{
            left: `${dragGhost.clientX + 12}px`,
            top: `${dragGhost.clientY + 12}px`,
          }}
          className="pointer-events-none fixed z-[9999] flex items-center gap-2 rounded-lg border-[1.5px] border-[var(--accent)] bg-[var(--global-sidebar-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] shadow-lg"
        >
          <WorkspaceIcon icon={project.icon} size={14} />
          <span className="max-w-44 truncate">
            {teamLabel ? `${teamLabel} / ${displayTitle}` : displayTitle}
          </span>
          <span className="rounded-full bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-xs font-semibold text-[var(--accent)]">
            {dragGhost.outside
              ? t('globalSidebar.dragPopoutRelease')
              : t('globalSidebar.dragPopoutKeepDragging')}
          </span>
        </div>,
        document.body,
      )}
    </div>
  );
}

interface ArchivedWorkspaceRowProps {
  project: Project;
  onUnarchive: () => void;
  onAgentSettings: (origin?: HTMLElement | null) => void;
  onOpenFolder: () => void;
  onRemove: (origin?: HTMLElement | null) => void;
  onMenuOpenChange: (open: boolean) => void;
}

function ArchivedWorkspaceRow({ project, onUnarchive, onAgentSettings, onOpenFolder, onRemove, onMenuOpenChange }: ArchivedWorkspaceRowProps) {
  const { t: tLauncher } = useTranslation('launcher');
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLButtonElement | null>(null);
  const setMenu = useCallback((open: boolean) => {
    setMenuOpen(open);
    onMenuOpenChange(open);
  }, [onMenuOpenChange]);
  useNestedInteractionCleanup(onMenuOpenChange);
  return (
    <div className="group/archive flex h-8 items-center gap-2 rounded-lg px-3 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]">
      <WorkspaceIcon icon={project.icon} size={16} />
      <span className="global-sidebar-label min-w-0 flex-1 truncate">{resolveTeamDisplayName({ project })}</span>
      <Tip label={tLauncher('workspaceCard.more')} align="end" disabled={menuOpen}>
        <button
          ref={menuRef}
          type="button"
          onClick={() => setMenu(!menuOpen)}
          className={`flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] ${menuOpen ? '' : 'opacity-0 group-hover/archive:opacity-100 group-focus-within/archive:opacity-100'}`}
          aria-label={tLauncher('workspaceCard.more')}
        >
          <MoreIcon className="h-3.5 w-3.5" />
        </button>
      </Tip>
      <Popover
        open={menuOpen}
        onClose={() => {
          setMenu(false);
          menuRef.current?.focus();
        }}
        anchorRef={menuRef}
        placement="bottom-end"
        className="global-sidebar-nested-layer w-44 py-1"
      >
        <MenuItem icon={<UndoIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.unarchive')} onClick={() => { setMenu(false); onUnarchive(); }} />
        <MenuItem icon={<SlidersIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.agentSettings')} onClick={() => { setMenu(false); onAgentSettings(menuRef.current); }} />
        <MenuItem icon={<FolderOpenIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.openFolder')} onClick={() => { setMenu(false); onOpenFolder(); }} />
        <MenuItem icon={<TrashIcon className="h-3.5 w-3.5" />} label={tLauncher('workspaceCard.remove')} tone="danger" onClick={() => { setMenu(false); onRemove(menuRef.current); }} />
      </Popover>
    </div>
  );
}
