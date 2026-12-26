// Session Inbox admin API handler — POST /api/session/inbox (PRD 0.2.18 §5.2).
//
// 由 CLI `agenteam session send` 通过 sidecar admin API 调用。流程:
//   1. 解析 body: { toSessionId, prompt, replyBack }
//   2. 推导 caller label(从本 sidecar 的 session metadata)
//   3. 构造 PendingInboxMessage(kind=Request)
//   4. 查 target session 的 workspace path(从 SessionStore;同 agent 同盘)
//   5. POST 到 Rust /api/inbox/deliver
//   6. Rust 内部:查 target sidecar → push + HTTP /api/inbox/drain
//   7. 把 DeliverOutcome 转换为 admin API 响应

import { randomUUID } from 'crypto';
import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';
import { flushPendingSessionActivityReports } from '../session-engine/activity-reporter';
import { sanitizeInboxLabel } from './sanitize-label';
import { deriveSessionLabel } from './derive-label';
import { isSessionDeleted } from '../employees/employee-store';
import {
  evaluateHierarchyDispatchAdmission,
  type HierarchyDispatchOptions,
  type SessionLiveHealth,
} from '../employees/hierarchy-policy';
import {
  markInboxRequestDispatched,
  markInboxRequestSettled,
  registerInboxRequest,
  resolveSessionOwnership,
} from './delivery-guard';
import { getSessionEngine } from '../session-engine';
import type { InboxRequestRecord } from './delivery-guard';
import { getSessionMetadata, getSessionData } from '../SessionStore';
import type {
  PendingInboxMessage,
  DeliverOutcome,
  InboxSourceKind,
} from './types';
import type { SessionMetadata } from '../types/session';

/// Request body shape — matches CLI surface (`-p` / `--no-reply`)
export interface AdminInboxRequest {
  resultMode?: import('../../shared/inboxResultMode').InboxResultMode;
  /** Target session id (must exist) */
  toSessionId: string;
  /** Prompt text (CLI -p / --prompt or --prompt-file content) */
  prompt: string;
  /** Whether to push target's turn output back to caller (default true) */
  replyBack: boolean;
  /** Optional caller-allocated message/event ID for correlation (e.g. Agent Meeting). */
  messageId?: string;
  /** Explicit target employee for `employee send`; verified against the active owner. */
  expectedOwnerEmployeeId?: string;
  /** Optional ISS-045 Wave 2 hierarchy dispatch options (matter/owner/reassign/direct/exempt). */
  hierarchy?: HierarchyDispatchOptions;
}

/// Response shape — used by CLI for success/error display + exit code
export interface AdminInboxResponse {
  delivered: boolean;
  unconfirmed?: boolean;
  /** Echoed back label so CLI can show e.g. "Sent as 'Cron: ...' " */
  fromLabel?: string;
  /** UUID of the dispatched message — used by debug logs / reply correlation */
  messageId?: string;
  /** Whether AgenTeam will push the target turn result back to the caller. */
  replyBack?: boolean;
  /** Error code when delivered=false:
   *  'session_not_found' | 'delivery_failed' | 'admission_unconfirmed' |
   *  'invalid_args' | 'rejected' */
  error?: { code: string; message: string };
  /** Archive/ownership routing hint when target session is archived. */
  suggestedCommand?: string;
  employeeId?: string;
  employeeName?: string;
  teamAgentId?: string;
  activeSessionId?: string;
  /** Candidate coordinators returned inline on OWNER_REQUIRED. */
  candidates?: Array<{ id: string; name: string; state: SessionLiveHealth }>;
}

/// First user message extractor for unnamed desktop sessions in derive-label.
/// Empty string when not derivable (will fall back to "桌面对话").
async function getFirstUserMessageText(sessionId: string): Promise<string> {
  try {
    const data = (await getSessionData(sessionId));
    if (!data) return '';
    for (const msg of data.messages) {
      if (msg.role === 'user') {
        const content = msg.content;
        if (typeof content === 'string') return content;
        return '';
      }
    }
  } catch {
    // Don't fail derive-label over storage hiccups
  }
  return '';
}

