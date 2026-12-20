import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  applyUpdaterSnapshot,
  createInitialUpdateCoordinatorState,
  createInitialUpdaterSnapshot,
  isStrictlyNewerVersion,
  isUpdaterSnapshot,
  selectUpdaterSurface,
  UpdaterCoordinator,
  updaterErrorCopyKey,
  useUpdater,
  type UpdaterCoordinatorPort,
  type UpdaterSnapshot,
} from './useUpdater';

const mocks = vi.hoisted(() => ({ platform: 'linux-x86_64', invoke: vi.fn(), listen: vi.fn(), relaunch: vi.fn() }));
vi.mock('@/identity/deviceIdentity', () => ({ getPlatform: () => mocks.platform }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.4.17') }));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: mocks.listen }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/debug', () => ({ isDebugMode: () => false }));
vi.mock('@/analytics', () => ({ track: vi.fn() }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

// ---------------------------------------------------------------------------
// Legacy host filesystem tests (old host lacks the coordinator commands).
// ---------------------------------------------------------------------------

it('Linux deb never checks, downloads, subscribes, or restarts for an update', async () => {
  mocks.platform = 'linux-x86_64';
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
    expect(await result.current.checkForUpdate()).toBe('error');
    expect(await result.current.restartAndUpdate()).toBe('blocked');
  });
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.listen).not.toHaveBeenCalled();
  expect(mocks.relaunch).not.toHaveBeenCalled();
  expect(result.current.updateReady).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  unmount();
});

it.each(['darwin-aarch64', 'windows-x86_64'])('keeps background updates on %s', async platform => {
  mocks.platform = platform;
  vi.useFakeTimers();
  const { unmount } = renderHook(() => useUpdater());
  await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
  expect(mocks.invoke).toHaveBeenCalledWith('check_and_download_update');
  expect(mocks.listen).toHaveBeenCalled();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([null, '0.6.2'])('uses the native candidate version for a manual Windows check (%s)', async version => {
  mocks.platform = 'windows-x86_64';
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'check_available_update_version') return version;
    return command === 'check_and_download_update' ? true : null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe(version ? 'ready' : 'up-to-date');
    });
    expect(mocks.invoke).toHaveBeenCalledWith('check_available_update_version');
    expect(result.current.updateReady).toBe(Boolean(version));
    expect(result.current.updateVersion).toBe(version);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('does not log the expected development updater rejection as an error', async () => {
  mocks.platform = 'darwin-aarch64';
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'check_and_download_update') throw 'UPDATER_DISABLED_IN_DEVELOPMENT';
    return null;
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.useFakeTimers();
  const { unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
    expect(error).not.toHaveBeenCalled();
  } finally { unmount(); error.mockRestore(); mocks.invoke.mockReset(); }
});

it('gracefully degrades to legacy commands when updater_get_state is missing', async () => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') throw new Error('Command updater_get_state not found');
    if (command === 'check_available_update_version') return null;
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(listeners.has('updater:ready-to-restart')).toBe(true);
    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe('up-to-date');
    });
  } finally { unmount(); mocks.invoke.mockReset(); }
});

// ---------------------------------------------------------------------------
// Exact contract helpers and pure coordinator behavior.
// ---------------------------------------------------------------------------

function makeSnapshot(overrides: Partial<UpdaterSnapshot> = {}): UpdaterSnapshot {
  return createInitialUpdaterSnapshot({
    sequence: 1,
    operationId: 'op-1',
    runningVersion: '0.8.14',
    channelHeadVersion: '0.8.14',
    updatedAt: '2026-12-15T00:00:00Z',
    ...overrides,
  });
}

