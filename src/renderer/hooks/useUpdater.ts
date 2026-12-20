// React hook for managing auto-updates.
//
// ISS-023 contract (specs/tech_docs/iss023-desktop-beta-channel.md §4-5):
// - New hosts expose the coordinator snapshot via `updater_get_state` and push
//   complete snapshots on `updater:state-changed`.
// - Stable snapshots are authoritative; the renderer only accepts strictly newer
//   `sequence` values and gates Ready UI (topbar/startup/settings) on an exact
//   Ready binding (channel, releaseId, generation, version strictly newer).
// - Old hosts without the coordinator commands degrade to the legacy stable
//   update flow (check_available_update_version / check_and_download_update /
//   install_pending_update + legacy events).

import { useCallback, useEffect, useRef, useState } from 'react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listenWithCleanup } from '@/utils/tauriListen';
import { relaunch } from '@tauri-apps/plugin-process';

import { getPlatform } from '@/identity/deviceIdentity';
import { track } from '@/analytics';
import { isTauriEnvironment } from '@/utils/browserMock';
import { isDebugMode } from '@/utils/debug';
import { isLinuxDesktop } from '@/utils/desktopPlatform';

// ---------------------------------------------------------------------------
// Frozen contract types (wire values are camelCase).
// ---------------------------------------------------------------------------

export type UpdaterChannel = 'stable' | 'beta';
export type UpdateChannel = UpdaterChannel;

export type UpdaterPhase =
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'authorizing'
    | 'installing'
    | 'error';

export type UpdaterErrorCode =
    | 'REVOKED'
    | 'INTEGRITY_ERROR'
    | 'OFFLINE'
    | 'SERVER_ERROR'
    | 'BETA_NOT_ELIGIBLE'
    | 'UNAUTHORIZED'
    | 'EGRESS_BLOCKED'
    | 'VERSION_MISMATCH';

export interface UpdaterProgress {
    downloadedBytes: number;
    totalBytes: number | null;
}

export interface UpdaterSnapshot {
    sequence: number;
    operationId: string | null;
    channelEpoch: number;
    accountEpoch: number;
    admissionEpoch: number;
    selectedChannel: UpdaterChannel;
    channel: UpdaterChannel;
    eligible: boolean | null;
    phase: UpdaterPhase;
    runningVersion: string;
    version: string | null;
    channelHeadVersion: string | null;
    releaseId: string | null;
    generation: number | null;
    errorCode: UpdaterErrorCode | null;
    progress: UpdaterProgress | null;
    notes: string | null;
    skippedVersion: string | null;
    autoCheckEnabled: boolean;
    updatedAt: string;
}

export interface UpdaterEligibilityResult {
    eligible: boolean;
    orgSlug: string;
    defaultChannel: 'stable';
}

export interface UpdaterInstallReadyResult {
    started: true;
}

export const UPDATER_STATE_CHANGED_EVENT = 'updater:state-changed';
export const UPDATER_COMMANDS = {
    getState: 'updater_get_state',
    checkForUpdate: 'updater_check_for_update',
    downloadAvailable: 'updater_download_available',
    skipVersion: 'updater_skip_version',
    clearSkippedVersion: 'updater_clear_skipped_version',
    setAutoCheck: 'updater_set_auto_check',
    installReady: 'updater_install_ready',
} as const;

export interface UpdateReadyInfo {
    version: string;
}

/** Result of a manual update check, used by caller for user-facing feedback (toast) */
export type CheckUpdateResult =
    | 'ready'
    | 'up-to-date'
    | 'available'
    | 'downloading'
    | 'error'
    | 'revoked'
    | 'integrity'
    | 'offline'
    | 'server-error'
    | 'egress-blocked'
    | 'version-mismatch'
    | 'transient'
    | 'silent'
    | 'ahead';

/** Result of restartAndUpdate, used by caller to show an error toast. 'ok' means
 *  install actually started (process is about to exit) — the renderer just won't
 *  see the resolution because Rust calls exit(0). */
export type RestartUpdateResult =
    | 'ok'
    | 'network-error'
    | 'version-mismatch'
    | 'blocked'
    | 'error'
    | 'revoked'
    | 'integrity'
    | 'transient'
    | 'silent';

const UPDATER_CHANNELS: readonly UpdaterChannel[] = ['stable', 'beta'];
const UPDATER_PHASES: readonly UpdaterPhase[] = [
    'idle',
    'checking',
    'available',
    'downloading',
    'ready',
    'authorizing',
    'installing',
    'error',
];
const UPDATER_ERROR_CODES: readonly UpdaterErrorCode[] = [
    'REVOKED',
    'INTEGRITY_ERROR',
    'OFFLINE',
    'SERVER_ERROR',
    'BETA_NOT_ELIGIBLE',
    'UNAUTHORIZED',
    'EGRESS_BLOCKED',
    'VERSION_MISMATCH',
];

