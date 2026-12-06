import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  agentDiscoverySchema,
  filterMentionAgents,
  discoveryContext,
} from "../../../../shared/agentDiscovery";
import type { AgentMentionSnapshot } from "../../../../shared/agentMentions";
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
import {
  useAgentNetworkSnapshot,
  useAgentNetworkDirectoryVersion,
} from "@/features/agent-network/store";

export type MentionKind = "agent" | "session";
/** Known local project metadata used to resolve display names, agent IDs, and visibility. */
export interface SessionWorkspaceMeta {
  path: string;
  name: string;
  agentId?: string;
  archived?: boolean;
  visible?: boolean;
}
/** A conversation the user can reference with `@Session-id:`. */
export interface SessionMentionPick {
  id: string;
  title: string;
  workspaceName: string;
  sameWorkspace: boolean;
  lastActiveAt: string;
  agentId?: string;
}
export type MentionItem =
  | { kind: "agent"; key: string; value: AgentMentionSnapshot }
  | { kind: "session"; key: string; value: SessionMentionPick };
export interface MentionGroup {
  kind: MentionKind;
  items: MentionItem[];
  loading: boolean;
  error: boolean;
  unavailable: boolean;
  partial: boolean;
  visibleCount: number;
  cursor: string | null;
}
export type MentionOption =
  | MentionItem
  | {
      kind: "expand" | "collapse" | "retry";
      key: string;
      group: MentionKind;
    };
const ORDER: MentionKind[] = ["agent", "session"];
const SESSION_PICKER_LIMIT = 200;
const EMPTY_WORKSPACES: readonly SessionWorkspaceMeta[] = [];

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
 * background maintenance/heartbeat origins so the `@` task picker only offers real
 * user/collaborative conversation sessions. */