function captureListeners() {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  mocks.listen.mockImplementation((name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return Promise.resolve(() => { listeners.delete(name); });
  });
  return listeners;
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

function makePort(
  initial: UpdaterSnapshot,
  overrides: Partial<UpdaterCoordinatorPort> = {},
): UpdaterCoordinatorPort {
  return {
    readSnapshot: vi.fn(async () => initial),
    setChannel: vi.fn(async (channel) => makeSnapshot({
      sequence: initial.sequence + 1,
      operationId: null,
      selectedChannel: channel,
      channel,
      phase: 'idle',
      eligible: initial.eligible,
    })),
    checkNow: vi.fn(async () => initial),
    installReady: vi.fn(async (): Promise<{ started: true }> => ({ started: true })),
    ...overrides,
  };
}

it('validates strict three-part SemVer and never treats prereleases or equal versions as newer', () => {
  expect(isStrictlyNewerVersion('0.8.16', '0.8.14')).toBe(true);
  expect(isStrictlyNewerVersion('0.8.10', '0.8.9')).toBe(true);
  expect(isStrictlyNewerVersion('1.0.0', '0.9.9')).toBe(true);
  expect(isStrictlyNewerVersion('0.8.14', '0.8.14')).toBe(false);
  expect(isStrictlyNewerVersion('0.8.14', '0.8.15')).toBe(false);
  expect(isStrictlyNewerVersion('0.8.16-beta.1', '0.8.14')).toBe(false);
  expect(isStrictlyNewerVersion('0.8.16+build', '0.8.14')).toBe(false);
});

it('accepts only complete snapshots and only strictly newer sequences', () => {
  const base = makeSnapshot({ sequence: 5 });
  expect(isUpdaterSnapshot(base)).toBe(true);
  expect(isUpdaterSnapshot({ ...base, phase: 'preparing' })).toBe(false);
  expect(isUpdaterSnapshot({ ...base, errorCode: 'REVOKED' })).toBe(true);
  expect(isUpdaterSnapshot({ ...base, errorCode: 'REVOKED_BAD' })).toBe(false);
  expect(isUpdaterSnapshot({ ...base, progress: { downloadedBytes: 1, totalBytes: 2 } })).toBe(true);
  expect(isUpdaterSnapshot(null)).toBe(false);

  const initial = createInitialUpdateCoordinatorState();
  const applied = applyUpdaterSnapshot(initial, base, { startup: false });
  expect(applied.snapshot.sequence).toBe(5);
  expect(applyUpdaterSnapshot(applied, { ...base, phase: 'ready' }, { startup: false })).toBe(applied);
  expect(applyUpdaterSnapshot(applied, { ...base, sequence: 4, phase: 'ready' }, { startup: false })).toBe(applied);
  const newer = applyUpdaterSnapshot(applied, { ...base, sequence: 6, phase: 'downloading' }, { startup: false });
  expect(newer.snapshot.sequence).toBe(6);
  expect(newer.snapshot.phase).toBe('downloading');
});

it('maps every updater error code to the exact short copy key', () => {
  expect(updaterErrorCopyKey('REVOKED')).toBe('about.errorRevoked');
  expect(updaterErrorCopyKey('INTEGRITY_ERROR')).toBe('about.errorIntegrity');
  expect(updaterErrorCopyKey('OFFLINE')).toBe('about.errorOffline');
  expect(updaterErrorCopyKey('SERVER_ERROR')).toBe('about.errorServer');
  expect(updaterErrorCopyKey('EGRESS_BLOCKED')).toBe('about.errorEgressBlocked');
  expect(updaterErrorCopyKey('VERSION_MISMATCH')).toBe('about.errorVersionMismatch');
  expect(updaterErrorCopyKey('BETA_NOT_ELIGIBLE')).toBeNull();
  expect(updaterErrorCopyKey('UNAUTHORIZED')).toBeNull();
  expect(updaterErrorCopyKey(null)).toBeNull();
});

it.each(['OFFLINE', 'SERVER_ERROR', 'EGRESS_BLOCKED', 'VERSION_MISMATCH'] as const)(
  'keeps a background check %s failure silent while retaining the raw code',
  async errorCode => {
    const failed = makeSnapshot({ sequence: 2, phase: 'error', errorCode });
    const checkNow = vi.fn(async () => failed);
    const coordinator = new UpdaterCoordinator(makePort(makeSnapshot({ sequence: 1 }), { checkNow }));
    await coordinator.start();
    try {
      await coordinator.checkNow();
      const surface = selectUpdaterSurface(coordinator.getState());
      expect(surface.errorCode).toBe(errorCode);
      expect(surface.errorCopyKey).toBeNull();
    } finally {
      coordinator.dispose();
    }
  },
);

it.each([
  ['REVOKED', 'about.errorRevoked'],
  ['INTEGRITY_ERROR', 'about.errorIntegrity'],
] as const)('keeps a background check %s failure visible as high-priority copy', async (errorCode, copyKey) => {
  const failed = makeSnapshot({ sequence: 2, phase: 'error', errorCode });
  const checkNow = vi.fn(async () => failed);
  const coordinator = new UpdaterCoordinator(makePort(makeSnapshot({ sequence: 1 }), { checkNow }));
  await coordinator.start();
  try {
    await coordinator.checkNow();
    const surface = selectUpdaterSurface(coordinator.getState());
    expect(surface.errorCode).toBe(errorCode);
    expect(surface.errorCopyKey).toBe(copyKey);
  } finally {
    coordinator.dispose();
  }
});

it('exposes manual check failures with their exact code and clears stale errors immediately on retry', async () => {
  const failed = makeSnapshot({ sequence: 2, phase: 'error', errorCode: 'OFFLINE' });
  let resolveRetry!: (snapshot: UpdaterSnapshot) => void;
  const checkNow = vi.fn()
    .mockResolvedValueOnce(failed)
    .mockImplementationOnce(() => new Promise<UpdaterSnapshot>(resolve => { resolveRetry = resolve; }));
  const coordinator = new UpdaterCoordinator(makePort(makeSnapshot({ sequence: 1 }), { checkNow }));
  await coordinator.start();
  try {
    await coordinator.checkNow({ manual: true });
    const shown = selectUpdaterSurface(coordinator.getState());
    expect(shown.errorCode).toBe('OFFLINE');
    expect(shown.errorCopyKey).toBe('about.errorOffline');

    const retry = coordinator.checkNow({ manual: true });
    const during = selectUpdaterSurface(coordinator.getState());
    expect(during.errorCode).toBeNull();
    expect(during.errorCopyKey).toBeNull();

    resolveRetry(makeSnapshot({ sequence: 3, phase: 'idle' }));
    await retry;
    expect(selectUpdaterSurface(coordinator.getState()).errorCopyKey).toBeNull();
  } finally {
    coordinator.dispose();
  }
});

it('never exposes a channel selector even with stale eligibility', () => {
  const state = applyUpdaterSnapshot(createInitialUpdateCoordinatorState(),
    makeSnapshot({ eligible: true }), { startup: true });
  expect(selectUpdaterSurface(state).showChannelControl).toBe(false);
});

it('only renders topbar and startup prompt from a valid ready binding at startup', async () => {
  const stableReady = makeSnapshot({
    sequence: 1,
    operationId: 'op-stable',
    selectedChannel: 'stable',
    channel: 'stable',
    eligible: true,
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-stable-1',
    generation: 0,
  });
  const coordinator = new UpdaterCoordinator(makePort(stableReady));
  await coordinator.start();

  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    showChannelControl: false,
    selectedChannel: 'stable',
    channel: 'stable',
    topbarUpdateVisible: true,
    startupPromptVisible: true,
    readyVersion: '0.8.16',
    readyChannel: 'stable',
  });

  coordinator.dismissStartupPrompt();
  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    startupPromptVisible: false,
    topbarUpdateVisible: true,
  });
  coordinator.dispose();
});

