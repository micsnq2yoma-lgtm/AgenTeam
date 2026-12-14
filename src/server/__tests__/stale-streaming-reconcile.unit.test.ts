import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ home: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => state.home || actual.homedir(),
  };
});

async function seedStaleV2Session(): Promise<{ sessionId: string; filePath: string }> {
  const {
    createSession,
    activateSessionTranscript,
    releaseSessionTranscriptForBinding,
  } = await import('../SessionStore');
  const created = await createSession('/work/team');
  const sessionId = created.id;
  const transcript = await activateSessionTranscript(sessionId);
  expect(transcript).toBeDefined();
  transcript!.writer.observe({
    kind: 'turn-update',
    turn: {
      id: 'turn-1',
      rootUserMessageId: 'msg-user-1',
      status: 'running',
      startedAt: '2026-12-12T10:00:01.000Z',
    },
  });
  transcript!.writer.observe({
    kind: 'message-create',
    message: {
      id: 'msg-assistant-1',
      role: 'assistant',
      turnId: 'turn-1',
      transcriptState: 'streaming',
      timestamp: '2026-12-12T10:00:01.000Z',
      content: [
        { id: 'blk-text-1', type: 'text', text: 'partial output', isComplete: false },
        {
          id: 'blk-tool-1',
          type: 'tool_use',
          tool: {
            id: 'tool-1',
            name: 'Bash',
            input: { command: 'sleep 900' },
            isLoading: true,
          },
        },
      ],
    },
  });
  expect(await transcript!.writer.flush()).toBe(true);
  await releaseSessionTranscriptForBinding(sessionId);
  return {
    sessionId,
    filePath: join(state.home, '.agenteam', 'sessions-v2', `${sessionId}.jsonl`),
  };
}

