// ISS-045 Wave 2: Unified server-side hierarchy dispatch admission, persistent
// coordinator tier classification, matter ownerEmployeeId binding, 0-Token
// direct bypass audit ledger, and frontline pool folding.
//
// Hard invariants:
// 1. Strictly decoupled from `forbidDirectCodeWrites` (never mutates guardrails).
// 2. Never builds a fixed `reportsTo` tree (frontline executors are a shared pool).
// 3. Flat teams (< 8 active seats, 0 active coordinators, or advisory teams)
//    pass through 100% untouched.
// 4. All OWNER_REQUIRED / OWNED_BY rejection messages are strictly < 400 UTF-8 bytes.
// 5. Any unexpected internal error (I/O, JSON parse, store error) MUST Fail-Open
//    with a WARN log so core dispatch is never blocked by governance helpers.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLeaderEmployee } from '../../shared/leaderEmployee';
import type { EmployeeTier } from '../../shared/types/employee';
import type { InboxSourceKind } from '../inbox/types';
import {
  readEmployeeStore,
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
}

export interface HierarchyAdmissionDeps extends EmployeeStoreOptions {
  /** Override live session state lookup (defaults to reading sessions.json / 'idle'). */
  getSessionState?: (sessionId: string, employee: EmployeeRecord) => SessionLiveHealth;
  /** Override store reader (used in Fail-Open fault-injection tests). */
  readStore?: typeof readEmployeeStore;
  /** Optional session kind lookup for meeting exemption. */
  getCallerSessionKind?: (sessionId: string) => string | undefined;
  nowMs?: () => number;
}

