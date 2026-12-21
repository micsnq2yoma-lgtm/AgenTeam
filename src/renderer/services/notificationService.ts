/**
 * OS notification service.
 *
 * Front-end's only job here is "should we ask the OS to show a toast right
 * now?" — gating on user focus and throttling. The actual toast rendering and
 * (critically) click handling live in Rust (`notification.rs`), so the
 * `tab_id` deep-link path is structural rather than a JS-side time-window
 * race.
 *
 * Why no `@tauri-apps/plugin-notification` import: that package's
 * `sendNotification` returns void on desktop and never gives us a handle to
 * attach `onclick`, so click activation always silently failed on Windows.
 * The Rust module bypasses the plugin's JS shim and uses
 * `tauri-winrt-notification`'s `Toast::on_activated` directly.
 */

import { invoke } from '@tauri-apps/api/core';

import { desktopRequestId, type InteractiveRequest } from '../../shared/desktopNotification';
import { i18n } from '@/i18n';
import { isTauriEnvironment } from '../utils/browserMock';

const recentRequests = new Set<string>();

let isWindowVisible = true;

/**
 * Update window visibility state.
 * Called by useTrayEvents when window is hidden/shown.
 */
export function setWindowVisible(visible: boolean): void {
    isWindowVisible = visible;
    console.log('[Notification] Window visibility updated:', visible);
}

/**
 * Returns true when the user isn't actively looking at the app, so a system
 * notification is worth showing.
 */
export function shouldNotifyUser(): boolean {
    if (!isWindowVisible) return true;
    if (document.hidden) return true;
    if (!document.hasFocus()) return true;
    return false;
}

async function notify(kind: string, request: InteractiveRequest, title: string, body: string): Promise<void> {
    if (!isTauriEnvironment()) return;
    if (!shouldNotifyUser()) return;

    const eventId = desktopRequestId(kind, request);
    if (recentRequests.has(eventId)) return;
    recentRequests.add(eventId);
    if (recentRequests.size > 512) recentRequests.delete(recentRequests.values().next().value!);

    try {
        await invoke('cmd_show_notification', {
            title,
            body,
            eventId,
            tabId: null,
            sessionId: request.sessionId ?? null,
            workspacePath: null,
        });
    } catch (error) {
        recentRequests.delete(eventId);
        console.warn('[Notification] cmd_show_notification failed:', error);
    }
}

function notificationText(key: string, options?: Record<string, unknown>): string {
    return String(i18n.t(`app:notifications.${key}`, options));
}

export function notifyPermissionRequest(toolName: string, request: InteractiveRequest): void {
    void notify('permission', request, notificationText('permissionTitle'), notificationText('permissionBody', { toolName }));
}

export function notifyAskUserQuestion(request: InteractiveRequest): void {
    void notify('question', request, notificationText('askUserTitle'), notificationText('askUserBody'));
}

export function notifyPlanModeRequest(request: InteractiveRequest): void {
    void notify('plan', request, notificationText('planModeTitle'), notificationText('planModeBody'));
}

/**
 * Initialize notification service.
 *
 * Native setup and macOS permission ownership live in Rust. Enabling the
 * setting later also asks through plugin-notification from SettingsPage.
 */
export async function initNotificationService(): Promise<void> {
    // No-op kept for symmetry with existing call sites.
}
