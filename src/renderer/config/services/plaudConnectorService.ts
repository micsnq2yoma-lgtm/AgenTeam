import { invoke } from '@tauri-apps/api/core';

import { listenWithCleanup } from '@/utils/tauriListen';

/**
 * Plaud recording connector. Rust owns the authorization (keychain), the
 * official Plaud MCP session and the background sync into Records; the
 * Renderer only drives sign-in and reads this status — it never sees a token.
 * See specs/tech_docs/plaud_connector.md.
 */
export type PlaudRegion = 'ai' | 'cn';

export interface PlaudStatus {
  connected: boolean;
  region: PlaudRegion | null;
  connectedAtMs: number | null;
  reauthorizationRequired: boolean;
  syncing: boolean;
  lastSyncAtMs: number | null;
  /** A `PlaudErrorCode` from the last failed sync, or null. */
  lastError: string | null;
  importedCount: number;
}

export interface PlaudSyncReport {
  imported: number;
  updated: number;
  failed: number;
}

export interface PlaudError {
  code: string;
  detail: string;
}

export const PLAUD_CONNECTOR_CHANGED_EVENT = 'plaud-connector:changed';

export function isPlaudError(value: unknown): value is PlaudError {
  return typeof value === 'object' && value !== null && typeof (value as PlaudError).code === 'string';
}

export const getPlaudStatus = () => invoke<PlaudStatus>('cmd_plaud_status');

export const beginPlaudConnect = (region: PlaudRegion) =>
  invoke<{ authorizationUrl: string }>('cmd_plaud_connect_begin', { region });

/** Resolves once the browser redirect returns (or rejects on cancel / timeout). */
export const completePlaudConnect = () => invoke<PlaudStatus>('cmd_plaud_connect_complete');

export const cancelPlaudConnect = () => invoke<void>('cmd_plaud_connect_cancel');

export const syncPlaudNow = () => invoke<PlaudSyncReport>('cmd_plaud_sync_now');

export const disconnectPlaud = () => invoke<PlaudStatus>('cmd_plaud_disconnect');

/** Listens until `signal` aborts. */
export const onPlaudStatusChanged = (handler: () => void, signal: AbortSignal) =>
  listenWithCleanup(PLAUD_CONNECTOR_CHANGED_EVENT, handler, signal);