it('does not show the startup prompt for an update that becomes ready after an idle startup', async () => {
  const idle = makeSnapshot({ sequence: 1, eligible: true });
  const coordinator = new UpdaterCoordinator(makePort(idle));
  await coordinator.start();
  expect(selectUpdaterSurface(coordinator.getState()).startupPromptVisible).toBe(false);

  coordinator.handleSnapshot(makeSnapshot({
    sequence: 2,
    operationId: 'op-runtime',
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-stable-1',
    generation: 0,
  }));
  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    topbarUpdateVisible: true,
    startupPromptVisible: false,
    readyVersion: '0.8.16',
  });
  coordinator.dispose();
});

it.each([
  ['channel mismatch', { selectedChannel: 'beta' as const, channel: 'stable' as const }],
  ['missing releaseId', { releaseId: null }],
  ['missing generation', { generation: null }],
  ['not strictly newer', { version: '0.8.14' }],
  ['older candidate', { version: '0.8.13' }],
  ['prerelease candidate', { version: '0.8.16-beta.1' }],
])('refuses to surface a ready snapshot with %s', async (_label, overrides) => {
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-ready',
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-1',
    generation: 0,
    ...overrides,
  });
  const coordinator = new UpdaterCoordinator(makePort(ready));
  await coordinator.start();
  expect(selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible).toBe(false);
  expect(selectUpdaterSurface(coordinator.getState()).startupPromptVisible).toBe(false);
  coordinator.dispose();
});

it('hides the ready surface when a newer snapshot changes generation for the same ready binding', async () => {
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-ready',
    selectedChannel: 'stable',
    channel: 'stable',
    eligible: true,
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-1',
    generation: 0,
  });
  const coordinator = new UpdaterCoordinator(makePort(ready));
  await coordinator.start();
  expect(selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible).toBe(true);

  coordinator.handleSnapshot({ ...ready, sequence: 2, generation: 5 });
  expect(selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible).toBe(false);
  expect(selectUpdaterSurface(coordinator.getState()).startupPromptVisible).toBe(false);
  coordinator.dispose();
});

it.each(['OFFLINE', 'SERVER_ERROR'] as const)('keeps verified stable Ready and notes after %s', errorCode => {
  const state = applyUpdaterSnapshot(createInitialUpdateCoordinatorState(), makeSnapshot({
    phase: 'ready', generation: 0, releaseId: 'stable-20', version: '0.8.20', operationId: null,
    notes: 'Release details', errorCode,
  }), { startup: true });
  expect(selectUpdaterSurface(state)).toMatchObject({
    topbarUpdateVisible: true, updateDownloading: false, updateNotes: 'Release details',
  });
});

it('filters events strictly by sequence and ignores cross-channel stale snapshots', async () => {
  const current = makeSnapshot({
    sequence: 10,
    operationId: 'op-stable',
    eligible: true,
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'downloading',
    version: '0.8.15',
  });
  const coordinator = new UpdaterCoordinator(makePort(current));
  await coordinator.start();

  coordinator.handleSnapshot({ ...current, sequence: 10, phase: 'ready', releaseId: 'rel', generation: 0 });
  expect(coordinator.getState().snapshot.phase).toBe('downloading');
  coordinator.handleSnapshot({ ...current, sequence: 9, phase: 'ready', releaseId: 'rel', generation: 0 });
  expect(coordinator.getState().snapshot.phase).toBe('downloading');

  coordinator.handleSnapshot(makeSnapshot({
    sequence: 11,
    operationId: 'op-beta',
    eligible: true,
    selectedChannel: 'beta',
    channel: 'beta',
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-beta',
    generation: 2,
  }));
  expect(coordinator.getState().snapshot.channel).toBe('stable');
  expect(selectUpdaterSurface(coordinator.getState()).downloadingVersion).toBe('0.8.15');
  coordinator.dispose();
});

it('refuses beta switching without eligibility and preserves expiry states as short copy only', async () => {
  const standard = makeSnapshot({
    sequence: 1,
    operationId: null,
    eligible: false,
    selectedChannel: 'stable',
    channel: 'stable',
  });
  const port = makePort(standard);
  const coordinator = new UpdaterCoordinator(port);
  await coordinator.start();

  await coordinator.switchChannel('beta');
  expect(port.setChannel).not.toHaveBeenCalled();
  expect(coordinator.getState().snapshot.selectedChannel).toBe('stable');
  expect(selectUpdaterSurface(coordinator.getState()).showChannelControl).toBe(false);
  coordinator.dispose();
});

it('maps failed checks to short copy without scheduling automatic retries', async () => {
  const failed = makeSnapshot({
    sequence: 2,
    eligible: false,
    phase: 'error',
    errorCode: 'REVOKED',
  });
  const checkNow = vi.fn(async () => failed);
  const coordinator = new UpdaterCoordinator(makePort(makeSnapshot({ sequence: 1 }), { checkNow }));
  await coordinator.start();
  vi.useFakeTimers();
  try {
    await coordinator.checkNow();
    expect(checkNow).toHaveBeenCalledTimes(1);
    expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
      errorCode: 'REVOKED',
      errorCopyKey: 'about.errorRevoked',
      topbarUpdateVisible: false,
    });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(checkNow).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    coordinator.dispose();
  }
});

it('computes downloading progress percent from byte counters and reports ahead-of-channel truthfully', async () => {
  const downloading = makeSnapshot({
    sequence: 2,
    phase: 'downloading',
    version: '0.8.16',
    progress: { downloadedBytes: 51, totalBytes: 200 },
  });
  const state = applyUpdaterSnapshot(createInitialUpdateCoordinatorState(), downloading, { startup: false });
  expect(selectUpdaterSurface(state).progressPercent).toBe(26);
  expect(selectUpdaterSurface(state).downloadingVersion).toBe('0.8.16');

  const ahead = applyUpdaterSnapshot(createInitialUpdateCoordinatorState(), makeSnapshot({
    sequence: 3,
    runningVersion: '0.8.15',
    channelHeadVersion: '0.8.14',
    phase: 'idle',
    version: null,
  }), { startup: false });
  const surface = selectUpdaterSurface(ahead);
  expect(surface.aheadOfChannel).toBe(true);
  expect(surface.topbarUpdateVisible).toBe(false);
  expect(surface.readyVersion).toBeNull();
});

