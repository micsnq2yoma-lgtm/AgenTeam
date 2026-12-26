import { useSyncExternalStore } from 'react';

import {
  ADVISORY_TEAM_TEMPLATE_ID,
  isModeratorSeat,
} from '../../../shared/advisoryTeamPolicy';
import {
  buildPeerReviewSeatSpecs,
  type PeerReviewSeatSnapshotResult,
  type SessionTargetSource,
} from '../../../shared/employeeEffectiveTarget';
import type {
  PeerReviewRoundMode,
  PeerReviewRun,
  PeerReviewSeatSpec,
} from '../../../shared/types/peer-review';
import type { RuntimeType } from '../../../shared/types/runtime';

import type { EmployeeRecord } from '@/config/services/employeeService';
import type { AgentConfig } from '../../../shared/types/agent';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import type { Project } from '@/config/types';
import type { Message } from '@/types/chat';

import { isPeerReviewExecuting } from './peerReviewRunStore';

export interface PeerReviewPreferences {
  linkedTeamId: string | null;
  roundMode: PeerReviewRoundMode;
  pinned: boolean;
  seatsByTeam?: Record<string, string[]>;
}

const STORAGE_KEY = 'agenteam.peerReview.preferences.v1';

const DEFAULT_PREFERENCES: PeerReviewPreferences = {
  linkedTeamId: null,
  roundMode: 'two_round',
  pinned: false,
};

const listeners = new Set<() => void>();
let cachedPrefs: PeerReviewPreferences = readStoredPreferences();

function readStoredPreferences(): PeerReviewPreferences {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_PREFERENCES };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<PeerReviewPreferences>;
    return {
      linkedTeamId:
        typeof parsed.linkedTeamId === 'string' && parsed.linkedTeamId.trim()
          ? parsed.linkedTeamId.trim()
          : null,
      roundMode: parsed.roundMode === 'one_round' ? 'one_round' : 'two_round',
      pinned: parsed.pinned === true,
      seatsByTeam: Object.fromEntries(Object.entries(parsed.seatsByTeam ?? {}).filter(([, ids]) =>
        Array.isArray(ids) && ids.every(id => typeof id === 'string'))),
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

function writeStoredPreferences(next: PeerReviewPreferences): void {
  cachedPrefs = next;
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota / private mode errors.
    }
  }
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getPeerReviewPreferences(): PeerReviewPreferences {
  return cachedPrefs;
}

export function updatePeerReviewPreferences(
  patch: Partial<PeerReviewPreferences>,
): PeerReviewPreferences {
  const next: PeerReviewPreferences = {
    linkedTeamId:
      patch.linkedTeamId !== undefined ? patch.linkedTeamId : cachedPrefs.linkedTeamId,
    roundMode: patch.roundMode ?? cachedPrefs.roundMode,
    seatsByTeam: patch.seatsByTeam ?? cachedPrefs.seatsByTeam,
    pinned: patch.pinned !== undefined ? patch.pinned : cachedPrefs.pinned,
  };
  writeStoredPreferences(next);
  return next;
}

/** Test helper: reset in-memory & storage preferences. */
export function resetPeerReviewPreferencesForTest(): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
  cachedPrefs = { ...DEFAULT_PREFERENCES };
  for (const listener of [...listeners]) {
    listener();
  }
}

function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePeerReviewPreferences(): PeerReviewPreferences {
  return useSyncExternalStore(subscribePreferences, getPeerReviewPreferences);
}

/** Total model calls for a peer review run: seats * rounds + 1 synthesis call. */
export function estimatePeerReviewCalls(
  seatCount: number,
  roundMode: PeerReviewRoundMode,
): number {
  const rounds = roundMode === 'two_round' ? 2 : 1;
  return Math.max(0, seatCount) * rounds + 1;
}

export interface AdvisoryTeamCandidate {
  teamId: string;
  projectId: string;
  name: string;
  workspacePath: string;
  isAdvisoryTemplate: boolean;
  employees: EmployeeRecord[];
  moderatorEmployee: EmployeeRecord | null;
  snapshot: PeerReviewSeatSnapshotResult;
  missingGuardrailEmployees: EmployeeRecord[];
}

