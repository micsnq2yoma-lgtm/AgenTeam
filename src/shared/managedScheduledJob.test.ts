import managedKinds from './fixtures/managed-task-kinds.json';
import { describe, expect, it } from 'vitest';

import {
  MANAGED_SCHEDULED_JOB_KINDS,
  isManagedScheduledJob,
  isSystemMaintenanceSession,
  normalizeManagedScheduledJobKind,
  normalizeSystemMaintenanceKind,
} from './managedScheduledJob';

describe('managedScheduledJob', () => {
  it('normalizes managed scheduled job kinds from strings and object shapes', () => {
    expect(normalizeManagedScheduledJobKind('memory_gardener')).toBe('memory_gardener');
    expect(normalizeManagedScheduledJobKind({ managedKind: 'memory_molt' })).toBe('memory_molt');
    expect(normalizeManagedScheduledJobKind({ managed_kind: 'memory_auto_update_batch' })).toBe('memory_auto_update_batch');
    expect(isManagedScheduledJob({ managedKind: ' memory_gardener ' })).toBe(true);
  });

  it('rejects unknown or empty managed job markers', () => {
    expect(isManagedScheduledJob({ managedKind: 'user_task' })).toBe(false);
    expect(isManagedScheduledJob({ managedKind: ' ' })).toBe(false);
    expect(isManagedScheduledJob({})).toBe(false);
  });

  it('recognizes system maintenance sessions including lightweight memory auto-update turns', () => {
    expect(normalizeSystemMaintenanceKind({ systemMaintenanceKind: 'memory_gardener' })).toBe('memory_gardener');
    expect(normalizeSystemMaintenanceKind({ system_maintenance_kind: 'memory_molt' })).toBe('memory_molt');
    expect(normalizeSystemMaintenanceKind({ systemMaintenanceKind: 'memory_auto_update' })).toBe('memory_auto_update');
    expect(isSystemMaintenanceSession({ systemMaintenanceKind: 'memory_auto_update' })).toBe(true);
    expect(isSystemMaintenanceSession({ systemMaintenanceKind: 'memory_auto_update_batch' })).toBe(false);
    expect(isSystemMaintenanceSession({ origin: { kind: 'automation', surface: 'cron' } })).toBe(false);
  });
});

it('matches the Rust managed task contract including knowledge_curator', () => {
  expect([...MANAGED_SCHEDULED_JOB_KINDS]).toEqual(managedKinds);
  for (const kind of managedKinds) expect(isManagedScheduledJob({ managedKind: kind })).toBe(true);
});