// ---------------------------------------------------------------------------
// Hook transport against the exact commands/events.
// ---------------------------------------------------------------------------

it('detects the new host, subscribes to state-changed, and performs one atomic check', async () => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  const initial = makeSnapshot({ sequence: 1, eligible: true });
  const downloading = makeSnapshot({
    sequence: 2,
    operationId: 'op-check',
    eligible: true,
    phase: 'downloading',
    version: '0.8.16',
    progress: { downloadedBytes: 10, totalBytes: 100 },
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return initial;
    if (command === 'updater_check_for_update') return downloading;
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(listeners.has('updater:state-changed')).toBe(true);
    expect(listeners.has('updater:ready-to-restart')).toBe(false);
    expect(listeners.has('updater:download-started')).toBe(false);
    expect(result.current.updaterProtocol).toBe('coordinator');

    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe('downloading');
    });
    expect(mocks.invoke).toHaveBeenCalledWith('updater_check_for_update', { auto: false });
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_available_update_version');
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
    expect(result.current.updateDownloading).toBe(true);
    expect(result.current.updateProgress).toBe(10);
    expect(result.current.surface.downloadingVersion).toBe('0.8.16');
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('accepts only newer state-changed events and ignores legacy beta-ready events', async () => {
  mocks.platform = 'darwin-aarch64';
  const listeners = captureListeners();
  const initial = makeSnapshot({ sequence: 5, eligible: true });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return initial;
    if (command === 'check_pending_update') return '0.8.99';
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    const emit = (payload: UpdaterSnapshot) => act(async () => {
      listeners.get('updater:state-changed')?.({ payload });
      await Promise.resolve();
    });

    await emit(makeSnapshot({ sequence: 5, phase: 'ready', version: '0.8.16', releaseId: 'old', generation: 0 }));
    await emit(makeSnapshot({ sequence: 4, phase: 'ready', version: '0.8.16', releaseId: 'old', generation: 0 }));
    expect(result.current.updateReady).toBe(false);

    const readyBeta = makeSnapshot({
      sequence: 6,
      operationId: 'op-beta',
      eligible: true,
      selectedChannel: 'beta',
      channel: 'beta',
      phase: 'ready',
      version: '0.8.16',
      releaseId: 'rel-beta',
      generation: 3,
    });
    await emit(readyBeta);
    expect(result.current.updateReady).toBe(false);
    expect(result.current.updateChannel).toBe('stable');
    expect(result.current.updateVersion).toBeNull();
    expect(result.current.updateBetaAllowed).toBe(false);
    expect(result.current.pendingUpdateOnStartup).toBeNull();
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('shows the startup prompt only for an initially ready snapshot and keeps topbar after dismiss', async () => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-startup',
    eligible: true,
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-startup',
    generation: 0,
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return ready;
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(result.current.updateReady).toBe(true);
    expect(result.current.pendingUpdateOnStartup).toBe('0.8.16');
    expect(result.current.surface.startupPromptVisible).toBe(true);

    act(() => { result.current.dismissPendingUpdate(); });
    expect(result.current.pendingUpdateOnStartup).toBeNull();
    expect(result.current.updateReady).toBe(true);
    expect(result.current.surface.startupPromptVisible).toBe(false);
    expect(listeners.has('updater:state-changed')).toBe(true);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('does not contact old eligibility or channel commands even for previously eligible clients', async () => {
  mocks.platform = 'darwin-aarch64';
  captureListeners();
  mocks.invoke.mockResolvedValue(makeSnapshot({ eligible: true }));
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => {
      await result.current.setUpdateChannel('beta');
      expect(await result.current.checkEligibility()).toBeNull();
    });
    expect(mocks.invoke.mock.calls.map(([name]) => name)).toEqual(['updater_get_state']);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('installs ready packages through updater_install_ready and maps failures without redownload loops', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-stable',
    eligible: true,
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.16',
    releaseId: 'rel-stable',
    generation: 0,
  });
  const revoked = makeSnapshot({
    sequence: 2,
    operationId: 'op-install',
    eligible: true,
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'error',
    version: null,
    releaseId: null,
    generation: null,
    errorCode: 'REVOKED',
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return ready;
    if (command === 'updater_install_ready') throw new Error('REVOKED');
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'updater_get_state') return revoked;
      if (command === 'updater_install_ready') throw new Error('REVOKED');
      return null;
    });
    let outcome: string | undefined;
    await act(async () => { outcome = await result.current.restartAndUpdate(); });
    expect(outcome).toBe('revoked');
    expect(mocks.invoke).toHaveBeenCalledWith('updater_install_ready');
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'updater_check_for_update')).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith('install_pending_update');
    expect(result.current.updateErrorCode).toBe('REVOKED');
    expect(result.current.updateReady).toBe(false);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('returns started ok from updater_install_ready without waiting for process exit', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-ready',
    eligible: true,
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.15',
    releaseId: 'rel-stable',
    generation: 0,
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return ready;
    if (command === 'updater_install_ready') return { started: true };
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    let outcome: string | undefined;
    await act(async () => { outcome = await result.current.restartAndUpdate(); });
    expect(outcome).toBe('ok');
    expect(mocks.invoke).toHaveBeenCalledWith('updater_install_ready');
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('maps version mismatch and integrity failures to short retry copy with no auto re-check loop', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const ready = makeSnapshot({
    sequence: 1,
    operationId: 'op-ready',
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'ready',
    version: '0.8.15',
    releaseId: 'rel-stable',
    generation: 0,
  });
  const mismatch = makeSnapshot({
    sequence: 2,
    operationId: 'op-install',
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'error',
    errorCode: 'VERSION_MISMATCH',
    version: null,
    releaseId: null,
    generation: null,
  });
  let getStateCalls = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') {
      getStateCalls += 1;
      return getStateCalls === 1 ? ready : mismatch;
    }
    if (command === 'updater_install_ready') throw new Error('VERSION_MISMATCH');
    if (command === 'updater_check_for_update') return mismatch;
    return null;
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    let outcome: string | undefined;
    await act(async () => { outcome = await result.current.restartAndUpdate(); });
    expect(outcome).toBe('transient');
    expect(result.current.updateErrorCode).toBe('VERSION_MISMATCH');
    expect(result.current.surface.errorCopyKey).toBe('about.errorVersionMismatch');
    const afterInstall = mocks.invoke.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000); });
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'updater_check_for_update')).toBe(false);
    expect(mocks.invoke.mock.calls.length).toBe(afterInstall);
  } finally { unmount(); error.mockRestore(); vi.useRealTimers(); mocks.invoke.mockReset(); }
});