describe('SessionStore cold stale-streaming reconciliation', () => {
  beforeAll(() => {
    state.home = mkdtempSync(join(tmpdir(), 'agenteam-stale-reconcile-'));
    mkdirSync(join(state.home, '.agenteam'), { recursive: true });
    vi.resetModules();
  });

  afterAll(() => {
    if (state.home) rmSync(state.home, { recursive: true, force: true });
  });

  it('reconciles unopened stale running/streaming V2 transcripts to interrupted while skipping excluded active sessions', async () => {
    const stale = await seedStaleV2Session();
    const active = await seedStaleV2Session();

    const { finalizeStaleStreamingTranscripts, finalizeStaleStreamingTranscript } = await import(
      '../SessionStore'
    );
    const { readTranscriptFile } = await import('../session-transcript/file');

    const staleBefore = await readTranscriptFile(stale.filePath, stale.sessionId);
    expect(staleBefore.projection.turns.get('turn-1')?.status).toBe('running');
    expect(staleBefore.projection.messages.get('msg-assistant-1')?.transcriptState).toBe('streaming');

    const reconciled = await finalizeStaleStreamingTranscripts([active.sessionId]);
    expect(reconciled).toEqual([stale.sessionId]);

    // Stale session is finalized on disk to interrupted.
    const staleAfter = await readTranscriptFile(stale.filePath, stale.sessionId);
    const staleTurn = staleAfter.projection.turns.get('turn-1');
    const staleMsg = staleAfter.projection.messages.get('msg-assistant-1');
    expect(staleTurn?.status).toBe('interrupted');
    expect(staleMsg?.transcriptState).toBe('interrupted');
    expect(Array.isArray(staleMsg?.content)).toBe(true);
    const blocks = staleMsg?.content as Array<Record<string, unknown>>;
    expect(blocks[0]?.isComplete).toBe(true);
    const tool = blocks[1]?.tool as Record<string, unknown>;
    expect(tool?.isLoading).toBe(false);
    expect(tool?.isError).toBe(true);
    expect((tool?.resultMeta as Record<string, unknown>)?.status).toBe('interrupted');

    // Second pass is a no-op (zero unnecessary disk writes).
    expect(await finalizeStaleStreamingTranscript(stale.sessionId)).toBe(false);

    // Excluded active/resuming session was untouched.
    const activeAfter = await readTranscriptFile(active.filePath, active.sessionId);
    expect(activeAfter.projection.turns.get('turn-1')?.status).toBe('running');
    expect(activeAfter.projection.messages.get('msg-assistant-1')?.transcriptState).toBe(
      'streaming',
    );
  });

  it('skips transcripts held by an active cross-process write lease (lingering SessionSidecar protection)', async () => {
    const leased = await seedStaleV2Session();
    const {
      acquireCrossProcessSessionWriteLease,
      releaseCrossProcessSessionWriteLease,
      finalizeStaleStreamingTranscriptWithDisposition,
    } = await import('../SessionStore');
    const { readTranscriptFile } = await import('../session-transcript/file');

    // Simulate a live lingering SessionSidecar process holding the write lease.
    expect(acquireCrossProcessSessionWriteLease(leased.sessionId, process.pid)).toBe(true);
    try {
      const disposition = await finalizeStaleStreamingTranscriptWithDisposition(leased.sessionId);
      expect(disposition).toBe('skipped_leased');

      const untouched = await readTranscriptFile(leased.filePath, leased.sessionId);
      expect(untouched.projection.turns.get('turn-1')?.status).toBe('running');
    } finally {
      releaseCrossProcessSessionWriteLease(leased.sessionId, process.pid);
    }

    // Once the lingering process releases its lease, reconciliation proceeds cleanly.
    const afterRelease = await finalizeStaleStreamingTranscriptWithDisposition(leased.sessionId);
    expect(afterRelease).toBe('reconciled');
  });

  it('recovers from corrupt or truncated .write.lock files instead of sticking permanently in skipped_leased', async () => {
    const corruptLocked = await seedStaleV2Session();
    const lockPath = join(state.home, '.agenteam', 'sessions-v2', `${corruptLocked.sessionId}.write.lock`);
    writeFileSync(lockPath, '{truncated-json', 'utf8');

    const { finalizeStaleStreamingTranscriptWithDisposition } = await import('../SessionStore');
    const disposition = await finalizeStaleStreamingTranscriptWithDisposition(corruptLocked.sessionId);
    expect(disposition).toBe('reconciled');
  });

  it('paginates across 70 stale streaming sessions + 3 excluded active sessions with deterministic nextCursor continuation (ISS-022 R-15)', async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), 'agenteam-stale-pagination-'));
    const prevDataDir = process.env.AGENTEAM_DATA_DIR;
    const prevConfigDir = process.env.AGENTEAM_CONFIG_DIR;
    const prevHome = process.env.AGENTEAM_HOME;
    const prevSandbox = process.env.AGENTEAM_QA_SANDBOX;

    delete process.env.AGENTEAM_CONFIG_DIR;
    delete process.env.AGENTEAM_HOME;
    delete process.env.AGENTEAM_QA_SANDBOX;
    process.env.AGENTEAM_DATA_DIR = isolatedDir;

    try {
      const {
        createSession,
        activateSessionTranscript,
        releaseSessionTranscriptForBinding,
        finalizeStaleStreamingTranscriptsWithDispositions,
        MAX_RECONCILE_STALE_BATCH,
      } = await import('../SessionStore');
      const { readTranscriptFile } = await import('../session-transcript/file');

      const seedInIsolatedDir = async (): Promise<{ sessionId: string; filePath: string }> => {
        const created = await createSession('/work/pagination-team');
        const sessionId = created.id;
        const transcript = await activateSessionTranscript(sessionId);
        expect(transcript).toBeDefined();
        transcript!.writer.observe({
          kind: 'turn-update',
          turn: {
            id: 'turn-1',
            rootUserMessageId: 'msg-user-1',
            status: 'running',
            startedAt: '2026-12-14T10:00:01.000Z',
          },
        });
        transcript!.writer.observe({
          kind: 'message-create',
          message: {
            id: 'msg-assistant-1',
            role: 'assistant',
            turnId: 'turn-1',
            transcriptState: 'streaming',
            timestamp: '2026-12-14T10:00:01.000Z',
            content: [{ id: 'blk-text-1', type: 'text', text: 'in-flight output', isComplete: false }],
          },
        });
        expect(await transcript!.writer.flush()).toBe(true);
        await releaseSessionTranscriptForBinding(sessionId);
        return {
          sessionId,
          filePath: join(isolatedDir, 'sessions-v2', `${sessionId}.jsonl`),
        };
      };

      const staleSessions: Array<{ sessionId: string; filePath: string }> = [];
      for (let i = 0; i < 70; i += 1) {
        staleSessions.push(await seedInIsolatedDir());
      }
      const activeSessions: Array<{ sessionId: string; filePath: string }> = [];
      for (let i = 0; i < 3; i += 1) {
        activeSessions.push(await seedInIsolatedDir());
      }
      const excludedIds = activeSessions.map((s) => s.sessionId);

      // Page 1: processes first 64 non-excluded sessions, returns truncated: true, nextCursor: 64.
      const page1 = await finalizeStaleStreamingTranscriptsWithDispositions(
        excludedIds,
        MAX_RECONCILE_STALE_BATCH,
        0,
      );
      expect(page1.reconciledSessionIds).toHaveLength(64);
      expect(page1.truncated).toBe(true);
      expect(page1.nextCursor).toBe(64);
      for (const activeId of excludedIds) {
        expect(page1.dispositions[activeId]).toBe('skipped_excluded');
      }

      // Page 2: continues at cursor 64, reconciles remaining 6, returns truncated: false, nextCursor: null.
      const page2 = await finalizeStaleStreamingTranscriptsWithDispositions(
        excludedIds,
        MAX_RECONCILE_STALE_BATCH,
        page1.nextCursor!,
      );
      expect(page2.reconciledSessionIds).toHaveLength(6);
      expect(page2.truncated).toBe(false);
      expect(page2.nextCursor).toBeNull();

      // Combined reconciled IDs equal exact 70 stale sessions with zero duplicates.
      const combined = new Set([...page1.reconciledSessionIds, ...page2.reconciledSessionIds]);
      expect(combined.size).toBe(70);
      for (const stale of staleSessions) {
        expect(combined.has(stale.sessionId)).toBe(true);
        const onDisk = await readTranscriptFile(stale.filePath, stale.sessionId);
        expect(onDisk.projection.turns.get('turn-1')?.status).toBe('interrupted');
        expect(onDisk.projection.messages.get('msg-assistant-1')?.transcriptState).toBe('interrupted');
      }

      // All 3 excluded active sessions remain untouched on disk.
      for (const active of activeSessions) {
        expect(combined.has(active.sessionId)).toBe(false);
        const onDisk = await readTranscriptFile(active.filePath, active.sessionId);
        expect(onDisk.projection.turns.get('turn-1')?.status).toBe('running');
        expect(onDisk.projection.messages.get('msg-assistant-1')?.transcriptState).toBe('streaming');
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
      else process.env.AGENTEAM_DATA_DIR = prevDataDir;
      if (prevConfigDir === undefined) delete process.env.AGENTEAM_CONFIG_DIR;
      else process.env.AGENTEAM_CONFIG_DIR = prevConfigDir;
      if (prevHome === undefined) delete process.env.AGENTEAM_HOME;
      else process.env.AGENTEAM_HOME = prevHome;
      if (prevSandbox === undefined) delete process.env.AGENTEAM_QA_SANDBOX;
      else process.env.AGENTEAM_QA_SANDBOX = prevSandbox;
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });
});
