/**
 * Connector tool policy (connector catalog C3) — pure decision table shared by
 * the Node owner (session build, permission hooks, baseline writes) and the
 * Renderer (Settings display). No IO, no crypto: callers pass fingerprints.
 *
 * Scope: MCP servers installed from the built-in plugin marketplace
 * (`McpServerDefinition.marketplacePlugin`). User-authored MCP servers keep
 * the ordinary permission flow.
 *
 * Policy (decided 2026-12-03, see specs/handoff/connector_catalog/PROPOSAL.md §8):
 * - read: auto-allowed in `auto` mode; normal flow elsewhere.
 * - write: normal confirmation (session "always allow" available); IM allowed.
 * - destructive: explicit confirmation on every call, also under fullAgency;
 *   denied where there is no confirmation UI (IM, agent channels, scheduled
 *   runs, background sub-agents).
 * - quarantine: a non-read tool that is new or changed relative to the
 *   approved baseline is denied in every mode until approved in Settings.
 *   The first successful listing establishes the baseline (trust on first use).
 */

export type ConnectorToolKind = 'read' | 'write' | 'destructive';

export interface ConnectorToolDescriptor {
  name: string;
  description?: string;
  /** MCP ToolAnnotations as listed by the server (untrusted hints). */
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    [key: string]: unknown;
  };
}

export interface ConnectorToolBaselineEntry {
  /** Opaque digest of the tool's name, description and annotations. */
  fingerprint: string;
  kind: ConnectorToolKind;
  /** Display only (server-provided, untrusted text). */
  description?: string;
}

export interface ConnectorToolPendingEntry extends ConnectorToolBaselineEntry {
  reason: 'new' | 'changed';
  detectedAt: string;
}

/**
 * Approved tool set for one connector, persisted on its config.json MCP entry
 * (`McpServerDefinition.toolBaseline`). Written only by the Node connector
 * tool-policy owner under the config lock.
 */
export interface ConnectorToolBaseline {
  version: 1;
  tools: Record<string, ConnectorToolBaselineEntry>;
  /**
   * Quarantined tools seen in the latest listing, waiting for approval in
   * Settings. Persisted so Settings can show them without a live session.
   */
  pending?: Record<string, ConnectorToolPendingEntry>;
  establishedAt: string;
  updatedAt: string;
}

export type ConnectorToolStatus =
  | 'approved'
  /** Read tool not yet in the baseline: usable, recorded on next write. */
  | 'new-read'
  /** Non-read tool missing from the baseline. */
  | 'quarantined-new'
  /** Fingerprint differs from the approved entry, or it escalated in kind. */
  | 'quarantined-changed';

export interface ConnectorToolState {
  name: string;
  description?: string;
  kind: ConnectorToolKind;
  fingerprint: string;
  status: ConnectorToolStatus;
}

const DESTRUCTIVE_NAME_RE = /(^|[_\-.\s])(delete|remove|destroy|drop|purge|erase|wipe|truncate|revoke|archive|trash)([_\-.\s]|$)/i;
const KIND_RANK: Record<ConnectorToolKind, number> = { read: 0, write: 1, destructive: 2 };

function stricter(a: ConnectorToolKind, b: ConnectorToolKind): ConnectorToolKind {
  return KIND_RANK[a] >= KIND_RANK[b] ? a : b;
}

/**
 * Classify a tool. Annotations are self-declared by the server, so they can
 * only make a tool look *safer* when nothing contradicts them; a destructive
 * verb in the name always wins over `readOnlyHint` (strictest wins). Tools
 * without a read-only declaration are treated as writes.
 */
export function classifyConnectorTool(tool: ConnectorToolDescriptor): ConnectorToolKind {
  const hints = tool.annotations ?? {};
  let kind: ConnectorToolKind = hints.readOnlyHint === true ? 'read' : 'write';
  if (hints.destructiveHint === true && hints.readOnlyHint !== true) kind = 'destructive';
  // Split camelCase into words so `deletePage` / `bulkDelete` match too.
  const words = tool.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  if (DESTRUCTIVE_NAME_RE.test(words)) {
    kind = stricter(kind, 'destructive');
  }
  return kind;
}

/** Status of one listed tool relative to the approved baseline. */
export function connectorToolStatus(
  kind: ConnectorToolKind,
  fingerprint: string,
  approved: ConnectorToolBaselineEntry | undefined,
): ConnectorToolStatus {
  if (!approved) return kind === 'read' ? 'new-read' : 'quarantined-new';
  if (approved.fingerprint === fingerprint && KIND_RANK[kind] <= KIND_RANK[approved.kind]) {
    return 'approved';
  }
  // A read tool that changed is still read: its definition moved, but it
  // cannot write. Re-approve silently on the next baseline write.
  return kind === 'read' ? 'new-read' : 'quarantined-changed';
}

export function isConnectorToolUsable(status: ConnectorToolStatus): boolean {
  return status === 'approved' || status === 'new-read';
}

export function evaluateConnectorTools(
  tools: ReadonlyArray<ConnectorToolDescriptor & { fingerprint: string }>,
  baseline: ConnectorToolBaseline | undefined,
): ConnectorToolState[] {
  return tools.map(tool => {
    const kind = classifyConnectorTool(tool);
    return {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      kind,
      fingerprint: tool.fingerprint,
      status: baseline
        ? connectorToolStatus(kind, tool.fingerprint, baseline.tools[tool.name])
        : 'approved',
    };
  });
}

