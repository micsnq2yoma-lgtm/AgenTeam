import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as dataRoot from '../utils/data-root';
import { messageAttachmentsFromImagePayloads, resolveImagePayloads } from '../runtimes/image-payload';
import type { ImagePayload } from '../runtimes/types';
import * as store from '../SessionStore';
import { describe, expect, it, vi } from 'vitest';

import {
  createTranscriptProjection,
  type TranscriptOperation,
} from '../../shared/sessionTranscript';
import { TranscriptWriter } from '../session-transcript/writer';
import type { SessionMetadata } from '../types/session';
import type { PendingInboxMessage } from '../inbox/types';
import {
  handleMeetingInboxDrain,
  type ActiveMeetingTranscript,
} from './inbox-receiver';
import { handleMeetingSend } from './orchestrator';

function createInMemoryTranscript(sessionId = 'meeting-1'): {
  transcript: ActiveMeetingTranscript;
  observedRevisions: number[];
  observedOps: TranscriptOperation[];
} {
  const observedRevisions: number[] = [];
  const observedOps: TranscriptOperation[] = [];
  const writer = new TranscriptWriter({
    sessionId,
    generation: 'gen-1',
    revision: 0,
    projection: createTranscriptProjection(),
    storage: {
      append: async () => undefined,
      replace: async (expected) => expected,
    },
  });
  writer.subscribeOperations((op) => {
    observedRevisions.push(writer.status.liveRevision);
    observedOps.push(op);
  });
  const transcript = {
    sessionId,
    writer,
    patchMetadata: () => undefined,
  } as unknown as ActiveMeetingTranscript;
  return { transcript, observedRevisions, observedOps };
}

function makeMeetingMeta(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    id: 'meeting-1',
    transcriptFormat: 2,
    agentDir: '/tmp/system-workspaces/agent-meeting',
    title: '智能体会议',
    createdAt: '2026-12-09T09:00:00Z',
    lastActiveAt: '2026-12-09T09:00:00Z',
    sessionKind: 'meeting',
    ...overrides,
  };
}

function makeTargetMeta(id: string, agentDir = '/tmp/team-a'): SessionMetadata {
  return {
    id,
    transcriptFormat: 2,
    agentDir,
    title: id,
    createdAt: '2026-12-09T09:00:00Z',
    lastActiveAt: '2026-12-09T09:00:00Z',
  };
}

