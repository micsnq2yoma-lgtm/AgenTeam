import { afterEach, describe, expect, it, vi } from 'vitest';

import { emitPerfTrace } from './perf-trace';

describe('server perf-trace', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('stamps host appVersion and process pid on emitted perf lines', () => {
    vi.stubEnv('AGENTEAM_APP_VERSION', '0.8.11');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    emitPerfTrace({
      trace: 'sidecar_boot',
      phase: 'deferred_init_done',
      durationMs: 12.345,
      status: 'ok',
      detail: { port: 31415 },
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = String(logSpy.mock.calls[0]?.[0] ?? '');
    expect(line).toContain('[perf] trace=sidecar_boot phase=deferred_init_done');
    expect(line).toContain('appVersion=0.8.11');
    expect(line).toContain(`pid=${process.pid}`);
    expect(line).toContain('durationMs=12.345 status=ok detail.port=31415');
  });
});

it.each(['prompt_dispatched', 'first_text_delta', 'process_spawn', 'handshake'])('limits %s to timing and runtime metadata', phase => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    emitPerfTrace({ trace: 'turn', phase, runtime: 'codex', durationMs: 12, sessionId: 'private', requestId: 'private', detail: { prompt: 'private' } });
    expect(log.mock.calls[0][0]).toContain('durationMs=12');
    expect(log.mock.calls[0][0]).not.toContain('private');
  } finally { log.mockRestore(); }
});
