import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { workspacePathsEqual } from '../../shared/workspacePath';
import {
  getActiveSessionTranscript,
  getPersistedSessionMetadata,
  publishSessionForHandoff,
  saveSessionMetadata,
} from '../SessionStore';
import type { SessionMetadata } from '../types/session';
import {
  readEmployeesStoreStrict, resolveAgenTeamHomeDir, resolveEmployeesFilePath, writeEmployeesStore,
  type EmployeeRecord, type EmployeeStoreOptions, type EmployeesStoreState,
} from './employee-store';
import { resolveResetTarget } from './reset-target';

export interface ResetEvent {
  teamAgentId: string;
  employeeId: string;
  previousSessionId: string;
  activeSessionId: string;
  eventId: string;
  occurredAt: string;
}

export interface ResetDependencies extends EmployeeStoreOptions {
  acquireResetLease?: (employeeId: string, options: EmployeeStoreOptions) => Promise<
    | { ok: false; code: string; error: string }
    | { ok: true; previousSessionId: string; activeSessionId: string;
        lease: { employeeId: string; previousSessionId: string; release(): Promise<void> } }
  >;
  emitReset?: (event: ResetEvent) => void | Promise<void>;
  saveMetadata?: typeof saveSessionMetadata;
}

// The general reader tolerates malformed legacy entries. Reset must not
// silently discard one or treat a malformed defaultTarget as absent.
export function readResetRoster(options: EmployeeStoreOptions) {
  const store = readEmployeesStoreStrict(options);
  if (!store.employees.length) return store;
  const raw = JSON.parse(readFileSync(resolveEmployeesFilePath(options), 'utf8').replace(/^\uFEFF/, ''));
  const rows: unknown = Array.isArray(raw) ? raw : raw?.employees;
  if (!Array.isArray(rows) || rows.length !== store.employees.length || rows.some((row, i) => {
    const parsed = store.employees[i];
    return row?.id !== parsed.id || row.activeSessionId !== parsed.activeSessionId
      || !isDeepStrictEqual(row.defaultTarget, parsed.defaultTarget)
      || row.permissionMode !== parsed.permissionMode;
  })) throw new Error('Invalid or changing employee roster.');
  return store;
}

export function currentEmployee(store: EmployeesStoreState, id: string) {
  const matches = store.employees.filter(row => row.id === id);
  const employee = matches[0];
  if (matches.length !== 1 || !employee.teamAgentId || store.deletedEmployeeIds.includes(id)
    || store.deletedSessionIds.includes(employee.activeSessionId)
    || store.employees.some(row => (row.id !== id && row.activeSessionId === employee.activeSessionId)
      || row.archivedSessionIds.includes(employee.activeSessionId))) {
    throw new Error('Missing, deleted or ambiguous active employee.');
  }
  return employee;
}

// Read the index without recovery, deduplication or a live transcript overlay.
export function readResetSession(
  employee: EmployeeRecord, workspace: string, options: EmployeeStoreOptions, mustBeAbsent?: string,
) {
  const path = join(resolveAgenTeamHomeDir(options.homeDir), 'sessions.json');
  if (!lstatSync(path).isFile()) throw new Error('Invalid sessions index.');
  const rows: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string')) throw new Error('Invalid sessions index.');
  if (mustBeAbsent && rows.some(row => row.id === mustBeAbsent)) {
    throw new Error('Reset target already present in the session index.');
  }
  const matches = rows.filter(row => row.id === employee.activeSessionId);
  const session = matches[0] as SessionMetadata & { agentId?: string };
  if (matches.length !== 1 || !workspace || !workspacePathsEqual(session.agentDir, workspace)
    || (session.employeeId !== undefined && session.employeeId !== employee.id)
    || (session.agentId !== undefined && session.agentId !== employee.teamAgentId)) {
    throw new Error('Cannot verify session ownership.');
  }
  return session;
}

function checkedRoster(expected: EmployeeRecord, options: EmployeeStoreOptions) {
  const store = readResetRoster(options);
  if (!isDeepStrictEqual(currentEmployee(store, expected.id), expected)) {
    throw new Error('Employee changed during reset.');
  }
  return store;
}

function replace(store: EmployeesStoreState, employee: EmployeeRecord, options: EmployeeStoreOptions) {
  store.employees = store.employees.map(row => row.id === employee.id ? employee : row);
  writeEmployeesStore(store, options);
}

