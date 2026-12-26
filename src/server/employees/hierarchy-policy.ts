// ISS-045 Wave 2: Unified server-side hierarchy dispatch admission, persistent
// coordinator tier classification, Rust MatterStore single-writer bridge,
// real session health inspection, 0-Token direct bypass audit ledger, and
// frontline pool folding.
//
// Hard invariants:
// 1. Strictly decoupled from `forbidDirectCodeWrites` (never mutates guardrails).
// 2. Never builds a fixed `reportsTo` tree (frontline executors are a shared pool).
// 3. Flat teams (< 8 active seats, 0 active coordinators, or advisory teams)
//    pass through 100% untouched.
// 4. Matter-scoped accounting: explicit `--matter` or live `(session, turn)`
//    Matter binds to Rust `MatterStore`; unassociated single-turn small fixes
//    isolate per-turn (`turn:<session>:<turnOrMsg>`) so 3 independent small
//    fixes NEVER lock each other out.
// 5. All OWNER_REQUIRED / OWNED_BY rejection messages are strictly < 400 UTF-8
//    bytes AND preserve the full copyable tail command without truncation.
// 6. Any unexpected internal error (I/O, JSON parse, store error) MUST Fail-Open
//    with a WARN log so core dispatch is never blocked by governance helpers.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLeaderEmployee } from '../../shared/leaderEmployee';
import type { EmployeeTier } from '../../shared/types/employee';
import type { InboxSourceKind } from '../inbox/types';
import { managementApi } from '../utils/management-api-client';
import {
  isSessionDeleted,
  readEmployeesStore,
  resolveAgenTeamHomeDir,
  type EmployeeRecord,
  type EmployeeStoreOptions,
} from './employee-store';

export const HIERARCHICAL_TEAM_MIN_ACTIVE_SEATS = 8;
export const THRESHOLD_WORK_ITEMS = 3;
export const THRESHOLD_DISTINCT_WORKERS = 3;
export const THRESHOLD_ROUND_TRIPS = 8;
export const MAX_REJECTION_MESSAGE_BYTES = 399;

export const ALLOWED_DIRECT_REASONS = [
  'urgent',
  'user_named',
  'owner_unavailable',
] as const;

export type DirectBypassReason = (typeof ALLOWED_DIRECT_REASONS)[number];

export type SessionLiveHealth =
  | 'idle'
  | 'running'
  | 'waiting_user_action'
  | 'error'
  | 'stopped'
  | 'stalled'
  | 'needs_check'
  | 'archived'
  | 'unknown';

const UNAVAILABLE_HEALTH_STATES: ReadonlySet<SessionLiveHealth> = new Set([
  'error',
  'stopped',
  'stalled',
  'needs_check',
  'archived',
]);

const ADVISORY_ROLE_RE = /(?:顾问|圆桌主持|advisory|advisor|roundtable)/i;
const COORDINATOR_ROLE_CLUE_RE = /(?:助理|协调|统筹|\bcoordinator\b|\bassistant\b)/i;

export interface DirectBypassAuditEntry {
  atMs: number;
  teamAgentId: string;
  scopeKey: string;
  matterId?: string;
  callerSessionId: string;
  callerEmployeeId: string;
  targetEmployeeId: string;
  targetSessionId: string;
  reason: DirectBypassReason;
  summary: string;
}

export interface MatterDispatchStatsSnapshot {
  workItems: number;
  distinctWorkers: string[];
  roundTrips: number;
}

export interface MatterHierarchyQueryResult {
  found: boolean;
  matterId?: string;
  teamId?: string;
  status?: string;
  ownerEmployeeId?: string;
  directBypasses?: Array<Record<string, unknown>>;
  dispatchStats?: MatterDispatchStatsSnapshot | null;
}

export interface MatterHierarchyBridge {
  query: (params: {
    teamId: string;
    matterId?: string;
    callerSessionId: string;
    callerTurnId?: string;
  }) => Promise<MatterHierarchyQueryResult | null>;
  sync: (params: {
    teamId: string;
    matterId: string;
    ownerEmployeeId?: string;
    directBypass?: {
      atMs: number;
      callerSessionId: string;
      callerEmployeeId?: string;
      targetEmployeeId: string;
      targetSessionId: string;
      reason: DirectBypassReason;
      summary?: string;
    };
    dispatchStats?: MatterDispatchStatsSnapshot;
  }) => Promise<boolean>;
}

export interface MatterScopeLedgerEntry {
  scopeKey: string;
  teamAgentId: string;
  matterId?: string;
  ownerEmployeeId?: string;
  workItems: number;
  distinctWorkers: string[];
  roundTrips: number;
  directBypasses: DirectBypassAuditEntry[];
  reassignments?: Array<{
    atMs: number;
    fromOwnerId?: string;
    toOwnerId: string;
    byEmployeeId: string;
  }>;
  updatedAtMs: number;
}

export interface CoordinatorHistoryEntry {
  receivedFromLead: boolean;
  dispatchedWorkers: string[];
  promotedAtMs?: number;
}

export interface HierarchyAdmissionLedger {
  version: 1;
  scopes: Record<string, MatterScopeLedgerEntry>;
  coordinatorHistory: Record<string, CoordinatorHistoryEntry>;
  stats: {
    totalEvaluated: number;
    totalDirectBypasses: number;
    totalOwnerRequired: number;
    totalOwnedByRejected: number;
  };
}

