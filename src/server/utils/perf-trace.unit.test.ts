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
