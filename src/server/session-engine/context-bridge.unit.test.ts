import { describe, expect, it } from 'vitest';
import { dirname, resolve as resolvePath } from 'node:path';
import type { NativeThreadMap } from '../../shared/executionTarget';
import {
  DeltaHandoffProjector,
  estimateTokens,
  invalidateNativeCursorsAfterRewind,
  mergeNativeThreadCursor,
  projectTranscriptFromSessionMessages,
  type ProjectableSessionMessage,
  type TranscriptTurnRecord,
} from './context-bridge';

function makeTurn(turnSeq: number, extra?: Partial<TranscriptTurnRecord>): TranscriptTurnRecord {
  return {
    turnSeq,
    userText: `User prompt for turn ${turnSeq}`,
    assistantText: `Assistant conclusion for turn ${turnSeq}`,
    executor: 'claude-sdk',
    ...extra,
  };
}

describe('DeltaHandoffProjector & context-bridge', () => {
  it('uses same-engine-native with zero injectedPrefix when cursor is already synced', () => {
    const projector = new DeltaHandoffProjector();
    const nativeSessions: NativeThreadMap = {
      'claude-sdk': {
        nativeSessionId: 'sdk-sess-1',
        lastSyncedTurnSeq: 2,
        updatedAt: '2026-12-06T10:00:00.000Z',
      },
    };

    const result = projector.project({
      targetExecutor: 'claude-sdk',
      currentTurnSeq: 2,
      nativeSessions,
      turns: [makeTurn(1), makeTurn(2)],
    });

    expect(result.mode).toBe('same-engine-native');
    expect(result.resumeNativeSessionId).toBe('sdk-sess-1');
    expect(result.injectedPrefix).toBeUndefined();
    expect(result.estimatedTokens).toBe(0);
    expect(result.syncedThroughTurnSeq).toBe(2);
  });

  it('compiles initial-context-pack with tools, attachments, --add-dir directories, and active task state', () => {
    const projector = new DeltaHandoffProjector();
    const attPath1 = '/tmp/session-attachments/a/design.png';
    const attPath2 = '/tmp/session-attachments/a/notes.pdf';
    const attPath3 = '/tmp/session-attachments/b/spec.md';

    const turns: TranscriptTurnRecord[] = [
      makeTurn(1, {
        attachments: [
          { name: 'design.png', mimeType: 'image/png', localPath: attPath1 },
          { name: 'notes.pdf', mimeType: 'application/pdf', localPath: attPath2 },
        ],
        toolSummaries: [{ toolName: 'read_file', summary: 'Read src/index.ts (120 lines)' }],
      }),
      makeTurn(2, {
        attachments: [{ name: 'spec.md', mimeType: 'text/markdown', localPath: attPath3 }],
      }),
    ];

    const result = projector.project({
      targetExecutor: 'agy-acp',
      currentTurnSeq: 2,
      nativeSessions: {},
      turns,
      activeTaskState: {
        goalObjective: 'Complete ISS-002 Phase 2B',
        goalStatus: 'active',
        planItems: [
          { content: 'Implement DeltaHandoffProjector', status: 'completed' },
          { content: 'Implement TurnExecutorRouter', status: 'in_progress' },
        ],
      },
    });

    expect(result.mode).toBe('initial-context-pack');
    expect(result.resumeNativeSessionId).toBeUndefined();
    expect(result.injectedPrefix).toBeDefined();
    expect(result.injectedPrefix).toContain('<cross-runtime-context-pack');
    expect(result.injectedPrefix).toContain('</cross-runtime-context-pack>');
    expect(result.injectedPrefix).toContain('User prompt for turn 1');
    expect(result.injectedPrefix).toContain('Assistant conclusion for turn 2');
    expect(result.injectedPrefix).toContain('[Tool read_file] Read src/index.ts (120 lines)');
    expect(result.injectedPrefix).toContain(
      `[Attachment: design.png | mime=image/png | localPath=${attPath1}]`,
    );
    expect(result.injectedPrefix).toContain('<active-task-state>');
    expect(result.injectedPrefix).toContain('Goal (active): Complete ISS-002 Phase 2B');
    expect(result.injectedPrefix).toContain('- [in_progress] Implement TurnExecutorRouter');

    expect(result.attachmentDirectories).toEqual([
      resolvePath(dirname(attPath1)),
      resolvePath(dirname(attPath3)),
    ]);
  });

  it('keeps recent 8 turns intact and trims older turns under tight token budget', () => {
    const projector = new DeltaHandoffProjector({ maxTokens: 320, recentFullTurns: 2 });
    const turns: TranscriptTurnRecord[] = Array.from({ length: 12 }, (_, idx) =>
      makeTurn(idx + 1, {
        userText: `Turn ${idx + 1} user detail ${'x'.repeat(120)}`,
        assistantText: `Turn ${idx + 1} assistant detail ${'y'.repeat(120)}`,
      }),
    );

    const result = projector.project({
      targetExecutor: 'agy-acp',
      currentTurnSeq: 12,
      nativeSessions: {},
      turns,
    });

    expect(result.mode).toBe('initial-context-pack');
    expect(result.injectedPrefix).toBeDefined();
    expect(result.injectedPrefix).toContain('Turn 12 user detail');
    expect(result.injectedPrefix).toContain('Turn 11 user detail');
    expect(result.injectedPrefix).not.toContain('Turn 1 user detail');
    expect(result.estimatedTokens).toBeLessThanOrEqual(320);
    expect(result.estimatedTokens).toBe(estimateTokens(result.injectedPrefix!));
  });

  it('emits delta-resume with only unseen turns on A -> B -> A roundtrip', () => {
    const projector = new DeltaHandoffProjector();
    const nativeSessions: NativeThreadMap = {
      'claude-sdk': {
        nativeSessionId: 'claude-native-42',
        lastSyncedTurnSeq: 2,
        updatedAt: '2026-12-06T10:00:00.000Z',
      },
      'agy-acp': {
        nativeSessionId: 'agy-native-99',
        lastSyncedTurnSeq: 4,
        updatedAt: '2026-12-06T10:02:00.000Z',
      },
    };
    const turns = [
      makeTurn(1, { executor: 'claude-sdk' }),
      makeTurn(2, { executor: 'claude-sdk' }),
      makeTurn(3, { executor: 'agy-acp', userText: 'Agy turn 3 ask', assistantText: 'Agy turn 3 ans' }),
      makeTurn(4, { executor: 'agy-acp', userText: 'Agy turn 4 ask', assistantText: 'Agy turn 4 ans' }),
    ];

    const result = projector.project({
      targetExecutor: 'claude-sdk',
      currentTurnSeq: 4,
      nativeSessions,
      turns,
    });

    expect(result.mode).toBe('delta-resume');
    expect(result.resumeNativeSessionId).toBe('claude-native-42');
    expect(result.injectedPrefix).toContain('<cross-runtime-delta');
    expect(result.injectedPrefix).toContain('Agy turn 3 ask');
    expect(result.injectedPrefix).toContain('Agy turn 4 ans');
    expect(result.injectedPrefix).not.toContain('User prompt for turn 1');
    expect(result.injectedPrefix).not.toContain('User prompt for turn 2');
  });

  it('invalidates heterogeneous native cursors newer than rewindTurnSeq', () => {
    const map: NativeThreadMap = {
      'claude-sdk': {
        nativeSessionId: 'c1',
        lastSyncedTurnSeq: 2,
        updatedAt: '2026-12-06T10:00:00.000Z',
      },
      'agy-acp': {
        nativeSessionId: 'a1',
        lastSyncedTurnSeq: 4,
        updatedAt: '2026-12-06T10:02:00.000Z',
      },
      'system-codex': {
        nativeSessionId: 'x1',
        lastSyncedTurnSeq: 3,
        updatedAt: '2026-12-06T10:01:00.000Z',
      },
    };

    const pruned = invalidateNativeCursorsAfterRewind(map, 2);
    expect(Object.keys(pruned)).toEqual(['claude-sdk']);
    expect(pruned['claude-sdk']?.nativeSessionId).toBe('c1');
    expect(pruned['agy-acp']).toBeUndefined();
    expect(pruned['system-codex']).toBeUndefined();

    const updated = mergeNativeThreadCursor(
      pruned,
      'agy-acp',
      'a2',
      3,
      '2026-12-06T10:05:00.000Z',
    );
    expect(updated['agy-acp']?.nativeSessionId).toBe('a2');
  });

  it('projects SessionMessage[] into TranscriptTurnRecord[] with tools and attachments', () => {
    const messages: ProjectableSessionMessage[] = [
      {
        id: 'm1',
        role: 'user',
        content: 'Please inspect the screenshot',
        timestamp: '2026-12-06T10:00:00.000Z',
        attachments: [
          {
            id: 'att-1',
            name: 'ui.png',
            mimeType: 'image/png',
            path: '/tmp/att/ui.png',
          },
        ],
      },
      {
        id: 'm2',
        role: 'assistant',
        content: [
          { type: 'tool_use', tool: { name: 'Read', inputJson: '{"file_path":"src/App.tsx"}' } },
          { type: 'text', text: 'Looks aligned.' },
        ],
        timestamp: '2026-12-06T10:00:05.000Z',
      },
    ];

    const records = projectTranscriptFromSessionMessages(messages);
    expect(records).toHaveLength(1);
    expect(records[0].turnSeq).toBe(1);
    expect(records[0].userText).toBe('Please inspect the screenshot');
    expect(records[0].assistantText).toBe('Looks aligned.');
    expect(records[0].attachments).toEqual([
      { name: 'ui.png', mimeType: 'image/png', localPath: '/tmp/att/ui.png' },
    ]);
    expect(records[0].toolSummaries).toEqual([
      { toolName: 'Read', summary: 'src/App.tsx' },
    ]);
  });
});