export interface HierarchyDispatchOptions {
  matterId?: string;
  ownerEmployeeId?: string;
  reassignOwnerEmployeeId?: string;
  directReason?: string;
  meetingExempt?: boolean;
  callerTurnId?: string;
  requestMessageId?: string;
}

export interface HierarchyAdmissionDeps extends EmployeeStoreOptions {
  /** Override live session state lookup (defaults to real activity + latest result probe). */
  getSessionState?: (
    sessionId: string,
    employee: EmployeeRecord,
  ) => SessionLiveHealth | Promise<SessionLiveHealth>;
  /** Override store reader (used in Fail-Open fault-injection tests). */
  readStore?: typeof readEmployeesStore;
  /** Optional session kind lookup for meeting exemption. */
  getCallerSessionKind?: (sessionId: string) => string | undefined;
  /** Optional Rust MatterStore bridge (defaults to HTTP management API when port is set). */
  matterBridge?: MatterHierarchyBridge;
  nowMs?: () => number;
}

export type HierarchyAdmissionResult =
  | {
      allow: true;
      exemptReason?: string;
      failOpen?: boolean;
      directBypassRecorded?: boolean;
      ownerEmployeeId?: string;
      matterId?: string;
      coordinated?: boolean;
    }
  | {
      allow: false;
      status: number;
      code:
        | 'OWNER_REQUIRED'
        | 'OWNED_BY'
        | 'INVALID_DIRECT_REASON'
        | 'OWNER_AVAILABLE'
        | 'INVALID_OWNER'
        | 'MATTER_NOT_FOUND';
      message: string;
      ownerEmployeeId?: string;
      candidates?: Array<{ id: string; name: string; state: SessionLiveHealth }>;
    };

export interface FoldedFrontlinePoolSummary {
  count: number;
  idle: number;
  running: number;
  byRuntimeModel: Record<string, number>;
  hint: string;
}

function emptyLedger(): HierarchyAdmissionLedger {
  return {
    version: 1,
    scopes: {},
    coordinatorHistory: {},
    stats: {
      totalEvaluated: 0,
      totalDirectBypasses: 0,
      totalOwnerRequired: 0,
      totalOwnedByRejected: 0,
    },
  };
}

export function resolveHierarchyLedgerPath(options?: EmployeeStoreOptions): string {
  return join(resolveAgenTeamHomeDir(options?.homeDir), 'hierarchy-admission.json');
}

export function readHierarchyLedger(options?: EmployeeStoreOptions): HierarchyAdmissionLedger {
  const path = resolveHierarchyLedgerPath(options);
  if (!existsSync(path)) return emptyLedger();
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<HierarchyAdmissionLedger>;
  return {
    version: 1,
    scopes: parsed.scopes && typeof parsed.scopes === 'object' ? parsed.scopes : {},
    coordinatorHistory:
      parsed.coordinatorHistory && typeof parsed.coordinatorHistory === 'object'
        ? parsed.coordinatorHistory
        : {},
    stats: {
      totalEvaluated: Number(parsed.stats?.totalEvaluated ?? 0),
      totalDirectBypasses: Number(parsed.stats?.totalDirectBypasses ?? 0),
      totalOwnerRequired: Number(parsed.stats?.totalOwnerRequired ?? 0),
      totalOwnedByRejected: Number(parsed.stats?.totalOwnedByRejected ?? 0),
    },
  };
}

function writeHierarchyLedger(ledger: HierarchyAdmissionLedger, options?: EmployeeStoreOptions): void {
  const root = resolveAgenTeamHomeDir(options?.homeDir);
  mkdirSync(root, { recursive: true });
  const path = resolveHierarchyLedgerPath(options);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8');
  renameSync(tmp, path);
}

export function isDirectBypassReason(value: unknown): value is DirectBypassReason {
  return typeof value === 'string' && (ALLOWED_DIRECT_REASONS as readonly string[]).includes(value);
}

function isAdvisoryTeam(teamEmployees: readonly EmployeeRecord[]): boolean {
  if (teamEmployees.length === 0) return false;
  const advisoryCount = teamEmployees.filter(
    (emp) => ADVISORY_ROLE_RE.test(emp.name) || ADVISORY_ROLE_RE.test(emp.roleTitle ?? ''),
  ).length;
  return advisoryCount >= Math.ceil(teamEmployees.length / 2);
}

export function classifyEmployeeTier(
  employee: EmployeeRecord,
  teamEmployees: readonly EmployeeRecord[],
  ledger?: HierarchyAdmissionLedger,
): EmployeeTier {
  if (employee.tier === 'lead' || isLeaderEmployee(employee)) {
    return 'lead';
  }
  if (employee.tier === 'coordinator') {
    return 'coordinator';
  }
  if (employee.tier === 'executor') {
    return 'executor';
  }
  const hist = ledger?.coordinatorHistory[employee.id];
  if (hist && (hist.promotedAtMs || (hist.receivedFromLead && hist.dispatchedWorkers.length >= 3))) {
    return 'coordinator';
  }
  if (
    teamEmployees.length >= HIERARCHICAL_TEAM_MIN_ACTIVE_SEATS
    && !isAdvisoryTeam(teamEmployees)
    && !ADVISORY_ROLE_RE.test(employee.name)
    && !ADVISORY_ROLE_RE.test(employee.roleTitle ?? '')
    && (COORDINATOR_ROLE_CLUE_RE.test(employee.name) || COORDINATOR_ROLE_CLUE_RE.test(employee.roleTitle ?? ''))
  ) {
    return 'coordinator';
  }
  return 'executor';
}

