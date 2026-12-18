import { useSyncExternalStore } from 'react';

import {
  applyOptimisticEmployeeNameForSession,
  getDeletedSessionsSnapshot,
  subscribeDeletedSessions,
  getEmployeesSnapshot,
  refreshEmployees,
  subscribeEmployees,
  type EmployeeRecord,
} from '@/config/services/employeeService';

const EMPTY_EMPLOYEES: readonly EmployeeRecord[] = [];
const getServerSnapshot = () => EMPTY_EMPLOYEES;

/**
 * Subscribe to the single app-level employee list store in `employeeService`.
 * Any create / update / delete / resetEmployeeTurn mutation propagates
 * synchronously to all subscribers (GlobalSidebar, TeamOffice, Chat,
 * SessionHistoryDropdown).
 */
export function useEmployees(): readonly EmployeeRecord[] {
  return useSyncExternalStore(
    subscribeEmployees,
    getEmployeesSnapshot,
    getServerSnapshot,
  );
}

export function useDeletedEmployeeSessions(): ReadonlySet<string> {
  return useSyncExternalStore(subscribeDeletedSessions, getDeletedSessionsSnapshot, getDeletedSessionsSnapshot);
}

export { applyOptimisticEmployeeNameForSession, refreshEmployees };
