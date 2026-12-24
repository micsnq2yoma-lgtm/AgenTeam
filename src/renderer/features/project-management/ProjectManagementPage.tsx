import { normalizeWorkspacePathIdentity } from '../../../shared/workspacePath';
import { AUTO_TITLE_MIN_ROUNDS } from '../../../shared/sessionTitle';
import { getSessionGoal } from '@/api/sessionGoalClient';
import { cleanTitle, desktopAnchor, desktopRows, projectTitle, type Draft } from './conversationRows';
import { useLivePlans } from './livePlans';
import { useWaitingInbox, decisionKey, snooze } from './waitingInbox';
import { subscribeMatterFocus } from './matterFocus';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  evaluateMatterSessions,
  matterAccept,
  matterAddDeliverable,
  matterArchive,
  matterConfirmCandidate,
  matterCreate,
  matterDeliver,
  matterList,
  matterMarkUnavailable,
  matterStoreAvailable,
  matterUndo,
  openMatterDeliverable,
  submitMatterDecision,
  subscribeMatterChanged,
} from '@/api/matterClient';
import { getSessionDetails } from '@/api/sessionClient';
import { recoveryAnchor } from './recovery';
import { listProjectManagementItems } from '@/api/projectManagement';
import { taskCenterAvailable, taskList } from '@/api/taskCenter';
import CustomSelect from '@/components/CustomSelect';
import {
  ArchiveIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalIcon,
  FolderOpenIcon,
  PlusIcon,
  UndoIcon,
  SearchIcon,
} from '@/components/icons';
import { useToast } from '@/components/Toast';
import type { Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';
import { useEmployees } from '@/hooks/useEmployees';
import { usePassiveWorkspaceSessions } from '@/hooks/useTaskCenterData';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import type {
  MatterCreate,
  MatterDecision,
  MatterDeliverableInput,
  MatterRecord,
} from '../../../shared/types/matter';
import type { ProjectItem } from '../../../shared/types/projectManagement';
import type { Task } from '../../../shared/types/task';
import { MatterDetailDrawer } from './MatterDetailDrawer';
import {
  CreateMatterModal,
  RecoverRecentMattersModal,
  type RecentSessionBackfillCandidate,
} from './MatterDialogs';

export interface ProjectManagementPageProps {
  isActive?: boolean;
  onOpenSession?: (sessionId: string, messageId?: string) => void;
  onOpenWorkspace?: (project: Project) => void;
}

type MatterViewMode = 'overview' | 'deliverables';

interface UndoToastState {
  matterId: string;
  matterTitle: string;
  revision: number;
  targetRevision: number;
}

const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;

export default function ProjectManagementPage({
  isActive = true,
  onOpenSession,
}: ProjectManagementPageProps) {
  const { t } = useTranslation('task');
  const toast = useToast();
  const { projects } = useConfig();
  const employees = useEmployees();

  const visibleProjects = useMemo(
    () => projects.filter((p) => !p.hidden && !p.internal),
    [projects],
  );
  const visibleWorkspacePaths = useMemo(
    () => visibleProjects.map((p) => p.path),
    [visibleProjects],
  );
  const { sessions } = usePassiveWorkspaceSessions(visibleWorkspacePaths);

  const [matters, setMatters] = useState<MatterRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [viewMode, setViewMode] = useState<MatterViewMode>('overview');
  const [selectedTeamId, setSelectedTeamId] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedMatterId, setSelectedMatterId] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [draft,setDraft]=useState<Draft>();
  const plans=useLivePlans();
  const [createOpen, setCreateOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const [decisionInputs, setDecisionInputs] = useState<Record<string, string>>({});
  const [undoBanner, setUndoBanner] = useState<UndoToastState | null>(null);
  const [watcherTasks, setWatcherTasks] = useState<Task[]>([]);
  const [legacyItems, setLegacyManualItems] = useState<ProjectItem[]>([]);

  const teamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of visibleProjects) {
      const label = p.displayName || p.name;
      if (p.id) map.set(p.id, label);
      if (p.agentId) map.set(p.agentId, label);
    }
    return map;
  }, [visibleProjects]);

  const employeeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const emp of employees) {
      map.set(emp.id, emp.name);
    }
    return map;
  }, [employees]);

  const watcherTasksById = useMemo(() => {
    const map = new Map<string, Task>();
    for (const task of watcherTasks) {
      map.set(task.id, task);
    }
    return map;
  }, [watcherTasks]);

  const loadAll = useCallback(async () => {
    try {
      const [matterRows, tasksRes, legacyDocRes] = await Promise.allSettled([
        matterStoreAvailable() ? matterList(true) : Promise.resolve([] as MatterRecord[]),
        taskCenterAvailable() ? taskList() : Promise.resolve([] as Task[]),
        listProjectManagementItems(),
      ]);
      if (matterRows.status === 'fulfilled') {
        setMatters(matterRows.value);
      }
      if (tasksRes.status === 'fulfilled' && Array.isArray(tasksRes.value)) {
        setWatcherTasks(tasksRes.value.filter((item) => item.audience === 'internal_watcher'));
      }
      if (legacyDocRes.status === 'fulfilled' && Array.isArray(legacyDocRes.value?.items)) {
        setLegacyManualItems(
          legacyDocRes.value.items.filter((item) => item.source === 'manual'),
        );
      }
    } catch {
      // Tolerate transient boot errors.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void loadAll();
    return subscribeMatterFocus(setSelectedMatterId);
  }, [isActive, loadAll]);

  useEffect(() => {
    const unsub = subscribeMatterChanged(() => {
      void loadAll();
    });
    const controller = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:changed', () => {
        void loadAll();
      }, controller.signal);
    }
    return () => {
      unsub();
      controller.abort();
    };
  }, [loadAll]);

  const teamFilterOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of visibleProjects) {
      const id = p.agentId || p.id;
      if (id && !seen.has(id)) {
        seen.set(id, p.displayName || p.name);
      }
    }
    for (const m of matters) {
      if (m.teamId && !seen.has(m.teamId)) {
        seen.set(m.teamId, teamNameById.get(m.teamId) ?? m.teamId);
      }
    }
    return [...seen.entries()];
  }, [matters, teamNameById, visibleProjects]);

  const titles = useMemo(() => {
    const roots = new Map<string, number>();
    for (const m of matters) {
      const id = m.sourceAnchor.sessionId;
      roots.set(id, (roots.get(id) ?? 0) + 1);
    }
    for (const p of plans) {
      if (
        !matters.some((m) => m.sourceAnchor.sessionId === p.sessionId && m.sourceAnchor.turnId === p.turnId)
      )
        roots.set(p.sessionId, (roots.get(p.sessionId) ?? 0) + 1);
    }
    return matters.map((m) => ({
      ...m,
      title: projectTitle(
        m,
        roots.get(m.sourceAnchor.sessionId) ?? 1,
        (teamNameById.get(m.teamId) ?? '') + ' · ' + t('matter.collaborating'),
      ),
    }));
  }, [matters, plans, teamNameById, t]);
  const filteredMatters = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return titles.filter((m) => {
      if (selectedTeamId !== 'all' && m.teamId !== selectedTeamId && m.workspaceId !== selectedTeamId) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        m.title,
        m.progressSummary,
        m.sourceAnchor.quote,
        teamNameById.get(m.teamId) ?? '',
        employeeNameById.get(m.ownerEmployeeId) ?? '',
        ...m.deliverables.map((d) => d.label),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [employeeNameById, titles, searchQuery, selectedTeamId, teamNameById]);

  const confirmedMatters = useMemo(
    () => filteredMatters.filter((m) => m.confidenceTier === 'confirmed'),
    [filteredMatters],
  );
  const candidateMatters = useMemo(
    () => filteredMatters.filter((m) => m.confidenceTier === 'candidate' && m.status !== 'archived'),
    [filteredMatters],
  );

  const allInbox = useWaitingInbox(matters);
  const teamForPath = (path: string) => {
    if (!path) return undefined;
    const matches = visibleProjects.filter(
      (p) => normalizeWorkspacePathIdentity(p.path) === normalizeWorkspacePathIdentity(path),
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  // Reject stale replies when a workspace or session identity changes.
  const request = JSON.stringify(!isActive ? [] : sessions.map(s => [
    s.id, teamForPath(s.agentDir)?.agentId, s.agentDir, s.source, s.origin, s.cronTaskId,
  ]));
  const [admission, setAdmission] = useState<{ request: string; ids: Set<string> }>();
  useEffect(() => {
    let active = true;
    const teams = new Map<string, string | null>(JSON.parse(request));
    void evaluateMatterSessions([...teams.keys()]).then(rows => {
      if (!active) return;
      const ids = new Set(rows.filter(row => row.admitted && row.teamId &&
        teams.get(row.sessionId) === row.teamId).map(row => row.sessionId));
      setAdmission({ request, ids });
    }).catch(() => { if (active) setAdmission(undefined); });
    return () => { active = false; };
  }, [request]);
  const admitted = admission?.request === request ? admission.ids : new Set<string>();
  const matchesView = (team: string, text: string) =>
    (selectedTeamId === 'all' || selectedTeamId === team) &&
    text.toLowerCase().includes(searchQuery.trim().toLowerCase());
  const visibleRow = (row: (typeof allInbox.active)[number]) => {
    if ('matter' in row) return confirmedMatters.some((m) => m.id === row.matter.id);
    if (selectedTeamId === 'all' && !searchQuery.trim()) return true;
    const session = sessions.find((s) => s.id === row.block.sessionId);
    const team = session && teamForPath(session.agentDir);
    return !!team && matchesView(team.agentId || team.id, session?.title ?? '');
  };
  const inbox = {
    active: allInbox.active.filter(visibleRow),
    later: allInbox.later.filter(visibleRow),
    other: allInbox.other.filter((row) => confirmedMatters.some((m) => m.id === row.matter.id)),
  };
  const defer = async (row: typeof inbox.active[number], restore=false) => {
    try {
      await snooze(row,restore);
      if ('matter' in row) await loadAll();
    } catch { toast.error(t('matter.decisionSessionUnavailable')); }
  };
  const inProgressMatters = useMemo(
    () => confirmedMatters.filter((m) => m.status === 'in_progress' && !('awaitingAcceptance' in m && m.awaitingAcceptance)),
    [confirmedMatters],
  );
  const deliveredMatters = useMemo(
    () => confirmedMatters.filter((m) => m.status === 'delivered'),
    [confirmedMatters],
  );
  const archivedMatters = useMemo(
    () => confirmedMatters.filter((m) => m.status === 'archived'),
    [confirmedMatters],
  );

  const selectedMatter = useMemo(
    () => titles.find((m) => m.id === selectedMatterId) ?? null,
    [titles, selectedMatterId],
  );

  // User-triggered 14-day desktop session candidates (excludes group chats).
  const [recoverCandidates, setRecoverCandidates] = useState<RecentSessionBackfillCandidate[]>([]);
  const previewGeneration = useRef(0);
  async function loadPreview() {
    const generation = ++previewGeneration.current;
    setRecoverCandidates([]);
    setRecoverOpen(true);
    const cutoffMs = Date.now() - FOURTEEN_DAYS_MS;

    // Channel bindings may change without a sessions.json update.
    const fresh = await evaluateMatterSessions([...admitted]).catch(() => []);
    if (previewGeneration.current !== generation) return;
    const allowedTeams = new Map(fresh.filter(row => row.admitted).map(row => [row.sessionId, row.teamId]));
    const results: RecentSessionBackfillCandidate[] = [];

    for (const session of sessions) {
      if (!admitted.has(session.id)) continue;
      const updatedMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : 0;
      if (!Number.isFinite(updatedMs) || updatedMs < cutoffMs) continue;
      const title = cleanTitle(session.title);
      if (!title) continue;
      const matchedProject = session.agentDir
        ? teamForPath(session.agentDir)
        : undefined;
      if (!matchedProject) continue;
      const teamId = matchedProject.agentId ?? matchedProject.id;
      if (allowedTeams.get(session.id) !== teamId) continue;
      const details = await getSessionDetails(session.id);
      if (previewGeneration.current !== generation) return;
      if (!details || details.id !== session.id || details.agentDir !== session.agentDir) continue;
      const anchor = recoveryAnchor(details);
      if (!anchor || matters.some(({ sourceAnchor: a }) => a.sessionId === session.id &&
        (a.messageId === anchor.messageId || a.turnId === anchor.turnId))) continue;
      const owners=employees.filter(e=>e.teamAgentId===teamId && (!details.employeeId||e.id===details.employeeId));
      if(owners.length!==1)continue;
      const ownerEmp=owners[0]!;
      results.push({
        session,
        teamId,
        workspaceId: matchedProject.id,
        teamName: matchedProject.displayName || matchedProject.name,
        ownerEmployeeId: ownerEmp.id,
        title,
        ...anchor,
      });
      if (results.length === 30) break;
    }
    setRecoverCandidates(results);
  }

  const handleJumpToSource = useCallback(
    (sessionId: string, messageId?: string) => {
      onOpenSession?.(sessionId, messageId);
    },
    [onOpenSession],
  );

  const handleCreateMatter = useCallback(
    async (input: MatterCreate) => {
      setBusy(true);
      try {
        const created = await matterCreate(input);
        if(created.confidenceTier==='candidate'){
          await matterConfirmCandidate({id:created.id,expectedRevision:created.revision});
          await loadAll();
          return;
        }
        setSelectedMatterId(created.id);
        setUndoBanner({
          matterId: created.id,
          matterTitle: created.title,
          revision: created.revision,
          targetRevision: 1,
        });
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, toast],
  );

  const handleImportRecovered = useCallback(
    async (selected: RecentSessionBackfillCandidate[]) => {
      setBusy(true);
      try {
        let importedCount = 0;
        for (const item of selected) {
          await matterCreate({
            expectedRevision: 0,
            title: item.title,
            progressSummary: '',
            teamId: item.teamId,
            workspaceId: item.workspaceId,
            ownerEmployeeId: item.ownerEmployeeId,
            participantEmployeeIds: [],
            initiativeId: null,
            requireHumanAcceptance: false,
            sourceAnchor: {
              sessionId: item.session.id,
              messageId: item.messageId,
              turnId: item.turnId,
              quote: item.quote,
              channelKind: 'desktop',
            },
          });
          importedCount += 1;
        }
        toast.success(t('matter.recoverImported', { count: importedCount }));
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, t, toast],
  );

  const handleMigrateLegacyItem = (legacy: ProjectItem) => {
    const matches = visibleProjects.filter(
      (p) =>
        (legacy.teamId ? p.id === legacy.teamId || p.agentId === legacy.teamId : true) &&
        (!legacy.teamAgentId || legacy.teamAgentId === p.agentId) &&
        (!legacy.workspacePath || teamForPath(legacy.workspacePath) === p),
    );
    const team = matches.length === 1 ? matches[0] : undefined;
    const owners = employees.filter(
      (e) =>
        legacy.targetSessionId &&
        e.activeSessionId === legacy.targetSessionId &&
        e.teamAgentId === (team?.agentId || team?.id),
    );
    setDraft({
      title: legacy.title,
      progress: legacy.blockerNote,
      workspaceId: team?.id ?? '',
      owner: owners.length === 1 ? owners[0]?.id : undefined,
      anchor: desktopAnchor({ sourceKind: 'legacy_migration', legacyId: legacy.id }),
    });
    setCreateOpen(true);
  };

  const handleDecisionReply = useCallback(
    async (matter: MatterRecord, decision: MatterDecision, answer: string) => {
      const trimmed = answer.trim();
      if (!trimmed) return;
      setBusy(true);
      try {
        const result = await submitMatterDecision({ matter, decision, answer: trimmed });
        if (result.status === 'resolved') {
          toast.success(t('matter.decisionResolved'));
          setDecisionInputs((prev) => ({ ...prev, [decisionKey(matter,decision)]: '' }));
        } else if (result.reason === 'navigate_approval') {
          toast.info(t('matter.decisionOpenApproval'));
          handleJumpToSource(decision.sourceSessionId, matter.sourceAnchor.messageId);
        } else if (result.reason === 'session_unavailable') {
          toast.warning(t('matter.decisionSessionUnavailable'));
        } else {
          toast.info(t('matter.decisionConfirming'));
        }
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [handleJumpToSource, loadAll, t, toast],
  );

  const handleConfirmCandidate = useCallback(
    async (matter: MatterRecord) => {
      setBusy(true);
      try {
        await matterConfirmCandidate({ id: matter.id, expectedRevision: matter.revision });
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, toast],
  );

  const handleUndo = useCallback(
    async (matter: Pick<MatterRecord, 'id' | 'revision'>, targetRevision: number) => {
      setBusy(true);
      try {
        const res = await matterUndo({
          id: matter.id,
          expectedRevision: matter.revision,
          targetRevision,
        });
        if ('removed' in res) {
          if (selectedMatterId === matter.id) setSelectedMatterId(null);
        }
        setUndoBanner(null);
        toast.info(t('matter.undone'));
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, selectedMatterId, t, toast],
  );

  const handleAddDeliverable = useCallback(
    async (matter: MatterRecord, deliverable: MatterDeliverableInput) => {
      setBusy(true);
      try {
        const updated = await matterAddDeliverable({
          id: matter.id,
          expectedRevision: matter.revision,
          deliverable,
        });
        setUndoBanner(updated.undoHistory.some(step => step.revision === updated.revision) ? {
          matterId: updated.id,
          matterTitle: updated.title,
          revision: updated.revision,
          targetRevision: updated.revision,
        } : null);
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, toast],
  );

  const handleMarkUnavailable = useCallback(
    async (matter: MatterRecord, deliverableId: string) => {
      setBusy(true);
      try {
        await matterMarkUnavailable({
          id: matter.id,
          expectedRevision: matter.revision,
          deliverableId,
        });
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, toast],
  );

  const handleDeliver = useCallback(
    async (matter: MatterRecord) => {
      setBusy(true);
      try {
        await matterDeliver({ id: matter.id, expectedRevision: matter.revision });
        toast.success(t('matter.deliveredToast'));
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, t, toast],
  );

  const handleAccept = useCallback(
    async (matter: MatterRecord) => {
      setBusy(true);
      try {
        await matterAccept({ id: matter.id, expectedRevision: matter.revision });
        toast.success(t('matter.acceptedToast'));
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, t, toast],
  );

  const handleArchive = useCallback(
    async (matter: MatterRecord) => {
      setBusy(true);
      try {
        await matterArchive({ id: matter.id, expectedRevision: matter.revision });
        if (selectedMatterId === matter.id) setSelectedMatterId(null);
        await loadAll();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [loadAll, selectedMatterId, toast],
  );

  const handleIgnoreAllCandidates = useCallback(
    async (targets: MatterRecord[]) => {
      if (targets.length === 0) return;
      setBusy(true);
      const errors: string[] = [];
      try {
        for (const matter of targets) {
          try {
            await matterArchive({ id: matter.id, expectedRevision: matter.revision });
            if (selectedMatterId === matter.id) setSelectedMatterId(null);
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }
        await loadAll();
        if (errors.length > 0) {
          toast.error(errors[0]!);
        }
      } finally {
        setBusy(false);
      }
    },
    [loadAll, selectedMatterId, toast],
  );

  const migrated = new Set(matters.map((m) => m.sourceAnchor.legacyId));
  const legacyManualItems = legacyItems.filter((item) => !migrated.has(item.id));
  const [expandedOwners, setExpandedOwners] = useState<Set<string>>(new Set());
  const [pendingCandidatesOpen, setPendingCandidatesOpen] = useState(false);
  const isCandidateActive = (m: MatterRecord) =>
    m.candidateActive === true || (m.pendingDelegations ?? 0) > 0 || m.hostGoalActive === true;
  const activeCandidateMatters = candidateMatters.filter(isCandidateActive);
  const pendingReviewCandidates = candidateMatters.filter((m) => !isCandidateActive(m));
  const groupByOwner = (items: MatterRecord[]) => {
    const map = new Map<string, MatterRecord[]>();
    for (const matter of items) {
      const key = JSON.stringify([matter.teamId, matter.ownerEmployeeId || matter.sourceAnchor.sessionId]);
      const group = map.get(key) ?? [];
      group.push(matter);
      map.set(key, group);
    }
    return map;
  };
  const activeCandidateGroups = groupByOwner(activeCandidateMatters);
  const pendingCandidateGroups = groupByOwner(pendingReviewCandidates);
  const assigned = new Set(matters.map((m) => m.sourceAnchor.sessionId));
  const planRows = plans.flatMap((p, i) => {
    const session = sessions.find((s) => s.id === p.sessionId);
    const team = visibleProjects.find((t) => (t.agentId || t.id) === p.teamId);
    if (
      !session ||
      !team ||
      !admitted.has(session.id) ||
      teamForPath(session.agentDir) !== team ||
      plans.findIndex((x) => x.sessionId === p.sessionId) !== i ||
      matters.some((m) => m.sourceAnchor.sessionId === p.sessionId && m.sourceAnchor.turnId === p.turnId)
    )
      return [];
    const mature =
      session.titleSource === 'auto' &&
      (session.runtime === 'antigravity' || (session.stats?.turnCount ?? 0) >= AUTO_TITLE_MIN_ROUNDS);
    const name =
      cleanTitle(!assigned.has(session.id) && mature ? session.title : p.excerpt) ||
      (team.displayName || team.name) + ' · ' + t('matter.collaborating');
    return matchesView(p.teamId, name) ? [{ ...p, name, session }] : [];
  });
  const recent = desktopRows(
    sessions.filter((s) => {
      if (!s.agentDir) return false;
      const team = teamForPath(s.agentDir);
      return team && matchesView(team.agentId || team.id, cleanTitle(s.title));
    }),
    admitted,
  );
  const addSession = async (session: (typeof sessions)[number], title: string, turn?: string) => {
    const team = teamForPath(session.agentDir);
    if (!team) return;
    const teamId = team.agentId || team.id;
    const current = await evaluateMatterSessions([session.id]).catch(() => []);
    if (!current.some(row => row.sessionId === session.id && row.teamId === teamId && row.admitted)) {
      toast.error(t('matter.decisionSessionUnavailable'));
      return;
    }
    const owners = employees.filter(
      (e) =>
        e.teamAgentId === teamId &&
        e.activeSessionId === session.id &&
        (!session.employeeId || session.employeeId === e.id),
    );
    const owner = owners.length === 1 ? owners[0]?.id : undefined;
    let anchor = desktopAnchor({ sourceKind: 'manual', sessionId: owner ? session.id : '' });
    if (turn) {
      try {
        const data = await getSessionDetails(session.id);
        const root = data?.messages.find((m) => m.role === 'user' && (m.turnId ?? m.id) === turn);
        if (
          !data ||
          data.id !== session.id ||
          data.agentDir !== session.agentDir ||
          !root
        )
          throw Error();
        const source = recoveryAnchor({ ...data, messages: [root] });
        if (!source) throw Error();
        anchor = { sourceKind: 'chat', sessionId: session.id, channelKind: 'desktop', ...source };
      } catch {
        toast.error(t('matter.decisionSessionUnavailable'));
        return;
      }
    }
    if (!owner) {
      setDraft({ title, workspaceId: team.id, anchor });
      setCreateOpen(true);
      return;
    }
    await handleCreateMatter({
      expectedRevision: 0,
      title,
      teamId,
      workspaceId: team.id,
      ownerEmployeeId: owner,
      sourceAnchor: anchor,
      progressSummary: '',
      participantEmployeeIds: [],
      initiativeId: null,
      requireHumanAcceptance: false,
    });
  };
  const addCandidate = async (m: MatterRecord) => {
    const { sessionId, goalId } = m.sourceAnchor;
    if (!goalId || !m.hostAutoTitle || !m.hostGoalActive) return handleConfirmCandidate(m);
    try {
      const goal = await getSessionGoal(sessionId);
      if (goal?.id !== goalId || goal.sessionId !== sessionId) throw Error();
      await handleCreateMatter({
        expectedRevision: 0,
        title: cleanTitle(goal.objective) || m.title,
        teamId: m.teamId,
        workspaceId: m.workspaceId,
        ownerEmployeeId: m.ownerEmployeeId,
        sourceAnchor: desktopAnchor({ sourceKind: 'goal', goalId, sessionId }),
        progressSummary: '',
        participantEmployeeIds: [],
        initiativeId: null,
        requireHumanAcceptance: false,
      });
    } catch {
      toast.error(t('matter.decisionSessionUnavailable'));
    }
  };
  const chatRow = (id: string, session: string, label: string, add: () => void) => (
    <div key={id} className="flex items-center gap-3 px-4 py-2 text-xs text-[var(--ink-secondary)]">
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <button type="button" onClick={() => handleJumpToSource(session)}>
        {t('matter.backChat')}
      </button>
      <button type="button" disabled={busy} onClick={add}>
        {t('matter.addChat')}
      </button>

    </div>
  );
  const running = inProgressMatters.length + activeCandidateMatters.length + planRows.length;
  const isEmptyAll =
    !loading &&
    !legacyManualItems.length &&
    !running &&
    !pendingReviewCandidates.length &&
    !matters.some((m) => m.status !== 'archived' || m.confidenceTier === 'confirmed') &&
    !inbox.active.length &&
    !inbox.later.length;

  return (
    <div data-matter-page className="flex h-full min-h-0 flex-1 bg-[var(--paper)] text-[var(--ink)]">
      {/* Main column */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Top bar */}
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--paper-elevated)] px-6 py-3.5">
          <div className="flex items-center gap-3">
            <h1 className="text-base font-semibold text-[var(--ink)]">{t('matter.pageTitle')}</h1>
            <div className="inline-flex rounded-xl border border-[var(--line)] bg-[var(--paper-inset)] p-0.5">
              <button
                type="button"
                onClick={() => setViewMode('overview')}
                className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                  viewMode === 'overview'
                    ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                {t('matter.viewOverview')}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('deliverables')}
                className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                  viewMode === 'deliverables'
                    ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                {t('matter.viewDeliverables')} ({deliveredMatters.length})
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-muted)]" />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('matter.searchPlaceholder')}
                className="h-8 w-44 rounded-xl border border-[var(--line)] bg-[var(--paper)] pl-8 pr-2.5 text-xs text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            {/* Team filter */}
            {teamFilterOptions.length > 0 && (
              <CustomSelect
                size="sm"
                value={selectedTeamId}
                onChange={setSelectedTeamId}
                options={[
                  { value: 'all', label: t('matter.allTeams') },
                  ...teamFilterOptions.map(([id, label]) => ({ value: id, label })),
                ]}
                className="w-36"
              />
            )}

            <button
              type="button"
              onClick={() => void loadPreview()}
              className="h-8 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
            >
              {t('matter.recoverBtn')}
            </button>

            <button
              type="button"
              onClick={() => {setDraft(undefined);setCreateOpen(true);}}
              className="inline-flex h-8 items-center gap-1 rounded-xl bg-[var(--button-primary-bg)] px-3 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              {t('matter.createBtn')}
            </button>
          </div>
        </header>

        {/* Soft Undo banner */}
        {undoBanner && (
          <div
            data-matter-undo-banner
            className="flex items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--paper-inset)] px-6 py-2 text-xs text-[var(--ink-secondary)]"
          >
            <span>{t('matter.undoBannerText', { title: undoBanner.matterTitle })}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const target = matters.find((m) => m.id === undoBanner.matterId);
                  void handleUndo(
                    { id: undoBanner.matterId, revision: target?.revision ?? undoBanner.revision },
                    undoBanner.targetRevision,
                  );
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--paper-elevated)] px-2.5 py-1 font-medium text-[var(--accent)] shadow-xs hover:bg-[var(--hover-bg)]"
              >
                <UndoIcon className="h-3 w-3" />
                {t('matter.undo')}
              </button>
              <button
                type="button"
                onClick={() => setUndoBanner(null)}
                className="text-[var(--ink-muted)] hover:text-[var(--ink)]"
              >
                {t('matter.dismiss')}
              </button>
            </div>
          </div>
        )}

        {/* Content body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          {!!recent.length && viewMode!=='deliverables' && !loading &&
            <details className="mx-auto mb-4 max-w-4xl" open={!allInbox.active.length&&!plans.length&&!matters.some(m=>m.status==='needs_me'||m.status==='in_progress')}>
              <summary className="cursor-pointer text-xs text-[var(--ink-muted)]">{t('matter.recentChats')}</summary>
              {recent.map(s=>chatRow(s.id,s.id,cleanTitle(s.title),()=>void addSession(s,cleanTitle(s.title))))}
            </details>}
          {isEmptyAll ? (
            <div
              data-matter-empty-state
              className="mx-auto mt-16 flex max-w-md flex-col items-center rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] px-6 py-10 text-center"
            >
              <h2 className="text-sm font-semibold text-[var(--ink)]">{t('matter.emptyTitle')}</h2>
              <div className="mt-5 flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {setDraft(undefined);setCreateOpen(true);}}
                  className="inline-flex items-center gap-1 rounded-xl bg-[var(--button-primary-bg)] px-4 py-2 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95"
                >
                  <PlusIcon className="h-3.5 w-3.5" />
                  {t('matter.createBtn')}
                </button>
                <button
                  type="button"
                  onClick={() => void loadPreview()}
                  className="rounded-xl border border-[var(--line)] bg-[var(--paper)] px-4 py-2 text-xs font-medium text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
                >
                  {t('matter.recoverBtn')}
                </button>
              </div>
            </div>
          ) : viewMode === 'deliverables' ? (
            /* Deliverables cabinet grouped by delivered matter */
            <div data-matter-deliverables-cabinet className="mx-auto max-w-4xl space-y-4">
              {deliveredMatters.length === 0 ? (
                <p className="py-12 text-center text-xs text-[var(--ink-muted)]">
                  {t('matter.cabinetEmpty')}
                </p>
              ) : (
                deliveredMatters.map((matter) => (
                  <section
                    key={matter.id}
                    data-cabinet-matter={matter.id}
                    className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => setSelectedMatterId(matter.id)}
                        className="flex min-w-0 items-center gap-2 text-left"
                      >
                        <span className="truncate text-sm font-semibold text-[var(--ink)]">
                          {matter.title}
                        </span>
                        {matter.acceptedAtMs && (
                          <span
                            data-matter-accepted-badge
                            className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--success)]/12 px-2 py-0.5 text-xs font-medium text-[var(--success)]"
                          >
                            <CheckIcon className="h-3 w-3" />
                            {t('matter.accepted')}
                          </span>
                        )}
                      </button>
                      <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                        {teamNameById.get(matter.teamId) ?? matter.teamId}
                      </span>
                    </div>

                    <div className="mt-3 grid gap-2 sm:grid-cols-2">
                      {matter.deliverables.map((item) => {
                        const isUnavailable = item.verificationStatus === 'unavailable';
                        return (
                          <div
                            key={`${item.id}-v${item.version}`}
                            data-deliverable-status={item.verificationStatus}
                            className="flex items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium text-[var(--ink)]">
                                  {item.label}
                                </span>
                                <span className="rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                                  v{item.version}
                                </span>
                              </div>
                              <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                                {isUnavailable
                                  ? t('matter.deliverableUnavailableBadge')
                                  : t('matter.deliverableVerified')}
                              </div>
                            </div>
                            {!isUnavailable && (
                              <button
                                type="button"
                                onClick={() => void openMatterDeliverable(item)}
                                aria-label={t('matter.openDeliverable')}
                                className="rounded-lg p-1.5 text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)]"
                              >
                                {item.kind === 'url' || item.kind === 'pr' ? (
                                  <ExternalIcon className="h-3.5 w-3.5" />
                                ) : (
                                  <FolderOpenIcon className="h-3.5 w-3.5" />
                                )}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))
              )}
            </div>
          ) : (
            /* Overview: Plan 1 (A+C) 4-state layout */
            <div className="mx-auto max-w-4xl space-y-6">
              {/* 1. Pinned Needs Me Decision Deck */}
              {inbox.active.length > 0 && (
                <section data-matter-section="needs_me" className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full bg-[var(--accent)]" />
                    <h2 className="text-xs font-semibold text-[var(--ink)]">
                      {t('matter.inbox')} ({inbox.active.length})
                    </h2>
                  </div>

                  <div className="space-y-3">
                    {inbox.active.map((row) => {
                      const { key } = row;
                      const delayButton = <button type="button" className="text-xs text-[var(--ink-muted)] hover:text-[var(--accent)]"
                        onClick={() => void defer(row)}>{t('matter.snooze')}</button>;
                      if ('block' in row) {
                        const { block } = row;
                        return <article key={key} className="flex items-center gap-3 rounded-2xl border border-[var(--line)] p-4 text-sm">
                          <button type="button" className="flex-1 text-left" onClick={() => handleJumpToSource(block.sessionId)}>
                            {t(`matter.${block.kind}`)} · {sessions.find(s => s.id === block.sessionId)?.title || t('matter.jumpToSource')}
                          </button>
                          {delayButton}
                        </article>;
                      }
                      const {matter,decision} = row;
                      const isConfirming = decision?.status === 'confirming';
                      const customAnswer = decision ? (decisionInputs[decisionKey(matter,decision)] ?? '') : '';
                      return (
                        <article
                          key={key}
                          data-matter-card={matter.id}
                          data-decision-status={decision?.status ?? 'none'}
                          className="rounded-2xl border border-[var(--accent)]/35 bg-[var(--paper-elevated)] p-4 shadow-xs"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <button
                              type="button"
                              onClick={() => setSelectedMatterId(matter.id)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-center gap-2">
                                <span className="truncate text-sm font-semibold text-[var(--ink)]">
                                  {matter.title}
                                </span>
                                {isConfirming && (
                                  <span
                                    data-decision-confirming-badge
                                    className="rounded-md bg-[var(--warning)]/15 px-2 py-0.5 text-xs font-medium text-[var(--warning)]"
                                  >
                                    {t('matter.confirming')}
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                                {teamNameById.get(matter.teamId) ?? matter.teamId} ·{' '}
                                {employeeNameById.get(matter.ownerEmployeeId) ?? matter.ownerEmployeeId}
                              </p>
                            </button>
                            {delayButton}
                            {!decision && <button type="button" className="text-sm text-[var(--accent)]" disabled={busy}
                              onClick={() => setSelectedMatterId(matter.id)}>{t('matter.review')}</button>}
                            {matter.sourceAnchor.sessionId && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleJumpToSource(
                                    matter.sourceAnchor.sessionId,
                                    matter.sourceAnchor.messageId,
                                  )
                                }
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                              >
                                <ExternalIcon className="h-3 w-3" />
                                {t('matter.jumpToSource')}
                              </button>
                            )}
                          </div>

                          {decision && (
                            <div className="mt-3 space-y-2.5 rounded-xl bg-[var(--paper)] p-3">
                              <p className="text-sm text-[var(--ink)]">{decision.prompt}</p>
                              {decision.kind === 'approval' ? (
                                <button type="button" onClick={() => handleJumpToSource(decision.sourceSessionId)}>
                                  {t('matter.decisionOpenApproval')}
                                </button>
                              ) : isConfirming ? (
                                <div className="flex gap-2 text-xs text-[var(--warning)]">
                                  {t('matter.confirmingHint', { answer: decision.answer ?? '' })}
                                  {decision.answer && (
                                    <button type="button" disabled={busy}
                                      onClick={() => void handleDecisionReply(matter, decision, decision.answer!)}>
                                      {t('matter.retryDelivery')}
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <>
                                  {decision.options.length > 0 && (
                                    <div className="flex flex-wrap gap-2">
                                      {decision.options.map((opt) => (
                                        <button
                                          key={opt}
                                          type="button"
                                          disabled={busy}
                                          onClick={() => void handleDecisionReply(matter, decision, opt)}
                                          className="rounded-xl border border-[var(--accent)]/40 bg-[var(--accent)]/10 px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--button-primary-bg)] hover:text-[var(--button-primary-text)] disabled:opacity-50"
                                        >
                                          {opt}
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                  <div className="flex gap-2">
                                    <input
                                      type="text"
                                      value={customAnswer}
                                      onChange={(e) =>
                                        setDecisionInputs((prev) => ({
                                          ...prev,
                                          [decisionKey(matter,decision)]: e.target.value,
                                        }))
                                      }
                                      placeholder={t('matter.decisionReplyPlaceholder')}
                                      className="min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-1.5 text-xs text-[var(--ink)]"
                                    />
                                    <button
                                      type="button"
                                      disabled={busy || !customAnswer.trim()}
                                      onClick={() =>
                                        void handleDecisionReply(matter, decision, customAnswer)
                                      }
                                      className="rounded-xl bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] hover:opacity-95 disabled:opacity-50"
                                    >
                                      {t('matter.decisionSubmit')}
                                    </button>
                                  </div>
                                </>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              )}

              {inbox.other.length > 0 && <section className="space-y-2">
                <h2 className="text-xs font-semibold">{t('matter.other')}</h2>
                {inbox.other.map(({matter,agents,reasons}) => (
                  <button key={matter.id} type="button" className="block text-left text-sm" onClick={() => setSelectedMatterId(matter.id)}>
                    {matter.title} · {[agents ? t('matter.agents',{count:agents}) : '', ...reasons].filter(Boolean).join(' · ')}
                  </button>
                ))}
              </section>}
              {/* 2. In Progress */}
              <section data-matter-section="in_progress" className="space-y-2.5">
                <h2 className="text-xs font-semibold text-[var(--ink-secondary)]">
                  {t('matter.status.in_progress')} ({running})
                </h2>
                {Array.from(activeCandidateGroups, ([key, rows]) => {
                  const first = rows[0]!;
                  const expanded = expandedOwners.has(`active:${key}`);
                  return (
                    <div key={key} className="space-y-2">
                      <h3 className="text-xs font-medium text-[var(--ink-secondary)]">
                        {teamNameById.get(first.teamId)} · {employeeNameById.get(first.ownerEmployeeId) ?? first.ownerEmployeeId}
                      </h3>
                      {(expanded ? rows : rows.slice(0, 5)).map((matter) => (
                        <div
                          key={matter.id}
                          data-matter-candidate={matter.id}
                          className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-2.5"
                        >
                          <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink)]">
                            {t('matter.automatic')}
                          </span>
                          <button
                            type="button"
                            onClick={() => setSelectedMatterId(matter.id)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="truncate text-sm font-medium text-[var(--ink)]">
                              {matter.title}
                            </div>
                            <div className="truncate text-xs text-[var(--ink-muted)]">
                              {matter.hostBlocked ? t('matter.blockedChat') : cleanTitle(matter.sourceAnchor.quote)}
                            </div>
                          </button>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button type="button" className="text-xs text-[var(--ink-secondary)]"
                              onClick={() => handleJumpToSource(matter.sourceAnchor.sessionId)}>
                              {t('matter.backChat')}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void addCandidate(matter)}
                              className="rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-50"
                            >
                              {t('matter.confirmCandidate')}
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleArchive(matter)}
                              className="rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
                            >
                              {t('matter.ignoreCandidate')}
                            </button>
                          </div>
                        </div>
                      ))}
                      {rows.length > 5 && (
                        <button type="button" aria-expanded={expanded} className="text-xs text-[var(--ink-secondary)]"
                          onClick={() => setExpandedOwners(prev => {
                            const next = new Set(prev);
                            const gKey = `active:${key}`;
                            if (next.has(gKey)) next.delete(gKey);
                            else next.add(gKey);
                            return next;
                          })}>
                          {expanded ? t('matter.collapseGroup') : t('matter.expandGroup', { count: rows.length - 5 })}
                        </button>
                      )}
                    </div>
                  );
                })}
                {planRows.map(p=>chatRow(p.sessionId,p.sessionId,p.name+' · '+p.progress,()=>void addSession(p.session,p.name,p.turnId)))}
                {running === 0 ? (
                  <p className="rounded-2xl border border-dashed border-[var(--line)] px-4 py-6 text-center text-xs text-[var(--ink-muted)]">
                    {t('matter.noInProgress')}
                  </p>
                ) : inProgressMatters.length > 0 && (
                  <div className="divide-y divide-[var(--line)] overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]">
                    {inProgressMatters.map((matter) => (
                      <div
                        key={matter.id}
                        data-matter-card={matter.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--hover-bg)]"
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedMatterId(matter.id)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="truncate text-sm font-medium text-[var(--ink)]">
                            {matter.title}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                            {matter.progressSummary.trim() || matter.sourceAnchor.quote}
                          </div>
                        </button>
                        <div className="flex shrink-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
                          <span>{teamNameById.get(matter.teamId) ?? matter.teamId}</span>
                          {matter.deliverables.length > 0 && (
                            <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5">
                              {t('matter.deliverableCount', { count: matter.deliverables.length })}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* 3. Recently Delivered */}
              {deliveredMatters.length > 0 && (
                <section data-matter-section="delivered" className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-[var(--ink-secondary)]">
                      {t('matter.status.delivered')} ({deliveredMatters.length})
                    </h2>
                    <button
                      type="button"
                      onClick={() => setViewMode('deliverables')}
                      className="text-xs font-medium text-[var(--accent)] hover:underline"
                    >
                      {t('matter.openCabinet')}
                    </button>
                  </div>
                  <div className="divide-y divide-[var(--line)] overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]">
                    {deliveredMatters.map((matter) => (
                      <div
                        key={matter.id}
                        data-matter-card={matter.id}
                        className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--hover-bg)]"
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedMatterId(matter.id)}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          <span className="truncate text-sm font-medium text-[var(--ink)]">
                            {matter.title}
                          </span>
                          {matter.acceptedAtMs && (
                            <span
                              data-matter-accepted-badge
                              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--success)]/12 px-2 py-0.5 text-xs font-medium text-[var(--success)]"
                            >
                              <CheckIcon className="h-3 w-3" />
                              {t('matter.accepted')}
                            </span>
                          )}
                        </button>
                        <div className="flex shrink-0 items-center gap-2 text-xs text-[var(--ink-muted)]">
                          <span>{t('matter.deliverableCount', { count: matter.deliverables.length })}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* 2.5 Pending Confirmation Candidates (collapsed by default, with one-click ignore all) */}
              {pendingReviewCandidates.length > 0 && (
                <section
                  data-matter-section="pending_candidates"
                  className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]"
                >
                  <div className="flex items-center justify-between gap-2 px-4 py-2.5">
                    <button
                      type="button"
                      aria-expanded={pendingCandidatesOpen}
                      onClick={() => setPendingCandidatesOpen((v) => !v)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium text-[var(--ink-secondary)]"
                    >
                      <span>
                        {t('matter.pendingCandidates')} ({pendingReviewCandidates.length})
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleIgnoreAllCandidates(pendingReviewCandidates)}
                      className="shrink-0 rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
                    >
                      {t('matter.ignoreAllCandidates')}
                    </button>
                  </div>
                  {pendingCandidatesOpen && (
                    <div className="space-y-3 border-t border-[var(--line)] px-4 py-3">
                      {Array.from(pendingCandidateGroups, ([key, rows]) => {
                        const first = rows[0]!;
                        const expanded = expandedOwners.has(`pending:${key}`);
                        return (
                          <div key={key} className="space-y-2">
                            <h3 className="text-xs font-medium text-[var(--ink-secondary)]">
                              {teamNameById.get(first.teamId)} · {employeeNameById.get(first.ownerEmployeeId) ?? first.ownerEmployeeId}
                            </h3>
                            {(expanded ? rows : rows.slice(0, 5)).map((matter) => (
                              <div
                                key={matter.id}
                                data-matter-candidate={matter.id}
                                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3.5 py-2"
                              >
                                <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink)]">
                                  {t('matter.automatic')}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setSelectedMatterId(matter.id)}
                                  className="min-w-0 flex-1 text-left"
                                >
                                  <div className="truncate text-sm font-medium text-[var(--ink)]">
                                    {matter.title}
                                  </div>
                                  <div className="truncate text-xs text-[var(--ink-muted)]">
                                    {matter.hostBlocked ? t('matter.blockedChat') : cleanTitle(matter.sourceAnchor.quote)}
                                  </div>
                                </button>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <button type="button" className="text-xs text-[var(--ink-secondary)]"
                                    onClick={() => handleJumpToSource(matter.sourceAnchor.sessionId)}>
                                    {t('matter.backChat')}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void addCandidate(matter)}
                                    className="rounded-lg bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-50"
                                  >
                                    {t('matter.confirmCandidate')}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleArchive(matter)}
                                    className="rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
                                  >
                                    {t('matter.ignoreCandidate')}
                                  </button>
                                </div>
                              </div>
                            ))}
                            {rows.length > 5 && (
                              <button type="button" aria-expanded={expanded} className="text-xs text-[var(--ink-secondary)]"
                                onClick={() => setExpandedOwners(prev => {
                                  const next = new Set(prev);
                                  const gKey = `pending:${key}`;
                                  if (next.has(gKey)) next.delete(gKey);
                                  else next.add(gKey);
                                  return next;
                                })}>
                                {expanded ? t('matter.collapseGroup') : t('matter.expandGroup', { count: rows.length - 5 })}
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* 4. Archived (collapsed by default) */}
              {archivedMatters.length > 0 && (
                <section data-matter-section="archived" className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]">
                  <button
                    type="button"
                    onClick={() => setArchivedOpen((v) => !v)}
                    className="flex w-full items-center justify-between px-4 py-3 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <ArchiveIcon className="h-3.5 w-3.5" />
                      {t('matter.status.archived')} ({archivedMatters.length})
                    </span>
                    {archivedOpen ? (
                      <ChevronDownIcon className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRightIcon className="h-3.5 w-3.5" />
                    )}
                  </button>
                  {archivedOpen && (
                    <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                      {archivedMatters.map((matter) => (
                        <button
                          key={matter.id}
                          type="button"
                          onClick={() => setSelectedMatterId(matter.id)}
                          className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                        >
                          <span className="truncate font-medium text-[var(--ink-secondary)]">
                            {matter.title}
                          </span>
                          <span>{teamNameById.get(matter.teamId) ?? matter.teamId}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* Legacy manual project items (reversible migration, done without deliverables stays "historical done") */}
              {legacyManualItems.length > 0 && (
                <section data-matter-section="legacy" className="rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)]">
                  <button
                    type="button"
                    onClick={() => setLegacyOpen((v) => !v)}
                    className="flex w-full items-center justify-between px-4 py-3 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                  >
                    <span>
                      {t('matter.legacyManualTitle')} ({legacyManualItems.length})
                    </span>
                    {legacyOpen ? (
                      <ChevronDownIcon className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRightIcon className="h-3.5 w-3.5" />
                    )}
                  </button>
                  {legacyOpen && (
                    <div className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
                      {legacyManualItems.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="font-medium text-[var(--ink-secondary)]">{item.title}</span>
                            {item.status === 'done' && (
                              <span className="ml-2 rounded bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                                {t('matter.legacyHistoricalDone')}
                              </span>
                            )}
                          </div>
                          {item.status !== 'done' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleMigrateLegacyItem(item)}
                              className="rounded-lg border border-[var(--line)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--hover-bg)]"
                            >
                              {t('matter.legacyMigrateBtn')}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}
              {inbox.later.length > 0 && <details className="space-y-2 text-sm">
                <summary className="cursor-pointer">{t('matter.later')} ({inbox.later.length})</summary>
                {inbox.later.map(row => <div key={row.key} className="flex items-center gap-3">
                  <button type="button" className="flex-1 text-left" onClick={() => 'block' in row
                    ? handleJumpToSource(row.block.sessionId) : setSelectedMatterId(row.matter.id)}>
                    {'block' in row ? t(`matter.${row.block.kind}`) : row.decision?.prompt ?? row.matter.title}
                  </button>
                  <button type="button" onClick={() => void defer(row,true)}>{t('matter.restore')}</button>
                </div>)}
              </details>}
            </div>
          )}
        </div>
      </div>

      {/* Right detail drawer */}
      <MatterDetailDrawer
        onRevision={setSelectedMatterId}
        matter={selectedMatter}
        teamNameById={teamNameById}
        employeeNameById={employeeNameById}
        watcherTasksById={watcherTasksById}
        busy={busy}
        onClose={() => setSelectedMatterId(null)}
        onJumpToSource={handleJumpToSource}
        onAddDeliverable={handleAddDeliverable}
        onMarkDeliverableUnavailable={handleMarkUnavailable}
        onDeliver={handleDeliver}
        onAccept={handleAccept}
        onArchive={handleArchive}
        onUndo={handleUndo}
        onNotify={(kind, msg) => {
          if (kind === 'warning') toast.warning(msg);
          else if (kind === 'error') toast.error(msg);
          else toast.info(msg);
        }}
      />

      {/* Modals */}
      <CreateMatterModal
        key={String(createOpen)}
        draft={draft}
        open={createOpen}
        projects={visibleProjects}
        employees={employees}
        busy={busy}
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreateMatter}
      />

      <RecoverRecentMattersModal
        open={recoverOpen}
        candidates={recoverCandidates}
        busy={busy}
        onClose={() => { previewGeneration.current++; setRecoverOpen(false); }}
        onImport={handleImportRecovered}
      />
    </div>
  );
}
