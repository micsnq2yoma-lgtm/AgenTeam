import { timingSafeEqual } from 'node:crypto';
import {
  finalizeStaleStreamingTranscriptWithDisposition,
  finalizeStaleStreamingTranscriptsWithDispositions,
  MAX_RECONCILE_STALE_BATCH,
  type StaleReconcileDisposition,
} from '../SessionStore';

export interface ReconcileStaleHandlerDeps {
  expectedInternalToken?: string;
  expectedBootId?: string;
  expectedGeneration?: string;
  reconcileSingle?: (sessionId: string) => Promise<StaleReconcileDisposition>;
  reconcileScan?: (
    excludeSessionIds: Set<string>,
    maxBatch: number,
    cursor: number,
  ) => Promise<{
    reconciledSessionIds: string[];
    dispositions: Record<string, StaleReconcileDisposition>;
    truncated: boolean;
    nextCursor?: number | null;
  }>;
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function jsonReply(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStringArrayField(
  raw: unknown,
  fieldName: string,
): { ok: true; values: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${fieldName} must be an array of strings` };
  }
  const values: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `${fieldName} must contain only strings` };
    }
    const trimmed = item.trim();
    if (trimmed) values.push(trimmed);
  }
  return { ok: true, values };
}

/**
 * Authenticated, strictly validated handler for `POST /sessions/reconcile-stale`.
 *
 * Security & correctness guarantees (ISS-021 P0-5):
 * - Verifies internal host token (`401`), bootId (`409`), and sidecar generation (`409`).
 * - Rejects malformed JSON or invalid fields with `400` (never degrades to `{}` full scan).
 * - Enforces batch size <= 64 (`MAX_RECONCILE_STALE_BATCH`).
 * - Returns per-session `dispositions` without invoking `pruneExpiredPersistedInboxTurnMetas()`.
 */
export async function handleReconcileStaleSessionsRequest(
  request: Request,
  deps: ReconcileStaleHandlerDeps = {},
): Promise<Response> {
  const expectedToken =
    deps.expectedInternalToken ?? process.env.AGENTEAM_INTERNAL_CLI_TOKEN?.trim() ?? '';
  if (expectedToken) {
    const providedToken = request.headers.get('x-agenteam-internal-cli-token')?.trim() ?? '';
    if (!providedToken || !constantTimeStringEqual(providedToken, expectedToken)) {
      return jsonReply({ success: false, error: 'unauthorized internal request' }, 401);
    }
  }

  const expectedBootId =
    deps.expectedBootId ?? process.env.AGENTEAM_BOOT_ID?.trim() ?? '';
  if (expectedBootId) {
    const providedBootId = request.headers.get('x-agenteam-boot-id')?.trim() ?? '';
    if (!providedBootId || providedBootId !== expectedBootId) {
      return jsonReply({ success: false, error: 'stale host bootId' }, 409);
    }
  }

  const expectedGeneration =
    deps.expectedGeneration ?? process.env.AGENTEAM_SIDECAR_GENERATION?.trim() ?? '';
  if (expectedGeneration) {
    const providedGeneration =
      request.headers.get('x-agenteam-sidecar-generation')?.trim() ?? '';
    if (!providedGeneration || providedGeneration !== expectedGeneration) {
      return jsonReply({ success: false, error: 'stale sidecar generation' }, 409);
    }
  }

  let parsedBody: unknown;
  try {
    const rawText = await request.text();
    if (!rawText.trim()) {
      return jsonReply({ success: false, error: 'request body must be a JSON object' }, 400);
    }
    parsedBody = JSON.parse(rawText);
  } catch {
    return jsonReply({ success: false, error: 'invalid JSON body' }, 400);
  }

  if (!isPlainObject(parsedBody)) {
    return jsonReply({ success: false, error: 'request body must be a JSON object' }, 400);
  }

  let excludeSet = new Set<string>();
  if (parsedBody.excludeSessionIds !== undefined) {
    const parsedExclude = parseStringArrayField(
      parsedBody.excludeSessionIds,
      'excludeSessionIds',
    );
    if (!parsedExclude.ok) {
      return jsonReply({ success: false, error: parsedExclude.error }, 400);
    }
    excludeSet = new Set(parsedExclude.values);
  }

  let cursor = 0;
  if (parsedBody.cursor !== undefined) {
    if (
      typeof parsedBody.cursor !== 'number' ||
      !Number.isInteger(parsedBody.cursor) ||
      parsedBody.cursor < 0
    ) {
      return jsonReply(
        { success: false, error: 'cursor must be a non-negative integer' },
        400,
      );
    }
    cursor = parsedBody.cursor;
  }

  const reconcileSingle =
    deps.reconcileSingle ?? finalizeStaleStreamingTranscriptWithDisposition;
  const reconcileScan =
    deps.reconcileScan ?? finalizeStaleStreamingTranscriptsWithDispositions;

  try {
    if (parsedBody.sessionIds !== undefined) {
      const parsedIds = parseStringArrayField(parsedBody.sessionIds, 'sessionIds');
      if (!parsedIds.ok) {
        return jsonReply({ success: false, error: parsedIds.error }, 400);
      }
      if (parsedIds.values.length > MAX_RECONCILE_STALE_BATCH) {
        return jsonReply(
          {
            success: false,
            error: `sessionIds batch exceeds maximum of ${MAX_RECONCILE_STALE_BATCH}`,
          },
          400,
        );
      }
      const reconciledSessionIds: string[] = [];
      const dispositions: Record<string, StaleReconcileDisposition> = {};
      for (const sid of parsedIds.values) {
        if (excludeSet.has(sid)) {
          dispositions[sid] = 'skipped_excluded';
          continue;
        }
        const disposition = await reconcileSingle(sid);
        dispositions[sid] = disposition;
        if (disposition === 'reconciled') {
          reconciledSessionIds.push(sid);
        }
      }
      return jsonReply(
        {
          success: true,
          reconciledSessionIds,
          dispositions,
          truncated: false,
          nextCursor: null,
        },
        200,
      );
    }

    const result = await reconcileScan(excludeSet, MAX_RECONCILE_STALE_BATCH, cursor);
    return jsonReply(
      {
        success: true,
        reconciledSessionIds: result.reconciledSessionIds,
        dispositions: result.dispositions,
        truncated: result.truncated,
        nextCursor: result.truncated ? (result.nextCursor ?? null) : null,
      },
      200,
    );
  } catch (error) {
    console.error('[sessions] Error in POST /sessions/reconcile-stale:', error);
    return jsonReply(
      {
        success: false,
        error:
          error instanceof Error
            ? error.message
            : 'Failed to reconcile stale transcripts',
      },
      500,
    );
  }
}
