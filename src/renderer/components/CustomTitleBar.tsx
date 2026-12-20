/**
 * CustomTitleBar - Chrome-style titlebar with integrated tabs
 *
 * Key insight: data-tauri-drag-region must be on SPECIFIC draggable elements,
 * not just the parent container. Also, -webkit-app-region CSS CONFLICTS with
 * Tauri's mechanism on macOS WebKit.
 *
 * Windows: Custom window controls (minimize, maximize, close) are added since
 * we use decorations: false on Windows for custom title bar styling.
 */

import {
  MinusIcon,
  StopIcon,
  CloseIcon,
  RefreshIcon,
  UndoIcon,
  CopyIcon,
} from '@/components/icons';
import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isTauri } from '@/api/tauriClient';
import UpdatePopover from '@/components/UpdatePopover';
import type { UpdateChannel, UpdaterPhase } from '@/hooks/useUpdater';

interface CustomTitleBarProps {
    /** Optional titlebar content; without it the whole middle stays draggable. */
    children?: ReactNode;
    /** Whether an update is ready to install */
    updateReady?: boolean;
    /** Authoritative updater phase (available | downloading | ready | installing ...) */
    updatePhase?: UpdaterPhase;
    /** Version of the update available, downloading, or ready to install */
    updateVersion?: string | null;
    /** Running app version for the `running -> target` popover badge */
    runningVersion?: string;
    /** Release notes markdown for the active update */
    updateNotes?: string | null;
    /** Download progress percent (0-100) */
    updateProgress?: number | null;
    /** Version dismissed for the current session only */
    sessionDismissedVersion?: string | null;
    /** Effective update channel that owns the ready package */
    updateChannel?: UpdateChannel;
    /** Whether an install is currently in flight (post-click). When true the
     *  button shows a spinner and is disabled to prevent double-clicks. */
    updateInstalling?: boolean;
    /** Whether a silent download is replacing the pending bytes. When true
     *  the button hides entirely — clicking install mid-replacement would
     *  land on inconsistent cache/disk state. The button reappears with the
     *  new version once the replacement commits. */
    updatePreparing?: boolean;
    /** Callback when user confirms download from the popover */
    onDownloadAvailable?: () => void;
    /** Callback when user clicks "Restart to Update" inside the popover */
    onRestartAndUpdate?: () => void;
    /** Callback when user clicks "Skip this version" inside the popover */
    onSkipVersion?: (version: string) => void;
    /** Callback when user clicks "Later" inside the popover */
    onDismissForSession?: (version: string) => void;
    /** Number of restorable conversations from the previous session (Issue
     *  #309). `> 0` shows the "恢复对话" pill; surfaced by App only when the last
     *  exit was NOT a deliberate quit (crash / update-restart). */
    restoreCount?: number;
    /** Click the pill body → restore the previous session. */
    onRestoreSession?: () => void;
    /** Click the pill's ✕ → dismiss without restoring. */
    onDismissRestore?: () => void;
}

const EDGE_DRAG_REGION_WIDTH = 30;

function detectIsWindows(): boolean {
    return typeof navigator !== 'undefined' && Boolean(navigator.platform?.includes('Win'));
}

function TitlebarDragSpacer({ className = '', style }: { className?: string; style?: CSSProperties }) {
    return (
        <div
            className={`h-full flex-shrink-0 ${className}`}
            style={style}
            data-tauri-drag-region
            aria-hidden="true"
        />
    );
}