// Called under the rotation lease. Reserve the new ID before publishing so
// concurrent Rust migration cannot promote the session as a second employee.
export async function persistReset(
  employee: EmployeeRecord, metadata: SessionMetadata, deps: ResetDependencies,
) {
  const previousSessionId = employee.activeSessionId;
  const expected = resolveResetTarget({}, metadata);
  // Match the employee store's canonical aliases when the input came from
  // Rust with only executor/modelId. The writer adds runtime/model on save.
  const next = {
    ...employee,
    ...(employee.defaultTarget ? { defaultTarget: {
      ...employee.defaultTarget, runtime: expected.runtime, model: expected.model,
    } } : {}),
    activeSessionId: metadata.id, updatedAt: new Date().toISOString(),
    archivedSessionIds: [...employee.archivedSessionIds, previousSessionId],
  };
  const store = checkedRoster(employee, deps);
  if (store.deletedSessionIds.includes(next.activeSessionId) || store.employees.some(row =>
    row.activeSessionId === next.activeSessionId || row.archivedSessionIds.includes(next.activeSessionId))) {
    throw new Error('New session ID already in use.');
  }
  replace(store, next, deps);
  let publicationStarted = false;
  let keepReservation = false;
  try {
    await (deps.saveMetadata ?? saveSessionMetadata)(metadata);
    publicationStarted = !deps.saveMetadata && metadata.transcriptFormat === 2;
    if (publicationStarted && !(await publishSessionForHandoff(metadata.id))) {
      throw new Error('Session publication failed.');
    }
    const active = getActiveSessionTranscript(metadata.id);
    if (active) {
      // Admission is irreversible while the writer remains open (a false flush
      // leaves the same batch queued for retry). Only if the writer is already
      // permanently closed with nothing persisted on disk can we roll back.
      const confirmed = await active.writer.flushForMutation() || await active.writer.flushForMutation();
      if (!confirmed || getPersistedSessionMetadata(metadata.id)?.employeeId !== employee.id) {
        if (!active.writer.isClosed || getPersistedSessionMetadata(metadata.id)?.employeeId === employee.id) {
          keepReservation = true;
        }
        throw new Error('Employee turn publication unconfirmed');
      }
    }
    const published = readResetSession(next, metadata.agentDir, deps);
    const actual = resolveResetTarget({}, published);
    if (published.employeeId !== employee.id || !isDeepStrictEqual(expected, actual)
      || !isDeepStrictEqual(published.activeTarget, expected.activeTarget)
      || published.runtime !== expected.runtime || published.runtimeSource !== expected.runtimeSource
      || published.permissionMode !== expected.permissionMode || published.providerId !== expected.providerId
      || published.model !== expected.model || published.reasoningEffort !== expected.reasoningEffort) {
      throw new Error('Published session does not match the reset target.');
    }
    readResetSession(employee, metadata.agentDir, deps);
    const verifiedStore = checkedRoster(next, deps);
    // ISS-045 Wave 1: after session publication and roster verification succeed,
    // self-heal legacy employees lacking defaultTarget by persisting canonical
    // ExecutionTarget & permissionMode (without touching pre-publication rollback).
    if (!employee.defaultTarget) {
      const healed: EmployeeRecord = {
        ...next,
        defaultTarget: {
          executor: expected.activeTarget.executor,
          providerId: expected.activeTarget.providerId,
          modelId: expected.activeTarget.modelId,
          reasoningEffort: expected.activeTarget.reasoningEffort,
          ...(expected.activeTarget.runtimeSource !== undefined
            ? { runtimeSource: expected.activeTarget.runtimeSource }
            : {}),
        },
        permissionMode: employee.permissionMode ?? expected.permissionMode,
      };
      replace(verifiedStore, healed, deps);
      return currentEmployee(readResetRoster(deps), employee.id);
    }
    return next;
  } catch (error) {
    const activeOnError = getActiveSessionTranscript(next.activeSessionId);
    if (!keepReservation && activeOnError) {
      // If V2 admission already occurred before a publisher threw, either
      // complete disk publication now or close the writer so rollback can
      // never race with a late flush.
      if (!activeOnError.writer.isClosed) {
        const flushed = await activeOnError.writer.flushForMutation();
        if (flushed && getPersistedSessionMetadata(next.activeSessionId)?.employeeId === employee.id) {
          keepReservation = true;
        } else {
          await activeOnError.writer.close();
        }
      }
      if (getPersistedSessionMetadata(next.activeSessionId)?.employeeId === employee.id) {
        keepReservation = true;
      }
    }
    // Never overwrite a winning reset, recreate a deleted employee or revert
    // an unrelated concurrent edit. Restore only our own pointer and archive.
    // A timed-out V2 flush can still publish. Only compensate a reservation
    // while the old session is verifiable and the new ID is absent on disk.
    if (keepReservation || (publicationStarted && !activeOnError?.writer.isClosed)) throw error;
    readResetSession(employee, metadata.agentDir, deps, next.activeSessionId);
    const latest = readResetRoster(deps);
    const owner = currentEmployee(latest, employee.id);
    // The reservation appended exactly one ID. Later appends belong to other
    // writers; never restore the entire pre-reset array over them.
    const archives = owner.archivedSessionIds;
    const appendedAt = employee.archivedSessionIds.length;
    if (owner.activeSessionId === next.activeSessionId && owner.teamAgentId === employee.teamAgentId
      && isDeepStrictEqual(archives.slice(0, appendedAt + 1), next.archivedSessionIds)
      && archives.lastIndexOf(previousSessionId) === appendedAt
      && !latest.deletedSessionIds.includes(previousSessionId)
      && !latest.employees.some(row => row.id !== owner.id && (row.activeSessionId === previousSessionId
        || row.archivedSessionIds.includes(previousSessionId)))) {
      replace(latest, {
        ...owner, activeSessionId: previousSessionId,
        archivedSessionIds: [...archives.slice(0, appendedAt), ...archives.slice(appendedAt + 1)],
        updatedAt: owner.updatedAt === next.updatedAt ? employee.updatedAt : owner.updatedAt,
      }, deps);
    }
    throw error;
  }
}
