import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  normalizeWorkspacePathIdentity,
  workspacePathsEqual,
} from "../../../../shared/workspacePath";
import {
  isAutomationHistoryOrigin,
  isSystemMaintenanceSession,
  normalizeSessionOrigin,
  type SessionOrigin,
  type SystemMaintenanceSessionKind,
} from "../../../../shared/session-origin";
import { getSessions } from "@/api/sessionClient";
import { isGroupPeer } from "../../../../shared/imGroupPeer";
import {
  createTeamOwnershipContext,
  employeeTeamId,
  isOrphanedTeamSession,
  isSessionOwnedByTeam,
  type TeamOwnershipEmployee,
} from "../../../../shared/teamOwnership";
import { seedSessionMentionMeta } from "@/utils/sessionMentionMeta";
import {
  collectArchivedEmployeeSessionIds,
  isSessionVisible,
} from "@/utils/sessionVisibility";

/** Known local team (workspace) metadata used to resolve display names, icons, and visibility. */
export interface SessionWorkspaceMeta {
  path: string;
  name: string;
  /** Durable project row id (`Project.id`); ownership alias alongside `agentId`. */
  id?: string;
  agentId?: string;
  icon?: string;
  archived?: boolean;
  visible?: boolean;
}

/** A session (agent) the user can reference with `@Session-id:`. */
export interface SessionMentionPick {
  id: string;
  title: string;
  workspaceName: string;
  sameWorkspace: boolean;
  lastActiveAt: string;
  agentId?: string;
}

/** Internal/cascading session record carrying team key and pin state for UI rendering. */
export interface TeamAgentMentionPick extends SessionMentionPick {
  workspaceKey: string;
  workspacePath: string;
  pinnedAt?: string;
}

/** One team entry in the left column of the cascading `@` picker. */
export interface MentionTeamGroup {
  key: string;
  path: string;
  name: string;
  sameWorkspace: boolean;
  agentId?: string;
  icon?: string;
  sessions: TeamAgentMentionPick[];
}

export type MentionPane = "teams" | "agents";

export type MentionOption =
  | { kind: "session"; key: string; value: TeamAgentMentionPick }
  | { kind: "retry"; key: "session:retry" };

export interface MentionEmployee extends TeamOwnershipEmployee {
  name?: string | null;
}

export interface RawMentionSession {
  id: string;
  agentDir: string;
  title: string;
  lastActiveAt: string;
  pinnedAt?: string;
  origin?: SessionOrigin;
  cronTaskId?: string;
  source?: string;
  systemMaintenanceKind?: SystemMaintenanceSessionKind;
  sessionKind?: string;
  hidden?: boolean;
  agentId?: string;
  employeeId?: string;
}

const SESSION_PICKER_LIMIT = 200;
const EMPTY_WORKSPACES: readonly SessionWorkspaceMeta[] = [];
const EMPTY_EMPLOYEES: readonly MentionEmployee[] = [];
const EMPTY_DELETED_SESSIONS: ReadonlySet<string> = new Set();

/** Query length at which a settled 0-match mention popup auto-hides while keeping
 * `@` tracking active so Backspace can seamlessly reveal matches again. */
export const MENTION_NO_MATCH_AUTO_HIDE_LENGTH = 12;

/** Whitespace or sentence punctuation ends `@` mention tracking while preserving
 * `.` `/` `\` `-` `_` `#` used in paths, versions, and task references. */
const MENTION_TERMINATOR_RE =
  /[\s,，。、;；:：?？!！()（）[\]【】{}<>《》「」『』"'“”‘’`…—]/u;

export function shouldTerminateMentionQuery(query: string): boolean {
  // Preserve Windows drive prefixes like `C:\...` or `C:/...` while still
  // terminating on ordinary colons in prose (e.g. `a:b` or `需求：...`).
  const normalized = query.replace(/^[A-Za-z]:(?=[\\/])/u, "");
  return MENTION_TERMINATOR_RE.test(normalized);
}

/** Matches sidebar's default automation filter (`isAutomationHistoryOrigin`) plus
 * background maintenance/heartbeat origins so the `@` picker only offers real
 * user/collaborative agents. */
export function isAutomationMentionSession(session: {
  origin?: SessionOrigin;
  cronTaskId?: string;
  source?: string;
  systemMaintenanceKind?: SystemMaintenanceSessionKind;
  sessionKind?: string;
}): boolean {
  if (isSystemMaintenanceSession(session)) return true;
  if (
    isAutomationHistoryOrigin(session.origin, {
      cronTaskId: session.cronTaskId,
      source: session.source,
    })
  ) {
    return true;
  }
  const normalized = normalizeSessionOrigin(session.origin);
  if (!normalized) return false;
  return (
    normalized.kind === "automation" ||
    normalized.surface === "channel_heartbeat"
  );
}

function folderName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).pop() ?? path;
}