it('reports ahead-of-channel without claiming the latest stable version', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const ahead = makeSnapshot({
    sequence: 1,
    operationId: null,
    runningVersion: '0.8.15',
    channelHeadVersion: '0.8.14',
    selectedChannel: 'stable',
    channel: 'stable',
    phase: 'idle',
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return ahead;
    if (command === 'updater_check_for_update') return { ...ahead, sequence: 2 };
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    let checkResult: string | undefined;
    await act(async () => { checkResult = await result.current.checkForUpdate(); });
    expect(checkResult).toBe('ahead');
    expect(result.current.surface.aheadOfChannel).toBe(true);
    expect(result.current.updateReady).toBe(false);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

// ---------------------------------------------------------------------------
// Release notes, available phase, skip version, auto-check, session dismiss
// ---------------------------------------------------------------------------

it('accepts legacy coordinator snapshots missing notes, skippedVersion, and autoCheckEnabled', () => {
  const legacySnapshot = {
    sequence: 1,
    operationId: null,
    channelEpoch: 0,
    accountEpoch: 0,
    admissionEpoch: 0,
    selectedChannel: 'stable',
    channel: 'stable',
    eligible: false,
    phase: 'idle',
    runningVersion: '0.8.19',
    version: null,
    channelHeadVersion: null,
    releaseId: null,
    generation: null,
    errorCode: null,
    progress: null,
    updatedAt: '2026-12-16T00:00:00Z',
  };
  expect(isUpdaterSnapshot(legacySnapshot)).toBe(true);
  const next = applyUpdaterSnapshot(
    createInitialUpdateCoordinatorState(),
    legacySnapshot as unknown as UpdaterSnapshot,
  );
  expect(next.snapshot.notes).toBeNull();
  expect(next.snapshot.skippedVersion).toBeNull();
  expect(next.snapshot.autoCheckEnabled).toBe(true);
});

it('rejects snapshots with invalid types for notes, skippedVersion, or autoCheckEnabled', () => {
  const base = createInitialUpdaterSnapshot({ sequence: 1, runningVersion: '0.8.19' });
  expect(isUpdaterSnapshot({ ...base, notes: 123 })).toBe(false);
  expect(isUpdaterSnapshot({ ...base, skippedVersion: false })).toBe(false);
  expect(isUpdaterSnapshot({ ...base, autoCheckEnabled: 'yes' })).toBe(false);
});

it('exposes available phase, notes, and new IPC commands (download, skip, clearSkipped, setAutoCheck)', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const availableSnap = createInitialUpdaterSnapshot({
    sequence: 1,
    runningVersion: '0.8.19',
    phase: 'available',
    version: '0.8.20',
    notes: '### 新功能\n- 支持版本更新说明\n- 支持跳过此版本',
    skippedVersion: null,
    autoCheckEnabled: true,
  });
  const downloadingSnap = createInitialUpdaterSnapshot({
    sequence: 2,
    runningVersion: '0.8.19',
    phase: 'downloading',
    version: '0.8.20',
    notes: availableSnap.notes,
    progress: { downloadedBytes: 50, totalBytes: 100 },
    autoCheckEnabled: true,
  });
  const skippedSnap = createInitialUpdaterSnapshot({
    sequence: 3,
    runningVersion: '0.8.19',
    phase: 'idle',
    version: null,
    notes: null,
    skippedVersion: '0.8.20',
    autoCheckEnabled: true,
  });
  const clearedSnap = createInitialUpdaterSnapshot({
    sequence: 4,
    runningVersion: '0.8.19',
    phase: 'available',
    version: '0.8.20',
    notes: availableSnap.notes,
    skippedVersion: null,
    autoCheckEnabled: true,
  });
  const autoCheckOffSnap = createInitialUpdaterSnapshot({
    sequence: 5,
    runningVersion: '0.8.19',
    phase: 'available',
    version: '0.8.20',
    notes: availableSnap.notes,
    skippedVersion: null,
    autoCheckEnabled: false,
  });

  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === 'updater_get_state') return availableSnap;
    if (command === 'updater_download_available') return downloadingSnap;
    if (command === 'updater_skip_version') {
      expect(args).toEqual({ version: '0.8.20' });
      return skippedSnap;
    }
    if (command === 'updater_clear_skipped_version') return clearedSnap;
    if (command === 'updater_set_auto_check') {
      expect(args).toEqual({ enabled: false });
      return autoCheckOffSnap;
    }
    return null;
  });

  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(result.current.updatePhase).toBe('available');
    expect(result.current.updateAvailable).toBe(true);
    expect(result.current.updateReady).toBe(false);
    expect(result.current.updateVersion).toBe('0.8.20');
    expect(result.current.updateNotes).toContain('支持版本更新说明');
    expect(result.current.autoCheckEnabled).toBe(true);

    await act(async () => {
      await result.current.downloadAvailableUpdate();
    });
    expect(mocks.invoke).toHaveBeenCalledWith('updater_download_available');
    expect(result.current.updatePhase).toBe('downloading');
    expect(result.current.updateProgress).toBe(50);

    await act(async () => {
      await result.current.skipUpdateVersion('0.8.20');
    });
    expect(mocks.invoke).toHaveBeenCalledWith('updater_skip_version', { version: '0.8.20' });
    expect(result.current.skippedVersion).toBe('0.8.20');
    expect(result.current.updatePhase).toBe('idle');

    await act(async () => {
      await result.current.clearSkippedVersion();
    });
    expect(mocks.invoke).toHaveBeenCalledWith('updater_clear_skipped_version');
    expect(result.current.skippedVersion).toBeNull();
    expect(result.current.updatePhase).toBe('available');

    await act(async () => {
      await result.current.setAutoCheckEnabled(false);
    });
    expect(mocks.invoke).toHaveBeenCalledWith('updater_set_auto_check', { enabled: false });
    expect(result.current.autoCheckEnabled).toBe(false);
  } finally {
    unmount();
    mocks.invoke.mockReset();
  }
});