export type HierarchyAdmissionResult =
  | {
      allow: true;
      exemptReason?: string;
      failOpen?: boolean;
      directBypassRecorded?: boolean;
      ownerEmployeeId?: string;
      coordinated?: boolean;
    }
  | {
      allow: false;
      status: number;
      code: 'OWNER_REQUIRED' | 'OWNED_BY' | 'INVALID_DIRECT_REASON' | 'OWNER_AVAILABLE' | 'INVALID_OWNER';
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

export function defaultInspectSessionHealth(
  sessionId: string,
  _employee: EmployeeRecord,
  options?: EmployeeStoreOptions,
): SessionLiveHealth {
  try {
    const sessionsPath = join(resolveAgenTeamHomeDir(options?.homeDir), 'sessions.json');
    if (!existsSync(sessionsPath)) return 'idle';
    const rows = JSON.parse(readFileSync(sessionsPath, 'utf8')) as Array<Record<string, unknown>>;
    if (!Array.isArray(rows)) return 'idle';
    const match = rows.find((row) => row && row.id === sessionId);
    if (!match) return 'idle';
    if (match.archived === true) return 'archived';
    const rawState = String(match.liveSessionState ?? match.state ?? match.status ?? '').trim().toLowerCase();
    if (rawState === 'running' || rawState === 'busy') return 'running';
    if (rawState === 'waiting_user_action') return 'waiting_user_action';
    if (rawState === 'error' || rawState === 'failed') return 'error';
    if (rawState === 'stopped') return 'stopped';
    if (rawState === 'stalled') return 'stalled';
    if (rawState === 'needs_check') return 'needs_check';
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

function buildOwnerRequiredMessage(
  candidates: Array<{ id: string; name: string; state: SessionLiveHealth }>,
): string {
  const shown = candidates.slice(0, 4).map((c) => `${c.id}(${c.name}:${c.state})`).join(', ');
  const firstId = candidates[0]?.id ?? '<coordId>';
  const msg =
    `OWNER_REQUIRED: 达分层门槛(>=3项/3工位/8往返)。候选助理: ${shown}。`
    + `请改派: employee send ${firstId} -p "..." 或加 --owner ${firstId} / --direct urgent|user_named|owner_unavailable`;
  return fitUtf8ByteBudget(msg);
}

function buildOwnedByMessage(
  owner: { id: string; name: string; state: SessionLiveHealth },
  multiCoordinatorChain: boolean,
): string {
  const msg = multiCoordinatorChain
    ? `OWNED_BY: 事项已归口 ${owner.id}(${owner.name}:${owner.state})，禁止多助理互传。移交请用 --reassign-owner <id>`
    : `OWNED_BY: 事项已归口 ${owner.id}(${owner.name}:${owner.state})。请发给归口人: employee send ${owner.id} -p "..." 或 --direct urgent`;
  return fitUtf8ByteBudget(msg);
}

function summarizePrompt(prompt: string): string {
  const clean = prompt.trim().replace(/\s+/g, ' ');
  return clean.length <= 80 ? clean : `${clean.slice(0, 77)}...`;
}

export function evaluateHierarchyDispatchAdmission(
  params: {
    callerSessionId: string;
    targetSessionId: string;
    sourceKind: InboxSourceKind;
    prompt: string;
    expectedOwnerEmployeeId?: string;
    hierarchy?: HierarchyDispatchOptions;
  },
  deps: HierarchyAdmissionDeps = {},
): HierarchyAdmissionResult {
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

    const readStoreFn = deps.readStore ?? readEmployeeStore;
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

    const inspectHealth = (emp: EmployeeRecord): SessionLiveHealth =>
      deps.getSessionState
        ? deps.getSessionState(emp.activeSessionId, emp)
        : defaultInspectSessionHealth(emp.activeSessionId, emp, { homeDir: deps.homeDir });

    const matterId = params.hierarchy?.matterId?.trim() || undefined;
    const scopeKey = matterId
      ? `matter:${matterId}`
      : `team:${callerEmp.teamAgentId}:lead:${callerTier === 'lead' ? callerEmp.id : 'default'}`;

    const scope: MatterScopeLedgerEntry = ledger.scopes[scopeKey] ?? {
      scopeKey,
      teamAgentId: callerEmp.teamAgentId,
      ...(matterId ? { matterId } : {}),
      workItems: 0,
      distinctWorkers: [],
      roundTrips: 0,
      directBypasses: [],
      updatedAtMs: now,
    };

    const coordinatorMap = new Map(coordinators.map((c) => [c.id, c]));

    // Handle explicit --reassign-owner
    const reassignOwnerId = params.hierarchy?.reassignOwnerEmployeeId?.trim();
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
      return { allow: true, ownerEmployeeId: reassignOwnerId, coordinated: true };
    }

    // Handle explicit --owner
    const explicitOwnerId = params.hierarchy?.ownerEmployeeId?.trim();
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
      if (!scope.ownerEmployeeId && matterId) {
        scope.ownerEmployeeId = targetEmp.id;
      }
      scope.roundTrips += 1;
      scope.updatedAtMs = now;
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return { allow: true, ownerEmployeeId: scope.ownerEmployeeId ?? targetEmp.id, coordinated: true };
    }

    // Coordinator -> Executor -> normal delegated execution, always allowed.
    if (callerTier === 'coordinator' && targetTier === 'executor') {
      scope.workItems += 1;
      scope.roundTrips += 1;
      if (!scope.distinctWorkers.includes(targetEmp.id)) {
        scope.distinctWorkers.push(targetEmp.id);
      }
      if (!scope.ownerEmployeeId && matterId) {
        scope.ownerEmployeeId = callerEmp.id;
      }
      scope.updatedAtMs = now;
      ledger.scopes[scopeKey] = scope;
      writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
      return { allow: true, ownerEmployeeId: scope.ownerEmployeeId ?? callerEmp.id, coordinated: true };
    }

    // Coordinator -> Another Coordinator on an owned matter -> FORBIDDEN (no chaining).
    if (
      callerTier === 'coordinator'
      && targetTier === 'coordinator'
      && scope.ownerEmployeeId
      && callerEmp.id !== targetEmp.id
    ) {
      const ownerEmp = coordinatorMap.get(scope.ownerEmployeeId) ?? {
        id: scope.ownerEmployeeId,
        name: scope.ownerEmployeeId,
        activeSessionId: '',
      } as EmployeeRecord;
      const ownerState = ownerEmp.activeSessionId ? inspectHealth(ownerEmp) : 'unknown';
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
        return { allow: true, exemptReason: 'below_threshold' };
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
            const ownerState = ownerEmp ? inspectHealth(ownerEmp) : 'archived';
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
            const healthyCoord = coordinators.find((c) => !UNAVAILABLE_HEALTH_STATES.has(inspectHealth(c)));
            if (healthyCoord) {
              const st = inspectHealth(healthyCoord);
              return {
                allow: false,
                status: 409,
                code: 'OWNER_AVAILABLE',
                message: fitUtf8ByteBudget(
                  `OWNER_AVAILABLE: 候选助理 ${healthyCoord.id}(${healthyCoord.name}) 当前健康(${st})，禁止伪造 owner_unavailable。`,
                ),
              };
            }
          }
        }

        // Valid audited --direct bypass: 0-Token mirror into ledger (never wakes coordinator).
        scope.workItems = nextWorkItems;
        if (!scope.distinctWorkers.includes(targetEmp.id)) {
          scope.distinctWorkers.push(targetEmp.id);
        }
        scope.roundTrips = nextRoundTrips;
        scope.directBypasses.push({
          atMs: now,
          teamAgentId: callerEmp.teamAgentId,
          scopeKey,
          ...(matterId ? { matterId } : {}),
          callerSessionId: params.callerSessionId,
          callerEmployeeId: callerEmp.id,
          targetEmployeeId: targetEmp.id,
          targetSessionId: params.targetSessionId,
          reason: rawDirect,
          summary: summarizePrompt(params.prompt),
        });
        scope.updatedAtMs = now;
        ledger.scopes[scopeKey] = scope;
        ledger.stats.totalDirectBypasses += 1;
        writeHierarchyLedger(ledger, { homeDir: deps.homeDir });
        return {
          allow: true,
          directBypassRecorded: true,
          ...(scope.ownerEmployeeId ? { ownerEmployeeId: scope.ownerEmployeeId } : {}),
        };
      }

      // Reject: OWNED_BY if bound, else OWNER_REQUIRED.
      if (scope.ownerEmployeeId) {
        const ownerEmp = activeEmployees.find((e) => e.id === scope.ownerEmployeeId) ?? {
          id: scope.ownerEmployeeId,
          name: scope.ownerEmployeeId,
          activeSessionId: '',
        } as EmployeeRecord;
        const ownerState = ownerEmp.activeSessionId ? inspectHealth(ownerEmp) : 'unknown';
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

      const candidates = coordinators.map((c) => ({
        id: c.id,
        name: c.name,
        state: inspectHealth(c),
      }));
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
  inspectHealth: (emp: EmployeeRecord) => SessionLiveHealth,
): FoldedFrontlinePoolSummary {
  let idle = 0;
  let running = 0;
  const byRuntimeModel: Record<string, number> = {};
  for (const emp of executors) {
    const state = inspectHealth(emp);
    if (state === 'running' || state === 'waiting_user_action') running += 1;
    else idle += 1;
    const rt = emp.defaultTarget?.runtime ?? 'unknown';
    const model = emp.defaultTarget?.model ?? emp.defaultTarget?.modelId ?? 'default';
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