export function analyzeTeamHierarchy(
  teamEmployees: readonly EmployeeRecord[],
  ledger?: HierarchyAdmissionLedger,
): {
  isHierarchical: boolean;
  tiers: Map<string, EmployeeTier>;
  leads: EmployeeRecord[];
  coordinators: EmployeeRecord[];
  executors: EmployeeRecord[];
} {
  const tiers = new Map<string, EmployeeTier>();
  const leads: EmployeeRecord[] = [];
  const coordinators: EmployeeRecord[] = [];
  const executors: EmployeeRecord[] = [];

  for (const emp of teamEmployees) {
    const tier = classifyEmployeeTier(emp, teamEmployees, ledger);
    tiers.set(emp.id, tier);
    if (tier === 'lead') leads.push(emp);
    else if (tier === 'coordinator') coordinators.push(emp);
    else executors.push(emp);
  }

  const isHierarchical =
    teamEmployees.length >= HIERARCHICAL_TEAM_MIN_ACTIVE_SEATS
    && coordinators.length > 0
    && !isAdvisoryTeam(teamEmployees);

  return { isHierarchical, tiers, leads, coordinators, executors };
}

function createDefaultMatterBridge(): MatterHierarchyBridge | undefined {
  if (!process.env.AGENTEAM_MANAGEMENT_PORT?.trim()) return undefined;
  return {
    async query(params) {
      try {
        const resp = await managementApi(
          '/api/internal/matter/hierarchy-query',
          'POST',
          params,
          { timeoutMs: 2_000 },
        );
        if (resp.ok !== true || !resp.data || typeof resp.data !== 'object') return null;
        return resp.data as MatterHierarchyQueryResult;
      } catch {
        return null;
      }
    },
    async sync(params) {
      try {
        const resp = await managementApi(
          '/api/internal/matter/hierarchy-sync',
          'POST',
          params,
          { timeoutMs: 2_000 },
        );
        return resp.ok === true;
      } catch {
        return false;
      }
    },
  };
}

function inspectPersistedUnhealthyRequestState(
  sessionId: string,
  options?: EmployeeStoreOptions,
): 'needs_check' | 'stalled' | null {
  try {
    const reqDir = join(resolveAgenTeamHomeDir(options?.homeDir), 'inbox-requests');
    if (!existsSync(reqDir)) return null;
    let latestTs = -1;
    let latestState: 'needs_check' | 'stalled' | null = null;
    for (const file of readdirSync(reqDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(readFileSync(join(reqDir, file), 'utf8')) as {
          toSessionId?: string;
          state?: string;
          reason?: string;
          updatedAtMs?: number;
        };
        if (rec.toSessionId !== sessionId) continue;
        const ts = typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : 0;
        if (ts < latestTs) continue;
        latestTs = ts;
        if (rec.state === 'needs_check') {
          latestState = 'needs_check';
        } else if (
          typeof rec.reason === 'string'
          && (rec.reason.includes('recovery_budget_exhausted') || rec.reason.includes('stalled'))
        ) {
          latestState = 'stalled';
        } else {
          latestState = null;
        }
      } catch {
        // ignore unreadable request file
      }
    }
    return latestState;
  } catch {
    return null;
  }
}

function inspectPersistedLatestTerminalStatus(
  sessionId: string,
  options?: EmployeeStoreOptions,
): 'error' | 'stopped' | null {
  try {
    const dataDir = resolveAgenTeamHomeDir(options?.homeDir);
    // Replay V2 transcript operations in chronological order so we inspect ONLY
    // the latest turn (`turn-update.turn.status`) or latest assistant message
    // (`message-append` / `message-update`). Never walk backward past a newer
    // healthy turn into stale historical errors.
    const v2Path = join(dataDir, 'sessions-v2', `${sessionId}.jsonl`);
    if (existsSync(v2Path)) {
      const lines = readFileSync(v2Path, 'utf8').split(/\r?\n/).filter(Boolean);
      const turnStatuses = new Map<string, string>();
      let lastTurnId: string | null = null;
      const messages = new Map<string, { role?: string; terminalStatus?: string }>();
      let lastAssistantId: string | null = null;

      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as {
            batch?: {
              operations?: Array<{
                kind?: string;
                turn?: { id?: string; status?: string };
                messageId?: string;
                message?: { id?: string; role?: string; terminalStatus?: string };
                details?: { terminalStatus?: string };
              }>;
            };
          };
          const ops = parsed.batch?.operations;
          if (!Array.isArray(ops)) continue;
          for (const op of ops) {
            if (op.kind === 'turn-update' && op.turn?.id) {
              if (typeof op.turn.status === 'string') {
                turnStatuses.set(op.turn.id, op.turn.status);
              }
              lastTurnId = op.turn.id;
            } else if ((op.kind === 'message-create' || op.kind === 'message-append') && op.message?.id) {
              messages.set(op.message.id, {
                role: op.message.role,
                terminalStatus: op.message.terminalStatus,
              });
              if (op.message.role === 'assistant') {
                lastAssistantId = op.message.id;
              }
            } else if (op.kind === 'message-update' && op.messageId) {
              const existing = messages.get(op.messageId) ?? {};
              if (typeof op.details?.terminalStatus === 'string') {
                existing.terminalStatus = op.details.terminalStatus;
              }
              messages.set(op.messageId, existing);
            }
          }
        } catch {
          // ignore malformed line
        }
      }

      if (lastTurnId !== null) {
        const status = turnStatuses.get(lastTurnId);
        if (status === 'error' || status === 'stopped') return status;
        return null;
      }
      if (lastAssistantId !== null) {
        const status = messages.get(lastAssistantId)?.terminalStatus;
        if (status === 'error' || status === 'stopped') return status;
        return null;
      }
      return null;
    }

    // Fallback to V1 session JSON if present: inspect ONLY the latest assistant message.
    const v1Path = join(dataDir, 'sessions', `${sessionId}.json`);
    if (existsSync(v1Path)) {
      const parsed = JSON.parse(readFileSync(v1Path, 'utf8')) as {
        terminalStatus?: unknown;
        messages?: Array<{ role?: string; terminalStatus?: unknown }>;
      };
      if (Array.isArray(parsed.messages) && parsed.messages.length > 0) {
        for (let i = parsed.messages.length - 1; i >= 0; i--) {
          const msg = parsed.messages[i];
          if (msg?.role !== 'assistant') continue;
          if (msg.terminalStatus === 'error' || msg.terminalStatus === 'stopped') {
            return msg.terminalStatus;
          }
          return null;
        }
      }
      if (parsed.terminalStatus === 'error' || parsed.terminalStatus === 'stopped') {
        return parsed.terminalStatus;
      }
    }
  } catch {
    // ignore read failure
  }
  return null;
}