function matchesSessionQuery(
  title: string,
  workspaceName: string,
  needle: string,
): boolean {
  if (!needle) return true;
  const hayTitle = title.toLocaleLowerCase();
  const hayWorkspace = workspaceName.toLocaleLowerCase();
  if (hayTitle.includes(needle) || hayWorkspace.includes(needle)) return true;
  const tokens = needle.split(/\s+/u).filter(Boolean);
  if (tokens.length <= 1) return false;
  return tokens.every(
    (token) => hayTitle.includes(token) || hayWorkspace.includes(token),
  );
}

function comparePinnedAndRecency(
  a: { pinnedAt?: string; lastActiveAt: string },
  b: { pinnedAt?: string; lastActiveAt: string },
): number {
  const aPinned = Boolean(a.pinnedAt);
  const bPinned = Boolean(b.pinnedAt);
  if (aPinned !== bPinned) return Number(bPinned) - Number(aPinned);
  if (a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
    return b.pinnedAt.localeCompare(a.pinnedAt);
  }
  return b.lastActiveAt.localeCompare(a.lastActiveAt);
}

function buildFilteredSessionPicks(
  sessions: readonly RawMentionSession[],
  query: string,
  workspace: string | null | undefined,
  currentSessionId: string | null | undefined,
  workspaces: readonly SessionWorkspaceMeta[],
  employees: readonly MentionEmployee[] = EMPTY_EMPLOYEES,
  deletedSessions: ReadonlySet<string> = EMPTY_DELETED_SESSIONS,
  limit: number | null = SESSION_PICKER_LIMIT,
): TeamAgentMentionPick[] {
  const needle = query.trim().toLocaleLowerCase();
  const workspaceByPath = new Map<string, SessionWorkspaceMeta>();
  const projectByPath = new Map<string, { id: string; agentId?: string; path: string }>();
  for (const item of workspaces) {
    const key = normalizeWorkspacePathIdentity(item.path);
    if (key) {
      workspaceByPath.set(key, item);
      const projectId = item.id?.trim() || "";
      const agentId = item.agentId?.trim() || "";
      projectByPath.set(key, {
        id: projectId || agentId || key,
        ...(agentId ? { agentId } : {}),
        path: item.path,
      });
    }
  }
  const ownershipContext = createTeamOwnershipContext(
    Array.from(projectByPath.values()),
    employees,
  );
  // Mirror GlobalSidebar Layer 1 active-employee resolution and archived-session exclusion.
  const liveEmployees = employees.filter((emp) => {
    const teamId = employeeTeamId(emp);
    return !teamId || ownershipContext.liveTeamIds.has(teamId);
  });
  const employeesByActiveSessionId = new Map<string, MentionEmployee>();
  const ambiguousActiveSessionIds = new Set<string>();
  for (const emp of liveEmployees) {
    const sid = emp.activeSessionId?.trim();
    if (!sid || ambiguousActiveSessionIds.has(sid)) continue;
    if (employeesByActiveSessionId.has(sid)) {
      employeesByActiveSessionId.delete(sid);
      ambiguousActiveSessionIds.add(sid);
    } else {
      employeesByActiveSessionId.set(sid, emp);
    }
  }
  const archivedEmployeeSessionIds = collectArchivedEmployeeSessionIds(
    liveEmployees.map((emp) => ({
      activeSessionId: emp.activeSessionId ?? undefined,
      archivedSessionIds: emp.archivedSessionIds ?? undefined,
    })),
  );
  const visibilityPolicy = {
    showAutomationSessions: false,
    archivedEmployeeSessionIds,
  };
  const picks: TeamAgentMentionPick[] = [];
  for (const session of sessions) {
    if (session.id === currentSessionId) continue;
    if (!isSessionVisible(session, visibilityPolicy)) continue;
    if (isAutomationMentionSession(session)) continue;
    const owner = employeesByActiveSessionId.get(session.id);
    if (isGroupPeer(session) && !owner) continue;
    const resolvedTitle = owner?.name?.trim() || session.title.trim();
    if (!resolvedTitle) continue;
    if (isOrphanedTeamSession(session, ownershipContext)) continue;
    const sameWorkspace =
      !!workspace && workspacePathsEqual(session.agentDir, workspace);
    const workspaceKey =
      normalizeWorkspacePathIdentity(session.agentDir) || session.agentDir;
    const meta = workspaceByPath.get(workspaceKey);
    // Empty or still-loading directories must not resurrect teams from history.
    if (!sameWorkspace && (!meta || meta.archived || meta.visible === false)) {
      continue;
    }
    if (meta) {
      const project = projectByPath.get(workspaceKey);
      if (
        !project ||
        !isSessionOwnedByTeam(session, project, ownershipContext, deletedSessions)
      ) {
        continue;
      }
    } else if (deletedSessions.has(session.id)) {
      continue;
    }
    const workspaceName = meta?.name.trim() || folderName(session.agentDir);
    if (!matchesSessionQuery(resolvedTitle, workspaceName, needle)) continue;
    picks.push({
      id: session.id,
      title: resolvedTitle,
      workspaceKey,
      workspacePath: meta?.path ?? session.agentDir,
      workspaceName,
      sameWorkspace,
      lastActiveAt: session.lastActiveAt,
      ...(session.pinnedAt ? { pinnedAt: session.pinnedAt } : {}),
      ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    });
  }
  picks.sort(
    (a, b) =>
      Number(b.sameWorkspace) - Number(a.sameWorkspace) ||
      comparePinnedAndRecency(a, b),
  );
  return limit === null ? picks : picks.slice(0, limit);
}

