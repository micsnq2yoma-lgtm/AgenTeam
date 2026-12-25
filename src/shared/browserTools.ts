export const STANDARD_PLAYWRIGHT_MCP_ID = 'playwright' as const;
export const MANAGED_BROWSER_MCP_ID = 'agenteam-browser' as const;
/**
 * The managed Browser id before the rename. Persisted selections are rewritten
 * by `normalizeMcpSelection`; server definitions frozen in older Session
 * snapshots may still carry it, so runtime checks use `isManagedBrowserMcpId`.
 */
export const LEGACY_MANAGED_BROWSER_MCP_ID = 'myagents-browser' as const;

export function isManagedBrowserMcpId(serverId: string | undefined): boolean {
  return serverId === MANAGED_BROWSER_MCP_ID || serverId === LEGACY_MANAGED_BROWSER_MCP_ID;
}

export const DEFAULT_STANDARD_PLAYWRIGHT_ARGS = ['--isolated'] as const;

export type StandardPlaywrightProfileMode = 'isolated' | 'persistent';

export interface StandardPlaywrightProfileArgs {
  mode: StandardPlaywrightProfileMode;
  userDataDir: string;
  remainingArgs: string[];
}

/**
 * Keep the settings UI at two user-facing profile modes while preserving the
 * upstream argv distinction: an explicit empty argv is persistent with an
 * upstream-managed directory; only an absent config receives our isolated
 * default.
 */
export function splitStandardPlaywrightProfileArgs(configuredArgs: readonly string[] | undefined): StandardPlaywrightProfileArgs {
  const args = configuredArgs ?? DEFAULT_STANDARD_PLAYWRIGHT_ARGS;
  let mode: StandardPlaywrightProfileMode = configuredArgs === undefined ? 'isolated' : 'persistent';
  let userDataDir = '';
  const remainingArgs: string[] = [];

  for (const arg of args) {
    if (arg === '--isolated') {
      mode = 'isolated';
      userDataDir = '';
    } else if (arg.startsWith('--user-data-dir=')) {
      mode = 'persistent';
      userDataDir = arg.slice('--user-data-dir='.length);
    } else {
      remainingArgs.push(arg);
    }
  }

  return { mode, userDataDir, remainingArgs };
}

export function standardPlaywrightProfileArgs(mode: StandardPlaywrightProfileMode, userDataDir: string): string[] {
  if (mode === 'isolated') return ['--isolated'];
  const directory = userDataDir.trim();
  return directory ? [`--user-data-dir=${directory}`] : [];
}

/** These product-owned catalogue identities cannot be shadowed by custom MCPs. */
export function isReservedBuiltinBrowserMcpId(serverId: string): boolean {
  return serverId === STANDARD_PLAYWRIGHT_MCP_ID || isManagedBrowserMcpId(serverId);
}

/**
 * The managed Browser has a fixed product-owned runtime contract. Generic MCP
 * args/env are not Browser settings and must not be exposed as if they were.
 */
export function hasUserEditableMcpSettings(serverId: string): boolean {
  return serverId !== MANAGED_BROWSER_MCP_ID;
}

/**
 * The two AgenTeam-owned browser entries intentionally expose overlapping
 * browser_* tools. Keep a single execution selection (Session, Agent default,
 * Launcher, or Task override) mutually exclusive for these exact preset IDs:
 * selecting one removes the other; deselecting one never changes its peer.
 * Global MCP availability and custom MCPs are deliberately outside this rule.
 */
export function applyBuiltinBrowserExecutionToolToggle(current: readonly string[], serverId: string, enabled: boolean, managedBrowserReady: boolean): string[] {
  const next = new Set(current);
  if (!enabled) {
    next.delete(serverId);
    return [...next];
  }

  if (serverId === MANAGED_BROWSER_MCP_ID && !managedBrowserReady) {
    return [...next];
  }

  next.add(serverId);
  if (serverId === STANDARD_PLAYWRIGHT_MCP_ID) {
    next.delete(MANAGED_BROWSER_MCP_ID);
  } else if (serverId === MANAGED_BROWSER_MCP_ID) {
    next.delete(STANDARD_PLAYWRIGHT_MCP_ID);
  }
  return [...next];
}