function matchesTeamIdentity(
  employee: EmployeeRecord,
  teamIds: ReadonlySet<string>,
): boolean {
  return teamIds.has(employee.teamAgentId);
}

/**
 * Resolves existing teams that can be explicitly linked as an advisory panel
 * without touching any soul or rule files on disk. Moderator seats are excluded
 * from voting seats by default via `buildPeerReviewSeatSpecs`.
 */
export function resolveAdvisoryTeamCandidates(params: {
  projects: readonly Project[];
  agents: readonly AgentConfig[];
  employees: readonly EmployeeRecord[];
  activeSessionsById?: ReadonlyMap<string, SessionTargetSource> | Record<string, SessionTargetSource>;
}): AdvisoryTeamCandidate[] {
  const projects: readonly Project[] = Array.isArray(params.projects) ? params.projects : [];
  const agents: readonly AgentConfig[] = Array.isArray(params.agents) ? params.agents : [];
  const employees: readonly EmployeeRecord[] = Array.isArray(params.employees) ? params.employees : [];
  const sessions = params.activeSessionsById;
  const activeSessionsById = sessions && typeof sessions === 'object' && !Array.isArray(sessions)
    ? sessions : undefined;
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const candidates: AdvisoryTeamCandidate[] = [];

  for (const project of projects) {
    const agent =
      (project.agentId ? agentsById.get(project.agentId) : undefined) ??
      agentsById.get(project.id);
    const teamId = agent?.id ?? project.agentId ?? project.id;
    const identitySet = new Set<string>([project.id, teamId]);
    if (project.agentId) identitySet.add(project.agentId);

    const teamEmployees = employees.filter((emp) => matchesTeamIdentity(emp, identitySet));
    if (teamEmployees.length === 0) continue;

    const snapshot = buildPeerReviewSeatSpecs({
      employees: teamEmployees.map(e => ({ ...e, isCoordinator: isLeaderEmployee(e) })),
      activeSessionsById,
      teamDefaultRuntime: (agent?.runtime ?? 'builtin') as RuntimeType,
      teamDefaultProviderId: agent?.providerId ?? project.providerId ?? null,
      teamDefaultModel: agent?.model ?? project.model ?? null,
    });
    if (snapshot.seats.length === 0) continue;


    const missingGuardrailEmployees = teamEmployees.filter(
      (emp) =>

        emp.coordinatorGuardrails?.forbidDirectCodeWrites !== true,
    );
    const moderatorEmployee = teamEmployees.find(isLeaderEmployee) ?? teamEmployees.find(isModeratorSeat) ?? null;
    const templateId = (agent as { templateId?: string } | undefined)?.templateId;
    const isAdvisoryTemplate =
      templateId === ADVISORY_TEAM_TEMPLATE_ID ||
      /顾问|智囊|advisory/i.test(project.displayName || project.name || '');

    candidates.push({
      teamId,
      projectId: project.id,
      name: project.displayName || project.name,
      workspacePath: project.path,
      isAdvisoryTemplate,
      employees: teamEmployees,
      moderatorEmployee,
      snapshot,
      missingGuardrailEmployees,
    });
  }

  return candidates.sort((a, b) => {
    if (a.isAdvisoryTemplate !== b.isAdvisoryTemplate) {
      return a.isAdvisoryTemplate ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });
}

export function buildSynthesizerSeat(params: {
  candidate: AdvisoryTeamCandidate;
  fallbackRuntime?: string;
  fallbackProviderId?: string | null;
  fallbackModelId?: string | null;
  fallbackName: string;
}): PeerReviewSeatSpec {
  const { candidate, fallbackRuntime, fallbackProviderId, fallbackModelId, fallbackName } = params;
  const mod = candidate.moderatorEmployee;
  if (mod) {
    return {
      seatId: mod.id,
      employeeId: mod.id,
      displayName: mod.name,
      runtime: mod.defaultTarget?.runtime ?? fallbackRuntime ?? 'builtin',
      providerId: mod.defaultTarget?.providerId ?? fallbackProviderId ?? null,
      modelId: mod.defaultTarget?.model ?? fallbackModelId ?? null,
      votingEnabled: false,
      roleLabel: mod.roleTitle ?? null,
    };
  }
  return {
    seatId: `synthesizer-${candidate.teamId}`,
    employeeId: candidate.snapshot.seats[0]?.employeeId ?? candidate.teamId,
    displayName: fallbackName,
    runtime: fallbackRuntime ?? 'builtin',
    providerId: fallbackProviderId ?? null,
    modelId: fallbackModelId ?? null,
    votingEnabled: false,
    roleLabel: null,
  };
}

/**
 * Builds a bounded context packet for peer-review seats from recent transcript
 * messages plus the new user question. Paths are normalized to forward slashes
 * per ISS-041 D4-A.
 */
export function buildPeerReviewContextPacket(
  userPrompt: string,
  messages: readonly Pick<Message, 'role' | 'content'>[],
  maxHistoryChars = 6000,
): string {
  const recentLines: string[] = [];
  let usedChars = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const raw =
      typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? msg.content
              .filter((block) => block.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text?.trim() ?? '')
              .filter(Boolean)
              .join('\n')
          : '';
    if (!raw || /<(?:system-reminder|agenteam-session-event)\b/i.test(raw)) continue;
    const prefix = msg.role === 'user' ? 'User' : 'Assistant';
    const entry = `${prefix}: ${raw}`;
    if (usedChars + entry.length > maxHistoryChars) {
      if (recentLines.length === 0) {
        recentLines.unshift(entry.slice(0, maxHistoryChars));
      }
      break;
    }
    recentLines.unshift(entry);
    usedChars += entry.length;
  }

  const sections: string[] = [];
  if (recentLines.length > 0) {
    sections.push(`## Recent Conversation Context\n${recentLines.join('\n\n')}`);
  }
  sections.push(`## Current Question for Peer Review\n${userPrompt.trim()}`);
  return sections.join('\n\n');
}