/** Sessions of this team first (pinned/most recent first), then other active teams;
 * the current conversation is never offered. Archived/hidden external teams are
 * excluded so cross-team results stay clean and relevant. */
export function sessionMentionPicks(
  sessions: readonly RawMentionSession[],
  query: string,
  workspace: string | null | undefined,
  currentSessionId: string | null | undefined,
  workspaces: readonly SessionWorkspaceMeta[] = EMPTY_WORKSPACES,
  employees: readonly MentionEmployee[] = EMPTY_EMPLOYEES,
  deletedSessions: ReadonlySet<string> = EMPTY_DELETED_SESSIONS,
): SessionMentionPick[] {
  return buildFilteredSessionPicks(
    sessions,
    query,
    workspace,
    currentSessionId,
    workspaces,
    employees,
    deletedSessions,
  ).map(({ id, title, workspaceName, sameWorkspace, lastActiveAt, agentId }) => ({
    id,
    title,
    workspaceName,
    sameWorkspace,
    lastActiveAt,
    ...(agentId ? { agentId } : {}),
  }));
}

/** Groups all mentionable sessions by team for the 2-column cascading `@` panel.
 * The current team always comes first (even when it has zero other agents). */
export function buildMentionTeamGroups(
  sessions: readonly RawMentionSession[],
  workspace: string | null | undefined,
  currentSessionId: string | null | undefined,
  workspaces: readonly SessionWorkspaceMeta[] = EMPTY_WORKSPACES,
  employees: readonly MentionEmployee[] = EMPTY_EMPLOYEES,
  deletedSessions: ReadonlySet<string> = EMPTY_DELETED_SESSIONS,
): MentionTeamGroup[] {
  const groupsByKey = new Map<string, MentionTeamGroup>();

  for (const item of workspaces) {
    const key = normalizeWorkspacePathIdentity(item.path) || item.path;
    if (!key) continue;
    const sameWorkspace = !!workspace && workspacePathsEqual(item.path, workspace);
    if (!sameWorkspace && (item.archived || item.visible === false)) continue;
    if (!groupsByKey.has(key)) {
      groupsByKey.set(key, {
        key,
        path: item.path,
        name: item.name.trim() || folderName(item.path),
        sameWorkspace,
        ...(item.agentId ? { agentId: item.agentId } : {}),
        ...(item.icon ? { icon: item.icon } : {}),
        sessions: [],
      });
    }
  }

  // Ensure the current workspace appears even when not listed in `workspaces`.
  if (workspace) {
    const currentKey = normalizeWorkspacePathIdentity(workspace) || workspace;
    if (currentKey && !groupsByKey.has(currentKey)) {
      groupsByKey.set(currentKey, {
        key: currentKey,
        path: workspace,
        name: folderName(workspace),
        sameWorkspace: true,
        sessions: [],
      });
    }
  }

  // Never apply a global cap before team grouping, otherwise a large current team
  // starves all other teams to 0.
  const picks = buildFilteredSessionPicks(
    sessions,
    "",
    workspace,
    currentSessionId,
    workspaces,
    employees,
    deletedSessions,
    null,
  );
  for (const pick of picks) {
    groupsByKey.get(pick.workspaceKey)?.sessions.push(pick);
  }

  const groups = Array.from(groupsByKey.values());
  for (const group of groups) {
    group.sessions.sort(comparePinnedAndRecency);
  }

  groups.sort((a, b) => {
    if (a.sameWorkspace !== b.sameWorkspace) {
      return Number(b.sameWorkspace) - Number(a.sameWorkspace);
    }
    const aHas = a.sessions.length > 0;
    const bHas = b.sessions.length > 0;
    if (aHas !== bHas) return Number(bHas) - Number(aHas);
    const aLatest = a.sessions[0]?.lastActiveAt ?? "";
    const bLatest = b.sessions[0]?.lastActiveAt ?? "";
    if (aLatest !== bLatest) return bLatest.localeCompare(aLatest);
    return a.name.localeCompare(b.name);
  });

  return groups;
}

