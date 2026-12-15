import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createInitialUpdateSnapshot,
  selectUpdaterSurface,
  UpdaterCoordinator,
  useUpdater,
  type UpdateCoordinatorSnapshot,
  type UpdaterCoordinatorPort,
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
      expect(await result.current.checkForUpdate()).toBe(version ? 'downloading' : 'up-to-date');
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

function snapshot(overrides: Partial<UpdateCoordinatorSnapshot> = {}): UpdateCoordinatorSnapshot {
  return createInitialUpdateSnapshot(overrides);
}

function makePort(
  initial: UpdateCoordinatorSnapshot,
  overrides: Partial<UpdaterCoordinatorPort> = {},
): UpdaterCoordinatorPort {
  return {
    readSnapshot: vi.fn(async () => initial),
    setChannel: vi.fn(async (channel) => snapshot({
      ...initial,
      channel,
      epoch: initial.epoch + 1,
      phase: 'idle',
      operationId: null,
      version: null,
      progress: null,
      issue: null,
      startupPrompt: false,
    })),
    checkNow: vi.fn(async () => initial),
    installReady: vi.fn(async () => initial),
    ...overrides,
  };
}

it('hides topbar and startup prompt immediately when switching to stable while a beta ready package exists', async () => {
  const betaReady = snapshot({
    operationId: 'op-beta',
    epoch: 7,
    channel: 'beta',
    phase: 'ready',
    version: '0.8.16',
    betaAllowed: true,
    startupPrompt: true,
  });
  let resolveSwitch!: (value: UpdateCoordinatorSnapshot) => void;
  const setChannel = vi.fn(() => new Promise<UpdateCoordinatorSnapshot>((resolve) => {
    resolveSwitch = resolve;
  }));
  const port = makePort(betaReady, { setChannel });
  const coordinator = new UpdaterCoordinator(port);
  await coordinator.start();

  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    showChannelControl: true,
    topbarUpdateVisible: true,
    startupPromptVisible: true,
    readyVersion: '0.8.16',
    readyChannel: 'beta',
  });

  const switching = coordinator.switchChannel('stable');
  const optimistic = selectUpdaterSurface(coordinator.getState());
  expect(optimistic.channel).toBe('stable');
  expect(optimistic.topbarUpdateVisible).toBe(false);
  expect(optimistic.startupPromptVisible).toBe(false);
  expect(optimistic.readyVersion).toBeNull();
  expect(optimistic.showChannelControl).toBe(true);

  coordinator.handleEvent({
    operationId: 'op-beta',
    epoch: 7,
    channel: 'beta',
    phase: 'ready',
    version: '0.8.16',
    startupPrompt: true,
  });
  expect(selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible).toBe(false);

  resolveSwitch(snapshot({
    operationId: null,
    epoch: 8,
    channel: 'stable',
    phase: 'idle',
    betaAllowed: true,
  }));
  await switching;
  expect(coordinator.getState().pendingChannel).toBeNull();
  expect(coordinator.getState().snapshot.channel).toBe('stable');
  expect(setChannel).toHaveBeenCalledWith('stable');
  coordinator.dispose();
});

it('ignores cross-channel, expired-epoch, and mismatched-operation update events', async () => {
  const current = snapshot({
    operationId: 'op-stable',
    epoch: 4,
    channel: 'stable',
    phase: 'downloading',
    version: '0.8.15',
    betaAllowed: true,
  });
  const coordinator = new UpdaterCoordinator(makePort(current));
  await coordinator.start();

  coordinator.handleEvent({
    operationId: 'op-beta',
    epoch: 5,
    channel: 'beta',
    phase: 'ready',
    version: '0.8.16',
  });
  expect(coordinator.getState().snapshot.phase).toBe('downloading');
  expect(selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible).toBe(false);

  coordinator.handleEvent({
    operationId: 'op-stable',
    epoch: 3,
    channel: 'stable',
    phase: 'ready',
    version: '0.8.15',
  });
  expect(coordinator.getState().snapshot.phase).toBe('downloading');

  coordinator.handleEvent({
    operationId: 'op-other',
    epoch: 4,
    channel: 'stable',
    phase: 'ready',
    version: '0.8.15',
  });
  expect(coordinator.getState().snapshot.phase).toBe('downloading');

  coordinator.handleEvent({
    operationId: 'op-stable',
    epoch: 4,
    channel: 'stable',
    phase: 'ready',
    version: '0.8.15',
  });
  expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
    topbarUpdateVisible: true,
    readyVersion: '0.8.15',
    readyChannel: 'stable',
  });
  coordinator.dispose();
});

it.each([
  ['revoked', 'about.errorRevoked'],
  ['integrity', 'about.errorIntegrity'],
  ['transient', 'about.errorRetry'],
] as const)('maps %s to short copy %s without launching a retry loop', async (issue, copyKey) => {
  const failed = snapshot({
    operationId: 'op-1',
    epoch: 2,
    channel: 'stable',
    phase: 'idle',
    issue,
    betaAllowed: true,
  });
  const checkNow = vi.fn(async () => failed);
  const coordinator = new UpdaterCoordinator(makePort(failed, { checkNow }));
  await coordinator.start();
  vi.useFakeTimers();
  try {
    await coordinator.checkNow();
    expect(checkNow).toHaveBeenCalledTimes(1);
    expect(selectUpdaterSurface(coordinator.getState())).toMatchObject({
      issue,
      issueCopyKey: copyKey,
      topbarUpdateVisible: false,
    });
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(checkNow).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    coordinator.dispose();
  }
});

it('keeps channel control hidden without beta eligibility and refuses beta switch', async () => {
  const standard = snapshot({ operationId: null, epoch: 1, channel: 'stable', betaAllowed: false });
  const port = makePort(standard, { setChannel: vi.fn(async () => standard) });
  const coordinator = new UpdaterCoordinator(port);
  await coordinator.start();

  expect(selectUpdaterSurface(coordinator.getState()).showChannelControl).toBe(false);
  await coordinator.switchChannel('beta');
  expect(port.setChannel).not.toHaveBeenCalled();
  expect(coordinator.getState().snapshot.channel).toBe('stable');
  coordinator.dispose();
});

it('dismissing the startup prompt keeps the topbar update button available', async () => {
  const ready = snapshot({
    operationId: 'op-ready',
    epoch: 3,
    channel: 'beta',
    phase: 'ready',
    version: '0.8.16',
    startupPrompt: true,
    betaAllowed: true,
  });
  const coordinator = new UpdaterCoordinator(makePort(ready));
  await coordinator.start();

  coordinator.dismissStartupPrompt();
  const view = selectUpdaterSurface(coordinator.getState());
  expect(view.startupPromptVisible).toBe(false);
  expect(view.topbarUpdateVisible).toBe(true);
  coordinator.dispose();
});
