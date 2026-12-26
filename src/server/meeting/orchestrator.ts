import { randomUUID } from 'node:crypto';

import { isProjectArchived, isProjectVisibleToUser } from '../../shared/config-types';
import {
  expandMeetingMentions,
  extractTextShortcutMentions,
  MAX_MEETING_MENTIONS_PER_MESSAGE,
  type MeetingTeamDirectoryEntry,
} from '../../shared/meetingMentions';
import type { TranscriptMessage, TranscriptOperation } from '../../shared/sessionTranscript';
import {
  buildMeetingAssistantContextReminder,
  parseLeadingSystemReminder,
  type MeetingContextEntry,
} from '../../shared/systemReminder';
import type {
  MeetingDispatchRecord,
  MeetingSendRequest,
  MeetingSendResponse,
  MeetingUserMessageMeta,
} from '../../shared/types/meeting';
import {
  activateSessionTranscript,
  getActiveSessionTranscript,
  getSessionMetadata,
  updateSessionMetadataForBinding,
  getAttachmentPath,
} from '../SessionStore';
import { messageAttachmentsFromImagePayloads } from '../runtimes/image-payload';
import { detectImageMimeFromBase64 } from '../utils/image-mime';
import { isImageMimeType, USER_IMAGE_ATTACHMENT_MAX_BYTES, USER_IMAGE_ATTACHMENT_MAX_COUNT } from '../../shared/fileTypes';
import type { ActiveMeetingTranscript } from './inbox-receiver';
import { resolveEmployeeActiveTarget } from '../employees/admin-handlers';
import { listEmployees, type EmployeeStoreOptions } from '../employees/employee-store';
import { handleAdminInbox } from '../inbox/admin-handler';
import type { SessionEngine } from '../session-engine/types';
import type { SessionMetadata } from '../types/session';
import { resolvePersistedAgentWorkspaceRegistry } from '../utils/agent-workspace-identity';
import { toClientTranscriptOperation } from '../session-transcript/client';
import { broadcast } from '../sse';

export const MAX_CONCURRENT_MEETING_DISPATCHES = 4;
const ASSISTANT_CONTEXT_MAX_ENTRIES = 100;
const ASSISTANT_CONTEXT_MAX_BYTES = 64 * 1024;

export interface MeetingSendDeps extends EmployeeStoreOptions {
  getSessionMeta?: typeof getSessionMetadata;
  updateSessionMeta?: typeof updateSessionMetadataForBinding;
  getTranscript?: (sessionId: string) => Promise<ActiveMeetingTranscript | undefined>;
  listAllEmployees?: typeof listEmployees;
  resolveEmployeeTarget?: typeof resolveEmployeeActiveTarget;
  resolveWorkspaceRegistry?: typeof resolvePersistedAgentWorkspaceRegistry;
  sendInbox?: typeof handleAdminInbox;
  getEngine?: () => Pick<SessionEngine, 'sendDesktopMessage'>;
  broadcastOperation?: (
    transcript: ActiveMeetingTranscript,
    operation: TranscriptOperation,
  ) => void;
  createId?: () => string;
  nowIso?: () => string;
  maxConcurrency?: number;
}

const inFlightByClientRequestKey = new Map<string, Promise<MeetingSendResponse>>();

export function broadcastMeetingTranscriptOperation(
  transcript: ActiveMeetingTranscript,
  operation: TranscriptOperation,
): void {
  const projected = toClientTranscriptOperation(operation);
  if (!projected) return;
  broadcast('chat:transcript-operation', {
    sessionId: transcript.writer.status.sessionId,
    generation: transcript.writer.status.generation,
    instanceId: transcript.writer.status.instanceId,
    operation: projected,
  });
}

async function defaultGetTranscript(sessionId: string): Promise<ActiveMeetingTranscript | undefined> {
  return getActiveSessionTranscript(sessionId) ?? (await activateSessionTranscript(sessionId));
}

function buildMeetingForwardPrompt(originalText: string): string {
  return `[来自智能体会议，本条消息 @ 了你]\n\n${originalText}`;
}

function extractPlainMessageText(message: TranscriptMessage): string {
  if (typeof message.content === 'string') {
    const parsed = parseLeadingSystemReminder(message.content);
    return parsed.hasReminder ? parsed.visibleText : message.content;
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text);
    }
  }
  return parts.join('\n').trim();
}