/** Loads mentionable sessions for the cascading Team -> Agent `@` picker.
 * Results commit strictly to the open/workspace/session/query generation that
 * requested them, and selection tracks item identity rather than raw indices. */
export function useMentionPicker(
  open: boolean,
  query: string,
  workspace: string | null | undefined,
  currentSessionId?: string | null,
  workspaces: readonly SessionWorkspaceMeta[] = EMPTY_WORKSPACES,
  employees: readonly MentionEmployee[] = EMPTY_EMPLOYEES,
  deletedSessions: ReadonlySet<string> = EMPTY_DELETED_SESSIONS,
) {

  const workspacesSignature = useMemo(
    () =>
      workspaces
        .map(
          (item) =>
            `${normalizeWorkspacePathIdentity(item.path)}\0${item.name}\0${item.agentId ?? ""}\0${item.icon ?? ""}\0${item.archived ? 1 : 0}\0${item.visible === false ? 0 : 1}`,
        )
        .join("\n"),
    [workspaces],
  );

  const employeesSignature = useMemo(
    () =>
      employees
        .map(
          (emp) =>
            `${emp.id}\0${emp.name ?? ""}\0${emp.teamAgentId ?? ""}\0${emp.activeSessionId ?? ""}\0${(emp.archivedSessionIds ?? []).join(",")}`,
        )
        .join("\n"),
    [employees],
  );

  const deletedSessionsSignature = useMemo(
    () => Array.from(deletedSessions).sort().join("\n"),
    [deletedSessions],
  );

  const isSearching = query.trim().length > 0;

  // Fetch scope is independent of query so typing `@keyword` filters the already-loaded
  // session list instantaneously without re-hitting disk/IPC on every keystroke, while
  // still scoping cleanly per open/workspace/currentSessionId.
  const fetchScope = JSON.stringify([
    workspace ?? null,
    currentSessionId ?? null,
    open,
  ]);
  const selectionScope = JSON.stringify([
    fetchScope,
    query,
    workspacesSignature,
    employeesSignature,
    deletedSessionsSignature,
  ]);

  const fetchScopeRef = useRef(fetchScope);
  useEffect(() => {
    fetchScopeRef.current = fetchScope;
  }, [fetchScope]);

  const generation = useRef(0);
  const pendingLoad = useRef(false);

  const [loadState, setLoadState] = useState<{
    scope: string;
    sessions: RawMentionSession[];
    loading: boolean;
    error: boolean;
  }>({
    scope: "",
    sessions: [],
    loading: false,
    error: false,
  });

  const [teamSelection, setTeamSelection] = useState<{
    scope: string;
    key: string;
  } | null>(null);
  const [itemSelection, setItemSelection] = useState<{
    scope: string;
    key: string;
  } | null>(null);
  const [paneState, setPaneState] = useState<{
    scope: string;
    pane: MentionPane;
  }>({ scope: "", pane: "agents" });

  const loadSessions = useCallback(
    async (requestScope: string, requestGeneration: number) => {
      if (pendingLoad.current) return;
      pendingLoad.current = true;
      setLoadState((previous) => ({
        scope: requestScope,
        sessions: previous.scope === requestScope ? previous.sessions : [],
        loading: true,
        error: false,
      }));
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const result = await new Promise<RawMentionSession[]>((resolve, reject) => {
          deadline = setTimeout(() => {
            timedOut = true;
            reject(new Error("MENTION_LOAD_TIMEOUT"));
          }, 2000);
          void getSessions().then(
            (data) => {
              clearTimeout(deadline);
              resolve(data);
            },
            (err) => {
              clearTimeout(deadline);
              reject(err);
            },
          );
        });
        if (
          timedOut ||
          fetchScopeRef.current !== requestScope ||
          generation.current !== requestGeneration
        ) {
          return;
        }
        setLoadState({
          scope: requestScope,
          sessions: result,
          loading: false,
          error: false,
        });
      } catch {
        clearTimeout(deadline);
        if (
          fetchScopeRef.current !== requestScope ||
          generation.current !== requestGeneration
        ) {
          return;
        }
        setLoadState({
          scope: requestScope,
          sessions: [],
          loading: false,
          error: true,
        });
      } finally {
        pendingLoad.current = false;
      }
    },
    [],
  );

  const invalidateGeneration = useCallback(() => {
    generation.current += 1;
  }, []);

  useEffect(() => {
    const current = ++generation.current;
    pendingLoad.current = false;
    if (!open) {
      setTeamSelection(null);
      setItemSelection(null);
      setPaneState({ scope: "", pane: "agents" });
      setLoadState({ scope: "", sessions: [], loading: false, error: false });
      return;
    }
    setTeamSelection(null);
    setItemSelection(null);
    setPaneState({ scope: fetchScope, pane: "agents" });
    void loadSessions(fetchScope, current);
    return () => {
      invalidateGeneration();
    };
  }, [open, fetchScope, loadSessions, invalidateGeneration]);

  const loading = open && (loadState.scope !== fetchScope || loadState.loading);
  const error = !loading && loadState.scope === fetchScope && loadState.error;
  const rawSessions = useMemo(
    () => (loadState.scope === fetchScope ? loadState.sessions : []),
    [loadState.scope, loadState.sessions, fetchScope],
  );

  const teamGroups = useMemo(
    () =>
      loading || error
        ? []
        : buildMentionTeamGroups(
            rawSessions,
            workspace,
            currentSessionId,
            workspaces,
            employees,
            deletedSessions,
          ),
    [
      loading,
      error,
      rawSessions,
      workspace,
      currentSessionId,
      workspaces,
      employees,
      deletedSessions,
    ],
  );

  const searchItems = useMemo(
    () =>
      loading || error || !isSearching
        ? []
        : buildFilteredSessionPicks(
            rawSessions,
            query,
            workspace,
            currentSessionId,
            workspaces,
            employees,
            deletedSessions,
          ),
    [
      loading,
      error,
      isSearching,
      rawSessions,
      query,
      workspace,
      currentSessionId,
      workspaces,
      employees,
      deletedSessions,
    ],
  );

  useEffect(() => {
    if (teamGroups.length === 0) return;
    const seeds = teamGroups.flatMap((team) =>
      team.sessions.map((session) => ({
        sessionId: session.id,
        name: session.title,
        teamName: team.name,
        source: "session" as const,
      })),
    );
    if (seeds.length > 0) seedSessionMentionMeta(seeds);
  }, [teamGroups]);

  const activeTeamKey = useMemo(() => {
    if (teamGroups.length === 0) return undefined;
    if (
      teamSelection?.scope === fetchScope &&
      teamGroups.some((team) => team.key === teamSelection.key)
    ) {
      return teamSelection.key;
    }
    return teamGroups[0]?.key;
  }, [teamGroups, teamSelection, fetchScope]);

  const activeTeam = useMemo(
    () => teamGroups.find((team) => team.key === activeTeamKey) ?? teamGroups[0] ?? null,
    [teamGroups, activeTeamKey],
  );

  const visibleSessions = useMemo(
    () => (isSearching ? searchItems : (activeTeam?.sessions ?? [])),
    [isSearching, searchItems, activeTeam],
  );

  const allOptions = useMemo<MentionOption[]>(() => {
    if (loading) return [];
    if (error) return [{ kind: "retry", key: "session:retry" }];
    return visibleSessions.map((value) => ({
      kind: "session",
      key: `session:${value.id}`,
      value,
    }));
  }, [loading, error, visibleSessions]);

  const activePane: MentionPane =
    isSearching || loading || error || teamGroups.length === 0
      ? "agents"
      : paneState.scope === fetchScope
        ? paneState.pane
        : "agents";

  const selectedKey =
    itemSelection?.scope === selectionScope &&
    allOptions.some((item) => item.key === itemSelection.key)
      ? itemSelection.key
      : allOptions[0]?.key;

  const hasNoMatches = !loading && !error && isSearching && searchItems.length === 0;

  const select = useCallback(
    (key: string) => {
      setItemSelection({ scope: selectionScope, key });
      setPaneState({ scope: fetchScope, pane: "agents" });
    },
    [fetchScope, selectionScope],
  );

  const selectTeam = useCallback(
    (teamKey: string, focusPane: MentionPane = "agents") => {
      setTeamSelection({ scope: fetchScope, key: teamKey });
      const targetTeam = teamGroups.find((team) => team.key === teamKey);
      const firstSession = targetTeam?.sessions[0];
      if (firstSession) {
        setItemSelection({
          scope: selectionScope,
          key: `session:${firstSession.id}`,
        });
      } else {
        setItemSelection(null);
      }
      setPaneState({ scope: fetchScope, pane: focusPane });
    },
    [fetchScope, selectionScope, teamGroups],
  );

  const switchPane = useCallback(
    (pane: MentionPane) => {
      if (isSearching || loading || error || teamGroups.length === 0) return;
      setPaneState({ scope: fetchScope, pane });
    },
    [error, fetchScope, isSearching, loading, teamGroups.length],
  );

  const move = useCallback(
    (direction: number) => {
      if (!isSearching && activePane === "teams" && teamGroups.length > 0) {
        const currentIdx = teamGroups.findIndex((team) => team.key === activeTeamKey);
        const nextIdx = Math.min(
          teamGroups.length - 1,
          Math.max(0, (currentIdx < 0 ? 0 : currentIdx) + direction),
        );
        const nextTeam = teamGroups[nextIdx];
        if (nextTeam) selectTeam(nextTeam.key, "teams");
        return;
      }
      if (allOptions.length === 0) return;
      const index = allOptions.findIndex((item) => item.key === selectedKey);
      const next =
        allOptions[
          Math.min(allOptions.length - 1, Math.max(0, (index < 0 ? 0 : index) + direction))
        ];
      if (next) setItemSelection({ scope: selectionScope, key: next.key });
    },
    [
      activePane,
      activeTeamKey,
      allOptions,
      isSearching,
      selectTeam,
      selectedKey,
      selectionScope,
      teamGroups,
    ],
  );

  const retry = useCallback(() => {
    if (!open || loading) return;
    const nextGen = ++generation.current;
    pendingLoad.current = false;
    void loadSessions(fetchScope, nextGen);
  }, [fetchScope, loadSessions, loading, open]);

  const activateControl = useCallback(
    (option: Extract<MentionOption, { kind: "retry" }>) => {
      if (option.kind === "retry") retry();
    },
    [retry],
  );

  return {
    isSearching,
    loading,
    error,
    hasNoMatches,
    teamGroups,
    activeTeamKey,
    activeTeam,
    activePane,
    allOptions,
    selectedKey,
    select,
    selectTeam,
    switchPane,
    move,
    retry,
    activateControl,
  };
}