describe('Agent Meeting orchestrator & inbox receiver (A1-A6)', () => {
  it('records message without mentions and triggers neither inbox nor assistant', async () => {
    const { transcript } = createInMemoryTranscript();
    const sendInbox = vi.fn();
    const sendDesktopMessage = vi.fn();

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-plain-1',
        text: '今天先记录一下会议纪要',
        mentions: [],
      },
      {
        getSessionMeta: (id) => (id === 'meeting-1' ? makeMeetingMeta() : null),
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: async () => ({ agentProjections: [] } as never),
        sendInbox,
        getEngine: () => ({ sendDesktopMessage }),
      },
    );

    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(result.response.dispatches).toEqual([]);
    expect(result.response.assistantTriggered).toBe(false);
    expect(sendInbox).not.toHaveBeenCalled();
    expect(sendDesktopMessage).not.toHaveBeenCalled();
    expect(transcript.writer.projection.messages.size).toBe(1);
  });

  it('rejects invalid image payloads before admitting a meeting message', async () => {
    const image = { id: 'x', name: 'x.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
    Buffer.from(image.data, 'base64').copy(oversized);
    for (const images of [[{ ...image, data: oversized.toString('base64') }], [{ ...image, data: 'YWJj' }], Array(9).fill(image), [{ ...image, kind: 'attachment_ref' }]]) {
      const result = await handleMeetingSend('meeting-1', { clientRequestId: 'invalid', text: '', mentions: [], images }, {});
      expect(result.status).toBe(400);
    }
  });

  it('persists image-only messages once and delivers images to both recipients', async () => {
    const { transcript } = createInMemoryTranscript();
    const sendInbox = vi.fn(async (_caller, req) => ({
      status: 200,
      response: { delivered: true, messageId: req.messageId, replyBack: true },
    }));
    const employees = [
      {
        id: 'emp-lead-1',
        teamAgentId: 'team-1',
        name: '研发负责人',
        roleTitle: '项目负责人',
        activeSessionId: 'sess-lead-1',
        archivedSessionIds: [],
        createdAt: '2026-12-09T08:00:00Z',
        updatedAt: '2026-12-09T08:00:00Z',
      },
    ];
    const deps = {
      getSessionMeta: (id: string) =>
        id === 'meeting-1' ? makeMeetingMeta() : id === 'sess-lead-1' ? makeTargetMeta(id) : null,
      getTranscript: async () => transcript,
      listAllEmployees: () => employees,
      resolveEmployeeTarget: (empId: string) =>
        empId === 'emp-lead-1'
          ? { ok: true as const, employee: employees[0]!, activeSessionId: 'sess-lead-1' }
          : { ok: false as const, code: 'employee_not_found' as const, error: 'not found' },
      resolveWorkspaceRegistry: async () =>
        ({
          agentProjections: [
            { agentId: 'team-1', workspacePath: '/tmp/team-1', agent: { name: '研发团队' } },
          ],
        }) as never,
      sendInbox,
    };

    let resolvedData: string[] | undefined;
    const sendDesktopMessage = vi.fn(async (request: { images?: ImagePayload[] }) => {
      // Execute the same attachment persistence and resolution as both runtime adapters.
      messageAttachmentsFromImagePayloads('meeting-1', request.images);
      const resolved = resolveImagePayloads('meeting-1', request.images);
      resolvedData = resolved?.map(img => img.data);
      return { success: true };
    });
    const root = mkdtempSync(join(tmpdir(), 'meeting-images-'));
    const dataDir = vi.spyOn(dataRoot, 'resolveAgenteamDataDir').mockReturnValue(root);
    const images = Array.from({ length: 8 }, (_, i) => ({
      id: String(i), name: 'clip.png', mimeType: 'image/png', data: 'iVBORw0KGgo=',
    }));
    try {
      const request = {
        clientRequestId: 'image-only', text: '', images,
        mentions: [{ kind: 'assistant' as const }, { kind: 'all_leaders' as const }],
      };
      const options = { ...deps, getEngine: () => ({ sendDesktopMessage }) };
      const result = await handleMeetingSend('meeting-1', request, options);
      expect(result.status).toBe(200);
      await handleMeetingSend('meeting-1', request, options);
      expect(readdirSync(store.getAttachmentPath('meeting-1'))).toHaveLength(images.length);
      expect(result.response.assistantError).toBeUndefined();
      expect(resolvedData).toEqual(images.map(img => img.data));
      expect(sendDesktopMessage).toHaveBeenCalledTimes(1);
      const path = transcript.writer.projection.messages.get(result.response.messageId!)?.attachments?.[0]?.path;
      expect(path).toMatch(/^meeting-1\//);
      const absolute = store.getAttachmentPath(path!);
      expect(absolute.startsWith(root)).toBe(true);
      expect(readFileSync(absolute).toString('base64')).toBe(images[0]!.data);
      const refs = sendDesktopMessage.mock.calls[0]![0].images;
      expect(refs?.map(img => img.kind === 'attachment_ref' && img.relativePath)).toEqual(
        transcript.writer.projection.messages.get(result.response.messageId!)?.attachments?.map(att => att.path),
      );
      expect(sendInbox.mock.calls[0]?.[1].prompt).toContain(absolute);
    } finally {
      dataDir.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('deduplicates replayed clientRequestId and overlapping @所有人 + @leader (A6)', async () => {
    const { transcript } = createInMemoryTranscript();
    const sendInbox = vi.fn(async (_caller, req) => ({
      status: 200,
      response: { delivered: true, messageId: req.messageId, replyBack: true },
    }));
    const employees = [
      {
        id: 'emp-lead-1',
        teamAgentId: 'team-1',
        name: '研发负责人',
        roleTitle: '项目负责人',
        activeSessionId: 'sess-lead-1',
        archivedSessionIds: [],
        createdAt: '2026-12-09T08:00:00Z',
        updatedAt: '2026-12-09T08:00:00Z',
      },
    ];
    const deps = {
      getSessionMeta: (id: string) =>
        id === 'meeting-1' ? makeMeetingMeta() : id === 'sess-lead-1' ? makeTargetMeta(id) : null,
      getTranscript: async () => transcript,
      listAllEmployees: () => employees,
      resolveEmployeeTarget: (empId: string) =>
        empId === 'emp-lead-1'
          ? { ok: true as const, employee: employees[0]!, activeSessionId: 'sess-lead-1' }
          : { ok: false as const, code: 'employee_not_found' as const, error: 'not found' },
      resolveWorkspaceRegistry: async () =>
        ({
          agentProjections: [
            { agentId: 'team-1', workspacePath: '/tmp/team-1', agent: { name: '研发团队' } },
          ],
        }) as never,
      sendInbox,
    };

    const first = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-dedupe-1',
        text: '@所有人 @研发负责人 评估一下接口',
        mentions: [
          { kind: 'all_leaders' },
          { kind: 'employee', employeeId: 'emp-lead-1', displayName: '研发负责人' },
        ],
      },
      deps,
    );
    const replay = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-dedupe-1',
        text: '@所有人 @研发负责人 评估一下接口',
        mentions: [
          { kind: 'all_leaders' },
          { kind: 'employee', employeeId: 'emp-lead-1', displayName: '研发负责人' },
        ],
      },
      deps,
    );

    expect(first.response.dispatches).toHaveLength(1);
    expect(replay.response.deduplicated).toBe(true);
    expect(replay.response.messageId).toBe(first.response.messageId);
    expect(sendInbox).toHaveBeenCalledTimes(1);
  });

  it('re-resolves employee activeSessionId after turn reset and isolates target payload (A3)', async () => {
    const { transcript } = createInMemoryTranscript();
    let currentActiveSession = 'sess-v1';
    const capturedPrompts: string[] = [];
    const sendInbox = vi.fn(async (_caller, req) => {
      capturedPrompts.push(req.prompt);
      return {
        status: 200,
        response: { delivered: true, messageId: req.messageId, replyBack: true },
      };
    });

    const makeEmployee = () => ({
      id: 'emp-1',
      teamAgentId: 'team-1',
      name: '智能体一号',
      roleTitle: '开发',
      activeSessionId: currentActiveSession,
      archivedSessionIds: [],
      createdAt: '2026-12-09T08:00:00Z',
      updatedAt: '2026-12-09T08:00:00Z',
    });

    // Seed an existing reply from another agent in the meeting transcript.
    transcript.writer.observe(
      {
        kind: 'message-create',
        message: {
          id: 'other-reply-1',
          role: 'assistant',
          content: '机密回复：来自其他智能体的观点',
          timestamp: '2026-12-09T09:05:00Z',
          meetingMeta: {
            kind: 'agent-reply',
            speakerType: 'employee',
            speakerName: '其他智能体',
            sourceSessionId: 'sess-other',
            eventId: 'evt-other',
            status: 'ok',
          },
        },
      },
      true,
    );

    // Employee resets to a new turn session.
    currentActiveSession = 'sess-v2';

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-reset-1',
        text: '@智能体一号 检查构建状态',
        mentions: [{ kind: 'employee', employeeId: 'emp-1', displayName: '智能体一号' }],
      },
      {
        getSessionMeta: (id) =>
          id === 'meeting-1' ? makeMeetingMeta() : id === 'sess-v2' ? makeTargetMeta(id) : null,
        getTranscript: async () => transcript,
        listAllEmployees: () => [makeEmployee()],
        resolveEmployeeTarget: () => ({
          ok: true as const,
          employee: makeEmployee(),
          activeSessionId: currentActiveSession,
        }),
        resolveWorkspaceRegistry: async () => ({ agentProjections: [] } as never),
        sendInbox,
      },
    );

    expect(result.response.dispatches[0]?.targetSessionId).toBe('sess-v2');
    expect(sendInbox).toHaveBeenCalledWith(
      'meeting-1',
      expect.objectContaining({ toSessionId: 'sess-v2', replyBack: true }),
      'internal-session',
    );
    // Target payload must NOT contain other agents' replies.
    expect(capturedPrompts[0]).toContain('@智能体一号 检查构建状态');
    expect(capturedPrompts[0]).not.toContain('机密回复：来自其他智能体的观点');
  });

  it('handles all inbound drain event types without waking assistant (A2)', async () => {
    const { transcript } = createInMemoryTranscript();
    transcript.writer.observe(
      {
        kind: 'message-create',
        message: {
          id: 'user-msg-1',
          role: 'user',
          content: '@前端负责人 汇报进度',
          timestamp: '2026-12-09T09:10:00Z',
          meetingMeta: {
            kind: 'user-message',
            clientRequestId: 'client-1',
            dispatches: [
              {
                requestEventId: 'req-evt-1',
                targetType: 'employee',
                employeeId: 'emp-a',
                teamAgentId: 'team-a',
                teamName: '前端团队',
                displayName: '前端负责人',
                targetSessionId: 'sess-a',
                status: 'queued',
                updatedAt: '2026-12-09T09:10:00Z',
              },
            ],
          },
        },
      },
      true,
    );

    // 1. send.request must be explicitly rejected.
    const sendReqMsg: PendingInboxMessage = {
      messageId: 'ext-req-1',
      sourceKind: 'internal-session',
      fromSessionId: 'other-session',
      fromLabel: '其他会话',
      toSessionId: 'meeting-1',
      text: '试探性派活',
      replyBack: true,
      timestampMs: Date.now(),
      kind: 'request',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: 'send.request',
        eventId: 'ext-req-1',
        sourceKind: 'internal-session',
        sourceSessionId: 'other-session',
        sourceLabel: '其他会话',
        targetSessionId: 'meeting-1',
        sourceNotification: 'auto',
        createdAt: '2026-12-09T09:11:00Z',
        payload: '试探性派活',
      },
    };
    const reqRes = await handleMeetingInboxDrain('meeting-1', [sendReqMsg], {
      getTranscript: async () => transcript,
    });
    expect(reqRes.accepted).toBe(false);
    expect(reqRes.reason).toContain('meeting_session_rejects_send_request');

    // 2. Matching send.result records agent-reply and updates dispatch status to replied.
    const matchedReply: PendingInboxMessage = {
      messageId: 'res-evt-1',
      fromSessionId: 'sess-a',
      fromLabel: '前端负责人',
      toSessionId: 'meeting-1',
      text: '前端已完成 80%',
      replyBack: false,
      timestampMs: Date.now(),
      kind: 'reply',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: 'send.result',
        eventId: 'res-evt-1',
        requestEventId: 'req-evt-1',
        sourceSessionId: 'sess-a',
        sourceLabel: '前端负责人',
        targetSessionId: 'meeting-1',
        status: 'ok',
        terminalReason: 'completed',
        createdAt: '2026-12-09T09:12:00Z',
        payload: '前端已完成 80%',
      },
    };
    const replyRes = await handleMeetingInboxDrain('meeting-1', [matchedReply], {
      getTranscript: async () => transcript,
    });
    expect(replyRes.accepted).toBe(true);

    // Duplicate delivery of the same eventId is idempotent.
    const dupRes = await handleMeetingInboxDrain('meeting-1', [matchedReply], {
      getTranscript: async () => transcript,
    });
    expect(dupRes.accepted).toBe(true);

    // 3. Unmatched send.result is dropped cleanly without adding a message.
    const unmatchedReply: PendingInboxMessage = {
      ...matchedReply,
      messageId: 'res-evt-orphan',
      sessionEvent: {
        ...matchedReply.sessionEvent!,
        type: 'send.result',
        eventId: 'res-evt-orphan',
        requestEventId: 'non-existent-req',
        sourceSessionId: 'sess-a',
        targetSessionId: 'meeting-1',
        status: 'ok',
        payload: '孤立回投',
      },
    };
    const unmatchedRes = await handleMeetingInboxDrain('meeting-1', [unmatchedReply], {
      getTranscript: async () => transcript,
    });
    expect(unmatchedRes.accepted).toBe(true);

    // 4. watch.completed event is dropped cleanly.
    const watchMsg: PendingInboxMessage = {
      messageId: 'watch-evt-1',
      fromSessionId: 'sess-a',
      fromLabel: '前端负责人',
      toSessionId: 'meeting-1',
      text: 'watched',
      replyBack: false,
      timestampMs: Date.now(),
      kind: 'event',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: 'watch.completed',
        eventId: 'watch-evt-1',
        watchId: 'w-1',
        sourceSessionId: 'sess-a',
        targetSessionId: 'meeting-1',
        targetStateAtRegistration: 'running',
        finalState: 'idle',
        createdAt: '2026-12-09T09:13:00Z',
        latestResult: 'done',
      },
    };
    const watchRes = await handleMeetingInboxDrain('meeting-1', [watchMsg], {
      getTranscript: async () => transcript,
    });
    expect(watchRes.accepted).toBe(true);

    const messages = Array.from(transcript.writer.projection.messages.values());
    expect(messages).toHaveLength(2);
    expect(messages[0]?.meetingMeta?.kind).toBe('user-message');
    if (messages[0]?.meetingMeta?.kind === 'user-message') {
      expect(messages[0].meetingMeta.dispatches[0]?.status).toBe('replied');
    }
    expect(messages[1]?.meetingMeta?.kind).toBe('agent-reply');
    expect(messages[1]?.content).toBe('前端已完成 80%');
  });

  it('preserves streaming assistant integrity and contiguous SSE revisions during concurrent writes (A1)', async () => {
    const { transcript, observedRevisions } = createInMemoryTranscript();

    // Seed a user message awaiting a reply.
    transcript.writer.observe(
      {
        kind: 'message-create',
        message: {
          id: 'u-1',
          role: 'user',
          content: '@A 进展？',
          timestamp: '2026-12-09T09:20:00Z',
          meetingMeta: {
            kind: 'user-message',
            clientRequestId: 'c-1',
            dispatches: [
              {
                requestEventId: 'r-1',
                targetType: 'employee',
                employeeId: 'emp-a',
                displayName: 'A',
                targetSessionId: 'sess-a',
                status: 'queued',
                updatedAt: '2026-12-09T09:20:00Z',
              },
            ],
          },
        },
      },
      true,
    );

    // Assistant starts streaming a response.
    transcript.writer.observe({
      kind: 'message-create',
      message: {
        id: 'assistant-stream-1',
        role: 'assistant',
        content: [{ id: 'blk-1', type: 'text', text: '第一段总结，' }],
        timestamp: '2026-12-09T09:20:05Z',
        transcriptState: 'streaming',
      },
    });

    // Mid-stream: an agent-reply arrives via inbox drain AND user posts a plain note.
    await handleMeetingInboxDrain(
      'meeting-1',
      [
        {
          messageId: 'ev-a-1',
          fromSessionId: 'sess-a',
          fromLabel: 'A',
          toSessionId: 'meeting-1',
          text: 'A 的回复内容',
          replyBack: false,
          timestampMs: Date.now(),
          kind: 'reply',
          inReplyTo: null,
          sessionEvent: {
            version: 1,
            type: 'send.result',
            eventId: 'ev-a-1',
            requestEventId: 'r-1',
            sourceSessionId: 'sess-a',
            sourceLabel: 'A',
            targetSessionId: 'meeting-1',
            status: 'ok',
            createdAt: '2026-12-09T09:20:06Z',
            payload: 'A 的回复内容',
          },
        },
      ],
      { getTranscript: async () => transcript },
    );

    await handleMeetingSend(
      'meeting-1',
      { clientRequestId: 'c-note-mid', text: '补充一条纯记录笔记', mentions: [] },
      {
        getSessionMeta: (id) => (id === 'meeting-1' ? makeMeetingMeta() : null),
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: async () => ({ agentProjections: [] } as never),
      },
    );

    // Assistant continues streaming to its own messageId and completes.
    transcript.writer.observe({
      kind: 'text-append',
      messageId: 'assistant-stream-1',
      blockId: 'blk-1',
      field: 'text',
      offset: '第一段总结，'.length,
      text: '第二段补充完毕。',
    });
    transcript.writer.observe({
      kind: 'message-update',
      messageId: 'assistant-stream-1',
      details: { transcriptState: 'complete' },
    });

    const ordered = Array.from(transcript.writer.projection.messages.values());
    expect(ordered.map((m) => m.id)).toHaveLength(4);
    expect(ordered[1]?.id).toBe('assistant-stream-1');
    expect(ordered[1]?.content).toEqual([
      { id: 'blk-1', type: 'text', text: '第一段总结，第二段补充完毕。' },
    ]);
    expect(ordered[2]?.meetingMeta?.kind).toBe('agent-reply');
    expect(ordered[3]?.content).toBe('补充一条纯记录笔记');

    // Revisions must be strictly contiguous: 1, 2, 3, ...
    for (let i = 0; i < observedRevisions.length; i += 1) {
      expect(observedRevisions[i]).toBe(i + 1);
    }
  });

  it('advances meetingAssistantCursorMessageId ONLY on complete terminal outcome (A4)', async () => {
    const { transcript } = createInMemoryTranscript();
    let savedCursor: string | undefined;
    let capturedOnTerminal: ((outcome: { status: 'complete' | 'stopped' | 'error' }) => Promise<void>) | undefined;
    let capturedPrompt = '';

    const updateSessionMeta = vi.fn(async (_id: string, patch: Partial<SessionMetadata>) => {
      savedCursor = patch.meetingAssistantCursorMessageId;
      return makeMeetingMeta({ meetingAssistantCursorMessageId: savedCursor });
    });

    const sendDesktopMessage = vi.fn(async (req) => {
      capturedPrompt = req.text;
      capturedOnTerminal = req.onTerminal;
      return { success: true };
    });

    const res = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-ast-1',
        text: '@会议助理 总结一下',
        mentions: [{ kind: 'assistant', displayName: '会议助理' }],
      },
      {
        getSessionMeta: (id) => (id === 'meeting-1' ? makeMeetingMeta() : null),
        updateSessionMeta: updateSessionMeta as never,
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: async () => ({ agentProjections: [] } as never),
        getEngine: () => ({ sendDesktopMessage }),
      },
    );

    expect(res.response.assistantTriggered).toBe(true);
    expect(capturedPrompt).toContain('<MEETING_CONTEXT>');
    expect(savedCursor).toBeUndefined();

    // Failed or stopped turn MUST NOT advance the cursor.
    await capturedOnTerminal?.({ status: 'error' });
    await capturedOnTerminal?.({ status: 'stopped' });
    expect(updateSessionMeta).not.toHaveBeenCalled();
    expect(savedCursor).toBeUndefined();

    // Only status === 'complete' advances the cursor.
    await capturedOnTerminal?.({ status: 'complete' });
    expect(updateSessionMeta).toHaveBeenCalledTimes(1);
    expect(savedCursor).toBe(res.response.messageId);
  });

  it('drops send.result whose sourceSessionId does not match the recorded targetSessionId (B1)', async () => {
    const { transcript } = createInMemoryTranscript();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      transcript.writer.observe(
        {
          kind: 'message-create',
          message: {
            id: 'user-msg-b1',
            role: 'user',
            content: '@前端负责人 汇报进展',
            timestamp: '2026-12-09T10:00:00Z',
            meetingMeta: {
              kind: 'user-message',
              clientRequestId: 'client-b1',
              dispatches: [
                {
                  requestEventId: 'req-b1',
                  targetType: 'employee',
                  employeeId: 'emp-a',
                  displayName: '前端负责人',
                  targetSessionId: 'sess-expected-a',
                  status: 'queued',
                  updatedAt: '2026-12-09T10:00:00Z',
                },
              ],
            },
          },
        },
        true,
      );

      const spoofedReply: PendingInboxMessage = {
        messageId: 'res-spoof-1',
        fromSessionId: 'sess-impostor',
        fromLabel: '伪造来源',
        toSessionId: 'meeting-1',
        text: '伪造的回复内容',
        replyBack: false,
        timestampMs: Date.now(),
        kind: 'reply',
        inReplyTo: null,
        sessionEvent: {
          version: 1,
          type: 'send.result',
          eventId: 'res-spoof-1',
          requestEventId: 'req-b1',
          sourceSessionId: 'sess-impostor',
          sourceLabel: '伪造来源',
          targetSessionId: 'meeting-1',
          status: 'ok',
          terminalReason: 'completed',
          createdAt: '2026-12-09T10:01:00Z',
          payload: '伪造的回复内容',
        },
      };

      const res = await handleMeetingInboxDrain('meeting-1', [spoofedReply], {
        getTranscript: async () => transcript,
      });

      expect(res.accepted).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      // Spoofed reply must NOT be written and dispatch status must remain queued.
      const messages = Array.from(transcript.writer.projection.messages.values());
      expect(messages).toHaveLength(1);
      expect(messages[0]?.meetingMeta?.kind).toBe('user-message');
      if (messages[0]?.meetingMeta?.kind === 'user-message') {
        expect(messages[0].meetingMeta.dispatches[0]?.status).toBe('queued');
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('returns accepted=false when a mixed drain batch contains any rejected message (B5)', async () => {
    const { transcript } = createInMemoryTranscript();
    const watchMsg: PendingInboxMessage = {
      messageId: 'watch-b5',
      fromSessionId: 'sess-a',
      fromLabel: 'A',
      toSessionId: 'meeting-1',
      text: 'watch',
      replyBack: false,
      timestampMs: Date.now(),
      kind: 'event',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: 'watch.completed',
        eventId: 'watch-b5',
        watchId: 'w-b5',
        sourceSessionId: 'sess-a',
        targetSessionId: 'meeting-1',
        targetStateAtRegistration: 'running',
        finalState: 'idle',
        createdAt: '2026-12-09T10:02:00Z',
        latestResult: 'ok',
      },
    };
    const sendReqMsg: PendingInboxMessage = {
      messageId: 'req-b5',
      sourceKind: 'internal-session',
      fromSessionId: 'other-session',
      fromLabel: '其他会话',
      toSessionId: 'meeting-1',
      text: '外部请求',
      replyBack: true,
      timestampMs: Date.now(),
      kind: 'request',
      inReplyTo: null,
      sessionEvent: {
        version: 1,
        type: 'send.request',
        eventId: 'req-b5',
        sourceKind: 'internal-session',
        sourceSessionId: 'other-session',
        sourceLabel: '其他会话',
        targetSessionId: 'meeting-1',
        sourceNotification: 'auto',
        createdAt: '2026-12-09T10:02:01Z',
        payload: '外部请求',
      },
    };

    const res = await handleMeetingInboxDrain('meeting-1', [watchMsg, sendReqMsg], {
      getTranscript: async () => transcript,
    });

    expect(res.accepted).toBe(false);
    expect(res.reason).toContain('meeting_session_rejects_send_request');
  });

  it('forwards providerEnv and model to engine.sendDesktopMessage when @公公（会议助理） is mentioned', async () => {
    const { transcript } = createInMemoryTranscript();
    const sendDesktopMessage = vi.fn(async () => ({ success: true }));

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-provider-env-1',
        text: '@公公（会议助理） 汇总当前议题',
        mentions: [{ kind: 'assistant', displayName: '公公（会议助理）' }],
        providerId: 'deepseek',
        model: 'deepseek-chat',
        providerEnv: {
          providerId: 'deepseek',
          providerName: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiKey: 'sk-test-key',
          authType: 'auth_token',
        },
      },
      {
        getSessionMeta: () => ({
          id: 'meeting-1',
          agentDir: '/tmp/meeting-ws',
          title: '智能体会议',
          sessionKind: 'meeting',
          createdAt: '2026-12-12T10:00:00Z',
          lastActiveAt: '2026-12-12T10:00:00Z',
        }),
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: () => ({ workspaces: [], projects: [] }) as never,
        getEngine: () => ({ sendDesktopMessage }),
      },
    );

    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(result.response.assistantTriggered).toBe(true);
    expect(sendDesktopMessage).toHaveBeenCalledTimes(1);
    expect(sendDesktopMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'meeting-1',
        model: 'deepseek-chat',
        providerEnv: expect.objectContaining({
          providerId: 'deepseek',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiKey: 'sk-test-key',
        }),
      }),
    );
  });

  it('broadcasts chat:transcript-operation immediately when persisting user message in handleMeetingSend', async () => {
    const { transcript } = createInMemoryTranscript();
    const broadcastOperation = vi.fn();

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-broadcast-1',
        text: '测试立即广播',
        mentions: [],
      },
      {
        getSessionMeta: () => ({
          id: 'meeting-1',
          agentDir: '/tmp/meeting-ws',
          title: '智能体会议',
          sessionKind: 'meeting',
          createdAt: '2026-12-13T10:00:00Z',
          lastActiveAt: '2026-12-13T10:00:00Z',
        }),
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: () => ({ workspaces: [], projects: [] }) as never,
        broadcastOperation,
      },
    );

    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(broadcastOperation).toHaveBeenCalledTimes(1);
    expect(broadcastOperation).toHaveBeenCalledWith(
      transcript,
      expect.objectContaining({
        kind: 'message-create',
        message: expect.objectContaining({
          role: 'user',
          content: '测试立即广播',
        }),
      }),
    );
  });

  it('ignores @所有人 and @公公（会议助理） inside leading quote lines so quoted text never triggers unintended dispatches or assistant turns', async () => {
    const { transcript } = createInMemoryTranscript();
    const sendInbox = vi.fn(async () => ({ status: 200, response: { delivered: true } }));
    const sendDesktopMessage = vi.fn(async () => ({ success: true }));

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-quoted-mentions-1',
        text: '> 引用 药老：大家 @所有人 @公公（会议助理） @会议助理 今天汇报进度\n\n请催一下其余团队',
        mentions: [],
      },
      {
        getSessionMeta: (sid) => ({
          id: sid,
          agentDir: '/tmp/meeting-ws',
          title: sid === 'meeting-1' ? '智能体会议' : '研发会话',
          ...(sid === 'meeting-1' ? { sessionKind: 'meeting' as const } : {}),
          createdAt: '2026-12-13T10:00:00Z',
          lastActiveAt: '2026-12-13T10:00:00Z',
        }),
        getTranscript: async () => transcript,
        listAllEmployees: () => [
          {
            id: 'emp-leader-1',
            teamAgentId: 'team-1',
            name: '研发负责人',
            roleTitle: '项目负责人',
            activeSessionId: 'session-leader-1',
            archivedSessionIds: [],
            createdAt: '2026-12-13T10:00:00Z',
            updatedAt: '2026-12-13T10:00:00Z',
          },
        ],
        resolveWorkspaceRegistry: () => ({ workspaces: [], projects: [] }) as never,
        sendInbox: sendInbox as never,
        getEngine: () => ({ sendDesktopMessage }),
      },
    );

    expect(result.status).toBe(200);
    expect(result.response.ok).toBe(true);
    expect(result.response.dispatches).toEqual([]);
    expect(result.response.assistantTriggered).toBe(false);
    expect(sendInbox).not.toHaveBeenCalled();
    expect(sendDesktopMessage).not.toHaveBeenCalled();
  });

  it('flushes transcript to disk before broadcasting chat:transcript-operation', async () => {
    const { transcript } = createInMemoryTranscript();
    const callOrder: string[] = [];
    const origFlush = transcript.writer.flush.bind(transcript.writer);
    transcript.writer.flush = vi.fn(async () => {
      callOrder.push('flush');
      return origFlush();
    });
    const broadcastOperation = vi.fn(() => {
      callOrder.push('broadcast');
    });

    const result = await handleMeetingSend(
      'meeting-1',
      {
        clientRequestId: 'req-flush-before-broadcast',
        text: '先落盘再广播',
        mentions: [],
      },
      {
        getSessionMeta: () => ({
          id: 'meeting-1',
          agentDir: '/tmp/meeting-ws',
          title: '智能体会议',
          sessionKind: 'meeting',
          createdAt: '2026-12-13T10:00:00Z',
          lastActiveAt: '2026-12-13T10:00:00Z',
        }),
        getTranscript: async () => transcript,
        listAllEmployees: () => [],
        resolveWorkspaceRegistry: () => ({ workspaces: [], projects: [] }) as never,
        broadcastOperation,
      },
    );

    expect(result.status).toBe(200);
    expect(callOrder).toEqual(['flush', 'broadcast']);
  });
});