export async function deriveCallerInboxLabel(
  callerSessionId: string,
  callerMeta: SessionMetadata | null = getSessionMetadata(callerSessionId) ?? null,
): Promise<string> {
  const rawLabel = deriveSessionLabel(
    callerMeta,
    callerMeta ? await getFirstUserMessageText(callerSessionId) : undefined,
  );
  return sanitizeInboxLabel(rawLabel);
}

/// Build the PendingInboxMessage envelope (kind=Request) from admin API input.
async function buildRequestMessage(
  callerSessionId: string,
  callerMeta: SessionMetadata | null,
  toSessionId: string,
  prompt: string,
  replyBack: boolean,
  sourceKind: InboxSourceKind,
  preallocatedMessageId?: string,
  resultMode?: AdminInboxRequest['resultMode'],
): Promise<PendingInboxMessage> {
  // sanitize at construction; recipients will receive only sanitized form
  const fromLabel =
    sourceKind === 'external-cli'
      ? 'External CLI'
      : await deriveCallerInboxLabel(callerSessionId, callerMeta);

  const messageId = preallocatedMessageId?.trim() || randomUUID();
  const createdAt = new Date().toISOString();

  return {
    messageId,
    sourceKind,
    ...(sourceKind === 'internal-session'
      ? { fromSessionId: callerSessionId }
      : {}),
    fromLabel,
    toSessionId,
    text: prompt,
    replyBack,
    timestampMs: Date.now(),
    kind: 'request',
    inReplyTo: null,
    sessionEvent: {
      version: 1,
      type: 'send.request',
      ...(resultMode ? { resultMode } : {}),
      eventId: messageId,
      sourceKind,
      ...(sourceKind === 'internal-session'
        ? { sourceSessionId: callerSessionId }
        : {}),
      sourceLabel: fromLabel,
      targetSessionId: toSessionId,
      sourceNotification: replyBack ? 'auto' : 'none',
      createdAt,
      payload: prompt,
    },
  };
}

// Identical request replay must not build an envelope, wake the target, write
// the registry or record a duplicate settlement. Report the durable outcome of
// the original admission; an in-flight duplicate stays explicitly unconfirmed.
function replayInboxResponse(
  record: InboxRequestRecord,
  sourceKind: InboxSourceKind,
): { status: number; response: AdminInboxResponse } {
  const base = {
    messageId: record.messageId,
    ...(sourceKind === 'external-cli' ? { fromLabel: 'External CLI' } : {}),
  };
  switch (record.admission === 'admission_unconfirmed' && record.state === 'awaiting_reply'
    ? 'pending_dispatch' : record.state) {
    case 'awaiting_reply':
    case 'replied':
    case 'accepted_no_reply':
    case 'late_dropped':
      return {
        status: 200,
        response: { delivered: true, ...base, replyBack: record.replyBack },
      };
    case 'rejected':
      return {
        status: 409,
        response: {
          delivered: false,
          ...base,
          error: { code: 'rejected', message: record.reason ?? 'rejected' },
        },
      };
    case 'session_gone':
      return {
        status: 404,
        response: {
          delivered: false,
          ...base,
          error: {
            code: 'session_not_found',
            message: `target session ${record.toSessionId} not found or not deliverable`,
          },
        },
      };
    case 'failed':
      return {
        status: 502,
        response: {
          delivered: false,
          ...base,
          error: { code: 'delivery_failed', message: record.reason ?? 'delivery_failed' },
        },
      };
    case 'expired':
      return {
        status: 409,
        response: {
          delivered: false,
          ...base,
          error: { code: 'REQUEST_EXPIRED', message: record.reason ?? 'request expired' },
        },
      };
    case 'pending_dispatch':
    default:
      return {
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          ...base,
          error: {
            code: 'admission_unconfirmed',
            message: 'identical request is already in flight; delivery remains unconfirmed',
          },
        },
      };
  }
}

/// Resolve target session workspace path for dead-session resume.
/// Returns undefined if target session metadata not accessible (e.g. cross-agent),
/// in which case the Rust deliver path returns SessionNotFound for dead targets.
function resolveResumeWorkspacePath(toSessionId: string): string | undefined {
  const meta = getSessionMetadata(toSessionId);
  if (!meta) return undefined;
  return meta.agentDir;
}