function collectIncrementalAssistantContext(
  messages: readonly TranscriptMessage[],
  cursorMessageId: string | undefined,
  excludeMessageId: string,
): { entries: MeetingContextEntry[]; truncatedEarlierEntries: boolean; latestIncludedMessageId?: string } {
  let startIndex = 0;
  if (cursorMessageId) {
    const cursorIdx = messages.findIndex((item) => item.id === cursorMessageId);
    if (cursorIdx >= 0) {
      startIndex = cursorIdx + 1;
    }
  }

  const candidateEntries: Array<{ messageId: string; entry: MeetingContextEntry }> = [];
  for (let i = startIndex; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.id === excludeMessageId) continue;

    if (msg.role === 'user') {
      // Skip pure-hidden system reminders (such as previous assistant triggers).
      const visible = extractPlainMessageText(msg).trim();
      if (!visible) continue;
      candidateEntries.push({
        messageId: msg.id,
        entry: {
          speaker: '用户',
          role: 'user',
          timestamp: msg.timestamp,
          content: visible,
        },
      });
      continue;
    }

    const text = extractPlainMessageText(msg).trim();
    if (!text) continue;
    if (msg.meetingMeta?.kind === 'agent-reply') {
      candidateEntries.push({
        messageId: msg.id,
        entry: {
          speaker: msg.meetingMeta.speakerName,
          role: 'agent',
          teamName: msg.meetingMeta.teamName,
          status: msg.meetingMeta.status,
          timestamp: msg.timestamp,
          content: text,
        },
      });
    } else {
      candidateEntries.push({
        messageId: msg.id,
        entry: {
          speaker: '会议助理',
          role: 'assistant',
          timestamp: msg.timestamp,
          content: text,
        },
      });
    }
  }

  let truncatedEarlierEntries = false;
  let sliced = candidateEntries;
  if (sliced.length > ASSISTANT_CONTEXT_MAX_ENTRIES) {
    truncatedEarlierEntries = true;
    sliced = sliced.slice(sliced.length - ASSISTANT_CONTEXT_MAX_ENTRIES);
  }

  // Enforce byte budget from newest backwards so the assistant always sees the latest discussion.
  const kept: Array<{ messageId: string; entry: MeetingContextEntry }> = [];
  let usedBytes = 0;
  for (let i = sliced.length - 1; i >= 0; i -= 1) {
    const item = sliced[i]!;
    const itemBytes = Buffer.byteLength(item.entry.content, 'utf-8') + 128;
    if (kept.length > 0 && usedBytes + itemBytes > ASSISTANT_CONTEXT_MAX_BYTES) {
      truncatedEarlierEntries = true;
      break;
    }
    kept.push(item);
    usedBytes += itemBytes;
  }
  kept.reverse();

  return {
    entries: kept.map((item) => item.entry),
    truncatedEarlierEntries,
    latestIncludedMessageId: kept.at(-1)?.messageId ?? excludeMessageId,
  };
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const maxWorkers = Math.max(1, Math.min(limit, items.length));
  let cursor = 0;
  const workers = Array.from({ length: maxWorkers }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      await worker(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
}

function findExistingByClientRequestId(
  messages: Iterable<TranscriptMessage>,
  clientRequestId: string,
): { messageId: string; meta: MeetingUserMessageMeta } | null {
  for (const item of messages) {
    if (
      item.meetingMeta?.kind === 'user-message'
      && item.meetingMeta.clientRequestId === clientRequestId
    ) {
      return { messageId: item.id, meta: item.meetingMeta };
    }
  }
  return null;
}

/**
 * Orchestrate `POST /api/meeting/send` inside the meeting Session Sidecar.
 *
 * Guarantees:
 * - Single V2 writer ownership (A1).
 * - Reuses `resolveEmployeeActiveTarget` from `employees/admin-handlers.ts` (A3).
 * - Deduplicates by `clientRequestId` (in-flight + persisted) and by target session ID (A6).
 * - Bounded concurrency (default 4) across `@` dispatches (A6).
 * - Meeting Assistant enters via `SessionEngine.enqueueDesktopMessage` (no `replyBack`),
 *   and advances `meetingAssistantCursorMessageId` ONLY when `outcome.status === 'complete'` (A4).
 */
export async function handleMeetingSend(
  meetingSessionId: string,
  request: MeetingSendRequest,
  deps: MeetingSendDeps = {},
): Promise<{ status: number; response: MeetingSendResponse }> {
  const clientRequestId = typeof request.clientRequestId === 'string' ? request.clientRequestId.trim() : '';
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  if (!clientRequestId) {
    return {
      status: 400,
      response: {
        ok: false,
        dispatches: [],
        assistantTriggered: false,
        code: 'invalid_args',
        error: 'clientRequestId is required',
      },
    };
  }
  const images = request.images ?? [];
  if (!Array.isArray(images) || images.length > USER_IMAGE_ATTACHMENT_MAX_COUNT ||
      images.some(img => !img || typeof img.id !== 'string' || typeof img.name !== 'string'
        || !isImageMimeType(img.mimeType) || typeof img.data !== 'string'
        || 'kind' in img || img.data.length > Math.ceil(USER_IMAGE_ATTACHMENT_MAX_BYTES / 3) * 4
        || Buffer.byteLength(img.data, 'base64') > USER_IMAGE_ATTACHMENT_MAX_BYTES
        || detectImageMimeFromBase64(img.data) !== (img.mimeType === 'image/jpg' ? 'image/jpeg' : img.mimeType))) {
    return {
      status: 400,
      response: { ok: false, dispatches: [], assistantTriggered: false, code: 'invalid_args', error: '图片格式、大小或数量不符合要求' },
    };
  }
  if (!text && !images.length) {
    return {
      status: 400,
      response: {
        ok: false,
        dispatches: [],
        assistantTriggered: false,
        code: 'invalid_args',
        error: 'text or images required',
      },
    };
  }

  const getMeta = deps.getSessionMeta ?? getSessionMetadata;
  const meetingMeta: SessionMetadata | null = getMeta(meetingSessionId);
  if (!meetingMeta || meetingMeta.sessionKind !== 'meeting') {
    return {
      status: 409,
      response: {
        ok: false,
        dispatches: [],
        assistantTriggered: false,
        code: 'not_a_meeting_session',
        error: 'Current session is not an Agent Meeting session',
      },
    };
  }

  const dedupeKey = `${meetingSessionId}:${clientRequestId}`;
  const inFlight = inFlightByClientRequestKey.get(dedupeKey);
  if (inFlight) {
    const existing = await inFlight;
    return { status: 200, response: { ...existing, deduplicated: true } };
  }

  const execute = async (): Promise<MeetingSendResponse> => {
    const getTranscript = deps.getTranscript ?? defaultGetTranscript;
    const transcript = await getTranscript(meetingSessionId);
    if (!transcript) {
      return {
        ok: false,
        dispatches: [],
        assistantTriggered: false,
        code: 'meeting_transcript_unavailable',
        error: 'Failed to activate meeting transcript writer',
      };
    }

    const existing = findExistingByClientRequestId(
      transcript.writer.projection.messages.values(),
      clientRequestId,
    );
    if (existing) {
      return {
        ok: true,
        messageId: existing.messageId,
        deduplicated: true,
        dispatches: existing.meta.dispatches,
        assistantTriggered: Boolean(existing.meta.mentionedAssistant),
      };
    }

    const createId = deps.createId ?? randomUUID;
    const nowIso = deps.nowIso ?? (() => new Date().toISOString());
    const employees = (deps.listAllEmployees ?? listEmployees)(undefined, { homeDir: deps.homeDir });

    const teams: MeetingTeamDirectoryEntry[] = [];
    const archivedTeamAgentIds = new Set<string>();
    const archivedWorkspaceDirs = new Set<string>();
    try {
      const registry = await (deps.resolveWorkspaceRegistry ?? resolvePersistedAgentWorkspaceRegistry)();
      for (const projection of registry.agentProjections) {
        const archived = Boolean(projection.project && isProjectArchived(projection.project));
        const visible = !projection.project || isProjectVisibleToUser(projection.project);
        teams.push({
          agentId: projection.agentId,
          name: projection.project?.displayName || projection.project?.name || projection.agent.name || projection.agentId,
          archived,
          visible,
        });
        if (archived) {
          archivedTeamAgentIds.add(projection.agentId);
          if (projection.workspacePath) {
            archivedWorkspaceDirs.add(projection.workspacePath.toLowerCase());
          }
        }
      }
    } catch {
      // Directory lookup failure should not block direct mentions.
    }

    const combinedMentions = [
      ...(Array.isArray(request.mentions) ? request.mentions : []),
      ...extractTextShortcutMentions(text),
    ];
    const expanded = expandMeetingMentions(
      combinedMentions,
      employees,
      teams,
      MAX_MEETING_MENTIONS_PER_MESSAGE,
    );

    const resolveEmployee = deps.resolveEmployeeTarget ?? resolveEmployeeActiveTarget;
    const timestamp = nowIso();
    const dispatches: MeetingDispatchRecord[] = [];
    const seenResolvedSessionIds = new Set<string>();

    for (const target of expanded.targets) {
      const requestEventId = createId();

      if (target.targetType === 'employee' && target.employeeId) {
        const resolved = resolveEmployee(target.employeeId, { homeDir: deps.homeDir });
        if (!resolved.ok) {
          dispatches.push({
            requestEventId,
            targetType: 'employee',
            employeeId: target.employeeId,
            teamAgentId: target.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName,
            status: 'failed',
            errorCode: resolved.code,
            errorMessage: '该智能体已不存在',
            updatedAt: timestamp,
          });
          continue;
        }
        const resolvedSessionId = resolved.activeSessionId;
        if (seenResolvedSessionIds.has(resolvedSessionId)) continue;
        seenResolvedSessionIds.add(resolvedSessionId);

        if (archivedTeamAgentIds.has(resolved.employee.teamAgentId)) {
          dispatches.push({
            requestEventId,
            targetType: 'employee',
            employeeId: resolved.employee.id,
            teamAgentId: resolved.employee.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName || resolved.employee.name,
            targetSessionId: resolvedSessionId,
            status: 'failed',
            errorCode: 'team_archived',
            errorMessage: '所属团队已归档，无法投递',
            updatedAt: timestamp,
          });
          continue;
        }

        const targetMeta = getMeta(resolvedSessionId);
        if (!targetMeta) {
          dispatches.push({
            requestEventId,
            targetType: 'employee',
            employeeId: resolved.employee.id,
            teamAgentId: resolved.employee.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName || resolved.employee.name,
            targetSessionId: resolvedSessionId,
            status: 'failed',
            errorCode: 'session_not_found',
            errorMessage: '目标会话不存在或已删除',
            updatedAt: timestamp,
          });
          continue;
        }

        dispatches.push({
          requestEventId,
          targetType: 'employee',
          employeeId: resolved.employee.id,
          teamAgentId: resolved.employee.teamAgentId,
          teamName: target.teamName,
          displayName: target.displayName || resolved.employee.name,
          targetSessionId: resolvedSessionId,
          status: 'queued',
          updatedAt: timestamp,
        });
        continue;
      }

      if (target.targetType === 'session' && target.sessionId) {
        const resolvedSessionId = target.sessionId;
        if (seenResolvedSessionIds.has(resolvedSessionId)) continue;
        seenResolvedSessionIds.add(resolvedSessionId);

        if (resolvedSessionId === meetingSessionId) {
          dispatches.push({
            requestEventId,
            targetType: 'session',
            teamAgentId: target.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName,
            targetSessionId: resolvedSessionId,
            status: 'failed',
            errorCode: 'invalid_args',
            errorMessage: '不能向当前会议室自身投递',
            updatedAt: timestamp,
          });
          continue;
        }

        const targetMeta = getMeta(resolvedSessionId);
        if (!targetMeta) {
          dispatches.push({
            requestEventId,
            targetType: 'session',
            teamAgentId: target.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName,
            targetSessionId: resolvedSessionId,
            status: 'failed',
            errorCode: 'session_not_found',
            errorMessage: '目标会话不存在或已删除',
            updatedAt: timestamp,
          });
          continue;
        }

        if (targetMeta.agentDir && archivedWorkspaceDirs.has(targetMeta.agentDir.toLowerCase())) {
          dispatches.push({
            requestEventId,
            targetType: 'session',
            teamAgentId: target.teamAgentId,
            teamName: target.teamName,
            displayName: target.displayName || targetMeta.title,
            targetSessionId: resolvedSessionId,
            status: 'failed',
            errorCode: 'team_archived',
            errorMessage: '所属团队已归档，无法投递',
            updatedAt: timestamp,
          });
          continue;
        }

        dispatches.push({
          requestEventId,
          targetType: 'session',
          teamAgentId: target.teamAgentId,
          teamName: target.teamName,
          displayName: target.displayName || targetMeta.title,
          targetSessionId: resolvedSessionId,
          status: 'queued',
          updatedAt: timestamp,
        });
      }
    }

    const userMessageId = createId();
    let currentUserMeta: MeetingUserMessageMeta = {
      kind: 'user-message',
      clientRequestId,
      ...(expanded.mentionAssistant ? { mentionedAssistant: true } : {}),
      ...(expanded.mentionAllLeaders ? { mentionedAllLeaders: true } : {}),
      dispatches,
    };

    const savedImages = messageAttachmentsFromImagePayloads(meetingSessionId, images);
    const attachments = savedImages.map(({ id, name, mimeType, relativePath }) => ({ id, name, mimeType, path: relativePath }));
    const userMessage: TranscriptMessage = {
      ...(attachments.length ? { attachments } : {}),
      id: userMessageId,
      role: 'user',
      content: text,
      timestamp,
      transcriptState: 'complete',
      metadata: {
        source: 'desktop',
        clientRequestId,
      },
      meetingMeta: currentUserMeta,
    };

    const emitTranscriptOp = deps.broadcastOperation ?? broadcastMeetingTranscriptOperation;
    const createOp: TranscriptOperation = { kind: 'message-create', message: userMessage };
    transcript.writer.observe(createOp, true);
    await transcript.writer.flush();
    emitTranscriptOp(transcript, createOp);

    // Dispatch queued targets with bounded concurrency.
    const pendingIndices = dispatches
      .map((item, index) => (item.status === 'queued' && item.targetSessionId ? index : -1))
      .filter((idx) => idx >= 0);

    if (pendingIndices.length > 0) {
      const sendInbox = deps.sendInbox ?? handleAdminInbox;
      // Internal inbox events are text-only. Reference only the current turn's
      // server-generated files, never paths supplied by the sender.
      const forwardPrompt = [
        buildMeetingForwardPrompt(text),
        ...attachments.map(image => '图片附件：' + getAttachmentPath(image.path)),
      ].join('\n');
      const concurrency = deps.maxConcurrency ?? MAX_CONCURRENT_MEETING_DISPATCHES;

      let latestDispatchUpdateOp: TranscriptOperation | null = null;
      await runWithConcurrency(pendingIndices, concurrency, async (dispatchIdx) => {
        const entry = currentUserMeta.dispatches[dispatchIdx]!;
        if (!entry.targetSessionId) return;

        let nextStatus: MeetingDispatchRecord['status'] = 'queued';
        let errorCode: string | undefined;
        let errorMessage: string | undefined;

        try {
          const result = await sendInbox(
            meetingSessionId,
            {
              toSessionId: entry.targetSessionId,
              prompt: forwardPrompt,
              replyBack: true,
              messageId: entry.requestEventId,
              hierarchy: { meetingExempt: true },
            },
            'internal-session',
          );
          if (result.response.delivered) {
            nextStatus = 'queued';
          } else if (result.response.unconfirmed || result.response.error?.code === 'admission_unconfirmed') {
            nextStatus = 'unconfirmed';
            errorCode = 'admission_unconfirmed';
            errorMessage = result.response.error?.message || '未确认送达';
          } else {
            nextStatus = 'failed';
            errorCode = result.response.error?.code || 'delivery_failed';
            errorMessage = result.response.error?.message || '投递失败';
          }
        } catch (err) {
          nextStatus = 'unconfirmed';
          errorCode = 'admission_unconfirmed';
          errorMessage = err instanceof Error ? err.message : String(err);
        }

        // Preserve any `replied` transition that may have arrived concurrently via inbox drain.
        const latestRow = transcript.writer.projection.messages.get(userMessageId);
        const latestMeta =
          latestRow?.meetingMeta?.kind === 'user-message'
            ? latestRow.meetingMeta
            : currentUserMeta;
        const latestEntry = latestMeta.dispatches[dispatchIdx];
        if (!latestEntry || latestEntry.status === 'replied') {
          return;
        }
        if (nextStatus === latestEntry.status && !errorCode) {
          return;
        }

        const updatedDispatches = latestMeta.dispatches.map((item, idx) =>
          idx === dispatchIdx
            ? {
                ...item,
                status: nextStatus,
                ...(errorCode ? { errorCode } : {}),
                ...(errorMessage ? { errorMessage } : {}),
                updatedAt: nowIso(),
              }
            : item,
        );
        currentUserMeta = {
          ...latestMeta,
          dispatches: updatedDispatches,
        };
        const updateOp: TranscriptOperation = {
          kind: 'message-update',
          messageId: userMessageId,
          details: { meetingMeta: currentUserMeta },
        };
        transcript.writer.observe(updateOp, true);
        latestDispatchUpdateOp = updateOp;
      });

      await transcript.writer.flush();
      if (latestDispatchUpdateOp) {
        emitTranscriptOp(transcript, latestDispatchUpdateOp);
      }
    }

    // Trigger Meeting Assistant ONLY when explicitly mentioned (A4).
    let assistantTriggered = false;
    let assistantError: string | undefined;
    if (expanded.mentionAssistant && deps.getEngine) {
      const allMessages = Array.from(transcript.writer.projection.messages.values());
      const { entries, truncatedEarlierEntries } = collectIncrementalAssistantContext(
        allMessages,
        meetingMeta.meetingAssistantCursorMessageId,
        userMessageId,
      );
      const reminderPrompt = buildMeetingAssistantContextReminder({
        entries,
        userRequest: text,
        truncatedEarlierEntries,
      });

      // Cursor advances to this user message ONLY after the assistant turn finishes with status === 'complete'.
      const cursorTargetId = userMessageId;
      const updateMeta = deps.updateSessionMeta ?? updateSessionMetadataForBinding;
      const engine = deps.getEngine();
      const admission = await engine.sendDesktopMessage({
        text: reminderPrompt,
        // Both runtime adapters persist inline input. Reuse the visible message's files.
        ...(savedImages.length ? {
          images: savedImages.map(({ id, name, mimeType, relativePath, size }) => ({
            kind: 'attachment_ref' as const, id, name, mimeType, relativePath, sizeBytes: size,
          })),
        } : {}),
        sessionId: meetingSessionId,
        workspacePath: meetingMeta.agentDir,
        scenario: { type: 'desktop' },
        ...(request.model ? { model: request.model } : {}),
        ...(request.providerEnv ? { providerEnv: request.providerEnv } : {}),
        ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
        analyticsSource: 'desktop',
        turnBoundaryOnly: true,
        onTerminal: async (outcome) => {
          if (outcome.status !== 'complete') return;
          try {
            await updateMeta(
              meetingSessionId,
              {
                meetingAssistantCursorMessageId: cursorTargetId,
              },
              (current) => current.sessionKind === 'meeting',
            );
          } catch (err) {
            console.warn('[meeting/orchestrator] Failed to advance assistant cursor:', err);
          }
        },
      });
      if (admission.success) {
        assistantTriggered = true;
      } else {
        assistantError = admission.error || '会议助理未能接纳本次请求';
      }
    }

    const finalRow = transcript.writer.projection.messages.get(userMessageId);
    const finalDispatches =
      finalRow?.meetingMeta?.kind === 'user-message'
        ? finalRow.meetingMeta.dispatches
        : currentUserMeta.dispatches;

    return {
      ok: true,
      messageId: userMessageId,
      dispatches: finalDispatches,
      assistantTriggered,
      ...(assistantError ? { assistantError } : {}),
    };
  };

  const promise = execute().finally(() => {
    inFlightByClientRequestKey.delete(dedupeKey);
  });
  inFlightByClientRequestKey.set(dedupeKey, promise);

  const response = await promise;
  return { status: response.ok ? 200 : 500, response };
}