export function isAutomationMentionSession(session: {
  origin?: SessionOrigin;
  cronTaskId?: string;
  source?: string;
  systemMaintenanceKind?: SystemMaintenanceSessionKind;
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

function matchesSessionQuery(title: string, workspaceName: string, needle: string): boolean {
  if (!needle) return true;
  const hayTitle = title.toLocaleLowerCase();
  const hayWorkspace = workspaceName.toLocaleLowerCase();
  if (hayTitle.includes(needle) || hayWorkspace.includes(needle)) return true;
  const tokens = needle.split(/\s+/u).filter(Boolean);
  if (tokens.length <= 1) return false;
  return tokens.every((token) => hayTitle.includes(token) || hayWorkspace.includes(token));
}

/** Sessions of this workspace first (most recent first), then other active workspaces;
 * the current conversation is never offered. Archived/hidden external projects are
 * excluded so cross-project results stay clean and relevant. */
export function sessionMentionPicks(
  sessions: readonly {
    id: string;
    agentDir: string;
    title: string;
    lastActiveAt: string;
    origin?: SessionOrigin;
    cronTaskId?: string;
    source?: string;
    systemMaintenanceKind?: SystemMaintenanceSessionKind;
  }[],
  query: string,
  workspace: string | null | undefined,
  currentSessionId: string | null | undefined,
  workspaces: readonly SessionWorkspaceMeta[] = EMPTY_WORKSPACES,
): SessionMentionPick[] {
  const needle = query.trim().toLocaleLowerCase();
  const workspaceByPath = new Map<string, SessionWorkspaceMeta>();
  for (const item of workspaces) {
    const key = normalizeWorkspacePathIdentity(item.path);
    if (key) workspaceByPath.set(key, item);
  }
  const picks: SessionMentionPick[] = [];
  for (const session of sessions) {
    if (session.id === currentSessionId || !session.title.trim()) continue;
    if (isAutomationMentionSession(session)) continue;
    const sameWorkspace = !!workspace && workspacePathsEqual(session.agentDir, workspace);
    const meta = workspaceByPath.get(normalizeWorkspacePathIdentity(session.agentDir));
    if (!sameWorkspace && meta && (meta.archived || meta.visible === false)) continue;
    const workspaceName = meta?.name.trim() || folderName(session.agentDir);
    if (!matchesSessionQuery(session.title, workspaceName, needle)) continue;
    picks.push({
      id: session.id,
      title: session.title,
      workspaceName,
      sameWorkspace,
      lastActiveAt: session.lastActiveAt,
      ...(meta?.agentId ? { agentId: meta.agentId } : {}),
    });
  }
  picks.sort(
    (a, b) =>
      Number(b.sameWorkspace) - Number(a.sameWorkspace) ||
      b.lastActiveAt.localeCompare(a.lastActiveAt),
  );
  return picks.slice(0, SESSION_PICKER_LIMIT);
}
const empty = (kind: MentionKind): MentionGroup => ({
  kind,
  items: [],
  loading: true,
  error: false,
  unavailable: false,
  partial: false,
  visibleCount: 5,
  cursor: null,
});
function options(group: MentionGroup): MentionOption[] {
  const result: MentionOption[] = group.items.slice(0, group.visibleCount);
  if (
    (group.error || (group.kind === "agent" && group.partial)) &&
    !group.loading
  )
    result.push({
      kind: "retry",
      key: `${group.kind}:retry`,
      group: group.kind,
    });
  if (
    !group.loading &&
    (group.items.length > group.visibleCount || group.cursor)
  )
    result.push({
      kind: "expand",
      key: `${group.kind}:expand`,
      group: group.kind,
    });
  if (group.visibleCount > 5)
    result.push({
      kind: "collapse",
      key: `${group.kind}:collapse`,
      group: group.kind,
    });
  return result;
}

/** Each result commits only to the workspace/account/query/open generation that
 * requested it. Selection is an identity, never a drifting array index. */
export function useMentionPicker(
  open: boolean,
  query: string,
  workspace: string | null | undefined,
  currentSessionId?: string | null,
  workspaces: readonly SessionWorkspaceMeta[] = EMPTY_WORKSPACES,
) {
  const network = useAgentNetworkSnapshot("official");
  const directoryVersion = useAgentNetworkDirectoryVersion();
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const workspacesSignature = useMemo(
    () =>
      workspaces
        .map(
          (item) =>
            `${normalizeWorkspacePathIdentity(item.path)}\0${item.name}\0${item.agentId ?? ""}\0${item.archived ? 1 : 0}\0${item.visible === false ? 0 : 1}`,
        )
        .join("\n"),
    [workspaces],
  );
  const kinds = ORDER;
  const scope = JSON.stringify([
    workspace,
    currentSessionId ?? null,
    query,
    open,
    directoryVersion,
    workspacesSignature,
  ]);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const generation = useRef(0);
  const pendingLoads = useRef(new Set<string>());
  const [state, setState] = useState<{
    scope: string;
    groups: MentionGroup[];
    ready: boolean;
  }>({ scope: "", groups: kinds.map(empty), ready: false });
  const [selection, setSelection] = useState<{
    scope: string;
    key: string;
  } | null>(null);
  const groups = useMemo(
    () => (state.scope === scope ? state.groups : kinds.map(empty)),
    [state, scope, kinds],
  );
  const update = useCallback(
    (
      requestScope: string,
      requestGeneration: number,
      kind: MentionKind,
      transform: (group: MentionGroup) => MentionGroup,
    ) => {
      if (
        scopeRef.current !== requestScope ||
        generation.current !== requestGeneration
      )
        return;
      setState((previous) => {
        if (previous.scope !== requestScope) return previous;
        const groups = previous.groups.map((group) =>
          group.kind === kind ? transform(group) : group,
        );
        return {
          ...previous,
          groups,
          ready: previous.ready || groups.every((group) => !group.loading),
        };
      });
    },
    [],
  );
  const load = useCallback(
    async (
      kind: MentionKind,
      cursor: string | null,
      requestScope: string,
      requestGeneration: number,
      revealMore = false,
    ) => {
      const loadKey = JSON.stringify([requestScope, requestGeneration, kind]);
      if (pendingLoads.current.has(loadKey)) return;
      pendingLoads.current.add(loadKey);
      update(requestScope, requestGeneration, kind, (group) => ({
        ...group,
        loading: true,
        error: false,
        unavailable: false,
      }));
      try {
        let items: MentionItem[],
          partial = false;
        if (kind === "agent") {
          const readAgents = async (localOnly: boolean) => {
            const result = agentDiscoverySchema.parse(
              await invoke("cmd_agent_discovery", { localOnly }),
            );
            if (
              result.authGeneration !== network.authGeneration ||
              result.principalId !== network.principalId ||
              result.networkId !== network.networkId
            )
              throw new Error("PICKER_ACCOUNT_CHANGED");
            return result;
          };
          // Stage local identities immediately, independently of the cloud read.
          // They stay behind the initial presentation barrier until it settles.
          const local = await readAgents(true);
          update(requestScope, requestGeneration, kind, (group) => ({
            ...group,
            items: filterMentionAgents(local.items, query).map((agent) => ({
              kind: "agent",
              key: `agent:${agent.selector}`,
              value: {
                agent,
                authGeneration: local.authGeneration,
                principalId: local.principalId,
                networkId: local.networkId,
              },
            })),
            partial: !local.complete,
          }));
          const result = local.complete ? local : await readAgents(false);
          partial = !result.complete;
          items = filterMentionAgents(result.items, query).map((agent) => ({
            kind: "agent",
            key: `agent:${agent.selector}`,
            value: {
              agent,
              authGeneration: discoveryContext(result, agent)!.authGeneration,
              principalId: discoveryContext(result, agent)!.principalId,
              networkId: discoveryContext(result, agent)!.networkId,
            },
          }));
        } else {
          items = sessionMentionPicks(
            await getSessions(),
            query,
            workspace,
            currentSessionId,
            workspacesRef.current,
          ).map((value) => ({
            kind: "session",
            key: `session:${value.id}`,
            value,
          }));
        }
        update(requestScope, requestGeneration, kind, (group) => {
          const merged = cursor ? [...group.items, ...items] : items;
          if (new Set(merged.map((item) => item.key)).size !== merged.length)
            return { ...group, loading: false, error: true };
          return {
            ...group,
            items: merged,
            visibleCount: revealMore
              ? group.visibleCount + 5
              : group.visibleCount,
            unavailable: false,
            cursor: null,
            partial,
            loading: false,
            error: false,
          };
        });
      } catch {
        update(requestScope, requestGeneration, kind, (group) => ({
          ...group,
          loading: false,
          error: true,
        }));
      } finally {
        pendingLoads.current.delete(loadKey);
      }
    },
    [
      network.authGeneration,
      network.principalId,
      network.networkId,
      query,
      update,
      workspace,
      currentSessionId,
    ],
  );
  const invalidate = useCallback(() => {
    ++generation.current;
  }, []);
  useEffect(() => {
    const current = ++generation.current;
    if (!open) {
      setSelection(null);
      setState({ scope: "", groups: kinds.map(empty), ready: false });
      return;
    }
    setState({ scope, groups: kinds.map(empty), ready: false });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(
      () => {
        deadline = setTimeout(() => {
          if (generation.current !== current || scopeRef.current !== scope)
            return;
          // Freeze this first page: late completions cannot insert above the rows
          // the user is now navigating. A retry gets the new request generation.
          invalidate();
          setState((previous) =>
            previous.scope !== scope
              ? previous
              : {
                  ...previous,
                  ready: true,
                  groups: previous.groups.map((group) =>
                    !group.loading
                      ? group
                      : {
                          ...group,
                          loading: false,
                          partial:
                            group.kind === "agent" && group.items.length > 0,
                          error:
                            group.kind !== "agent" || group.items.length === 0,
                        },
                  ),
                },
          );
        }, 2000);
        void Promise.all(
          kinds.map((kind) => load(kind, null, scope, current)),
        ).then(() => clearTimeout(deadline));
      },
      query ? 150 : 0,
    );
    return () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      invalidate();
    };
  }, [open, scope, load, query, kinds, invalidate]);
  const loading = state.scope !== scope || !state.ready;
  const hasNoMatches =
    !loading &&
    query.trim().length > 0 &&
    groups.every(
      (group) =>
        !group.items.length &&
        !group.loading &&
        !group.error &&
        !group.partial &&
        !group.unavailable,
    );
  const allOptions = useMemo(
    () => (loading ? [] : groups.flatMap(options)),
    [groups, loading],
  );
  const selectedKey =
    selection?.scope === scope &&
    allOptions.some((item) => item.key === selection.key)
      ? selection.key
      : allOptions[0]?.key;
  useEffect(() => {
    if (
      selectedKey &&
      (selection?.scope !== scope || selection.key !== selectedKey)
    )
      setSelection({ scope, key: selectedKey });
  }, [scope, selectedKey, selection]);
  const select = (key: string) => setSelection({ scope, key });
  const move = (direction: number) => {
    const index = allOptions.findIndex((item) => item.key === selectedKey);
    const item =
      allOptions[
        Math.min(allOptions.length - 1, Math.max(0, index + direction))
      ];
    if (item) select(item.key);
  };
  const activateControl = (option: Exclude<MentionOption, MentionItem>) => {
    const group = groups.find((value) => value.kind === option.group)!;
    if (group.loading) return;
    if (option.kind === "collapse") {
      update(scope, generation.current, option.group, (value) => ({
        ...value,
        visibleCount: 5,
      }));
      select(group.items[0]?.key ?? `${group.kind}:expand`);
    } else if (option.kind === "expand") {
      if (group.items.length > group.visibleCount) {
        update(scope, generation.current, option.group, (value) => ({
          ...value,
          visibleCount: value.visibleCount + 5,
        }));
      } else if (group.cursor) {
        void load(option.group, group.cursor, scope, generation.current, true);
      }
    } else if (option.kind === "retry") {
      void load(
        option.group,
        group.items.length ? group.cursor : null,
        scope,
        generation.current,
        Boolean(group.cursor) && group.visibleCount >= group.items.length,
      );
    }
  };
  return {
    groups,
    loading,
    hasNoMatches,
    allOptions,
    selectedKey,
    select,
    move,
    activateControl,
    options,
  };
}