it('tracks sessionDismissedVersion in memory and clears it on higher version or manual check', async () => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  const v20 = createInitialUpdaterSnapshot({
    sequence: 1,
    runningVersion: '0.8.19',
    phase: 'available',
    version: '0.8.20',
    notes: '- fix',
  });
  const v21 = createInitialUpdaterSnapshot({
    sequence: 2,
    runningVersion: '0.8.19',
    phase: 'available',
    version: '0.8.21',
    notes: '- newer',
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return v20;
    if (command === 'updater_check_for_update') return { ...v21, sequence: 3 };
    return null;
  });

  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(result.current.sessionDismissedVersion).toBeNull();
    expect(result.current.surface.topbarPillVisible).toBe(true);

    act(() => {
      result.current.dismissUpdateForSession('0.8.20');
    });
    expect(result.current.sessionDismissedVersion).toBe('0.8.20');
    expect(result.current.surface.topbarPillVisible).toBe(false);
    // Settings -> About still sees updateAvailable=true
    expect(result.current.updateAvailable).toBe(true);

    // Higher version arrives -> auto-clears sessionDismissedVersion
    await act(async () => {
      listeners.get('updater:state-changed')?.({ payload: v21 });
    });
    expect(result.current.sessionDismissedVersion).toBeNull();
    expect(result.current.surface.topbarPillVisible).toBe(true);

    // Dismiss again, then manual check clears it
    act(() => {
      result.current.dismissUpdateForSession('0.8.21');
    });
    expect(result.current.sessionDismissedVersion).toBe('0.8.21');
    await act(async () => {
      await result.current.checkForUpdate();
    });
    expect(result.current.sessionDismissedVersion).toBeNull();
  } finally {
    unmount();
    mocks.invoke.mockReset();
  }
});

it('skips periodic background check when autoCheckEnabled is false', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const autoOff = createInitialUpdaterSnapshot({
    sequence: 1,
    runningVersion: '0.8.19',
    phase: 'idle',
    autoCheckEnabled: false,
  });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return autoOff;
    return null;
  });
  vi.useFakeTimers();
  const { unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(65 * 60 * 1000);
    });
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'updater_check_for_update')).toBe(false);
  } finally {
    unmount();
    vi.useRealTimers();
    mocks.invoke.mockReset();
  }
});

it('marks the 30-minute poll as automatic and the settings action as manual after a skip', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const skipped = makeSnapshot({ sequence: 1, phase: 'idle', skippedVersion: '0.8.20' });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state' || command === 'updater_check_for_update') return skipped;
    return null;
  });
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    const checks = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'updater_check_for_update');
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 1); });
    expect(checks()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(checks()).toEqual([['updater_check_for_update', { auto: true }]]);
    await act(async () => { await result.current.checkForUpdate(); });
    expect(checks()).toEqual([
      ['updater_check_for_update', { auto: true }],
      ['updater_check_for_update', { auto: false }],
    ]);
  } finally {
    unmount();
    vi.useRealTimers();
    mocks.invoke.mockReset();
  }
});

it.each(['darwin-aarch64', 'windows-x86_64'])('distinguishes cold and freshly verified ready on %s', async platform => {
  mocks.platform = platform;
  for (const cold of [true, false]) {
    captureListeners();
    const ready = makeSnapshot({ phase: 'ready', sequence: 3, version: '0.8.20', releaseId: 'stable-20',
      generation: 0, operationId: null, notes: 'Stable notes' });
    mocks.invoke.mockImplementation(async (name: string) =>
      name === 'updater_get_state' && !cold ? makeSnapshot() : ready);
    const { result, unmount } = renderHook(() => useUpdater());
    try {
      await flush();
      for (let i = 0; i < 2; i++) {
        await act(async () => { expect(await result.current.checkForUpdate()).toBe('ready'); });
        expect(result.current.updateReady).toBe(true);
        expect(result.current.surface.updateNotes).toBe('Stable notes');
      }
      expect(mocks.invoke.mock.calls.filter(([name]) => name === 'updater_check_for_update')).toHaveLength(cold ? 0 : 1);
      expect(mocks.invoke).not.toHaveBeenCalledWith('updater_download_available');
    } finally { unmount(); mocks.invoke.mockReset(); }
  }
});

