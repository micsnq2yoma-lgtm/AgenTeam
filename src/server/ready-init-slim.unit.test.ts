import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockLoadSessionTranscript = vi.fn();
const mockGetSessionMetadata = vi.fn();
const mockActivateSessionTranscript = vi.fn(async (_sessionId: string) => {});

vi.mock('./SessionStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionStore')>();
  return {
    ...actual,
    loadSessionTranscript: (sessionId: string) =>
      mockLoadSessionTranscript(sessionId),
    getSessionMetadata: (sessionId: string) => mockGetSessionMetadata(sessionId),
    activateSessionTranscript: (sessionId: string) =>
      mockActivateSessionTranscript(sessionId),
  };
});

describe('ISS-016 P1-4: /health/ready non-first-turn init slimming', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defers full transcript replay during external session startup restore and hydrates single-flight on demand', async () => {
    const externalSession = await import('./runtimes/external-session');

    mockGetSessionMetadata.mockReturnValue({
      id: 'ext-sess-1',
      agentDir: '/tmp/workspace',
      runtime: 'antigravity',
      runtimeSessionId: 'agy-thread-42',
      stats: { messageCount: 24, totalInputTokens: 0, totalOutputTokens: 0 },
      createdAt: '2026-12-12T00:00:00.000Z',
      lastActiveAt: '2026-12-12T00:00:00.000Z',
    });
    mockLoadSessionTranscript.mockResolvedValue({
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: 'hello',
          timestamp: '2026-12-12T00:00:00.000Z',
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'world',
          timestamp: '2026-12-12T00:00:01.000Z',
        },
      ],
      cursor: { format: 2, revision: 2 },
    });

    const restored = await externalSession.restoreExternalSessionState(
      'ext-sess-1',
      '/tmp/workspace',
      { type: 'desktop' },
      { deferTranscriptLoad: true },
    );
    expect(restored.success).toBe(true);

    // Crucial P1-4 invariant: /health/ready restore must NOT block on loadSessionTranscript.
    expect(mockLoadSessionTranscript).not.toHaveBeenCalled();

    // Concurrent on-demand hydration calls coalesce into a single disk read.
    await Promise.all([
      externalSession.ensureExternalSessionTranscriptLoaded('ext-sess-1'),
      externalSession.ensureExternalSessionTranscriptLoaded('ext-sess-1'),
    ]);
    expect(mockLoadSessionTranscript).toHaveBeenCalledTimes(1);
    expect(mockLoadSessionTranscript).toHaveBeenCalledWith('ext-sess-1');

    // Subsequent calls are no-ops once hydrated.
    await externalSession.ensureExternalSessionTranscriptLoaded('ext-sess-1');
    expect(mockLoadSessionTranscript).toHaveBeenCalledTimes(1);
  });

  it('keeps server startup /health/ready free of boot banner dynamic imports and enables deferred transcript load', () => {
    const indexSource = readFileSync(
      fileURLToPath(new URL('./index.ts', import.meta.url)),
      'utf-8',
    );
    const deferredInitStart = indexSource.indexOf('void runDeferredInit(');
    const deferredInitDone = indexSource.indexOf("phase: 'deferred_init_done'");
    expect(deferredInitStart).toBeGreaterThan(-1);
    expect(deferredInitDone).toBeGreaterThan(deferredInitStart);

    const readyGateSection = indexSource.slice(deferredInitStart, deferredInitDone);
    const postReadySection = indexSource.slice(deferredInitDone);

    // Both session init steps opt into deferred transcript loading before /health/ready.
    expect(readyGateSection).toContain('deferTranscriptLoad: true');
    // Boot banner dynamic import of builtin-mcp-registry is moved post-ready.
    expect(readyGateSection).not.toContain("import(\n              './tools/builtin-mcp-registry'");
    expect(postReadySection).toContain("import('./tools/builtin-mcp-registry')");
    // Post-ready background preloaders are wired after deferred_init_done.
    expect(postReadySection).toContain('scheduleBackgroundInitialTranscriptLoad()');
    expect(postReadySection).toContain('scheduleBackgroundExternalTranscriptLoad()');
  });
});