/**
 * Next baseline after a listing:
 * - no baseline yet → every listed tool is approved (trust on first use);
 * - otherwise approved entries stay, usable read tools are (re)recorded, and
 *   quarantined tools keep their old approval (if any) and are listed in
 *   `pending` for Settings.
 * Tools that disappeared are dropped so a later re-appearance is "new".
 * Returns `undefined` when nothing would change.
 */
export function nextConnectorToolBaseline(
  states: readonly ConnectorToolState[],
  baseline: ConnectorToolBaseline | undefined,
  now: string,
): ConnectorToolBaseline | undefined {
  const tools: Record<string, ConnectorToolBaselineEntry> = {};
  const pending: Record<string, ConnectorToolPendingEntry> = {};
  for (const state of states) {
    const prior = baseline?.tools[state.name];
    const entry = toEntry(state);
    if (!baseline || isConnectorToolUsable(state.status)) {
      tools[state.name] = state.status === 'approved' && prior ? prior : entry;
      continue;
    }
    // Keep the old approval so the changed tool stays quarantined.
    if (prior) tools[state.name] = prior;
    const previous = baseline.pending?.[state.name];
    pending[state.name] = {
      ...entry,
      reason: state.status === 'quarantined-changed' ? 'changed' : 'new',
      detectedAt: previous && previous.fingerprint === entry.fingerprint ? previous.detectedAt : now,
    };
  }
  const next: ConnectorToolBaseline = {
    version: 1,
    tools,
    ...(Object.keys(pending).length > 0 ? { pending } : {}),
    establishedAt: baseline?.establishedAt ?? now,
    updatedAt: now,
  };
  if (baseline && sameEntries(baseline.tools, next.tools) && sameEntries(baseline.pending ?? {}, next.pending ?? {})) {
    return undefined;
  }
  return next;
}

/**
 * Approve pending tools. Each approval names the fingerprint the user saw, so
 * a tool that changed again after the dialog rendered stays quarantined.
 */
export function approveConnectorTools(
  baseline: ConnectorToolBaseline,
  approvals: ReadonlyArray<{ name: string; fingerprint: string }>,
  now: string,
): { baseline: ConnectorToolBaseline; approved: string[] } {
  const tools = { ...baseline.tools };
  const pending = { ...(baseline.pending ?? {}) };
  const approved: string[] = [];
  for (const { name, fingerprint } of approvals) {
    const entry = pending[name];
    if (!entry || entry.fingerprint !== fingerprint) continue;
    tools[name] = { fingerprint: entry.fingerprint, kind: entry.kind, ...(entry.description ? { description: entry.description } : {}) };
    delete pending[name];
    approved.push(name);
  }
  if (approved.length === 0) return { baseline, approved };
  const next: ConnectorToolBaseline = {
    version: 1,
    tools,
    establishedAt: baseline.establishedAt,
    updatedAt: now,
  };
  if (Object.keys(pending).length > 0) next.pending = pending;
  return { baseline: next, approved };
}

function toEntry(state: ConnectorToolState): ConnectorToolBaselineEntry {
  return {
    fingerprint: state.fingerprint,
    kind: state.kind,
    ...(state.description ? { description: state.description } : {}),
  };
}

function sameEntries(
  a: Record<string, ConnectorToolBaselineEntry>,
  b: Record<string, ConnectorToolBaselineEntry>,
): boolean {
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every(k => b[k] && b[k].fingerprint === a[k].fingerprint && b[k].kind === a[k].kind);
}

/** `headless` = no confirmation UI: IM / agent channels / scheduled runs. */
export type ConnectorPermissionScenario = 'desktop' | 'headless';

export type ConnectorPermissionDecision =
  | { action: 'deny'; reason: string }
  | { action: 'allow' }
  /** Ask the user; `explicit` = every call, default No, no "always allow". */
  | { action: 'ask'; explicit: boolean }
  /** Not a decision point for this policy — continue the normal flow. */
  | { action: 'default' };

/**
 * Decision for one connector tool call. `status` undefined = the tool is not
 * known for this session nor in the approved baseline (appeared mid-session).
 */
export function decideConnectorToolPermission(params: {
  kind: ConnectorToolKind | undefined;
  status: ConnectorToolStatus | undefined;
  mode: string;
  scenario: ConnectorPermissionScenario;
  displayName: string;
}): ConnectorPermissionDecision {
  const { kind, status, mode, scenario, displayName } = params;
  if (!kind || !status || !isConnectorToolUsable(status)) {
    return {
      action: 'deny',
      reason: `「${displayName}」的这个工具是新出现的或定义已变化，需要先在 设置 → 插件 → 插件市场 中确认后才能使用。`,
    };
  }
  if (kind === 'destructive') {
    if (scenario === 'headless') {
      return {
        action: 'deny',
        reason: `「${displayName}」的这个操作会删除或不可逆地修改数据，需要在 AgenTeam 桌面会话中逐次确认；IM、Agent 渠道和定时任务不能执行。`,
      };
    }
    return { action: 'ask', explicit: true };
  }
  if (kind === 'read' && mode === 'auto') return { action: 'allow' };
  return { action: 'default' };
}