it.each(['checking', 'authorizing', 'idle', 'downloading'] as const)('reports transfer only for an actual downloading phase (%s)', async phase => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const snapshot = makeSnapshot({ phase, version: '0.8.20' });
  mocks.invoke.mockResolvedValue(snapshot);
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => {
      const outcome = await result.current.checkForUpdate();
      expect(outcome === 'downloading').toBe(phase === 'downloading');
    });
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('ignores high-sequence beta residue and never invokes the obsolete switch', async () => {
  const port = makePort(makeSnapshot({ eligible: true }));
  const coordinator = new UpdaterCoordinator(port);
  await coordinator.start();
  await coordinator.switchChannel('beta');
  expect(port.setChannel).not.toHaveBeenCalled();
  coordinator.handleSnapshot(makeSnapshot({ channel: 'beta', selectedChannel: 'beta', sequence: 900,
    phase: 'downloading', version: '0.8.99', progress: { downloadedBytes: 4, totalBytes: 100 } }));
  coordinator.handleSnapshot(makeSnapshot({ sequence: 2, phase: 'available', version: '0.8.20' }));
  expect(coordinator.getState().snapshot.version).toBe('0.8.20');
});

it('coalesces same-tick checks and downloads and releases the lock after failure', async () => {
  const available = makeSnapshot({ sequence: 2, phase: 'available', version: '0.8.20' });
  const checkNow = vi.fn(async () => available);
  const downloadAvailable = vi.fn(async () => { throw new Error('OFFLINE'); });
  const coordinator = new UpdaterCoordinator(makePort(makeSnapshot(), { checkNow, downloadAvailable }));
  await coordinator.start();
  await Promise.all([coordinator.checkNow(), coordinator.checkNow()]);
  expect(checkNow).toHaveBeenCalledTimes(1);
  await Promise.all([coordinator.downloadAvailable(), coordinator.downloadAvailable()]);
  expect(downloadAvailable).toHaveBeenCalledTimes(1);
  await coordinator.downloadAvailable();
  expect(downloadAvailable).toHaveBeenCalledTimes(2);
});

it('legacy Ready query never starts a second transfer, even when the obsolete downloader would return false', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'check_available_update_version') return '0.8.20';
    if (command === 'check_and_download_update') return false;
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe('ready');
      expect(await result.current.checkForUpdate()).toBe('ready');
    });
    expect(result.current.updateReady).toBe(true);
    expect(result.current.updateDownloading).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('releases legacy progress after failure and ignores late progress after ready', async () => {
  mocks.platform = 'darwin-aarch64';
  const listeners = captureListeners();
  mocks.invoke.mockResolvedValue(null);
  const { result, unmount } = renderHook(() => useUpdater());
  const emit = (name: string, payload: unknown = { version: '0.8.20' }) =>
    act(() => { listeners.get('updater:' + name)?.({ payload }); });
  try {
    await flush();
    emit('download-started');
    emit('download-progress', 18);
    await act(async () => { expect(await result.current.checkForUpdate()).toBe('downloading'); });
    emit('download-failed');
    await act(async () => { expect(await result.current.checkForUpdate()).toBe('up-to-date'); });
    emit('download-started');
    emit('ready-to-restart');
    emit('download-progress', 1);
    expect(result.current.updateReady).toBe(true);
    expect(result.current.updateProgress).toBeNull();
    await act(async () => { expect(await result.current.checkForUpdate()).toBe('ready'); });
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it.each(['malformed', 'transport'])('does not start a legacy download when detection fails (%s)', async kind => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') {
      if (kind === 'transport') throw new Error('OFFLINE');
      return { ...makeSnapshot(), phase: 'paused' };
    }
    if (command === 'updater_check_for_update') return makeSnapshot({ sequence: 2 });
    return null;
  });
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
    await act(async () => { await result.current.checkForUpdate(); });
    const calls = mocks.invoke.mock.calls.map(([name]) => name);
    expect(calls).not.toContain('check_and_download_update');
    expect(calls).not.toContain('check_available_update_version');
    expect(calls).toContain('updater_check_for_update');
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('does not let a delayed exception mask a confirmed ready event', async () => {
  let reject!: (error: Error) => void;
  const request = new Promise<UpdaterSnapshot>((_, fail) => { reject = fail; });
  const coordinator = new UpdaterCoordinator(makePort(makeSnapshot(), { checkNow: () => request }));
  await coordinator.start();
  const check = coordinator.checkNow({ manual: true });
  coordinator.handleSnapshot(makeSnapshot({ sequence: 3, phase: 'ready', generation: 0,
    version: '0.8.20', releaseId: 'stable-20', operationId: null }));
  reject(new Error('OFFLINE'));
  await check;
  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    topbarUpdateVisible: true, errorCode: null, updateDownloading: false,
  });
});

it('releases a legacy transfer with no progress and rejects tagged beta events', async () => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  mocks.invoke.mockResolvedValue(null);
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    act(() => listeners.get('updater:download-started')?.({ payload: { version: '0.8.20' } }));
    expect(result.current.updateDownloading).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(result.current.updateDownloading).toBe(false);
    act(() => listeners.get('updater:ready-to-restart')?.({ payload: { version: '0.8.99', channel: 'beta' } }));
    expect(result.current.updateReady).toBe(false);
    await act(async () => { expect(await result.current.checkForUpdate()).toBe('up-to-date'); });
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it.each(['download-failed', 'ready-to-restart'])('releases legacy state independently on %s', async terminal => {
  mocks.platform = 'windows-x86_64';
  const listeners = captureListeners();
  mocks.invoke.mockImplementation(async (name: string) => name === 'check_and_download_update' ? false : null);
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(31 * 60 * 1000); });
    expect(mocks.invoke).toHaveBeenCalledWith('check_and_download_update');
    expect(result.current.updateDownloading).toBe(false);
    act(() => {
      const payload = { version: '0.8.20' };
      listeners.get('updater:download-started')?.({ payload });
      listeners.get('updater:download-progress')?.({ payload: 17 });
      listeners.get('updater:' + terminal)?.({ payload });
      listeners.get('updater:download-progress')?.({ payload: 88 });
    });
    expect(result.current.updateProgress).toBeNull();
    expect(result.current.updateDownloading).toBe(false);
    expect(result.current.updateReady).toBe(terminal === 'ready-to-restart');
    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe(terminal === 'ready-to-restart' ? 'ready' : 'up-to-date');
    });
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('ignores withdrawn or corrupt ready snapshots even when version and generation match', () => {
  for (const errorCode of ['REVOKED', 'INTEGRITY_ERROR', 'VERSION_MISMATCH'] as const) {
    const state = applyUpdaterSnapshot(createInitialUpdateCoordinatorState(), makeSnapshot({
      phase: 'ready', generation: 0, version: '0.8.20', releaseId: 'stable-20', errorCode,
    }), { startup: true });
    expect(selectUpdaterSurface(state).topbarUpdateVisible).toBe(false);
  }
});