const STRICT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function parseStrictSemver(
    version: string,
): [number, number, number] | null {
    const match = STRICT_SEMVER_RE.exec(version);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareStrictSemver(a: string, b: string): number | null {
    const left = parseStrictSemver(a);
    const right = parseStrictSemver(b);
    if (!left || !right) return null;
    for (let i = 0; i < 3; i += 1) {
        if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
    }
    return 0;
}

export function isStrictlyNewerVersion(candidate: string, running: string): boolean {
    return compareStrictSemver(candidate, running) === 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

export function isUpdaterSnapshot(value: unknown): value is UpdaterSnapshot {
    if (!isRecord(value)) return false;
    if (!isNonNegativeNumber(value.sequence)) return false;
    if (!isNullableString(value.operationId)) return false;
    if (!isNonNegativeNumber(value.channelEpoch)) return false;
    if (!isNonNegativeNumber(value.accountEpoch)) return false;
    if (!isNonNegativeNumber(value.admissionEpoch)) return false;
    if (!UPDATER_CHANNELS.includes(value.selectedChannel as UpdaterChannel)) return false;
    if (!UPDATER_CHANNELS.includes(value.channel as UpdaterChannel)) return false;
    if (value.eligible !== null && typeof value.eligible !== 'boolean') return false;
    if (!UPDATER_PHASES.includes(value.phase as UpdaterPhase)) return false;
    if (typeof value.runningVersion !== 'string') return false;
    if (!isNullableString(value.version)) return false;
    if (!isNullableString(value.channelHeadVersion)) return false;
    if (!isNullableString(value.releaseId)) return false;
    if (value.generation !== null && !isNonNegativeNumber(value.generation)) return false;
    if (
        value.errorCode !== null &&
        !UPDATER_ERROR_CODES.includes(value.errorCode as UpdaterErrorCode)
    ) {
        return false;
    }
    if (value.progress !== null) {
        if (!isRecord(value.progress)) return false;
        if (!isNonNegativeNumber(value.progress.downloadedBytes)) return false;
        if (
            value.progress.totalBytes !== null &&
            !isNonNegativeNumber(value.progress.totalBytes)
        ) {
            return false;
        }
    }
    if (value.notes !== undefined && !isNullableString(value.notes)) return false;
    if (value.skippedVersion !== undefined && !isNullableString(value.skippedVersion)) return false;
    if (value.autoCheckEnabled !== undefined && typeof value.autoCheckEnabled !== 'boolean') {
        return false;
    }
    if (typeof value.updatedAt !== 'string') return false;
    return true;
}

export function normalizeUpdaterSnapshot(snapshot: UpdaterSnapshot): UpdaterSnapshot {
    const raw = snapshot as Partial<UpdaterSnapshot>;
    return {
        ...snapshot,
        notes: raw.notes ?? null,
        skippedVersion: raw.skippedVersion ?? null,
        autoCheckEnabled: raw.autoCheckEnabled ?? true,
    };
}

export function isUpdaterEligibilityResult(
    value: unknown,
): value is UpdaterEligibilityResult {
    if (!isRecord(value)) return false;
    return (
        typeof value.eligible === 'boolean' &&
        typeof value.orgSlug === 'string' &&
        value.defaultChannel === 'stable'
    );
}

export type UpdaterErrorCopyKey =
    | 'about.errorRevoked'
    | 'about.errorIntegrity'
    | 'about.errorOffline'
    | 'about.errorServer'
    | 'about.errorEgressBlocked'
    | 'about.errorVersionMismatch';

export function updaterErrorCopyKey(
    code: UpdaterErrorCode | null | undefined,
): UpdaterErrorCopyKey | null {
    switch (code) {
        case 'REVOKED':
            return 'about.errorRevoked';
        case 'INTEGRITY_ERROR':
            return 'about.errorIntegrity';
        case 'OFFLINE':
            return 'about.errorOffline';
        case 'SERVER_ERROR':
            return 'about.errorServer';
        case 'EGRESS_BLOCKED':
            return 'about.errorEgressBlocked';
        case 'VERSION_MISMATCH':
            return 'about.errorVersionMismatch';
        case 'BETA_NOT_ELIGIBLE':
        case 'UNAUTHORIZED':
        default:
            return null;
    }
}

export type UpdaterErrorOrigin = 'manual' | 'background';

// Security/policy failures always surface; recoverable failures only after a
// manual user action and stay silent when discovered by background polling.
export function isUpdaterErrorVisible(
    code: UpdaterErrorCode | null | undefined,
    origin: UpdaterErrorOrigin | null | undefined,
): boolean {
    if (updaterErrorCopyKey(code) === null) return false;
    if (code === 'REVOKED' || code === 'INTEGRITY_ERROR') return true;
    return origin === 'manual';
}

export function isSilentUpdaterErrorCode(
    code: UpdaterErrorCode | null | undefined,
): boolean {
    return code === 'BETA_NOT_ELIGIBLE' || code === 'UNAUTHORIZED';
}

export function parseUpdaterErrorCode(error: unknown): UpdaterErrorCode | null {
    if (error === null || error === undefined) return null;
    const parts: string[] = [];
    if (typeof error === 'string') {
        parts.push(error);
    } else if (error instanceof Error) {
        parts.push(error.message);
    } else if (isRecord(error)) {
        if (typeof error.code === 'string') parts.push(error.code);
        if (typeof error.message === 'string') parts.push(error.message);
        if (typeof error.error === 'string') parts.push(error.error);
    }
    const text = parts.join(' ').toUpperCase();
    if (!text) return null;
    if (text.includes('RELEASE_REVOKED') || text.includes('REVOKED')) return 'REVOKED';
    if (text.includes('INTEGRITY_ERROR')) return 'INTEGRITY_ERROR';
    if (text.includes('BETA_NOT_ELIGIBLE')) return 'BETA_NOT_ELIGIBLE';
    if (text.includes('UNAUTHORIZED')) return 'UNAUTHORIZED';
    if (text.includes('EGRESS_BLOCKED')) return 'EGRESS_BLOCKED';
    if (text.includes('VERSION_MISMATCH')) return 'VERSION_MISMATCH';
    if (text.includes('OFFLINE') || text.includes('NETWORK_ERROR') || text.includes('TIMEOUT')) {
        return 'OFFLINE';
    }
    if (text.includes('SERVER_ERROR')) return 'SERVER_ERROR';
    if (/\b410\b/.test(text)) return 'REVOKED';
    if (/\b401\b/.test(text) || /\b403\b/.test(text)) return 'UNAUTHORIZED';
    return null;
}

// ---------------------------------------------------------------------------
// Pure coordinator state and surface derivation.
// ---------------------------------------------------------------------------

export interface UpdaterReadyBinding {
    operationId: string | null;
    releaseId: string;
    generation: number;
    channel: UpdaterChannel;
    version: string;
}

export interface UpdaterCoordinatorState {
    snapshot: UpdaterSnapshot;
    hasAuthoritative: boolean;
    pendingChannel: UpdaterChannel | null;
    readyBinding: UpdaterReadyBinding | null;
    startupPromptKey: string | null;
    startupPromptDismissed: boolean;
    sessionDismissedVersion: string | null;
    transientErrorCode: UpdaterErrorCode | null;
    errorOrigin: UpdaterErrorOrigin | null;
    /** Set while a manual action is in flight so stale red copy disappears immediately. */
    errorCleared: boolean;
}

export interface UpdateSurfaceView {
    showChannelControl: boolean;
    selectedChannel: UpdaterChannel;
    channel: UpdaterChannel;
    runningVersion: string;
    updatePhase: UpdaterPhase;
    availableVersion: string | null;
    updateAvailable: boolean;
    readyVersion: string | null;
    readyChannel: UpdaterChannel;
    downloadingVersion: string | null;
    progressPercent: number | null;
    updateNotes: string | null;
    skippedVersion: string | null;
    autoCheckEnabled: boolean;
    sessionDismissedVersion: string | null;
    updateChecking: boolean;
    updateDownloading: boolean;
    updateInstalling: boolean;
    updatePreparing: boolean;
    topbarUpdateVisible: boolean;
    topbarPillVisible: boolean;
    startupPromptVisible: boolean;
    errorCode: UpdaterErrorCode | null;
    errorCopyKey: UpdaterErrorCopyKey | null;
    aheadOfChannel: boolean;
}

export function createInitialUpdaterSnapshot(
    overrides: Partial<UpdaterSnapshot> = {},
): UpdaterSnapshot {
    return {
        sequence: 0,
        operationId: null,
        channelEpoch: 0,
        accountEpoch: 0,
        admissionEpoch: 0,
        selectedChannel: 'stable',
        channel: 'stable',
        eligible: null,
        phase: 'idle',
        runningVersion: '',
        version: null,
        channelHeadVersion: null,
        releaseId: null,
        generation: null,
        errorCode: null,
        progress: null,
        notes: null,
        skippedVersion: null,
        autoCheckEnabled: true,
        updatedAt: '1970-01-01T00:00:00Z',
        ...overrides,
    };
}

export function createInitialUpdateCoordinatorState(): UpdaterCoordinatorState {
    return {
        snapshot: createInitialUpdaterSnapshot(),
        hasAuthoritative: false,
        pendingChannel: null,
        readyBinding: null,
        startupPromptKey: null,
        startupPromptDismissed: false,
        sessionDismissedVersion: null,
        transientErrorCode: null,
        errorOrigin: null,
        errorCleared: false,
    };
}

function bindingKey(binding: UpdaterReadyBinding): string {
    return [
        binding.channel,
        binding.releaseId,
        binding.generation,
        binding.version,
        binding.operationId ?? '',
    ].join(':');
}

function isStructurallyReady(snapshot: UpdaterSnapshot): boolean {
    return (
        snapshot.phase === 'ready' &&
        snapshot.channel === snapshot.selectedChannel &&
        typeof snapshot.releaseId === 'string' &&
        snapshot.releaseId.trim().length > 0 &&
        snapshot.generation === 0 &&
        (snapshot.errorCode === null || ['OFFLINE', 'SERVER_ERROR', 'EGRESS_BLOCKED'].includes(snapshot.errorCode)) &&
        snapshot.version !== null &&
        isStrictlyNewerVersion(snapshot.version, snapshot.runningVersion)
    );
}

export function applyUpdaterSnapshot(
    state: UpdaterCoordinatorState,
    rawSnapshot: UpdaterSnapshot,
    options: { startup?: boolean; errorOrigin?: UpdaterErrorOrigin } = {},
): UpdaterCoordinatorState {
    if (!isUpdaterSnapshot(rawSnapshot)) return state;
    const snapshot = normalizeUpdaterSnapshot(rawSnapshot);
    if (snapshot.channel !== 'stable' || snapshot.selectedChannel !== 'stable') return state;
    if (state.hasAuthoritative && snapshot.sequence <= state.snapshot.sequence) {
        return state;
    }

    let readyBinding = state.readyBinding;
    let startupPromptKey = state.startupPromptKey;
    let startupPromptDismissed = state.startupPromptDismissed;

    if (isStructurallyReady(snapshot)) {
        const nextBinding: UpdaterReadyBinding = {
            operationId: snapshot.operationId,
            releaseId: snapshot.releaseId as string,
            generation: snapshot.generation as number,
            channel: snapshot.channel,
            version: snapshot.version as string,
        };
        const sameBinding =
            state.readyBinding !== null &&
            state.readyBinding.operationId === nextBinding.operationId &&
            state.readyBinding.releaseId === nextBinding.releaseId &&
            state.readyBinding.channel === nextBinding.channel &&
            state.readyBinding.version === nextBinding.version;
        if (!sameBinding) {
            readyBinding = nextBinding;
            startupPromptKey = options.startup ? bindingKey(nextBinding) : null;
            startupPromptDismissed = false;
        }
    } else {
        readyBinding = null;
        startupPromptKey = null;
        startupPromptDismissed = false;
    }

    let sessionDismissedVersion = state.sessionDismissedVersion;
    if (
        sessionDismissedVersion !== null &&
        snapshot.version !== null &&
        isStrictlyNewerVersion(snapshot.version, sessionDismissedVersion)
    ) {
        sessionDismissedVersion = null;
    }

    let pendingChannel = state.pendingChannel;
    if (
        pendingChannel !== null &&
        (snapshot.selectedChannel === pendingChannel ||
            snapshot.errorCode === 'BETA_NOT_ELIGIBLE' ||
            snapshot.errorCode === 'UNAUTHORIZED')
    ) {
        pendingChannel = null;
    }

    return {
        snapshot,
        hasAuthoritative: true,
        pendingChannel,
        readyBinding,
        startupPromptKey,
        startupPromptDismissed,
        sessionDismissedVersion,
        transientErrorCode: null,
        errorOrigin: snapshot.errorCode !== null ? (options.errorOrigin ?? 'background') : null,
        errorCleared: false,
    };
}

export function selectUpdaterSurface(
    state: UpdaterCoordinatorState,
): UpdateSurfaceView {
    const snapshot = state.snapshot;
    const pending = state.pendingChannel;
    const selectedChannel = pending ?? snapshot.selectedChannel;
    const channel = snapshot.channel;

    const binding = state.readyBinding;
    const bindingValid =
        binding !== null &&
        pending === null &&
        snapshot.phase === 'ready' &&
        snapshot.channel === snapshot.selectedChannel &&
        snapshot.channel === binding.channel &&
        snapshot.releaseId === binding.releaseId &&
        snapshot.generation === binding.generation &&
        snapshot.version === binding.version &&
        snapshot.operationId === binding.operationId &&
        isStrictlyNewerVersion(binding.version, snapshot.runningVersion);
    const topbarUpdateVisible = bindingValid;
    const startupPromptVisible =
        bindingValid &&
        state.startupPromptKey !== null &&
        state.startupPromptKey === bindingKey(binding) &&
        !state.startupPromptDismissed;

    const availableVersion =
        pending === null &&
        snapshot.phase === 'available' &&
        snapshot.channel === snapshot.selectedChannel &&
        snapshot.version !== null &&
        isStrictlyNewerVersion(snapshot.version, snapshot.runningVersion)
            ? snapshot.version
            : null;

    const downloadingVersion =
        pending === null &&
        snapshot.phase === 'downloading' &&
        snapshot.channel === snapshot.selectedChannel &&
        snapshot.version !== null && isStrictlyNewerVersion(snapshot.version, snapshot.runningVersion)
            ? snapshot.version
            : null;

    const progressPercent =
        downloadingVersion !== null &&
        snapshot.progress !== null &&
        snapshot.progress.totalBytes !== null &&
        snapshot.progress.totalBytes > 0
            ? Math.min(
                  100,
                  Math.max(
                      0,
                      Math.round(
                          (snapshot.progress.downloadedBytes /
                              snapshot.progress.totalBytes) *
                              100,
                      ),
                  ),
              )
            : null;

    const errorCode =
        pending !== null || state.errorCleared
            ? null
            : state.transientErrorCode ?? snapshot.errorCode;
    const aheadOfChannel =
        pending === null &&
        snapshot.channelHeadVersion !== null &&
        isStrictlyNewerVersion(snapshot.runningVersion, snapshot.channelHeadVersion);

    const showChannelControl = false;

    const readyVersion = topbarUpdateVisible && binding ? binding.version : null;
    const activeVersion = readyVersion ?? downloadingVersion ?? availableVersion;
    const updateNotes =
        pending === null && activeVersion !== null ? snapshot.notes : null;
    const topbarPillVisible =
        pending === null &&
        activeVersion !== null &&
        state.sessionDismissedVersion !== activeVersion;

    return {
        showChannelControl,
        selectedChannel,
        channel,
        runningVersion: snapshot.runningVersion,
        updatePhase: pending !== null ? 'checking' : snapshot.phase,
        availableVersion,
        updateAvailable: availableVersion !== null,
        readyVersion,
        readyChannel: topbarUpdateVisible && binding ? binding.channel : channel,
        downloadingVersion,
        progressPercent,
        updateNotes,
        skippedVersion: snapshot.skippedVersion,
        autoCheckEnabled: snapshot.autoCheckEnabled,
        sessionDismissedVersion: state.sessionDismissedVersion,
        updateChecking: pending === null && ['checking', 'authorizing'].includes(snapshot.phase),
        updateDownloading: downloadingVersion !== null,
        updateInstalling:
            pending === null &&
            (snapshot.phase === 'installing' || snapshot.phase === 'authorizing'),
        updatePreparing:
            pending === null
                ? snapshot.phase === 'checking' ||
                  snapshot.phase === 'downloading' ||
                  snapshot.phase === 'authorizing'
                : true,
        topbarUpdateVisible,
        topbarPillVisible,
        startupPromptVisible,
        errorCode,
        errorCopyKey: isUpdaterErrorVisible(errorCode, state.errorOrigin)
            ? updaterErrorCopyKey(errorCode)
            : null,
        aheadOfChannel,
    };
}

export interface UpdaterCoordinatorPort {
    readSnapshot: () => Promise<UpdaterSnapshot>;
    setChannel?: (channel: UpdaterChannel) => Promise<UpdaterSnapshot>;
    checkNow: (options: { auto: boolean }) => Promise<UpdaterSnapshot>;
    installReady: () => Promise<UpdaterInstallReadyResult>;
    downloadAvailable?: () => Promise<UpdaterSnapshot>;
    skipVersion?: (version: string) => Promise<UpdaterSnapshot>;
    clearSkippedVersion?: () => Promise<UpdaterSnapshot>;
    setAutoCheck?: (enabled: boolean) => Promise<UpdaterSnapshot>;
}

export class UpdaterCoordinator {
    private state: UpdaterCoordinatorState;
    private pendingOperation: symbol | null = null;
    private manualScopes = 0;
    private disposed = false;

    constructor(
        private readonly port: UpdaterCoordinatorPort,
        private readonly onChange?: (state: UpdaterCoordinatorState) => void,
        initialState: UpdaterCoordinatorState = createInitialUpdateCoordinatorState(),
    ) {
        this.state = initialState;
    }

    getState(): UpdaterCoordinatorState {
        return this.state;
    }

    /** Mark an explicit user action (check/download/install) so its errors surface. */
    beginManualAction(): () => void {
        this.manualScopes += 1;
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            this.manualScopes = Math.max(0, this.manualScopes - 1);
        };
    }

    /** Clear any stale error as soon as a manual check begins. */
    clearErrorForManualCheck(): void {
        if (this.disposed) return;
        if (this.isBusy() || selectUpdaterSurface(this.state).topbarUpdateVisible) return;
        this.commit({
            ...this.state,
            transientErrorCode: null,
            errorOrigin: null,
            errorCleared: true,
        });
    }

    private currentErrorOrigin(): UpdaterErrorOrigin {
        return this.manualScopes > 0 ? 'manual' : 'background';
    }

    private commit(next: UpdaterCoordinatorState): void {
        if (this.disposed || next === this.state) return;
        if (next.snapshot.sequence > this.state.snapshot.sequence &&
            ['idle', 'available', 'ready', 'error'].includes(next.snapshot.phase)) {
            // Native terminal events can arrive before the original IPC promise settles.
            this.pendingOperation = null;
        }
        this.state = next;
        this.onChange?.(next);
    }

    async start(): Promise<void> {
        if (this.disposed) return;
        const snapshot = await this.port.readSnapshot();
        if (this.disposed || !isUpdaterSnapshot(snapshot)) return;
        this.handleStartupSnapshot(snapshot);
    }

    handleStartupSnapshot(snapshot: UpdaterSnapshot): UpdaterCoordinatorState {
        if (this.disposed || !isUpdaterSnapshot(snapshot)) return this.state;
        this.commit(applyUpdaterSnapshot(this.state, snapshot, { startup: true }));
        return this.state;
    }

    handleSnapshot(snapshot: UpdaterSnapshot): UpdaterCoordinatorState {
        if (this.disposed || !isUpdaterSnapshot(snapshot)) return this.state;
        this.commit(applyUpdaterSnapshot(this.state, snapshot, {
            startup: false,
            errorOrigin: this.currentErrorOrigin(),
        }));
        return this.state;
    }

    // Retain compatibility with older callers without invoking a channel command.
    async switchChannel(_channel: UpdaterChannel): Promise<void> {
        return;
    }

    isBusy(): boolean {
        return this.pendingOperation !== null || selectUpdaterSurface(this.state).updateDownloading ||
            ['checking', 'authorizing', 'installing'].includes(this.state.snapshot.phase);
    }

    async checkNow(options: { manual?: boolean } = {}): Promise<UpdaterSnapshot> {
        if (this.disposed) return this.state.snapshot;
        const manual = options.manual === true;
        if (manual && this.state.sessionDismissedVersion !== null) {
            this.commit({ ...this.state, sessionDismissedVersion: null });
        }
        if (this.isBusy() || selectUpdaterSurface(this.state).topbarUpdateVisible) return this.state.snapshot;
        if (manual) {
            this.clearErrorForManualCheck();
        }
        const sequence = this.state.snapshot.sequence;
        const operation = Symbol();
        this.pendingOperation = operation;
        const origin: UpdaterErrorOrigin = manual ? 'manual' : 'background';
        const releaseManual = manual ? this.beginManualAction() : null;
        try {
            const snapshot = await this.port.checkNow({ auto: !manual });
            if (this.disposed) return this.state.snapshot;
            if (isUpdaterSnapshot(snapshot)) {
                this.commit(applyUpdaterSnapshot(this.state, snapshot, {
                    startup: false,
                    errorOrigin: origin,
                }));
            }
            return this.state.snapshot;
        } catch (error) {
            if (!this.disposed && this.pendingOperation === operation && sequence === this.state.snapshot.sequence) {
                this.commit({
                    ...this.state,
                    transientErrorCode: parseUpdaterErrorCode(error) ?? 'SERVER_ERROR',
                    errorOrigin: origin,
                    errorCleared: false,
                });
            }
            return this.state.snapshot;
        } finally {
            releaseManual?.();
            if (this.pendingOperation === operation) this.pendingOperation = null;
        }
    }

    async downloadAvailable(): Promise<UpdaterSnapshot> {
        if (this.disposed || !this.port.downloadAvailable) return this.state.snapshot;
        if (this.isBusy() || !selectUpdaterSurface(this.state).updateAvailable) return this.state.snapshot;
        const sequence = this.state.snapshot.sequence;
        const operation = Symbol();
        this.pendingOperation = operation;
        const releaseManual = this.beginManualAction();
        try {
            const snapshot = await this.port.downloadAvailable();
            if (this.disposed) return this.state.snapshot;
            if (isUpdaterSnapshot(snapshot)) {
                this.commit(applyUpdaterSnapshot(this.state, snapshot, {
                    startup: false,
                    errorOrigin: 'manual',
                }));
            }
            return this.state.snapshot;
        } catch (error) {
            if (!this.disposed && this.pendingOperation === operation && sequence === this.state.snapshot.sequence) {
                this.commit({
                    ...this.state,
                    transientErrorCode: parseUpdaterErrorCode(error) ?? 'SERVER_ERROR',
                    errorOrigin: 'manual',
                    errorCleared: false,
                });
            }
            return this.state.snapshot;
        } finally {
            releaseManual();
            if (this.pendingOperation === operation) this.pendingOperation = null;
        }
    }

    async skipVersion(version: string): Promise<UpdaterSnapshot> {
        if (this.disposed || !this.port.skipVersion) return this.state.snapshot;
        try {
            const snapshot = await this.port.skipVersion(version);
            if (this.disposed) return this.state.snapshot;
            if (isUpdaterSnapshot(snapshot)) {
                this.commit(applyUpdaterSnapshot(this.state, snapshot, {
                    startup: false,
                    errorOrigin: 'manual',
                }));
            }
            return this.state.snapshot;
        } catch (error) {
            if (!this.disposed) {
                this.commit({
                    ...this.state,
                    transientErrorCode: parseUpdaterErrorCode(error) ?? 'SERVER_ERROR',
                    errorOrigin: 'manual',
                    errorCleared: false,
                });
            }
            return this.state.snapshot;
        }
    }

    async clearSkippedVersion(): Promise<UpdaterSnapshot> {
        if (this.disposed || !this.port.clearSkippedVersion) return this.state.snapshot;
        if (this.state.sessionDismissedVersion !== null) {
            this.commit({ ...this.state, sessionDismissedVersion: null });
        }
        try {
            const snapshot = await this.port.clearSkippedVersion();
            if (this.disposed) return this.state.snapshot;
            if (isUpdaterSnapshot(snapshot)) {
                this.commit(applyUpdaterSnapshot(this.state, snapshot, {
                    startup: false,
                    errorOrigin: 'manual',
                }));
            }
            return this.state.snapshot;
        } catch (error) {
            if (!this.disposed) {
                this.commit({
                    ...this.state,
                    transientErrorCode: parseUpdaterErrorCode(error) ?? 'SERVER_ERROR',
                    errorOrigin: 'manual',
                    errorCleared: false,
                });
            }
            return this.state.snapshot;
        }
    }

    async setAutoCheck(enabled: boolean): Promise<UpdaterSnapshot> {
        if (this.disposed || !this.port.setAutoCheck) return this.state.snapshot;
        try {
            const snapshot = await this.port.setAutoCheck(enabled);
            if (this.disposed) return this.state.snapshot;
            if (isUpdaterSnapshot(snapshot)) {
                this.commit(applyUpdaterSnapshot(this.state, snapshot, {
                    startup: false,
                    errorOrigin: 'manual',
                }));
            }
            return this.state.snapshot;
        } catch (error) {
            if (!this.disposed) {
                this.commit({
                    ...this.state,
                    transientErrorCode: parseUpdaterErrorCode(error) ?? 'SERVER_ERROR',
                    errorOrigin: 'manual',
                    errorCleared: false,
                });
            }
            return this.state.snapshot;
        }
    }

    dismissForSession(version: string): void {
        if (this.disposed || !version) return;
        this.commit({ ...this.state, sessionDismissedVersion: version });
    }

    dismissStartupPrompt(): void {
        if (this.disposed || this.state.startupPromptKey === null) return;
        this.commit({ ...this.state, startupPromptDismissed: true });
    }

    dispose(): void {
        this.disposed = true;
    }
}

// ---------------------------------------------------------------------------
// Hook: new-host coordinator transport with legacy-host graceful fallback.
// ---------------------------------------------------------------------------

// Windows and macOS defer installation until the user's explicit restart action.
function usesDeferredInstall(): boolean {
    const platform = getPlatform();
    return platform.startsWith('windows-') || platform.startsWith('darwin-');
}

// Periodic check interval: 30 minutes
const CHECK_INTERVAL_MS = 30 * 60 * 1000;

type UpdaterProtocol = 'detecting' | 'coordinator' | 'legacy';

interface LegacyUpdaterState {
    ready: boolean;
    version: string | null;
    checking: boolean;
    downloading: boolean;
    installing: boolean;
    preparing: boolean;
    pending: string | null;
    progress: number | null;
}

function legacySurface(state: LegacyUpdaterState): UpdateSurfaceView {
    const topbarUpdateVisible =
        state.ready && !state.preparing && state.version !== null && state.version.length > 0;
    const updatePhase: UpdaterPhase = state.installing
        ? 'installing'
        : topbarUpdateVisible
          ? 'ready'
          : state.downloading
            ? 'downloading'
            : state.checking
              ? 'checking'
              : 'idle';
    return {
        showChannelControl: false,
        selectedChannel: 'stable',
        channel: 'stable',
        runningVersion: '',
        updatePhase,
        availableVersion: null,
        updateAvailable: false,
        readyVersion: topbarUpdateVisible ? state.version : null,
        readyChannel: 'stable',
        downloadingVersion: state.downloading ? state.version : null,
        progressPercent: state.progress,
        updateNotes: null,
        skippedVersion: null,
        autoCheckEnabled: true,
        sessionDismissedVersion: null,
        updateChecking: state.checking,
        updateDownloading: state.downloading,
        updateInstalling: state.installing,
        updatePreparing: state.preparing,
        topbarUpdateVisible,
        topbarPillVisible: topbarUpdateVisible,
        startupPromptVisible: state.pending !== null && !state.preparing,
        errorCode: null,
        errorCopyKey: null,
        aheadOfChannel: false,
    };
}

function checkResultFromErrorCode(code: UpdaterErrorCode | null): CheckUpdateResult {
    if (code === 'REVOKED') return 'revoked';
    if (code === 'INTEGRITY_ERROR') return 'integrity';
    if (code === 'OFFLINE') return 'offline';
    if (code === 'SERVER_ERROR') return 'server-error';
    if (code === 'EGRESS_BLOCKED') return 'egress-blocked';
    if (code === 'VERSION_MISMATCH') return 'version-mismatch';
    if (isSilentUpdaterErrorCode(code)) return 'silent';
    return 'transient';
}

function legacyOutcomeFromError(error: unknown): RestartUpdateResult {
    const text = String(error);
    if (text.includes('VERSION_MISMATCH')) return 'version-mismatch';
    if (text.includes('NETWORK_ERROR')) return 'network-error';
    if (
        text.includes('UPDATE_PROCESSES_STILL_RUNNING') ||
        text.includes('UPDATE_FILES_STILL_LOCKED') ||
        text.includes('UPDATE_LOCK_PROBE_UNAVAILABLE') ||
        text.includes('UPDATE_TERMINALS_STILL_RUNNING') ||
        text.includes('UPDATE_SHUTDOWN_IN_PROGRESS') ||
        text.includes('UPDATE_SHUTDOWN_ALREADY_IN_PROGRESS')
    ) {
        return 'blocked';
    }
    return 'error';
}

export interface UseUpdaterResult {
    /** Whether an update has been downloaded and is ready to install */
    updateReady: boolean;
    /** Whether an update has been discovered and is awaiting user download confirmation */
    updateAvailable: boolean;
    /** Authoritative updater phase */
    updatePhase: UpdaterPhase;
    /** Release notes markdown for the active candidate version (null if unavailable) */
    updateNotes: string | null;
    /** Version explicitly skipped by the user (persisted on host) */
    skippedVersion: string | null;
    /** Whether background periodic auto-check is enabled (persisted on host) */
    autoCheckEnabled: boolean;
    /** Version dismissed for the current session only (in-memory) */
    sessionDismissedVersion: string | null;
    /** Currently running app version reported by the coordinator */
    runningVersion: string;
    /** Version shown alongside the active available, downloading, or ready package */
    updateVersion: string | null;
    /** Effective channel that owns the active/ready package */
    updateChannel: UpdaterChannel;
    /** Effective desktop selection, always stable. */
    updateSelectedChannel: UpdaterChannel;
    /** Compatibility field. Desktop no longer exposes a channel control. */
    updateBetaAllowed: boolean;
    /** Last authoritative short copy error code */
    updateErrorCode: UpdaterErrorCode | null;
    /** Download progress percent derived from snapshot bytes */
    updateProgress: number | null;
    /** Whether a manual check is in progress */
    updateChecking: boolean;
    /** Whether an update is being downloaded */
    updateDownloading: boolean;
    /** Whether an install is currently in flight */
    updateInstalling: boolean;
    /** Whether a background download is preparing the next package */
    updatePreparing: boolean;
    /** Restart the app to apply the update. Returns the outcome so the caller
     *  can surface a toast for failure modes. */
    restartAndUpdate: () => Promise<RestartUpdateResult>;
    /** Whether a manual check is in progress */
    checking: boolean;
    /** Whether an update is being downloaded */
    downloading: boolean;
    /** Whether an install is currently in flight (button click → install start) */
    installing: boolean;
    /** Whether a silent download is currently writing the next pending package
     *  to disk. */
    preparing: boolean;
    /** Manually trigger an update check. Returns result for caller to show toast feedback. */
    checkForUpdate: () => Promise<CheckUpdateResult>;
    /** Version of a pending update discovered on startup (Windows/macOS, from disk) */
    pendingUpdateOnStartup: string | null;
    /** Dismiss the startup pending update dialog (keeps "Restart to Update" button visible) */
    dismissPendingUpdate: () => void;
    /** Trigger download for a currently available update */
    downloadAvailableUpdate: () => Promise<void>;
    /** Persistently skip a specific version */
    skipUpdateVersion: (version: string) => Promise<void>;
    /** Clear the persisted skipped version and re-check */
    clearSkippedVersion: () => Promise<void>;
    /** Toggle persisted auto-check preference */
    setAutoCheckEnabled: (enabled: boolean) => Promise<void>;
    /** Hide titlebar pill for this version during the current session only */
    dismissUpdateForSession: (version: string) => void;
    /** Switch update channel through the coordinator */
    setUpdateChannel: (channel: UpdaterChannel) => Promise<void>;
    /** Query eligibility on demand (About page / manual check) */
    checkEligibility: () => Promise<UpdaterEligibilityResult | null>;
    /** Current authoritative snapshot (undefined until detection) */
    snapshot: UpdaterSnapshot;
    /** Unified surface derivation for UI */
    surface: UpdateSurfaceView;
    /** Transport protocol in use */
    updaterProtocol: UpdaterProtocol;
}

export function useUpdater(): UseUpdaterResult {
    const initialProtocol: UpdaterProtocol =
        isLinuxDesktop() || !isTauriEnvironment() ? 'legacy' : 'detecting';
    const [updaterProtocol, setUpdaterProtocol] = useState<UpdaterProtocol>(initialProtocol);
    const protocolRef = useRef<UpdaterProtocol>(initialProtocol);
    const detectionPromiseRef = useRef<Promise<void> | null>(null);
    const coordinatorRef = useRef<UpdaterCoordinator | null>(null);

    const [coordinatorState, setCoordinatorState] = useState<UpdaterCoordinatorState>(
        createInitialUpdateCoordinatorState,
    );

    const [legacy, setLegacy] = useState<LegacyUpdaterState>({
        ready: false,
        version: null,
        checking: false,
        downloading: false,
        installing: false,
        preparing: false,
        pending: null,
        progress: null,
    });
    const legacyRunning = useRef('');
    const legacyRevision = useRef(0);

    const patchLegacy = useCallback((patch: Partial<LegacyUpdaterState>) => {
        setLegacy((current) => ({ ...current, ...patch }));
    }, []);

    // Refs guards for legacy checkForUpdate / restartAndUpdate.
    const updateReadyRef = useRef(false);
    const checkingRef = useRef(false);
    const downloadingRef = useRef(false);
    const installingRef = useRef(false);
    const updateVersionRef = useRef<string | null>(null);

    const waitForDetection = useCallback(async (): Promise<void> => {
        const pending = detectionPromiseRef.current;
        if (pending) await pending;
    }, []);

    // Detect the host protocol: probe updater_get_state once, subscribe to the
    // authoritative event immediately, and buffer events until detection ends.
    useEffect(() => {
        if (!isTauriEnvironment() || isLinuxDesktop()) {
            if (isDebugMode()) {
                console.log('[useUpdater] Updater transport skipped on this platform');
            }
            return;
        }

        let disposed = false;
        const ac = new AbortController();
        let resolveDetection!: () => void;
        const detection = new Promise<void>((resolve) => {
            resolveDetection = resolve;
        });
        detectionPromiseRef.current = detection;

        const coordinator = new UpdaterCoordinator(
            {
                readSnapshot: () => invoke<UpdaterSnapshot>(UPDATER_COMMANDS.getState),
                checkNow: async ({ auto }) => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.checkForUpdate, { auto });
                    if (!isUpdaterSnapshot(result)) throw new Error('SERVER_ERROR');
                    return result;
                },
                downloadAvailable: async () => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.downloadAvailable);
                    if (!isUpdaterSnapshot(result)) throw new Error('SERVER_ERROR');
                    return result;
                },
                skipVersion: async (version) => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.skipVersion, { version });
                    if (!isUpdaterSnapshot(result)) throw new Error('SERVER_ERROR');
                    return result;
                },
                clearSkippedVersion: async () => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.clearSkippedVersion);
                    if (!isUpdaterSnapshot(result)) throw new Error('SERVER_ERROR');
                    return result;
                },
                setAutoCheck: async (enabled) => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.setAutoCheck, { enabled });
                    if (!isUpdaterSnapshot(result)) throw new Error('SERVER_ERROR');
                    return result;
                },
                installReady: async () => {
                    const result = await invoke<unknown>(UPDATER_COMMANDS.installReady);
                    if (!isRecord(result) || result.started !== true) {
                        throw new Error('SERVER_ERROR');
                    }
                    return { started: true };
                },
            },
            (state) => {
                if (disposed) return;
                setCoordinatorState(state);
            },
        );
        coordinatorRef.current = coordinator;

        const buffered: UpdaterSnapshot[] = [];
        void listenWithCleanup<UpdaterSnapshot>(
            UPDATER_STATE_CHANGED_EVENT,
            (event) => {
                if (!isUpdaterSnapshot(event.payload)) return;
                if (protocolRef.current === 'coordinator') {
                    coordinator.handleSnapshot(event.payload);
                } else if (protocolRef.current === 'detecting') {
                    buffered.push(event.payload);
                }
            },
            ac.signal,
        );

        let legacyTimeout: ReturnType<typeof setTimeout> | undefined;
        const stopLegacyTransfer = () => {
            clearTimeout(legacyTimeout);
            legacyRevision.current++;
            downloadingRef.current = checkingRef.current = false;
            updateVersionRef.current = null;
            patchLegacy({ version: null, preparing: false, checking: false, downloading: false, progress: null });
        };
        const watchLegacyProgress = () => {
            clearTimeout(legacyTimeout);
            legacyTimeout = setTimeout(() => {
                if (!disposed && downloadingRef.current) stopLegacyTransfer();
            }, 60_000);
        };
        let legacyProgress = 0;
        let legacyBytes = 0;
        const setupLegacy = async () => {
            protocolRef.current = 'legacy';
            setUpdaterProtocol('legacy');
            legacyRunning.current = await getVersion().catch(() => '');
            if (disposed) return;
            const accepted = (payload: UpdateReadyInfo) =>
                !disposed && !updateReadyRef.current && typeof payload?.version === 'string' &&
                (!('channel' in payload) || payload.channel === 'stable') &&
                isStrictlyNewerVersion(payload.version, legacyRunning.current);

            await listenWithCleanup<UpdateReadyInfo>(
                'updater:ready-to-restart',
                (event) => {
                    if (!accepted(event.payload) || (downloadingRef.current && event.payload.version !== updateVersionRef.current)) return;
                    legacyRevision.current++;
                    downloadingRef.current = checkingRef.current = false;
                    clearTimeout(legacyTimeout);
                    updateReadyRef.current = true;
                    updateVersionRef.current = event.payload.version;
                    patchLegacy({
                        checking: false,
                        version: event.payload.version,
                        ready: true,
                        downloading: false,
                        preparing: false,
                        progress: null,
                    });
                },
                ac.signal,
            );
            await listenWithCleanup<UpdateReadyInfo>(
                'updater:download-started',
                (event) => {
                    if (!accepted(event.payload) || downloadingRef.current) return;
                    legacyRevision.current++;
                    downloadingRef.current = true;
                    legacyProgress = 0;
                    legacyBytes = 0;
                    watchLegacyProgress();
                    checkingRef.current = false;
                    updateVersionRef.current = event.payload.version;
                    patchLegacy({ version: event.payload.version, checking: false, downloading: true, preparing: true, progress: null });
                },
                ac.signal,
            );
            await listenWithCleanup<UpdateReadyInfo>(
                'updater:download-failed',
                (event) => {
                    if (disposed || updateReadyRef.current || !downloadingRef.current) return;
                    if (isRecord(event.payload) && 'channel' in event.payload && event.payload.channel !== 'stable') return;
                    if (event.payload?.version && (event.payload.version !== updateVersionRef.current || !accepted(event.payload))) return;
                    stopLegacyTransfer();
                },
                ac.signal,
            );
            await listenWithCleanup<{ percent?: number | null; downloaded?: number } | number>(
                'updater:download-progress',
                (event) => {
                    if (disposed || !downloadingRef.current) return;
                    const payload = event.payload;
                    if (isRecord(payload) && (
                        ('channel' in payload && payload.channel !== 'stable') ||
                        ('version' in payload && payload.version !== updateVersionRef.current)
                    )) return;
                    if (typeof payload === 'object' && payload && typeof payload.downloaded === 'number' &&
                        Number.isFinite(payload.downloaded) && payload.downloaded > legacyBytes) {
                        legacyBytes = payload.downloaded;
                        watchLegacyProgress();
                    }
                    const raw =
                        typeof payload === 'number'
                            ? payload
                            : isRecord(payload) && typeof payload.percent === 'number'
                              ? payload.percent
                              : null;
                    if (raw !== null && Number.isFinite(raw) && raw > legacyProgress) {
                        legacyProgress = raw;
                        watchLegacyProgress();
                        patchLegacy({
                            progress: Math.min(100, Math.max(0, Math.round(raw))),
                        });
                    }
                },
                ac.signal,
            );

            if (usesDeferredInstall()) {
                try {
                    const version = (await invoke('check_pending_update')) as string | null;
                    if (version && !disposed && !legacyRevision.current && isStrictlyNewerVersion(version, legacyRunning.current)) {
                        updateReadyRef.current = true;
                        updateVersionRef.current = version;
                        if (isDebugMode()) {
                            console.log(`[useUpdater] Found pending update v${version} on disk`);
                        }
                        patchLegacy({ pending: version, version, ready: true });
                    }
                } catch (err) {
                    if (!disposed) {
                        console.error('[useUpdater] Failed to check pending update:', err);
                    }
                }
            }
        };

        const detect = async () => {
            try {
                const initial = await invoke<unknown>(UPDATER_COMMANDS.getState);
                if (disposed) return;
                if (isUpdaterSnapshot(initial)) {
                    protocolRef.current = 'coordinator';
                    setUpdaterProtocol('coordinator');
                    coordinator.handleStartupSnapshot(initial);
                    for (const snapshot of buffered.splice(0)) {
                        coordinator.handleSnapshot(snapshot);
                    }
                    const latest = coordinator.getState();
                    setCoordinatorState(latest);
                    return;
                }
                if (initial == null) await setupLegacy();
            } catch (error) {
                if (!disposed && /updater_get_state.*not found/i.test(String(error))) await setupLegacy();
            } finally {
                // Unavailable or malformed snapshots do not imply a legacy host.
                // Keep the modern listener and let a fresh manual check recover.
                if (!disposed && protocolRef.current === 'detecting') {
                    protocolRef.current = 'coordinator';
                    setUpdaterProtocol('coordinator');
                    for (const snapshot of buffered.splice(0)) coordinator.handleSnapshot(snapshot);
                }
                resolveDetection();
            }
        };
        void detect();

        return () => {
            disposed = true;
            clearTimeout(legacyTimeout);
            ac.abort();
            coordinator.dispose();
            if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
            detectionPromiseRef.current = null;
        };
    }, [patchLegacy]);

    // Periodic background check (silent).
    useEffect(() => {
        if (!isTauriEnvironment() || isLinuxDesktop()) return;

        const doCheck = async () => {
            await waitForDetection();
            if (protocolRef.current === 'coordinator') {
                const coordinator = coordinatorRef.current;
                if (!coordinator) return;
                const state = coordinator.getState();
                // Terminal errors or user-disabled auto-check must never trigger a background check.
                // Recoverable background failures stay silent and wait for the next interval.
                if (
                    !state.snapshot.autoCheckEnabled ||
                    state.snapshot.errorCode === 'REVOKED' ||
                    state.snapshot.errorCode === 'INTEGRITY_ERROR' ||
                    state.errorOrigin === 'manual'
                ) {
                    return;
                }
                await coordinator.checkNow();
                const after = coordinator.getState();
                if (after.transientErrorCode === null && after.snapshot.errorCode === null) {
                    track('update_check');
                }
                return;
            }
            if (protocolRef.current !== 'legacy' || checkingRef.current || downloadingRef.current || updateReadyRef.current) return;
            checkingRef.current = true;
            try {
                const ready = await invoke<boolean>('check_and_download_update');
                if (ready === true && !updateReadyRef.current && !downloadingRef.current) {
                    const revision = legacyRevision.current;
                    const version = await invoke<string | null>('check_pending_update');
                    if (revision === legacyRevision.current && typeof version === 'string' &&
                        isStrictlyNewerVersion(version, legacyRunning.current)) {
                        updateReadyRef.current = true;
                        updateVersionRef.current = version;
                        patchLegacy({ ready: true, version, progress: null });
                    }
                }
                track('update_check');
            } catch (err) {
                if (err === 'UPDATER_DISABLED_IN_DEVELOPMENT') return;
                console.error('[useUpdater] Periodic check failed:', err);
            } finally {
                checkingRef.current = false;
            }
        };

        const intervalId = setInterval(() => {
            void doCheck();
        }, CHECK_INTERVAL_MS);

        return () => {
            clearInterval(intervalId);
        };
    }, [patchLegacy, waitForDetection]);

    // Legacy manual check path kept for hosts without coordinator commands.
    const runLegacyCheckForUpdate = useCallback(async (): Promise<CheckUpdateResult> => {
        if (updateReadyRef.current) return 'ready';
        if (downloadingRef.current) return 'downloading';
        if (checkingRef.current) return 'silent';
        const revision = legacyRevision.current;
        checkingRef.current = true;
        patchLegacy({ checking: true });
        try {
            // The compatibility command returns a version only after native verification.
            const version = await invoke<string | null>('check_available_update_version');
            if (revision !== legacyRevision.current) {
                return updateReadyRef.current ? 'ready' : downloadingRef.current ? 'downloading' : 'silent';
            }
            if (version === null) return 'up-to-date';
            if (typeof version !== 'string' || !isStrictlyNewerVersion(version, legacyRunning.current)) return 'error';
            updateReadyRef.current = true;
            updateVersionRef.current = version;
            patchLegacy({ version, ready: true, progress: null });
            return 'ready';
        } catch {
            return 'error';
        } finally {
            if (revision === legacyRevision.current) {
                checkingRef.current = false;
                patchLegacy({ checking: false });
            }
        }
    }, [patchLegacy]);

    const checkForUpdate = useCallback(async (): Promise<CheckUpdateResult> => {
        if (isLinuxDesktop()) return 'error';
        if (!isTauriEnvironment()) {
            console.warn('[useUpdater] Manual check not available outside Tauri');
            return 'error';
        }
        if (protocolRef.current !== 'legacy') {
            coordinatorRef.current?.clearErrorForManualCheck();
        }
        await waitForDetection();
        if (protocolRef.current === 'legacy') return runLegacyCheckForUpdate();
        if (protocolRef.current !== 'coordinator') return 'error';
        const coordinator = coordinatorRef.current;
        if (!coordinator) return 'error';
        const state = coordinator.getState();
        const surface = selectUpdaterSurface(state);
        if (surface.topbarUpdateVisible) return 'ready';
        if (surface.updateDownloading) return 'downloading';
        if (coordinator.isBusy()) return 'silent';
        await coordinator.checkNow({ manual: true });
        const afterSurface = selectUpdaterSurface(coordinator.getState());
        if (afterSurface.topbarUpdateVisible) return 'ready';
        if (afterSurface.errorCode !== null) return checkResultFromErrorCode(afterSurface.errorCode);
        if (afterSurface.updateAvailable) return 'available';
        if (afterSurface.updateDownloading) return 'downloading';
        if (coordinator.isBusy()) return 'silent';
        if (afterSurface.aheadOfChannel) return 'ahead';
        return 'up-to-date';
    }, [runLegacyCheckForUpdate, waitForDetection]);

    const dismissPendingUpdate = useCallback(() => {
        coordinatorRef.current?.dismissStartupPrompt();
        setLegacy((current) => (current.pending === null ? current : { ...current, pending: null }));
    }, []);

    const restartAndUpdate = useCallback(async (): Promise<RestartUpdateResult> => {
        if (isLinuxDesktop()) return 'blocked';
        if (!isTauriEnvironment()) return 'error';
        if (installingRef.current) return 'ok';

        await waitForDetection();
        if (installingRef.current) return 'ok';
        if (protocolRef.current === 'coordinator') {
            const coordinator = coordinatorRef.current;
            if (!coordinator) return 'error';
            if (!selectUpdaterSurface(coordinator.getState()).topbarUpdateVisible) return 'blocked';
            const reportVersion = coordinator.getState().snapshot.version ?? undefined;
            installingRef.current = true;
            patchLegacy({ installing: true });
            if (reportVersion) {
                track('update_install', { version: reportVersion });
            } else {
                track('update_install');
            }
            const releaseManual = coordinator.beginManualAction();
            try {
                const result = await invoke<unknown>(UPDATER_COMMANDS.installReady);
                if (isRecord(result) && result.started === true) {
                    return 'ok';
                }
                throw new Error('SERVER_ERROR');
            } catch (err) {
                let fallbackCode: UpdaterErrorCode | null = null;
                try {
                    const refreshed = await invoke<unknown>(UPDATER_COMMANDS.getState);
                    if (isUpdaterSnapshot(refreshed)) {
                        coordinator.handleSnapshot(refreshed);
                        fallbackCode = refreshed.errorCode;
                    }
                } catch {
                    // Snapshot may still arrive through updater:state-changed.
                }
                const stateErrorCode = selectUpdaterSurface(coordinator.getState()).errorCode;
                const code =
                    parseUpdaterErrorCode(err) ?? stateErrorCode ?? fallbackCode;
                const text = String(err);
                if (isSilentUpdaterErrorCode(code)) return 'silent';
                if (code === 'REVOKED') return 'revoked';
                if (code === 'INTEGRITY_ERROR') return 'integrity';
                if (
                    code === 'OFFLINE' ||
                    code === 'SERVER_ERROR' ||
                    code === 'EGRESS_BLOCKED' ||
                    code === 'VERSION_MISMATCH'
                ) {
                    return 'transient';
                }
                if (
                    text.includes('UPDATE_PROCESSES_STILL_RUNNING') ||
                    text.includes('UPDATE_FILES_STILL_LOCKED') ||
                    text.includes('UPDATE_LOCK_PROBE_UNAVAILABLE') ||
                    text.includes('UPDATE_TERMINALS_STILL_RUNNING') ||
                    text.includes('UPDATE_SHUTDOWN_IN_PROGRESS') ||
                    text.includes('UPDATE_SHUTDOWN_ALREADY_IN_PROGRESS')
                ) {
                    return 'blocked';
                }
                console.error('[useUpdater] updater_install_ready failed:', err);
                return 'error';
            } finally {
                releaseManual();
                installingRef.current = false;
                patchLegacy({ installing: false });
            }
        }

        // Legacy protocol path.
        if (!updateReadyRef.current) return 'blocked';
        if (updateVersionRef.current) {
            track('update_install', { version: updateVersionRef.current });
        } else {
            track('update_install');
        }

        installingRef.current = true;
        patchLegacy({ installing: true });

        if (usesDeferredInstall()) {
            try {
                await invoke('install_pending_update');
                return 'ok';
            } catch (err) {
                installingRef.current = false;
                patchLegacy({ installing: false });
                const outcome = legacyOutcomeFromError(err);
                if (outcome === 'version-mismatch') {
                    // Terminal mismatch: clear pending state and do NOT auto
                    // re-download (no retry loop).
                    updateReadyRef.current = false;
                    updateVersionRef.current = null;
                    console.warn('[useUpdater] Pending update version mismatch');
                    patchLegacy({
                        ready: false,
                        version: null,
                        pending: null,
                        downloading: false,
                        preparing: false,
                        progress: null,
                    });
                    return 'version-mismatch';
                }
                if (outcome === 'network-error') {
                    console.warn('[useUpdater] Network required to verify update, will retry when online');
                    return 'network-error';
                }
                if (outcome === 'blocked') {
                    console.warn('[useUpdater] Update install blocked until background processes exit:', err);
                    return 'blocked';
                }
                console.error('[useUpdater] install_pending_update failed:', err);
                return 'error';
            }
        }

        try {
            await invoke('cmd_shutdown_for_update');
        } catch (err) {
            console.warn('[useUpdater] Pre-restart cleanup failed:', err);
        }
        try {
            await relaunch();
            return 'ok';
        } catch (err) {
            console.error('[useUpdater] Restart failed:', err);
            try {
                await invoke('restart_app');
                return 'ok';
            } catch (e) {
                console.error('[useUpdater] Rust restart also failed:', e);
                installingRef.current = false;
                patchLegacy({ installing: false });
                return 'error';
            }
        }
    }, [patchLegacy, waitForDetection]);

    const downloadAvailableUpdate = useCallback(async () => {
        if (isLinuxDesktop() || !isTauriEnvironment()) return;
        await waitForDetection();
        if (protocolRef.current !== 'coordinator') return;
        await coordinatorRef.current?.downloadAvailable();
    }, [waitForDetection]);

    const skipUpdateVersion = useCallback(async (version: string) => {
        if (isLinuxDesktop() || !isTauriEnvironment() || !version) return;
        await waitForDetection();
        if (protocolRef.current !== 'coordinator') return;
        await coordinatorRef.current?.skipVersion(version);
    }, [waitForDetection]);

    const clearSkippedVersion = useCallback(async () => {
        if (isLinuxDesktop() || !isTauriEnvironment()) return;
        await waitForDetection();
        if (protocolRef.current !== 'coordinator') return;
        await coordinatorRef.current?.clearSkippedVersion();
    }, [waitForDetection]);

    const setAutoCheckEnabled = useCallback(async (enabled: boolean) => {
        if (isLinuxDesktop() || !isTauriEnvironment()) return;
        await waitForDetection();
        if (protocolRef.current !== 'coordinator') return;
        await coordinatorRef.current?.setAutoCheck(enabled);
    }, [waitForDetection]);

    const dismissUpdateForSession = useCallback((version: string) => {
        if (!version) return;
        coordinatorRef.current?.dismissForSession(version);
    }, []);

    const setUpdateChannel = useCallback(async (channel: UpdaterChannel) => {
        if (isLinuxDesktop() || !isTauriEnvironment()) return;
        await waitForDetection();
        if (protocolRef.current !== 'coordinator') return;
        await coordinatorRef.current?.switchChannel(channel);
    }, [waitForDetection]);

    const checkEligibility = useCallback(async (): Promise<UpdaterEligibilityResult | null> => null, []);

    const coordinatorSurface = selectUpdaterSurface(coordinatorState);
    const legacyView = legacySurface(legacy);
    const surface = protocolRef.current === 'coordinator' ? coordinatorSurface : legacyView;

    const updateReady = surface.topbarUpdateVisible;
    const updateVersion =
        surface.readyVersion ?? surface.downloadingVersion ?? surface.availableVersion;
    const pendingUpdateOnStartup = surface.startupPromptVisible
        ? surface.readyVersion
        : null;

    return {
        updateReady,
        updateAvailable: surface.updateAvailable,
        updatePhase: surface.updatePhase,
        updateNotes: surface.updateNotes,
        skippedVersion: surface.skippedVersion,
        autoCheckEnabled: surface.autoCheckEnabled,
        sessionDismissedVersion: surface.sessionDismissedVersion,
        runningVersion: surface.runningVersion,
        updateVersion,
        updateChannel: surface.channel,
        updateSelectedChannel: surface.selectedChannel,
        updateBetaAllowed: surface.showChannelControl,
        updateErrorCode: surface.errorCopyKey !== null ? surface.errorCode : null,
        updateProgress: surface.progressPercent,
        restartAndUpdate,
        downloadAvailableUpdate,
        skipUpdateVersion,
        clearSkippedVersion,
        setAutoCheckEnabled,
        dismissUpdateForSession,
        updateChecking: surface.updateChecking,
        updateDownloading: surface.updateDownloading,
        updateInstalling: surface.updateInstalling || legacy.installing,
        updatePreparing: surface.updatePreparing,
        checking: surface.updateChecking,
        downloading: surface.updateDownloading,
        installing: surface.updateInstalling || legacy.installing,
        preparing: surface.updatePreparing,
        checkForUpdate,
        pendingUpdateOnStartup,
        dismissPendingUpdate,
        setUpdateChannel,
        checkEligibility,
        snapshot: coordinatorState.snapshot,
        surface,
        updaterProtocol,
    };
}
