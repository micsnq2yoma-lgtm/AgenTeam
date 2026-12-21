/**
 * App-level resident Project Management (MatterStore) state + desktop reminder scheduler.
 *
 * Strictly bound to Rust `MatterStore`:
 * - `alertCount` counts ONLY confirmed `needs_me` matters with unresolved
 *   (`pending` or `confirming`) decisions. Never counts `in_progress`,
 *   `candidate`, `delivered`, `archived`, or background automation tasks.
 * - OS notifications fire only for unresolved `needs_me` matters with cooldown dedup.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import {
  countPendingNeedsMeMatters,
  getActiveMatterDecision,
  matterList,
  matterStoreAvailable,
  subscribeMatterChanged,
} from '@/api/matterClient';
import { useConfig } from '@/hooks/useConfig';
import { i18n } from '@/i18n';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';
import type { MatterRecord } from '../../../shared/types/matter';

const REMINDER_POLL_INTERVAL_MS = 60_000;
const LOCAL_DEDUP_COOLDOWN_MS = 30 * 60 * 1000;

const t = i18n.getFixedT(null, 'task');

export interface DispatchMatterRemindersOptions {
  matters: readonly MatterRecord[];
  workspacePathById?: ReadonlyMap<string, string>;
  osNotificationsEnabled: boolean;
  activeProjectManagementTabId?: string | null;
  nowMs?: number;
  inMemoryLastFired?: Map<string, number>;
  isTauri?: boolean;
  invokeFn?: typeof invoke;
}

export async function dispatchMatterReminders({
  matters,
  workspacePathById,
  osNotificationsEnabled,
  activeProjectManagementTabId = null,
  nowMs = Date.now(),
  inMemoryLastFired,
  isTauri = isTauriEnvironment(),
  invokeFn = invoke,
}: DispatchMatterRemindersOptions): Promise<string[]> {
  if (!osNotificationsEnabled || !isTauri) {
    return [];
  }

  const firedIds: string[] = [];

  for (const matter of matters) {
    if (matter.confidenceTier !== 'confirmed' || matter.status !== 'needs_me') {
      continue;
    }
    const decision = getActiveMatterDecision(matter);
    if (!decision || decision.status !== 'pending') {
      continue;
    }
    const dedupKey = `${matter.id}:${decision.decisionId}`;
    const lastLocal = inMemoryLastFired?.get(dedupKey);
    if (lastLocal !== undefined && nowMs - lastLocal < LOCAL_DEDUP_COOLDOWN_MS) {
      continue;
    }

    const sessionId = decision.sourceSessionId?.trim() || matter.sourceAnchor.sessionId?.trim() || null;
    const workspacePath = workspacePathById?.get(matter.workspaceId)?.trim() || null;
    const hasPairedSession = Boolean(sessionId && workspacePath);

    inMemoryLastFired?.set(dedupKey, nowMs);

    try {
      await invokeFn('cmd_show_notification', {
        title: t('projectManagement.waitTitle', { title: matter.title }),
        body: decision.prompt,
        tabId: hasPairedSession ? null : (activeProjectManagementTabId ?? null),
        sessionId: hasPairedSession ? sessionId : null,
        workspacePath: hasPairedSession ? workspacePath : null,
      });
      firedIds.push(matter.id);
    } catch (error) {
      inMemoryLastFired?.delete(dedupKey);
      console.warn('[MatterReminders] cmd_show_notification failed:', error);
    }
  }

  return firedIds;
}

export interface UseProjectManagementRemindersOptions {
  osNotificationsEnabled: boolean;
  projectManagementTabId: string | null;
}

export function useProjectManagementReminders({
  osNotificationsEnabled,
  projectManagementTabId,
}: UseProjectManagementRemindersOptions): {
  matters: MatterRecord[];
  alertCount: number;
  refresh: () => Promise<void>;
} {
  const { projects } = useConfig();
  const [matters, setMatters] = useState<MatterRecord[]>([]);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const pendingRefreshRef = useRef(false);
  const lastFiredRef = useRef<Map<string, number>>(new Map());
  const osNotificationsRef = useRef(osNotificationsEnabled);
  const tabIdRef = useRef(projectManagementTabId);

  osNotificationsRef.current = osNotificationsEnabled;
  tabIdRef.current = projectManagementTabId;

  const workspacePathById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of projects) {
      if (project.id && project.path) {
        map.set(project.id, project.path);
      }
    }
    return map;
  }, [projects]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!matterStoreAvailable()) return;
    if (inFlightRef.current) {
      pendingRefreshRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      const list = await matterList(false);
      if (mountedRef.current) {
        setMatters(list);
      }
    } catch {
      // Ignore early boot transient errors; next tick or event will resync.
    } finally {
      inFlightRef.current = false;
      if (pendingRefreshRef.current && mountedRef.current) {
        pendingRefreshRef.current = false;
        void refresh();
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
    const unsubscribe = subscribeMatterChanged(() => {
      void refresh();
    });
    const handleFocus = () => {
      void refresh();
    };
    window.addEventListener('focus', handleFocus);
    const timer = window.setInterval(() => {
      void refresh();
    }, REMINDER_POLL_INTERVAL_MS);

    const listenerController = new AbortController();
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:changed', () => {
        void refresh();
      }, listenerController.signal);
    }

    return () => {
      listenerController.abort();
      unsubscribe();
      window.removeEventListener('focus', handleFocus);
      window.clearInterval(timer);
    };
  }, [refresh]);

  useEffect(() => {
    if (matters.length === 0) return;
    void dispatchMatterReminders({
      matters,
      workspacePathById,
      osNotificationsEnabled: osNotificationsRef.current,
      activeProjectManagementTabId: tabIdRef.current,
      inMemoryLastFired: lastFiredRef.current,
    });
  }, [matters, workspacePathById]);

  const alertCount = useMemo(() => countPendingNeedsMeMatters(matters), [matters]);

  return { matters, alertCount, refresh };
}