it.each(['windows-x86_64', 'darwin-aarch64'])('restores only newer legacy packages on %s', async platform => {
  mocks.platform = platform;
  captureListeners();
  mocks.invoke.mockImplementation(async (name: string) => name === 'check_pending_update' ? '0.8.20' : null);
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    expect(result.current.pendingUpdateOnStartup).toBe('0.8.20');
    await act(async () => {
      expect(await result.current.checkForUpdate()).toBe('ready');
      await Promise.all([result.current.restartAndUpdate(), result.current.restartAndUpdate()]);
    });
    expect(mocks.invoke.mock.calls.filter(([name]) => name === 'install_pending_update')).toHaveLength(1);
    expect(mocks.invoke).not.toHaveBeenCalledWith('check_and_download_update');
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it.each([
  ['OFFLINE', 'offline', 'about.errorOffline'],
  ['SERVER_ERROR', 'server-error', 'about.errorServer'],
  ['EGRESS_BLOCKED', 'egress-blocked', 'about.errorEgressBlocked'],
  ['VERSION_MISMATCH', 'version-mismatch', 'about.errorVersionMismatch'],
] as const)('maps a manual check %s failure to its precise result, copy, and visible error code', async (errorCode, expectedResult, copyKey) => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const idle = makeSnapshot({ sequence: 1, phase: 'idle' });
  const failed = makeSnapshot({ sequence: 2, phase: 'error', errorCode });
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return idle;
    if (command === 'updater_check_for_update') return failed;
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    let checkResult: string | undefined;
    await act(async () => { checkResult = await result.current.checkForUpdate(); });
    expect(checkResult).toBe(expectedResult);
    expect(result.current.updateErrorCode).toBe(errorCode);
    expect(result.current.surface.errorCopyKey).toBe(copyKey);
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('keeps background periodic check failures silent and retries on the next interval', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const idle = makeSnapshot({ sequence: 1, phase: 'idle' });
  const offline = makeSnapshot({ sequence: 2, phase: 'error', errorCode: 'OFFLINE' });
  const recovered = makeSnapshot({ sequence: 3, phase: 'idle' });
  let checkCalls = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return idle;
    if (command === 'updater_check_for_update') {
      checkCalls += 1;
      return checkCalls === 1 ? offline : recovered;
    }
    return null;
  });
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
    expect(result.current.surface.errorCode).toBe('OFFLINE');
    expect(result.current.surface.errorCopyKey).toBeNull();
    expect(result.current.updateErrorCode).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60 * 1000); });
    expect(checkCalls).toBe(2);
    expect(result.current.updateErrorCode).toBeNull();
  } finally { unmount(); vi.useRealTimers(); mocks.invoke.mockReset(); }
});

it('clears the previous manual error immediately when a new manual check starts', async () => {
  mocks.platform = 'windows-x86_64';
  captureListeners();
  const idle = makeSnapshot({ sequence: 1, phase: 'idle' });
  const failed = makeSnapshot({ sequence: 2, phase: 'error', errorCode: 'SERVER_ERROR' });
  let resolveRetry!: (snapshot: UpdaterSnapshot) => void;
  let checkCalls = 0;
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'updater_get_state') return idle;
    if (command === 'updater_check_for_update') {
      checkCalls += 1;
      if (checkCalls === 1) return failed;
      return new Promise<UpdaterSnapshot>(resolve => { resolveRetry = resolve; });
    }
    return null;
  });
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    await act(async () => { await result.current.checkForUpdate(); });
    expect(result.current.updateErrorCode).toBe('SERVER_ERROR');
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.checkForUpdate(); });
    expect(result.current.updateErrorCode).toBeNull();
    expect(result.current.surface.errorCopyKey).toBeNull();
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(resolveRetry).toBeTypeOf('function');
      resolveRetry(makeSnapshot({ sequence: 3, phase: 'idle' }));
      await pending;
    });
    expect(result.current.updateErrorCode).toBeNull();
  } finally { unmount(); mocks.invoke.mockReset(); }
});

it('renews the legacy idle timeout only on increasing bytes with unknown total', async () => {
  mocks.platform = 'darwin-aarch64';
  const listeners = captureListeners();
  mocks.invoke.mockResolvedValue(null);
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useUpdater());
  try {
    await flush();
    act(() => listeners.get('updater:download-started')?.({ payload: { version: '0.8.20' } }));
    for (const downloaded of [10, 10]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
      act(() => listeners.get('updater:download-progress')?.({ payload: { downloaded, percent: null } }));
      expect(result.current.updateDownloading).toBe(true);
      expect(result.current.updateProgress).toBeNull();
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(21_000); });
    expect(result.current.updateDownloading).toBe(false);
  } finally { unmount(); mocks.invoke.mockReset(); }
});