/**
 * Synchronous persisted session health probe for sync list views (`handleEmployeeList`).
 */
export function inspectPersistedSessionHealthSync(
  sessionId: string,
  _employee: EmployeeRecord,
  options?: EmployeeStoreOptions,
): SessionLiveHealth {
  try {
    if (!sessionId.trim()) return 'archived';
    if (isSessionDeleted(sessionId, options)) return 'archived';
    const diskTerminal = inspectPersistedLatestTerminalStatus(sessionId, options);
    if (diskTerminal === 'error' || diskTerminal === 'stopped') return diskTerminal;
    const requestHealth = inspectPersistedUnhealthyRequestState(sessionId, options);
    if (requestHealth) return requestHealth;
    return 'idle';
  } catch {
    return 'idle';
  }
}

/**
 * Real session health inspector (P1-4): checks deletion/archive, live activity
 * via `readSessionActivity` (with 1.5s timeout), latest turn terminal status
 * (`readLatestSessionResult` / persisted transcript), and `needs_check`/`stalled`
 * inbox request state.
 */
export async function defaultInspectSessionHealth(
  sessionId: string,
  _employee: EmployeeRecord,
  options?: EmployeeStoreOptions,
): Promise<SessionLiveHealth> {
  try {
    if (!sessionId.trim()) return 'archived';
    if (isSessionDeleted(sessionId, options)) return 'archived';

    let liveState: 'idle' | 'running' | 'waiting_user_action' = 'idle';
    if (process.env.AGENTEAM_MANAGEMENT_PORT?.trim()) {
      try {
        const result = await managementApi(
          '/api/session/text-page',
          'POST',
          { sessionId, projection: 'activity' },
          { timeoutMs: 1_500 },
        );
        if (result.ok === true && result.active === true) {
          const response = result.result as { success?: boolean; session?: { state?: string } } | undefined;
          const st = response?.session?.state;
          if (st === 'running' || st === 'waiting_user_action' || st === 'idle') {
            liveState = st;
          }
        }
      } catch {
        // Fall through to persisted inspection.
      }
    }
    if (liveState === 'running' || liveState === 'waiting_user_action') {
      return liveState;
    }

    // Check persisted transcript when not actively running.
    const diskTerminal = inspectPersistedLatestTerminalStatus(sessionId, options);
    if (diskTerminal === 'error' || diskTerminal === 'stopped') {
      return diskTerminal;
    }

    const requestHealth = inspectPersistedUnhealthyRequestState(sessionId, options);
    if (requestHealth) return requestHealth;

    return 'idle';
  } catch {
    return 'idle';
  }
}

function fitUtf8ByteBudget(text: string, maxBytes = MAX_REJECTION_MESSAGE_BYTES): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const suffix = '…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  let sliced = buf.subarray(0, Math.max(0, maxBytes - suffixBytes)).toString('utf8');
  sliced = sliced.replace(/\uFFFD+$/, '');
  return `${sliced}${suffix}`;
}

/**
 * P2-7: Preserves full prefix AND full copyable tail command without truncation;
 * trims ONLY the middle candidate list (+N) to fit strictly <= 399 UTF-8 bytes.
 */
export function buildOwnerRequiredMessage(
  candidates: Array<{ id: string; name: string; state: SessionLiveHealth }>,
): string {
  const firstId = candidates[0]?.id ?? '<coordId>';
  const prefix = 'OWNER_REQUIRED: 达门槛(>=3项/3工位/8往返)。候选: ';
  const tail = `。改派: employee send ${firstId} -p "..." 或 --owner ${firstId} / --direct urgent|user_named|owner_unavailable`;
  const fixedBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const middleBudget = MAX_REJECTION_MESSAGE_BYTES - fixedBytes;

  if (middleBudget <= 12) {
    return fitUtf8ByteBudget(`${prefix}${firstId}${tail}`);
  }

  const parts: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const item = `${c.id}(${c.name}:${c.state})`;
    const remaining = candidates.length - (i + 1);
    const moreSuffix = remaining > 0 ? ` +${remaining}` : '';
    const trial = [...parts, item].join(', ') + moreSuffix;
    if (Buffer.byteLength(trial, 'utf8') <= middleBudget) {
      parts.push(item);
    } else {
      break;
    }
  }
  const omitted = candidates.length - parts.length;
  const middle =
    parts.length > 0
      ? `${parts.join(', ')}${omitted > 0 ? ` +${omitted}` : ''}`
      : fitUtf8ByteBudget(`${firstId}${candidates.length > 1 ? ` +${candidates.length - 1}` : ''}`, middleBudget);
  return `${prefix}${middle}${tail}`;
}

