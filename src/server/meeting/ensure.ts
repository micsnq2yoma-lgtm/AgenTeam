import { randomUUID } from 'node:crypto';

import type { MeetingEnsureResponse } from '../../shared/types/meeting';
import {
  getAllSessionMetadata,
  publishSessionForHandoff,
  saveSessionMetadata,
} from '../SessionStore';
import type { SessionMetadata } from '../types/session';
import { loadConfig, resolveSessionBirthPermissionPolicy } from '../utils/admin-config';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { createMaterializedSessionMetadata } from '../utils/session-materialization';
import { DEFAULT_MEETING_TITLE, ensureMeetingWorkspace } from './workspace';

export interface EnsureMeetingSessionDeps {
  homeDir?: string;
  getAllSessions?: typeof getAllSessionMetadata;
  saveMetadata?: typeof saveSessionMetadata;
  publishForHandoff?: typeof publishSessionForHandoff;
  loadAppConfig?: typeof loadConfig;
  createId?: () => string;
}

let inFlightEnsure: Promise<MeetingEnsureResponse> | null = null;

/**
 * Find the existing resident Agent Meeting session (`sessionKind === 'meeting'`)
 * or idempotently create one using the hidden meeting workspace and current
 * global default runtime/model/permission settings.
 */
export async function ensureMeetingSession(
  deps: EnsureMeetingSessionDeps = {},
): Promise<MeetingEnsureResponse> {
  const isDefaultRuntime =
    !deps.homeDir
    && !deps.getAllSessions
    && !deps.saveMetadata
    && !deps.publishForHandoff
    && !deps.loadAppConfig
    && !deps.createId;

  if (isDefaultRuntime && inFlightEnsure) {
    return inFlightEnsure;
  }

  const run = async (): Promise<MeetingEnsureResponse> => {
    const workspacePath = ensureMeetingWorkspace(deps.homeDir);
    const allSessions = (deps.getAllSessions ?? getAllSessionMetadata)();
    const existing = allSessions
      .filter((item): item is SessionMetadata => item.sessionKind === 'meeting' && item.materializationState !== 'prepared')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];

    if (existing) {
      return {
        sessionId: existing.id,
        workspacePath: existing.agentDir || workspacePath,
        title: existing.title || DEFAULT_MEETING_TITLE,
        created: false,
      };
    }

    const config = (deps.loadAppConfig ?? loadConfig)();
    const sessionId = (deps.createId ?? randomUUID)();
    const metadata = createMaterializedSessionMetadata({
      agentDir: workspacePath,
      sessionId,
      scenario: 'desktop',
      managedCodexProviderReady: isManagedCodexProviderReady(config),
      permissionPolicy: resolveSessionBirthPermissionPolicy(workspacePath, config),
      title: DEFAULT_MEETING_TITLE,
      titleSource: 'user',
    });
    metadata.sessionKind = 'meeting';

    await (deps.saveMetadata ?? saveSessionMetadata)(metadata);
    await (deps.publishForHandoff ?? publishSessionForHandoff)(sessionId);

    return {
      sessionId: metadata.id,
      workspacePath: metadata.agentDir,
      title: metadata.title,
      created: true,
    };
  };

  if (!isDefaultRuntime) {
    return run();
  }

  inFlightEnsure = run().finally(() => {
    inFlightEnsure = null;
  });
  return inFlightEnsure;
}