/// Main entry: handle POST /api/session/inbox.
/// Source kind comes from Host admission, never from payload or an empty ID.
/// Only internal callers use the current sidecar's `callerSessionId`.
export async function handleAdminInbox(
  callerSessionId: string,
  body: AdminInboxRequest,
  sourceKind: InboxSourceKind,
): Promise<{ status: number; response: AdminInboxResponse }> {
  // Validation
  if (!body.toSessionId || typeof body.toSessionId !== 'string') {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'toSessionId is required' },
      },
    };
  }
  if (isSessionDeleted(body.toSessionId)) {
    return {
      status: 410,
      response: {
        delivered: false,
        error: {
          code: 'SESSION_DELETED',
          message: `Target session '${body.toSessionId}' has been deleted and cannot receive messages.`,
        },
      },
    };
  }
  if (typeof body.prompt !== 'string' || body.prompt.length === 0) {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'prompt is required and non-empty' },
      },
    };
  }
  // Require callerSessionId to be present — without it, "send to self" check
  // is meaningless (empty === empty would slip through). PRD 0.2.18 cross-
  // review CC: empty-empty match was a soft hole.
  if (sourceKind === 'internal-session' && !callerSessionId) {
    return {
      status: 500,
      response: {
        delivered: false,
        error: { code: 'delivery_failed', message: 'caller sidecar has no session id (not initialized)' },
      },
    };
  }
  if (
    sourceKind === 'internal-session' &&
    body.toSessionId === callerSessionId
  ) {
    return {
      status: 400,
      response: {
        delivered: false,
        error: { code: 'invalid_args', message: 'cannot send to self' },
      },
    };
  }

  // Derive caller label from this sidecar's metadata
  const callerMeta =
    sourceKind === 'internal-session'
      ? (getSessionMetadata(callerSessionId) ?? null)
      : null;
  const effectiveReplyBack =
    sourceKind === 'external-cli' ? false : body.replyBack !== false;
  const requestMessageId = body.messageId?.trim() || randomUUID();

  // P2-8: Run read-only ownership pre-check BEFORE hierarchy admission so
  // deleted/archived targets still get canonical 410 / 409 ARCHIVED routing
  // hints from `registerInboxRequest` instead of a misleading hierarchy error.
  let targetOwnershipOkForHierarchy = true;
  try {
    const preOwnership = resolveSessionOwnership(body.toSessionId);
    if (preOwnership.deleted || preOwnership.status === 'archived') {
      targetOwnershipOkForHierarchy = false;
    }
  } catch {
    // Fail-open to let registerInboxRequest handle authoritative checks.
  }

  let liveCallerTurnId: string | undefined = body.hierarchy?.callerTurnId;
  if (!liveCallerTurnId && sourceKind === 'internal-session') {
    try {
      const engine = getSessionEngine() as { getExecutionTurnId?: () => string | null };
      const tid = engine.getExecutionTurnId?.();
      if (typeof tid === 'string' && tid.trim()) liveCallerTurnId = tid.trim();
    } catch {
      // Session engine may not be initialized in unit tests.
    }
  }

  // ISS-045 Wave 2: Unified server-side hierarchy dispatch admission (shared by
  // `employee send` and `session send`). Runs after ownership pre-check and
  // before inbox registration so rejected dispatches never create pending requests.
  if (targetOwnershipOkForHierarchy) {
    const hierarchyDecision = await evaluateHierarchyDispatchAdmission(
      {
        callerSessionId,
        targetSessionId: body.toSessionId,
        sourceKind,
        prompt: body.prompt,
        expectedOwnerEmployeeId: body.expectedOwnerEmployeeId,
        hierarchy: {
          ...body.hierarchy,
          ...(liveCallerTurnId ? { callerTurnId: liveCallerTurnId } : {}),
          requestMessageId,
        },
      },
      {
        getCallerSessionKind: (sid) => getSessionMetadata(sid)?.sessionKind,
      },
    );
    if (!hierarchyDecision.allow) {
      return {
        status: hierarchyDecision.status,
        response: {
          delivered: false,
          messageId: requestMessageId,
          error: { code: hierarchyDecision.code, message: hierarchyDecision.message },
          ...(hierarchyDecision.ownerEmployeeId ? { employeeId: hierarchyDecision.ownerEmployeeId } : {}),
          ...(hierarchyDecision.candidates ? { candidates: hierarchyDecision.candidates } : {}),
        },
      };
    }
  }

  const callerIdentity = sourceKind === 'external-cli'
    ? {
        kind: 'external-cli' as const,
        ...(body.expectedOwnerEmployeeId
          ? { expectedOwnerEmployeeId: body.expectedOwnerEmployeeId }
          : {}),
      }
    : {
        kind: 'internal-session' as const,
        sessionId: callerSessionId,
        ...(body.expectedOwnerEmployeeId
          ? { expectedOwnerEmployeeId: body.expectedOwnerEmployeeId }
          : {}),
      };

  // Archive/deleted/ownership guard + durable request registration happens
  // before envelope construction, wake-up or any success write.
  let registered: ReturnType<typeof registerInboxRequest>;
  try {
    registered = registerInboxRequest({
      messageId: requestMessageId,
      fromSessionId: sourceKind === 'internal-session' ? callerSessionId : null,
      toSessionId: body.toSessionId,
      sourceKind,
      replyBack: effectiveReplyBack,
      prompt: body.prompt,
      resultMode: body.resultMode,
      caller: callerIdentity,
    });
  } catch {
    return {
      status: 500,
      response: {
        delivered: false,
        fromLabel: sourceKind === 'external-cli' ? 'External CLI' : undefined,
        messageId: requestMessageId,
        error: {
          code: 'delivery_failed',
          message: 'Failed to persist inbox request registration.',
        },
      },
    };
  }
  if (!registered.ok) {
    const status = registered.code === 'SESSION_DELETED' || registered.code === 'SOURCE_SESSION_DELETED'
      ? 410
      : registered.code === 'RESET_LOCK_TIMEOUT' ? 503 : 409;
    const archiveOwner = registered.ownership?.archivedOwners[0];
    return {
      status,
      response: {
        delivered: false,
        fromLabel: sourceKind === 'external-cli' ? 'External CLI' : undefined,
        messageId: requestMessageId,
        error: { code: registered.code, message: registered.error },
        ...(registered.suggestedCommand
          ? {
              suggestedCommand: registered.suggestedCommand,
              employeeId: archiveOwner?.employeeId,
              employeeName: archiveOwner?.employeeName,
              teamAgentId: archiveOwner?.teamAgentId,
              activeSessionId: archiveOwner?.activeSessionId,
            }
          : {}),
      },
    };
  }
  if (registered.duplicate) {
    return replayInboxResponse(registered.record, sourceKind);
  }

  // Build envelope
  const message = await buildRequestMessage(
    callerSessionId,
    callerMeta,
    body.toSessionId,
    body.prompt,
    effectiveReplyBack,
    sourceKind,
    requestMessageId,
    body.resultMode,
  );

  // Resolve target workspace_path for dead-session resume
  const resumeWorkspacePath = resolveResumeWorkspacePath(body.toSessionId);

  // POST to Rust management API
  const managementPort = process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!managementPort) {
    markInboxRequestSettled(requestMessageId, 'failed', { reason: 'management_port_missing' });
    return {
      status: 500,
      response: {
        delivered: false,
        error: { code: 'delivery_failed', message: 'AGENTEAM_MANAGEMENT_PORT not set' },
      },
    };
  }

  let activityConfirmed = false;
  try {
    await flushPendingSessionActivityReports();
    activityConfirmed = true;
  } catch (err) {
    // Activity confirmation is only required to mint optional mail delegation
    // provenance for callerSidecarId. Omit callerSidecarId (fail-closed for mail
    // delegation) instead of blocking session/send or employee/send delivery.
    console.warn(
      '[inbox/admin] Session activity unconfirmed before inbox dispatch; omitting callerSidecarId delegation provenance:',
      err instanceof Error ? err.message : String(err),
    );
  }
  const callerSidecarId = activityConfirmed
    ? (process.env.AGENTEAM_SIDECAR_ID?.trim() || undefined)
    : undefined;
  let resp: Response;
  try {
    resp = await cancellableFetch(
      `http://127.0.0.1:${managementPort}/api/inbox/deliver`,
      {
        method: 'POST',
        headers: managementRequestHeaders(),
        body: JSON.stringify({
          message,
          resumeWorkspacePath,
          ...(callerSidecarId ? { callerSidecarId } : {}),
        }),
      },
      // Stay above Rust's 30s target acknowledgement budget.
      { timeoutMs: 35_000 },
    );
  } catch (err) {
    console.error('[inbox/admin] HTTP to management API failed:', err);
    markInboxRequestDispatched(requestMessageId, 'unconfirmed', {
      reason: err instanceof Error ? err.message : String(err),
    });
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        unconfirmed: true,
        error: {
          code: 'admission_unconfirmed',
          message: `delivery acknowledgement was not confirmed: ${err instanceof Error ? err.message : String(err)}`,
        },
      },
    };
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    markInboxRequestDispatched(requestMessageId, 'unconfirmed', {
      reason: `management_api_${resp.status}`,
    });
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        error: {
          code: 'admission_unconfirmed',
          message: `delivery acknowledgement was not confirmed (management API ${resp.status}): ${text.slice(0, 200)}`,
        },
        unconfirmed: true,
      },
    };
  }

  const json = (await resp.json().catch(() => null)) as
    | { ok: boolean; outcome?: DeliverOutcome; error?: string }
    | null;
  if (!json || !json.ok) {
    markInboxRequestDispatched(requestMessageId, 'unconfirmed', {
      reason: json?.error ?? 'invalid_acknowledgement',
    });
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        error: {
          code: 'admission_unconfirmed',
          message: json?.error ?? 'management API acknowledgement was invalid',
        },
        unconfirmed: true,
      },
    };
  }

  const outcome = json.outcome;
  if (!outcome) {
    markInboxRequestDispatched(requestMessageId, 'unconfirmed', { reason: 'missing_outcome' });
    return {
      status: 502,
      response: {
        delivered: false,
        fromLabel: message.fromLabel,
        messageId: message.messageId,
        unconfirmed: true,
        error: { code: 'admission_unconfirmed', message: 'no outcome in management API response' },
      },
    };
  }

  switch (outcome.status) {
    case 'delivered':
      if (outcome.message_id !== requestMessageId) {
        markInboxRequestDispatched(requestMessageId, 'unconfirmed', {
          reason: 'missing_admitted_message_id',
        });
        return {
          status: 502,
          response: {
            delivered: false,
            unconfirmed: true,
            fromLabel: message.fromLabel,
            messageId: message.messageId,
            error: {
              code: 'admission_unconfirmed',
              message: 'delivery acknowledgement omitted or mismatched the admitted message id',
            },
          },
        };
      }
      markInboxRequestDispatched(requestMessageId, 'accepted', { reason: 'delivered' });
      return {
        status: 200,
        response: {
          delivered: true,
          fromLabel: message.fromLabel,
          messageId: outcome.message_id,
          replyBack: message.replyBack,
        },
      };
    case 'session_not_found':
      markInboxRequestDispatched(requestMessageId, 'session_not_found', {
        reason: 'session_not_found',
      });
      return {
        status: 404,
        response: {
          delivered: false,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: {
            code: 'session_not_found',
            message: `target session ${body.toSessionId} not found or not deliverable`,
          },
        },
      };
    case 'rejected':
      markInboxRequestDispatched(requestMessageId, 'rejected', { reason: outcome.reason });
      return {
        status: 409,
        response: {
          delivered: false,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: { code: 'rejected', message: outcome.reason },
        },
      };
    case 'delivery_failed':
      if (!outcome.ambiguous) {
        markInboxRequestDispatched(requestMessageId, 'failed', { reason: outcome.reason });
        return {
          status: 502,
          response: {
            delivered: false,
            fromLabel: message.fromLabel,
            messageId: message.messageId,
            error: { code: 'delivery_failed', message: outcome.reason },
          },
        };
      }
      // fall through
    case 'unconfirmed':
      markInboxRequestDispatched(requestMessageId, 'unconfirmed', { reason: outcome.reason });
      return {
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: { code: 'admission_unconfirmed', message: outcome.reason },
        },
      };
    default:
      markInboxRequestDispatched(requestMessageId, 'unconfirmed', {
        reason: 'unknown_delivery_outcome',
      });
      return {
        status: 502,
        response: {
          delivered: false,
          unconfirmed: true,
          fromLabel: message.fromLabel,
          messageId: message.messageId,
          error: {
            code: 'admission_unconfirmed',
            message: 'management API returned an unknown delivery outcome',
          },
        },
      };
  }
}

