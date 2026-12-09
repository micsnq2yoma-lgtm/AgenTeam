import { managementApi } from './management-api-client';

export interface SessionMetadataChangedNotification {
  agentDir?: string;
  sessionId?: string;
  title?: string;
}

/**
 * Invalidate the desktop renderer's Session projection after a persisted
 * metadata write. The Rust management API fans this out as
 * `session:metadata-changed`, which refreshes the sidebar, open tab titles,
 * and Employee nameplates even when the target Session has no live Sidecar.
 *
 * The write already succeeded, so delivery is best-effort: callers must not
 * roll back the persisted metadata when the notification cannot be sent.
 */
export async function notifySessionMetadataChanged(
  payload: SessionMetadataChangedNotification,
): Promise<void> {
  const body: Record<string, unknown> = {};
  if (payload.agentDir?.trim()) body.agentDir = payload.agentDir.trim();
  if (payload.sessionId?.trim()) body.sessionId = payload.sessionId.trim();
  if (payload.title?.trim()) body.title = payload.title.trim();

  const result = await managementApi(
    '/api/app/session-metadata-changed',
    'POST',
    body,
    { timeoutMs: 2_000 },
  );
  if (result.ok !== true) {
    console.warn(
      '[session-metadata-events] invalidation not delivered code=%s',
      String(result.code ?? 'notification_failed'),
    );
  }
}