export default function CustomTitleBar({
    children,
    updateReady,
    updatePhase,
    updateVersion,
    runningVersion,
    updateNotes,
    updateProgress = null,
    sessionDismissedVersion = null,
    updateChannel = 'stable',
    updateInstalling,
    updatePreparing,
    onDownloadAvailable,
    onRestartAndUpdate,
    onSkipVersion,
    onDismissForSession,
    restoreCount = 0,
    onRestoreSession,
    onDismissRestore,
}: CustomTitleBarProps) {
    const { t } = useTranslation('app');
    const isWindows = detectIsWindows();
    const [isMaximized, setIsMaximized] = useState(false);
    const [updatePopoverOpen, setUpdatePopoverOpen] = useState(false);
    const updatePillRef = useRef<HTMLButtonElement | null>(null);

    const effectivePhase: UpdaterPhase = updateInstalling
        ? 'installing'
        : updatePhase ?? (updateReady ? 'ready' : 'idle');

    const pillAllowedByPhase = updatePhase
        ? (effectivePhase === 'available' ||
              effectivePhase === 'downloading' ||
              effectivePhase === 'ready' ||
              effectivePhase === 'installing') &&
          Boolean(updateVersion) &&
          !(effectivePhase === 'ready' && updatePreparing)
        : Boolean(updateReady && !updatePreparing);

    const showUpdatePill =
        updateChannel === 'stable' && Boolean(updateVersion) &&
        pillAllowedByPhase &&
        !(updateVersion && sessionDismissedVersion === updateVersion);

    useEffect(() => {
        if (!showUpdatePill && updatePopoverOpen) {
            setUpdatePopoverOpen(false);
        }
    }, [showUpdatePill, updatePopoverOpen]);

    // Listen for fullscreen changes
    useEffect(() => {
        if (!isTauri()) return;

        let mounted = true;

        const checkWindowState = async () => {
            if (!mounted) return;
            try {
                const { getCurrentWindow } = await import('@tauri-apps/api/window');
                const win = getCurrentWindow();
                const max = await win.isMaximized();
                if (mounted) {
                    setIsMaximized(max);
                }
            } catch (e) {
                console.error('Failed to check window state:', e);
            }
        };

        // Initial check
        checkWindowState();

        // Use resize event listener with debounce instead of polling
        // macOS fullscreen exit animation takes ~500-700ms, so we do a
        // second delayed check to catch the final state after animation.
        let resizeTimeout: NodeJS.Timeout;
        let animationTimeout: NodeJS.Timeout;
        const onResize = () => {
            clearTimeout(resizeTimeout);
            clearTimeout(animationTimeout);
            resizeTimeout = setTimeout(checkWindowState, 150);
            animationTimeout = setTimeout(checkWindowState, 700);
        };

        window.addEventListener('resize', onResize);

        return () => {
            mounted = false;
            window.removeEventListener('resize', onResize);
            clearTimeout(resizeTimeout);
            clearTimeout(animationTimeout);
        };
    }, []);

    // Windows window control handlers
    const handleMinimize = async () => {
        if (!isTauri()) return;
        try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            await getCurrentWindow().minimize();
        } catch (e) {
            console.error('Failed to minimize:', e);
        }
    };

    const handleMaximize = async () => {
        if (!isTauri()) return;
        try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            const win = getCurrentWindow();
            if (await win.isMaximized()) {
                await win.unmaximize();
            } else {
                await win.maximize();
            }
        } catch (e) {
            console.error('Failed to toggle maximize:', e);
        }
    };

    const handleClose = async () => {
        if (!isTauri()) return;
        try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            await getCurrentWindow().close();
        } catch (e) {
            console.error('Failed to close:', e);
        }
    };

    const pillHeightClass = isWindows ? 'h-5' : 'h-7';

    return (
        <div
            className={`custom-titlebar global-titlebar flex ${isWindows ? 'h-6' : 'h-11'} flex-shrink-0 items-center bg-[var(--paper-elevated)] pl-2`}
            data-titlebar-variant="seamless-24"
            data-tauri-drag-region
        >
            {/* Windows: keep a reliable left-edge drag target even when tabs fill the bar. */}
            {isWindows && (
                <div
                    className="h-full flex-shrink-0"
                    style={{ width: EDGE_DRAG_REGION_WIDTH }}
                    data-tauri-drag-region
                />
            )}

            {children ? (
                <div className="flex h-full min-w-0 flex-1 items-center overflow-hidden" data-no-drag>
                    {children}
                </div>
            ) : (
                <TitlebarDragSpacer className="min-w-0 flex-1" />
            )}

            {/* Right-edge drag target. Kept fixed so crowded tabs never cover it. */}
            <TitlebarDragSpacer style={{ width: EDGE_DRAG_REGION_WIDTH }} />

            {/* Right side actions. Buttons are non-drag; explicit gaps remain draggable. */}
            <div className="flex h-full flex-shrink-0 items-center" data-no-drag>
                <TitlebarDragSpacer className="w-1" />
                {/* "恢复对话" pill (Issue #309) — opt-in restore of the previous
                    session, shown only when the last exit was NOT a deliberate
                    quit (crash / update-restart; decided in App). A compound
                    pill: the body restores, the trailing ✕ dismisses. Lower
                    emphasis than the green update pill (a soft terracotta tint,
                    not a call-to-action) since it's optional and dismissable. */}
                {restoreCount > 0 && (
                    <>
                        <div
                            className={`flex ${pillHeightClass} items-center rounded-full border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] shadow-sm`}
                            data-no-drag
                        >
                            <button
                                onClick={onRestoreSession}
                                className="flex h-full items-center gap-1.5 rounded-l-full pl-3 pr-2 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--accent-warm-muted)] active:scale-95"
                                title={t('titlebar.restoreTitle', { count: restoreCount })}
                                data-no-drag
                            >
                                <UndoIcon className="h-3.5 w-3.5 text-[var(--accent-warm)]" />
                                <span>{t('titlebar.restorePrevious')}</span>
                                {restoreCount > 1 && (
                                    <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent-warm-muted)] px-1 text-xs font-semibold text-[var(--accent-warm)]">
                                        {restoreCount}
                                    </span>
                                )}
                            </button>
                            <span className="h-3.5 w-px bg-[var(--accent-warm-muted)]" />
                            <button
                                onClick={onDismissRestore}
                                className="flex h-full items-center rounded-r-full px-2 text-[var(--ink-muted)] transition-colors hover:bg-[var(--accent-warm-muted)] hover:text-[var(--ink)] active:scale-95"
                                title={t('titlebar.dismiss')}
                                data-no-drag
                            >
                                <CloseIcon className="h-3 w-3" />
                            </button>
                        </div>
                        <TitlebarDragSpacer className="w-1" />
                    </>
                )}
                {/* Update pill & anchored UpdatePopover (Option A):
                    clicking the pill opens/closes the release notes card
                    instead of immediately restarting. */}
                {showUpdatePill && (
                    <>
                        <div className="relative flex items-center" data-no-drag>
                            <button
                                ref={updatePillRef}
                                type="button"
                                onClick={
                                    effectivePhase === 'installing'
                                        ? undefined
                                        : () => setUpdatePopoverOpen((prev) => !prev)
                                }
                                disabled={effectivePhase === 'installing'}
                                aria-expanded={updatePopoverOpen}
                                aria-haspopup="dialog"
                                className={`flex ${pillHeightClass} items-center gap-1.5 rounded-full bg-[var(--success)] px-3 text-xs font-medium text-[var(--on-success)] shadow-sm transition-all hover:bg-[var(--success)] active:scale-95 disabled:cursor-wait disabled:opacity-80`}
                                title={
                                    effectivePhase === 'installing'
                                        ? t('titlebar.installingUpdate')
                                        : updateVersion
                                          ? t('titlebar.updateToVersion', { version: updateVersion })
                                          : t('titlebar.restartAndUpdate')
                                }
                                data-no-drag
                            >
                                <RefreshIcon
                                    className={`h-3.5 w-3.5 ${
                                        effectivePhase === 'installing' ||
                                        effectivePhase === 'downloading'
                                            ? 'animate-spin'
                                            : ''
                                    }`}
                                />
                                <span>
                                    {effectivePhase === 'installing'
                                        ? t('titlebar.installing')
                                        : effectivePhase === 'downloading'
                                          ? updateProgress != null
                                              ? t('titlebar.downloadingPercent', {
                                                    percent: updateProgress,
                                                })
                                              : t('titlebar.downloading')
                                          : updateVersion
                                            ? t('titlebar.newVersionPill', {
                                                      version: updateVersion,
                                                  })
                                            : t('titlebar.restartUpdate')}
                                </span>
                            </button>
                            {updateVersion && (
                                <UpdatePopover
                                    open={updatePopoverOpen}
                                    phase={effectivePhase}
                                    version={updateVersion}
                                    runningVersion={runningVersion}
                                    channel={updateChannel}
                                    notes={updateNotes}
                                    progress={updateProgress}
                                    anchorRef={updatePillRef}
                                    onDownloadAvailable={onDownloadAvailable}
                                    onRestartAndUpdate={onRestartAndUpdate}
                                    onSkipVersion={onSkipVersion}
                                    onDismissForSession={onDismissForSession}
                                    onClose={() => setUpdatePopoverOpen(false)}
                                />
                            )}
                        </div>
                        <TitlebarDragSpacer className="w-1" />
                    </>
                )}
            </div>

            {/* Windows window controls (Plan 2: ultra-refined low-contrast 24px glyphs) */}
            {isWindows && (
                <div className="flex h-full items-stretch" data-window-controls="windows" data-no-drag>
                    <button
                        type="button"
                        onClick={handleMinimize}
                        className="global-titlebar-win-btn flex h-full w-[34px] items-center justify-center"
                        title={t('titlebar.minimize')}
                        data-window-control="minimize"
                        data-no-drag
                    >
                        <MinusIcon className="h-3 w-3" strokeWidth={1.85} />
                    </button>
                    <button
                        type="button"
                        onClick={handleMaximize}
                        className="global-titlebar-win-btn flex h-full w-[34px] items-center justify-center"
                        title={isMaximized ? t('titlebar.restoreWindow') : t('titlebar.maximize')}
                        data-window-control="maximize"
                        data-no-drag
                    >
                        {isMaximized ? (
                            <CopyIcon className="h-2.5 w-2.5" strokeWidth={1.85} />
                        ) : (
                            <StopIcon className="h-2.5 w-2.5" strokeWidth={1.85} />
                        )}
                    </button>
                    <button
                        type="button"
                        onClick={handleClose}
                        className="global-titlebar-win-btn global-titlebar-win-btn-close flex h-full w-[34px] items-center justify-center"
                        title={t('titlebar.close')}
                        data-window-control="close"
                        data-no-drag
                    >
                        <CloseIcon className="h-3 w-3" strokeWidth={1.85} />
                    </button>
                </div>
            )}
        </div>
    );
}