export type PeerReviewStopAction = 'stop_main_turn' | 'cancel_peer_review' | 'none';

/**
 * ISS-041 D2-A:
 * - When the main model is actively running a concurrent turn, Stop ONLY stops
 *   the main model turn and never kills a background peer review.
 * - When the main model is idle while waiting for an executing peer review,
 *   Stop cascades to cancel the executing peer review.
 */
export function resolvePeerReviewStopAction(params: {
  isMainTurnBusy: boolean;
  activeExecutingRun: PeerReviewRun | null | undefined;
}): PeerReviewStopAction {
  if (params.isMainTurnBusy) {
    return 'stop_main_turn';
  }
  if (params.activeExecutingRun && isPeerReviewExecuting(params.activeExecutingRun)) {
    return 'cancel_peer_review';
  }
  return 'none';
}

export type PeerReviewSendCheck =
  | { kind: 'passthrough' }
  | { kind: 'reject'; reasonKey: 'peerReview.toggle.attachments' | 'peerReview.toggle.busy' }
  | { kind: 'start_review' };

/**
 * Determines whether sending a composer message should launch a peer review.
 * Decision turns (`isDecisionTurn: true`) NEVER re-trigger a new review.
 */
export function evaluatePeerReviewSend(params: {
  armed: boolean;
  isDecisionTurn?: boolean;
  hasAttachments: boolean;
  activeExecutingRun: PeerReviewRun | null | undefined;
}): PeerReviewSendCheck {
  if (!params.armed || params.isDecisionTurn) {
    return { kind: 'passthrough' };
  }
  if (params.activeExecutingRun && isPeerReviewExecuting(params.activeExecutingRun)) {
    return { kind: 'reject', reasonKey: 'peerReview.toggle.busy' };
  }
  if (params.hasAttachments) {
    return { kind: 'reject', reasonKey: 'peerReview.toggle.attachments' };
  }
  return { kind: 'start_review' };
}

export function selectedReviewIds(team: AdvisoryTeamCandidate) {
  const saved = cachedPrefs.seatsByTeam?.[team.teamId];
  if (!Array.isArray(saved)) return team.snapshot.seats.map(s => s.employeeId);
  return team.employees.filter(e => e.id !== team.moderatorEmployee?.id && saved.includes(e.id)).map(e => e.id);
}