export function buildOwnedByMessage(
  owner: { id: string; name: string; state: SessionLiveHealth },
  multiCoordinatorChain: boolean,
): string {
  const prefix = 'OWNED_BY: 事项归口 ';
  const tail = multiCoordinatorChain
    ? '，禁多助理互传。移交: --reassign-owner <id>'
    : `。请发: employee send ${owner.id} -p "..." 或 --direct urgent`;
  const fixedBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const middleBudget = Math.max(16, MAX_REJECTION_MESSAGE_BYTES - fixedBytes);
  const middle = fitUtf8ByteBudget(`${owner.id}(${owner.name}:${owner.state})`, middleBudget);
  return `${prefix}${middle}${tail}`;
}

function summarizePrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, ' ');
  return clean.length <= 80 ? clean : `${clean.slice(0, 77)}...`;
}

export async function evaluateHierarchyDispatchAdmission(
  params: {
    callerSessionId: string;
    targetSessionId: string;
    sourceKind: InboxSourceKind;
    prompt: string;
    expectedOwnerEmployeeId?: string;
    hierarchy?: HierarchyDispatchOptions;
  },
  deps: HierarchyAdmissionDeps = {},
): Promise<HierarchyAdmissionResult> {
  try {
    // 1. Exemptions: non-internal, meeting, self-nudge.
    if (params.sourceKind !== 'internal-session') {
      return { allow: true, exemptReason: 'external_caller' };
    }
    if (params.hierarchy?.meetingExempt) {
      return { allow: true, exemptReason: 'meeting_orchestrator' };
    }
    if (!params.callerSessionId || params.callerSessionId === params.targetSessionId) {
      return { allow: true, exemptReason: 'self_or_unscoped' };
    }
    if (deps.getCallerSessionKind?.(params.callerSessionId) === 'meeting') {
      return { allow: true, exemptReason: 'meeting_session' };
    }

    const readStoreFn = deps.readStore ?? readEmployeesStore;
    const store = readStoreFn({ homeDir: deps.homeDir, readOnly: true });
    const deletedEmpIds = new Set(store.deletedEmployeeIds);
    const activeEmployees = store.employees.filter((e) => !deletedEmpIds.has(e.id));

    const callerEmp = activeEmployees.find((e) => e.activeSessionId === params.callerSessionId);
    const targetEmp = params.expectedOwnerEmployeeId
      ? activeEmployees.find((e) => e.id === params.expectedOwnerEmployeeId)
      : activeEmployees.find((e) => e.activeSessionId === params.targetSessionId);

    if (!callerEmp || !targetEmp) {
      return { allow: true, exemptReason: 'non_employee_or_archived' };
    }
    if (!callerEmp.teamAgentId || callerEmp.teamAgentId !== targetEmp.teamAgentId) {
      return { allow: true, exemptReason: 'cross_team' };
    }

    const teamEmployees = activeEmployees.filter((e) => e.teamAgentId === callerEmp.teamAgentId);
    const ledger = readHierarchyLedger({ homeDir: deps.homeDir });
    const now = deps.nowMs ? deps.nowMs() : Date.now();
    const { isHierarchical, tiers, coordinators } = analyzeTeamHierarchy(teamEmployees, ledger);

    const callerTier = tiers.get(callerEmp.id) ?? 'executor';
    const targetTier = tiers.get(targetEmp.id) ?? 'executor';

    // Track historical coordinator behavior (persisted, never decays).
    let ledgerDirty = false;
    if (callerTier === 'lead' && targetTier !== 'lead') {
      const entry = ledger.coordinatorHistory[targetEmp.id] ?? {
        receivedFromLead: false,
        dispatchedWorkers: [],
      };
      if (!entry.receivedFromLead) {
        entry.receivedFromLead = true;
        ledger.coordinatorHistory[targetEmp.id] = entry;
        ledgerDirty = true;
      }
    } else if (callerTier !== 'lead' && targetTier === 'executor') {
      const entry = ledger.coordinatorHistory[callerEmp.id] ?? {
        receivedFromLead: false,
        dispatchedWorkers: [],
      };
      if (!entry.dispatchedWorkers.includes(targetEmp.id)) {
        entry.dispatchedWorkers.push(targetEmp.id);
        if (entry.receivedFromLead && entry.dispatchedWorkers.length >= 3 && !entry.promotedAtMs) {
          entry.promotedAtMs = now;
        }
        ledger.coordinatorHistory[callerEmp.id] = entry;
        ledgerDirty = true;
      }
    }

    // Flat team (< 8 active seats, 0 coordinators, or advisory team) -> 100% pass-through.
    if (!isHierarchical) {
      if (ledgerDirty) writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return { allow: true, exemptReason: 'flat_team' };
    }

    ledger.stats.totalEvaluated += 1;
    ledgerDirty = true;

    const inspectHealth = async (emp: EmployeeRecord): Promise<SessionLiveHealth> =>
      deps.getSessionState
        ? await deps.getSessionState(emp.activeSessionId, emp)
        : await defaultInspectSessionHealth(emp.activeSessionId, emp, { homeDir: deps.homeDir });

    const coordinatorMap = new Map(coordinators.map((c) => [c.id, c]));

    // P0-1 / P0-2 / P0-3: Resolve effective Matter via Rust MatterStore bridge.
    const bridge = deps.matterBridge ?? createDefaultMatterBridge();
    const explicitMatterId = params.hierarchy?.matterId?.trim() || undefined;
    const callerTurnId = params.hierarchy?.callerTurnId?.trim() || undefined;
    let effectiveMatterId: string | undefined = explicitMatterId;
    let rustMatterSnapshot: MatterHierarchyQueryResult | null = null;

    if (bridge) {
      rustMatterSnapshot = await bridge.query({
        teamId: callerEmp.teamAgentId,
        ...(explicitMatterId ? { matterId: explicitMatterId } : {}),
        callerSessionId: params.callerSessionId,
        ...(callerTurnId ? { callerTurnId } : {}),
      });
      if (explicitMatterId && rustMatterSnapshot && !rustMatterSnapshot.found) {
        return {
          allow: false,
          status: 400,
          code: 'MATTER_NOT_FOUND',
          message: fitUtf8ByteBudget(
            `MATTER_NOT_FOUND: 事项 ${explicitMatterId} 不存在或不属于当前团队。`,
          ),
        };
      }
      if (!effectiveMatterId && rustMatterSnapshot?.found && rustMatterSnapshot.matterId) {
        effectiveMatterId = rustMatterSnapshot.matterId;
      }
    }

    // P0-1 / P0-2: Without a Matter context, NEVER bind/reassign ownerEmployeeId
    // and NEVER fall back to a team-global permanent bucket! Isolate per turn.
    const explicitOwnerId = params.hierarchy?.ownerEmployeeId?.trim() || undefined;
    const reassignOwnerId = params.hierarchy?.reassignOwnerEmployeeId?.trim() || undefined;
    if (!effectiveMatterId && (explicitOwnerId || reassignOwnerId)) {
      return {
        allow: false,
        status: 400,
        code: 'INVALID_OWNER',
        message: fitUtf8ByteBudget(
          'INVALID_OWNER: 绑定或移交归口人必须指定 --matter <matterId> 或在关联活跃事项的回合内发起。',
        ),
      };
    }

    const scopeKey = effectiveMatterId
      ? `matter:${effectiveMatterId}`
      : `turn:${params.callerSessionId}:${callerTurnId || params.hierarchy?.requestMessageId || 'ephemeral'}`;

    const scope: MatterScopeLedgerEntry = ledger.scopes[scopeKey] ?? {
      scopeKey,
      teamAgentId: callerEmp.teamAgentId,
      ...(effectiveMatterId ? { matterId: effectiveMatterId } : {}),
      workItems: 0,
      distinctWorkers: [],
      roundTrips: 0,
      directBypasses: [],
      updatedAtMs: now,
    };

    // Hydrate from authoritative Rust MatterStore snapshot when present.
    // CRITICAL (P0-3): Only treat Rust `ownerEmployeeId` as a bound coordinator
    // owner when it actually belongs to a team coordinator (NOT the team lead!).
    if (rustMatterSnapshot?.found) {
      const rustOwner = rustMatterSnapshot.ownerEmployeeId?.trim();
      if (rustOwner && coordinatorMap.has(rustOwner)) {
        scope.ownerEmployeeId = rustOwner;
      }
      const rs = rustMatterSnapshot.dispatchStats;
      if (rs) {
        scope.workItems = Math.max(scope.workItems, Number(rs.workItems ?? 0));
        scope.roundTrips = Math.max(scope.roundTrips, Number(rs.roundTrips ?? 0));
        for (const w of rs.distinctWorkers ?? []) {
          if (!scope.distinctWorkers.includes(w)) scope.distinctWorkers.push(w);
        }
      }
    }

    const syncToRustMatter = async (opts: {
      ownerEmployeeId?: string;
      directBypass?: DirectBypassAuditEntry;
      syncStats?: boolean;
    }): Promise<void> => {
      if (!bridge || !effectiveMatterId) return;
      await bridge.sync({
        teamId: callerEmp.teamAgentId,
        matterId: effectiveMatterId,
        ...(opts.ownerEmployeeId ? { ownerEmployeeId: opts.ownerEmployeeId } : {}),
        ...(opts.directBypass
          ? {
              directBypass: {
                atMs: opts.directBypass.atMs,
                callerSessionId: opts.directBypass.callerSessionId,
                callerEmployeeId: opts.directBypass.callerEmployeeId,
                targetEmployeeId: opts.directBypass.targetEmployeeId,
                targetSessionId: opts.directBypass.targetSessionId,
                reason: opts.directBypass.reason,
                summary: opts.directBypass.summary,
              },
            }
          : {}),
        ...(opts.syncStats
          ? {
              dispatchStats: {
                workItems: scope.workItems,
                distinctWorkers: [...scope.distinctWorkers],
                roundTrips: scope.roundTrips,
              },
            }
          : {}),
      });
    };

    // Handle explicit --reassign-owner (matter context guaranteed above)
    if (reassignOwnerId) {
      const canReassign =
        callerTier === 'lead' || (scope.ownerEmployeeId && scope.ownerEmployeeId === callerEmp.id);
      if (!canReassign || !coordinatorMap.has(reassignOwnerId)) {
        return {
          allow: false,
          status: 400,
          code: 'INVALID_OWNER',
          message: fitUtf8ByteBudget(
            `INVALID_OWNER: 无法移交归口人至 ${reassignOwnerId}（需为同队活跃助理，且由负责人或当前归口人发起）。`,
          ),
        };
      }
      scope.reassignments = scope.reassignments ?? [];
      scope.reassignments.push({
        atMs: now,
        fromOwnerId: scope.ownerEmployeeId,
        toOwnerId: reassignOwnerId,
        byEmployeeId: callerEmp.id,
      });
      scope.ownerEmployeeId = reassignOwnerId;
      scope.updatedAtMs = now;
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      await syncToRustMatter({ ownerEmployeeId: reassignOwnerId });
      return { allow: true, ownerEmployeeId: reassignOwnerId, matterId: effectiveMatterId, coordinated: true };
    }

    // Handle explicit --owner (matter context guaranteed above)
    if (explicitOwnerId) {
      if (!coordinatorMap.has(explicitOwnerId)) {
        return {
          allow: false,
          status: 400,
          code: 'INVALID_OWNER',
          message: fitUtf8ByteBudget(
            `INVALID_OWNER: 指定归口人 ${explicitOwnerId} 不是本队活跃助理。`,
          ),
        };
      }
      if (!scope.ownerEmployeeId) {
        scope.ownerEmployeeId = explicitOwnerId;
        scope.updatedAtMs = now;
        ledger.scopes[scopeKey] = scope;
        await syncToRustMatter({ ownerEmployeeId: explicitOwnerId });
      }
    }

    // Target is lead -> always allowed.
    if (targetTier === 'lead') {
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return { allow: true, exemptReason: 'target_is_lead', coordinated: callerTier === 'coordinator' };
    }

    // Lead -> Coordinator -> allowed & binds ownerEmployeeId if matter scope is unbound.
    if (callerTier === 'lead' && targetTier === 'coordinator') {
      let boundOwner: string | undefined;
      if (!scope.ownerEmployeeId && effectiveMatterId) {
        scope.ownerEmployeeId = targetEmp.id;
        boundOwner = targetEmp.id;
      }
      scope.roundTrips += 1;
      scope.updatedAtMs = now;
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      await syncToRustMatter({ ownerEmployeeId: boundOwner, syncStats: true });
      return {
        allow: true,
        ownerEmployeeId: scope.ownerEmployeeId ?? targetEmp.id,
        matterId: effectiveMatterId,
        coordinated: true,
      };
    }

    // Coordinator -> Executor -> normal delegated execution, always allowed.
    if (callerTier === 'coordinator' && targetTier === 'executor') {
      let boundOwner: string | undefined;
      scope.workItems += 1;
      scope.roundTrips += 1;
      if (!scope.distinctWorkers.includes(targetEmp.id)) {
        scope.distinctWorkers.push(targetEmp.id);
      }
      if (!scope.ownerEmployeeId && effectiveMatterId) {
        scope.ownerEmployeeId = callerEmp.id;
        boundOwner = callerEmp.id;
      }
      scope.updatedAtMs = now;
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      await syncToRustMatter({ ownerEmployeeId: boundOwner, syncStats: true });
      return {
        allow: true,
        ownerEmployeeId: scope.ownerEmployeeId ?? callerEmp.id,
        matterId: effectiveMatterId,
        coordinated: true,
      };
    }

    // Coordinator -> Another Coordinator on an owned matter -> FORBIDDEN (no chaining).
    if (
      callerTier === 'coordinator'
      && targetTier === 'coordinator'
      && scope.ownerEmployeeId
      && callerEmp.id !== targetEmp.id
    ) {
      const ownerEmp = coordinatorMap.get(scope.ownerEmployeeId) ?? ({
        id: scope.ownerEmployeeId,
        name: scope.ownerEmployeeId,
        activeSessionId: '',
      } as EmployeeRecord);
      const ownerState = ownerEmp.activeSessionId ? await inspectHealth(ownerEmp) : 'unknown';
      ledger.stats.totalOwnedByRejected += 1;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return {
        allow: false,
        status: 409,
        code: 'OWNED_BY',
        ownerEmployeeId: scope.ownerEmployeeId,
        message: buildOwnedByMessage(
          { id: ownerEmp.id, name: ownerEmp.name, state: ownerState },
          true,
        ),
      };
    }

    // Lead -> Executor: check owned matter or threshold gate.
    if (callerTier === 'lead' && targetTier === 'executor') {
      const nextWorkItems = scope.workItems + 1;
      const nextDistinctWorkers = scope.distinctWorkers.includes(targetEmp.id)
        ? scope.distinctWorkers.length
        : scope.distinctWorkers.length + 1;
      const nextRoundTrips = scope.roundTrips + 1;
      const thresholdReached =
        nextWorkItems >= THRESHOLD_WORK_ITEMS
        || nextDistinctWorkers >= THRESHOLD_DISTINCT_WORKERS
        || nextRoundTrips >= THRESHOLD_ROUND_TRIPS;

      const requiresGate = Boolean(scope.ownerEmployeeId) || thresholdReached;
      if (!requiresGate) {
        scope.workItems = nextWorkItems;
        if (!scope.distinctWorkers.includes(targetEmp.id)) {
          scope.distinctWorkers.push(targetEmp.id);
        }
        scope.roundTrips = nextRoundTrips;
        scope.updatedAtMs = now;
        ledger.scopes[scopeKey] = scope;
        writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
        await syncToRustMatter({ syncStats: true });
        return { allow: true, exemptReason: 'below_threshold', matterId: effectiveMatterId };
      }

      // Gate triggered: check --direct bypass if provided.
      const rawDirect = params.hierarchy?.directReason?.trim();
      if (rawDirect !== undefined && rawDirect !== '') {
        if (!isDirectBypassReason(rawDirect)) {
          return {
            allow: false,
            status: 400,
            code: 'INVALID_DIRECT_REASON',
            message: fitUtf8ByteBudget(
              `INVALID_DIRECT_REASON: --direct 仅允许 urgent | user_named | owner_unavailable（收到: ${rawDirect}）。`,
            ),
          };
        }
        if (rawDirect === 'owner_unavailable') {
          if (scope.ownerEmployeeId) {
            const ownerEmp = activeEmployees.find((e) => e.id === scope.ownerEmployeeId);
            const ownerState = ownerEmp ? await inspectHealth(ownerEmp) : 'archived';
            if (ownerEmp && !UNAVAILABLE_HEALTH_STATES.has(ownerState)) {
              return {
                allow: false,
                status: 409,
                code: 'OWNER_AVAILABLE',
                ownerEmployeeId: ownerEmp.id,
                message: fitUtf8ByteBudget(
                  `OWNER_AVAILABLE: 归口助理 ${ownerEmp.id}(${ownerEmp.name}) 当前健康(${ownerState})，禁止伪造 owner_unavailable。`,
                ),
              };
            }
          } else {
            for (const c of coordinators) {
              const st = await inspectHealth(c);
              if (!UNAVAILABLE_HEALTH_STATES.has(st)) {
                return {
                  allow: false,
                  status: 409,
                  code: 'OWNER_AVAILABLE',
                  message: fitUtf8ByteBudget(
                    `OWNER_AVAILABLE: 候选助理 ${c.id}(${c.name}) 当前健康(${st})，禁止伪造 owner_unavailable。`,
                  ),
                };
              }
            }
          }
        }

        // Valid audited --direct bypass: 0-Token mirror into ledger + Rust MatterStore.
        const bypassEntry: DirectBypassAuditEntry = {
          atMs: now,
          teamAgentId: callerEmp.teamAgentId,
          scopeKey,
          ...(effectiveMatterId ? { matterId: effectiveMatterId } : {}),
          callerSessionId: params.callerSessionId,
          callerEmployeeId: callerEmp.id,
          targetEmployeeId: targetEmp.id,
          targetSessionId: params.targetSessionId,
          reason: rawDirect,
          summary: summarizePrompt(params.prompt),
        };
        scope.workItems = nextWorkItems;
        if (!scope.distinctWorkers.includes(targetEmp.id)) {
          scope.distinctWorkers.push(targetEmp.id);
        }
        scope.roundTrips = nextRoundTrips;
        scope.directBypasses.push(bypassEntry);
        scope.updatedAtMs = now;
        ledger.scopes[scopeKey] = scope;
        ledger.stats.totalDirectBypasses += 1;
        writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
        await syncToRustMatter({ directBypass: bypassEntry, syncStats: true });
        return {
          allow: true,
          directBypassRecorded: true,
          matterId: effectiveMatterId,
          ...(scope.ownerEmployeeId ? { ownerEmployeeId: scope.ownerEmployeeId } : {}),
        };
      }

      // Reject: OWNED_BY if bound, else OWNER_REQUIRED.
      if (scope.ownerEmployeeId) {
        const ownerEmp = activeEmployees.find((e) => e.id === scope.ownerEmployeeId) ?? ({
          id: scope.ownerEmployeeId,
          name: scope.ownerEmployeeId,
          activeSessionId: '',
        } as EmployeeRecord);
        const ownerState = ownerEmp.activeSessionId ? await inspectHealth(ownerEmp) : 'unknown';
        ledger.stats.totalOwnedByRejected += 1;
        writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
        return {
          allow: false,
          status: 409,
          code: 'OWNED_BY',
          ownerEmployeeId: scope.ownerEmployeeId,
          message: buildOwnedByMessage(
            { id: ownerEmp.id, name: ownerEmp.name, state: ownerState },
            false,
          ),
        };
      }

      const candidates: Array<{ id: string; name: string; state: SessionLiveHealth }> = [];
      for (const c of coordinators) {
        candidates.push({ id: c.id, name: c.name, state: await inspectHealth(c) });
      }
      ledger.stats.totalOwnerRequired += 1;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return {
        allow: false,
        status: 409,
        code: 'OWNER_REQUIRED',
        candidates,
        message: buildOwnerRequiredMessage(candidates),
      };
    }

    if (ledgerDirty) {
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
    }
    return { allow: true };
  } catch (err) {
    console.warn(
      '[hierarchy-admission] fail-open on internal error:',
      err instanceof Error ? err.message : String(err),
    );
    return { allow: true, failOpen: true };
  }
}

export function buildFoldedFrontlinePoolSummary(
  executors: readonly EmployeeRecord[],
  states: ReadonlyMap<string, SessionLiveHealth>,
): FoldedFrontlinePoolSummary {
  let idle = 0;
  let running = 0;
  const byRuntimeModel: Record<string, number> = {};
  for (const emp of executors) {
    const state = states.get(emp.id) ?? 'idle';
    if (state === 'running' || state === 'waiting_user_action') running += 1;
    else idle += 1;
    const rt = emp.defaultTarget?.executor ?? 'unknown';
    const model = emp.defaultTarget?.modelId ?? 'default';
    const key = `${rt}/${model}`;
    byRuntimeModel[key] = (byRuntimeModel[key] ?? 0) + 1;
  }
  return {
    count: executors.length,
    idle,
    running,
    byRuntimeModel,
    hint: 'Use --all to list all frontline seats',
  };
}