export type BrowserResourceState =
  | 'never_installed'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'ready'
  | 'updating'
  | 'install_failed'
  | 'update_failed'
  | 'unsupported';

export interface BrowserResourceStatus {
  platform?: string;
  requiredRevision: string;
  installedRevision?: string;
  installAuthorized: boolean;
  state: BrowserResourceState;
  operationId?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  progressPercent?: number;
  errorCode?: string;
  retryable: boolean;
  automaticRetryCount: number;
  statusRevision: number;
  updatedAt: string;
}

/**
 * States in which the Rust owner is actively working on the resource. Every
 * surface that starts or observes an install must treat all of them as
 * "busy": checking/verifying/installing arrive after the visible download and
 * looking idle in between is exactly the "click did nothing" bug.
 */
const BROWSER_RESOURCE_BUSY_STATES: ReadonlySet<BrowserResourceState> = new Set([
  'checking',
  'downloading',
  'verifying',
  'installing',
  'updating',
]);

export type BrowserResourceErrorCode =
  | 'BROWSER_RESOURCE_CHECK_FAILED'
  | 'BROWSER_RESOURCE_DOWNLOAD_FAILED'
  | 'BROWSER_RESOURCE_VERIFY_FAILED'
  | 'BROWSER_RESOURCE_DISK_FULL'
  | 'BROWSER_RESOURCE_INSTALL_FAILED'
  | 'BROWSER_RESOURCE_UPDATE_FAILED'
  | 'BROWSER_RESOURCE_UNSUPPORTED';

const KNOWN_BROWSER_RESOURCE_ERROR_CODES: ReadonlySet<BrowserResourceErrorCode> = new Set([
  'BROWSER_RESOURCE_CHECK_FAILED',
  'BROWSER_RESOURCE_DOWNLOAD_FAILED',
  'BROWSER_RESOURCE_VERIFY_FAILED',
  'BROWSER_RESOURCE_DISK_FULL',
  'BROWSER_RESOURCE_INSTALL_FAILED',
  'BROWSER_RESOURCE_UPDATE_FAILED',
  'BROWSER_RESOURCE_UNSUPPORTED',
]);

function matchBrowserResourceErrorCode(raw: string | null | undefined): BrowserResourceErrorCode | null {
  if (!raw) return null;
  const match = raw.match(/BROWSER_RESOURCE_[A-Z_]+/);
  if (!match) return null;
  const candidate = match[0] as BrowserResourceErrorCode;
  return KNOWN_BROWSER_RESOURCE_ERROR_CODES.has(candidate) ? candidate : null;
}

export function extractBrowserResourceErrorCode(
  error: unknown,
  fallbackCode?: string | null,
): BrowserResourceErrorCode | null {
  const raw =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string'
          ? (error as { message: string }).message
          : null;
  return matchBrowserResourceErrorCode(raw) ?? matchBrowserResourceErrorCode(fallbackCode);
}

export function isBrowserResourceBusy(status: BrowserResourceStatus | null | undefined): boolean {
  return status !== null && status !== undefined && BROWSER_RESOURCE_BUSY_STATES.has(status.state);
}

/** Progress as a UI percentage; unknown/NaN/missing values collapse to 0. */
export function browserResourceProgress(status: BrowserResourceStatus | null | undefined): number {
  const value = status?.progressPercent;
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function isBrowserResourceReady(status: BrowserResourceStatus | null | undefined): boolean {
  return status?.state === 'ready' && status.installAuthorized && status.installedRevision === status.requiredRevision;
}

export function selectLatestBrowserResourceStatus(current: BrowserResourceStatus | null | undefined, incoming: BrowserResourceStatus): BrowserResourceStatus {
  if (!current || incoming.statusRevision >= current.statusRevision) return incoming;
  return current;
}

export function shouldAutoMaintainBrowserResource(status: BrowserResourceStatus | null | undefined): boolean {
  if (!status?.installAuthorized) return false;
  return (
    !isBrowserResourceReady(status) &&
    status.state !== 'downloading' &&
    status.state !== 'verifying' &&
    status.state !== 'installing' &&
    status.state !== 'updating' &&
    status.state !== 'unsupported'
  );
}