export async function routeSessionSend(
  payload: Record<string, unknown>,
  sourceKind: InboxSourceKind,
  callerSessionId: () => string,
): Promise<Record<string, unknown>> {
  const desktopDecision = process.env.AGENTEAM_SIDECAR_ROLE === 'global'
    && payload.replyBack === false && payload.matterDecision === true;
  const { readEmployees } = await import('../employees/employee-store');
  const toSessionId =
    typeof payload.toSessionId === 'string' ? payload.toSessionId : '';
  const trimmedTargetSessionId = toSessionId.trim();
  const activeOwners = trimmedTargetSessionId
    ? readEmployees({ readOnly: true }).filter(
        (employee) => employee.activeSessionId.trim() === trimmedTargetSessionId,
      )
    : [];
  const expectedOwnerEmployeeId =
    activeOwners.length === 1 ? activeOwners[0]!.id : undefined;
  const messageId =
    typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim()
      : undefined;
  const matterId = typeof payload.matter === 'string' && payload.matter.trim()
    ? payload.matter.trim()
    : typeof payload.matterId === 'string' && payload.matterId.trim()
      ? payload.matterId.trim()
      : undefined;
  const ownerEmployeeId = typeof payload.owner === 'string' && payload.owner.trim()
    ? payload.owner.trim()
    : typeof payload.ownerEmployeeId === 'string' && payload.ownerEmployeeId.trim()
      ? payload.ownerEmployeeId.trim()
      : undefined;
  const reassignOwnerEmployeeId = typeof payload.reassignOwner === 'string' && payload.reassignOwner.trim()
    ? payload.reassignOwner.trim()
    : typeof payload.reassignOwnerEmployeeId === 'string' && payload.reassignOwnerEmployeeId.trim()
      ? payload.reassignOwnerEmployeeId.trim()
      : undefined;
  const directReason = typeof payload.direct === 'string' && payload.direct.trim()
    ? payload.direct.trim()
    : typeof payload.directReason === 'string' && payload.directReason.trim()
      ? payload.directReason.trim()
      : undefined;
  const hierarchy =
    matterId || ownerEmployeeId || reassignOwnerEmployeeId || directReason
      ? {
          ...(matterId ? { matterId } : {}),
          ...(ownerEmployeeId ? { ownerEmployeeId } : {}),
          ...(reassignOwnerEmployeeId ? { reassignOwnerEmployeeId } : {}),
          ...(directReason ? { directReason } : {}),
        }
      : undefined;
  const sessionRequest = {
    resultMode: payload.resultMode as import('../../shared/inboxResultMode').InboxResultMode | undefined,
    toSessionId,
    prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
    replyBack:
      sourceKind === 'external-cli' ? false : payload.replyBack !== false,
    ...(expectedOwnerEmployeeId ? { expectedOwnerEmployeeId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(hierarchy ? { hierarchy } : {}),
  };
  const result = await handleAdminInbox(
    desktopDecision ? '' : callerSessionId(),
    sessionRequest,
    // The authenticated global desktop proxy has no sender Session. Use the
    // existing one-way inbox identity and its archive/deletion guards.
    desktopDecision ? 'external-cli' : sourceKind,
  );
  // PRD 0.2.18 cross-review CC HIGH #4 — the previous shape spread
  // `result.response` AFTER `error: string`, so the nested `error: { code,
  // message }` object overwrote the string. CLI printResult then rendered
  // `Error: [object Object]`. Put the spread first and let explicit fields
  // win; also surface `code` at top level so the granular exit-code branch
  // in cli/agenteam.ts:1627-1633 can read it without destructuring the
  // nested error object.
  return result.status >= 200 && result.status < 300
    ? {
        success: true,
        ...(result.response as unknown as Record<string, unknown>),
      }
    : {
        ...(result.response as unknown as Record<string, unknown>),
        success: false,
        error: result.response.error?.message ?? 'delivery failed',
        code: result.response.error?.code,
      };
}
