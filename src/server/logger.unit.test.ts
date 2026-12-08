import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./UnifiedLogger', () => ({
  appendUnifiedLog: vi.fn(),
}));

const nativeConsole = {
  log: console.log,
  error: console.error,
  warn: console.warn,
  debug: console.debug,
};

afterEach(() => {
  console.log = nativeConsole.log;
  console.error = nativeConsole.error;
  console.warn = nativeConsole.warn;
  console.debug = nativeConsole.debug;
  vi.clearAllMocks();
  vi.resetModules();
});

describe('Node unified logger [perf] SSE routing', () => {
  it('keeps [perf] telemetry in the unified log but off the SSE chat:log stream', async () => {
    console.log = vi.fn();
    console.warn = vi.fn();
    console.error = vi.fn();
    console.debug = vi.fn();

    const send = vi.fn();
    const logger = await import('./logger');
    const { appendUnifiedLog } = await import('./UnifiedLogger');
    logger.initLogger(() => [{ send } as never]);

    console.log('[perf] trace=turn phase=capability_scan durationMs=1');
    console.log('ordinary line');

    expect(vi.mocked(appendUnifiedLog)).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('chat:log', expect.objectContaining({ message: 'ordinary line' }));
    expect(logger.getLogHistory().map((entry) => entry.message)).toEqual(['ordinary line']);

    logger.restoreConsole();
  });

  it('forwards [perf] lines when AGENTEAM_SSE_PERF_LOGS opts in', async () => {
    vi.stubEnv('AGENTEAM_SSE_PERF_LOGS', '1');
    console.log = vi.fn();
    console.warn = vi.fn();
    console.error = vi.fn();
    console.debug = vi.fn();

    const send = vi.fn();
    const logger = await import('./logger');
    logger.initLogger(() => [{ send } as never]);

    console.log('[perf] trace=turn phase=capability_scan durationMs=1');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('chat:log', expect.objectContaining({
      message: '[perf] trace=turn phase=capability_scan durationMs=1',
    }));

    logger.restoreConsole();
    vi.unstubAllEnvs();
  });
});

describe('Node unified logger stdio ownership', () => {
  it('persists patched WARN/ERROR once without mirroring them to raw stderr', async () => {
    const rawLog = vi.fn();
    const rawWarn = vi.fn();
    const rawError = vi.fn();
    const rawDebug = vi.fn();
    console.log = rawLog;
    console.warn = rawWarn;
    console.error = rawError;
    console.debug = rawDebug;

    const logger = await import('./logger');
    const { appendUnifiedLog } = await import('./UnifiedLogger');
    logger.initLogger(() => []);

    console.warn('one warning');
    console.error('one error');
    logger.sendLog('error', 'manual error');

    expect(rawWarn).not.toHaveBeenCalled();
    expect(rawError).not.toHaveBeenCalled();
    expect(vi.mocked(appendUnifiedLog)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(appendUnifiedLog).mock.calls.map(([entry]) => entry)).toEqual([
      expect.objectContaining({ level: 'warn', message: 'one warning' }),
      expect.objectContaining({ level: 'error', message: 'one error' }),
      expect.objectContaining({ level: 'error', message: 'manual error' }),
    ]);

    logger.restoreConsole();
  });
});
