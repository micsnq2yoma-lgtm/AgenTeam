/**
 * MCP OAuth State Store
 *
 * Persists non-secret OAuth state (discovery, registration ids, token expiry /
 * scope / revision) to disk. Secrets — access / refresh tokens and client
 * secrets — live in the Rust-owned secret vault (connector catalog C2, see
 * ./secret-vault.ts); legacy plaintext found in the file is migrated there on
 * first access. Handles atomic writes and migration from legacy
 * mcp_oauth_tokens.json.
 *
 * File: ~/.agenteam/mcp_oauth_state.json (mode 0o600)
 *
 * Write order for a credential: vault first, then the file's revision bump,
 * both under the state-store lock. Readers that observe a new revision
 * therefore always find the matching secret in the vault.
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  HydratedOAuthState,
  LegacyOAuthToken,
  McpOAuthState,
  McpOAuthStateStore,
  OAuthTokenData,
  StoredOAuthToken,
} from './types';
import { getSecretVault, vaultKeyForOAuth, type SecretDocument } from './secret-vault';
import { ensureDirSync } from '../utils/fs-utils';
import { withFileLock } from '../utils/file-lock';

export function getOAuthConfigDir(): string {
  return process.env.AGENTEAM_CONFIG_DIR || join(homedir(), '.agenteam');
}

function getStateFile(): string {
  return join(getOAuthConfigDir(), 'mcp_oauth_state.json');
}

function getLegacyTokenFile(): string {
  return join(getOAuthConfigDir(), 'mcp_oauth_tokens.json');
}

/** 24h discovery cache validity */
export const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const WRITE_LOCK_TIMEOUT_MS = 10 * 1000;
const WRITE_LOCK_STALE_MS = 30 * 1000;

function ensureDir(): void {
  const configDir = getOAuthConfigDir();
  ensureDirSync(configDir);
}

function getStateLockPath(): string {
  const locksDir = join(getOAuthConfigDir(), 'mcp_oauth_locks');
  ensureDirSync(locksDir);
  return join(locksDir, 'state-store.lock');
}

// Per-async-chain reentrancy flag. Two concurrent callers each have their own
// ALS frame, so they don't bypass each other. A genuine recursive call from
// inside the lock's `op` (same async chain) sees the flag and skips re-locking.
const insideWriteLock = new AsyncLocalStorage<true>();

async function withWriteLock<T>(fn: () => T | Promise<T>): Promise<T> {
  if (insideWriteLock.getStore()) {
    return await fn();
  }

  return await withFileLock(
    {
      lockPath: getStateLockPath(),
      timeoutMs: WRITE_LOCK_TIMEOUT_MS,
      staleMs: WRITE_LOCK_STALE_MS,
    },
    async () => insideWriteLock.run(true, async () => fn()),
  );
}

/** Migrate legacy mcp_oauth_tokens.json to new state format */
function migrateFromLegacy(): McpOAuthStateStore {
  try {
    const legacyTokenFile = getLegacyTokenFile();
    if (!existsSync(legacyTokenFile)) return {};
    const raw = readFileSync(legacyTokenFile, 'utf-8');
    const legacy = JSON.parse(raw) as Record<string, LegacyOAuthToken>;
    const migrated: McpOAuthStateStore = {};

    for (const [serverId, old] of Object.entries(legacy)) {
      if (!old?.accessToken) continue;
      migrated[serverId] = {
        token: {
          accessToken: old.accessToken,
          refreshToken: old.refreshToken,
          tokenType: old.tokenType || 'Bearer',
          expiresAt: old.expiresAt,
          scope: old.scope,
        },
        // Legacy data was always manual config
        manualConfig: old.clientId ? { clientId: old.clientId } : undefined,
        // Store tokenEndpoint from legacy for refresh
        discovery: old.serverUrl ? {
          authServerUrl: '',
          authorizationEndpoint: '',
          tokenEndpoint: old.serverUrl,
          discoveredAt: 0, // Expired — will re-discover on next probe
        } : undefined,
      };
    }

    console.log(`[mcp-oauth] Migrated ${Object.keys(migrated).length} entries from legacy token file`);
    return migrated;
  } catch (err) {
    console.error('[mcp-oauth] Legacy migration failed:', err);
    return {};
  }
}

// In-memory mirror of the last parsed store. Disk remains the source of truth
// because OAuth state is shared by multiple sidecar processes.
let memoryCache: McpOAuthStateStore | null = null;
let memoryCacheFile: string | null = null;

/** Load the full OAuth state store from disk */
export function loadStateStore(_forceReload = false): McpOAuthStateStore {
  const stateFile = getStateFile();
  if (memoryCacheFile !== stateFile) {
    memoryCache = null;
    memoryCacheFile = stateFile;
  }

  try {
    if (existsSync(stateFile)) {
      const raw = readFileSync(stateFile, 'utf-8');
      memoryCache = JSON.parse(raw) as McpOAuthStateStore;
      return memoryCache;
    }
    // First load — try migration from legacy
    const migrated = migrateFromLegacy();
    if (Object.keys(migrated).length > 0) {
      // Fire-and-forget — first-load migration is best-effort, errors get logged.
      void saveStateStore(migrated).catch(err => {
        console.error('[mcp-oauth] Failed to persist migrated state:', err);
      });
      memoryCache = migrated;
      memoryCacheFile = stateFile;
    } else {
      memoryCache = migrated;
    }
    return migrated;
  } catch (err) {
    console.error('[mcp-oauth] Failed to load state store:', err);
    return memoryCache ?? {};
  }
}

function saveStateStoreUnlocked(store: McpOAuthStateStore): void {
  const stateFile = getStateFile();
  ensureDir();
  const tmpFile = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 });
  renameSync(tmpFile, stateFile);
  memoryCache = store;
  memoryCacheFile = stateFile;
}

/** Save the full state store to disk (atomic write via tmp+rename) and update cache */
export async function saveStateStore(store: McpOAuthStateStore): Promise<void> {
  try {
    await withWriteLock(() => saveStateStoreUnlocked(store));
  } catch (err) {
    console.error('[mcp-oauth] Failed to save state store:', err);
  }
}

/** Get state for a specific server */
export function getServerState(serverId: string): McpOAuthState | undefined {
  return loadStateStore()[serverId];
}

type NonTokenStatePatch = Omit<Partial<McpOAuthState>, 'token' | 'tokenRevision'>;
type NonTokenStateField = Exclude<keyof McpOAuthState, 'token' | 'tokenRevision'>;

// ===== Secret vault split (C2) =====

/** Vault document fields for one server. */
const SECRET_ACCESS = 'accessToken';
const SECRET_REFRESH = 'refreshToken';
const SECRET_CLIENT = 'clientSecret';
const SECRET_MANUAL_CLIENT = 'manualClientSecret';

function vault() {
  return getSecretVault(getOAuthConfigDir());
}

export function storedTokenHasRefresh(token: StoredOAuthToken | undefined): boolean {
  return token?.hasRefreshToken === true || Boolean(token?.refreshToken);
}

function toStoredToken(token: OAuthTokenData): StoredOAuthToken {
  const { accessToken: _access, refreshToken, ...meta } = token;
  void _access;
  return { ...meta, hasRefreshToken: Boolean(refreshToken) };
}

/** Pull legacy plaintext secrets out of a persisted state entry. */
function splitLegacySecrets(state: McpOAuthState): { secrets: SecretDocument; stripped: McpOAuthState } {
  const secrets: SecretDocument = {};
  const stripped: McpOAuthState = { ...state };
  if (state.token && (state.token.accessToken || state.token.refreshToken)) {
    const { accessToken, refreshToken, ...meta } = state.token;
    if (accessToken) secrets[SECRET_ACCESS] = accessToken;
    if (refreshToken) secrets[SECRET_REFRESH] = refreshToken;
    stripped.token = { ...meta, hasRefreshToken: meta.hasRefreshToken || Boolean(refreshToken) };
  }
  if (state.registration?.clientSecret) {
    const { clientSecret, ...rest } = state.registration;
    secrets[SECRET_CLIENT] = clientSecret;
    stripped.registration = rest;
  }
  if (state.manualConfig?.clientSecret) {
    const { clientSecret, ...rest } = state.manualConfig;
    secrets[SECRET_MANUAL_CLIENT] = clientSecret;
    stripped.manualConfig = rest;
  }
  return { secrets, stripped };
}

/** True when a state entry still carries pre-vault plaintext secrets. */
export function stateHasPlaintextSecrets(state: McpOAuthState): boolean {
  return Object.keys(splitLegacySecrets(state).secrets).length > 0;
}

async function readSecrets(serverId: string): Promise<SecretDocument> {
  return (await vault().get(vaultKeyForOAuth(serverId))) ?? {};
}

async function mutateSecrets(
  serverId: string,
  mutate: (doc: SecretDocument) => SecretDocument,
): Promise<void> {
  const current = await readSecrets(serverId);
  const next = mutate({ ...current });
  for (const [key, value] of Object.entries(next)) {
    if (typeof value !== 'string' || value.length === 0) delete next[key];
  }
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  await vault().put(vaultKeyForOAuth(serverId), next);
}

/**
 * Move legacy plaintext secrets of one server into the vault and strip them
 * from the file. Plaintext still in the file wins over the vault: current
 * writers always strip it, so plaintext can only come from a writer that does
 * not know the vault (an older app version) and is therefore the most recent
 * value; after an interrupted migration both copies are identical. Returns
 * false when the vault is unavailable.
 */
async function migrateServerSecretsUnlocked(store: McpOAuthStateStore, serverId: string): Promise<boolean> {
  const state = store[serverId];
  if (!state) return true;
  const { secrets, stripped } = splitLegacySecrets(state);
  if (Object.keys(secrets).length === 0) return true;
  try {
    await mutateSecrets(serverId, doc => ({ ...doc, ...secrets }));
  } catch (err) {
    console.warn(`[mcp-oauth] Secret vault unavailable; kept legacy credential for ${serverId}:`, err instanceof Error ? err.message : err);
    return false;
  }
  store[serverId] = stripped;
  return true;
}

/**
 * Per-server state with secrets resolved. Prefers the vault; legacy plaintext
 * still in the file is used (and migrated) when present. A vault outage
 * yields a state without secrets, i.e. "credential missing" for callers.
 */
export async function hydrateServerState(serverId: string): Promise<HydratedOAuthState | undefined> {
  let state = loadStateStore(true)[serverId];
  if (!state) return undefined;
  const legacy = splitLegacySecrets(state).secrets;
  if (Object.keys(legacy).length > 0) {
    try {
      await withWriteLock(async () => {
        const store = loadStateStore(true);
        const before = store[serverId];
        if (await migrateServerSecretsUnlocked(store, serverId) && store[serverId] !== before) {
          saveStateStoreUnlocked(store);
        }
      });
      state = loadStateStore(true)[serverId] ?? state;
    } catch (err) {
      console.warn(`[mcp-oauth] Legacy secret migration failed for ${serverId}:`, err instanceof Error ? err.message : err);
    }
  }

  let secrets: SecretDocument = {};
  try {
    secrets = await readSecrets(serverId);
  } catch (err) {
    console.warn(`[mcp-oauth] Secret vault read failed for ${serverId}:`, err instanceof Error ? err.message : err);
  }
  const pick = (vaultKey: string, legacyValue: string | undefined) => secrets[vaultKey] ?? legacyValue;

  const { token, registration, manualConfig, ...rest } = state;
  const hydrated: HydratedOAuthState = { ...rest };
  if (registration) {
    const clientSecret = pick(SECRET_CLIENT, legacy[SECRET_CLIENT]);
    hydrated.registration = { ...registration, ...(clientSecret ? { clientSecret } : {}) };
  }
  if (manualConfig) {
    const clientSecret = pick(SECRET_MANUAL_CLIENT, legacy[SECRET_MANUAL_CLIENT]);
    hydrated.manualConfig = { ...manualConfig, ...(clientSecret ? { clientSecret } : {}) };
  }
  if (token) {
    const accessToken = pick(SECRET_ACCESS, legacy[SECRET_ACCESS]);
    const refreshToken = pick(SECRET_REFRESH, legacy[SECRET_REFRESH]);
    if (accessToken) {
      const { hasRefreshToken: _flag, accessToken: _a, refreshToken: _r, ...meta } = token;
      void _flag; void _a; void _r;
      hydrated.token = { ...meta, accessToken, ...(refreshToken ? { refreshToken } : {}) };
    }
  }
  return hydrated;
}

/** Update non-credential state for a specific server (merge). Client secrets go to the vault. */
export async function updateServerState(serverId: string, patch: NonTokenStatePatch): Promise<void> {
  try {
    await withWriteLock(async () => {
      const nextPatch: NonTokenStatePatch = { ...patch };
      const secretPatch: Record<string, string | undefined> = {};
      if (patch.registration) {
        const { clientSecret, ...rest } = patch.registration;
        nextPatch.registration = rest;
        secretPatch[SECRET_CLIENT] = clientSecret;
      }
      if (patch.manualConfig) {
        const { clientSecret, ...rest } = patch.manualConfig;
        nextPatch.manualConfig = rest;
        secretPatch[SECRET_MANUAL_CLIENT] = clientSecret;
      }
      if (Object.keys(secretPatch).length > 0) {
        // A new registration / manual config replaces the old secret, including
        // clearing it when the new one has none.
        await mutateSecrets(serverId, doc => {
          for (const [key, value] of Object.entries(secretPatch)) {
            if (value) doc[key] = value;
            else delete doc[key];
          }
          return doc;
        });
      }
      const store = loadStateStore(true);
      store[serverId] = { ...store[serverId], ...nextPatch };
      saveStateStoreUnlocked(store);
    });
  } catch (err) {
    console.error(`[mcp-oauth] Failed to update state for ${serverId}:`, err);
  }
}

/** Clear a specific non-credential field from server state. */
export async function clearServerField(serverId: string, field: NonTokenStateField): Promise<void> {
  try {
    await withWriteLock(async () => {
      if (field === 'registration' || field === 'manualConfig') {
        const secretKey = field === 'registration' ? SECRET_CLIENT : SECRET_MANUAL_CLIENT;
        await mutateSecrets(serverId, doc => {
          delete doc[secretKey];
          return doc;
        });
      }
      const store = loadStateStore(true);
      if (store[serverId]) {
        delete store[serverId][field];
        // Remove empty entries
        if (Object.keys(store[serverId]).length === 0) {
          delete store[serverId];
        }
        saveStateStoreUnlocked(store);
      }
    });
  } catch (err) {
    console.error(`[mcp-oauth] Failed to clear ${field} for ${serverId}:`, err);
  }
}

function nextTokenRevision(current: number | undefined): number {
  return Number.isSafeInteger(current) && (current ?? 0) >= 0
    ? (current ?? 0) + 1
    : 1;
}

function currentTokenRevision(current: number | undefined): number {
  return Number.isSafeInteger(current) && (current ?? 0) >= 0 ? current ?? 0 : 0;
}

/** Vault first, then file: a reader that sees the new revision finds the secret. */
async function commitTokenUnlocked(
  store: McpOAuthStateStore,
  serverId: string,
  token: OAuthTokenData,
  tokenRevision: number,
): Promise<void> {
  await migrateServerSecretsUnlocked(store, serverId);
  await mutateSecrets(serverId, doc => {
    doc[SECRET_ACCESS] = token.accessToken;
    if (token.refreshToken) doc[SECRET_REFRESH] = token.refreshToken;
    else delete doc[SECRET_REFRESH];
    return doc;
  });
  store[serverId] = { ...store[serverId], token: toStoredToken(token), tokenRevision };
  saveStateStoreUnlocked(store);
}

/**
 * Persist a credential and its revision as one atomic state-store mutation.
 * Unlike best-effort metadata writes, credential write failures propagate so
 * callers cannot report a refresh that other Sidecars cannot observe.
 */
export async function setServerToken(
  serverId: string,
  token: OAuthTokenData,
): Promise<number> {
  return await withWriteLock(async () => {
    const store = loadStateStore(true);
    const tokenRevision = nextTokenRevision(store[serverId]?.tokenRevision);
    await commitTokenUnlocked(store, serverId, token, tokenRevision);
    return tokenRevision;
  });
}

/**
 * Commit a refresh response only if no authorization/revoke mutation occurred
 * while its token-endpoint request was in flight. The compare and write share
 * the state-store lock, so an obsolete response cannot resurrect a revoked
 * credential or overwrite a newer authorization grant.
 */
export async function setServerTokenIfRevision(
  serverId: string,
  expectedRevision: number,
  token: OAuthTokenData,
): Promise<number | null> {
  return await withWriteLock(async () => {
    const store = loadStateStore(true);
    const currentRevision = currentTokenRevision(store[serverId]?.tokenRevision);
    if (currentRevision !== expectedRevision) return null;

    const tokenRevision = nextTokenRevision(currentRevision);
    await commitTokenUnlocked(store, serverId, token, tokenRevision);
    return tokenRevision;
  });
}

/** Clear a credential while retaining a monotonic tombstone revision. */
export async function clearServerToken(serverId: string): Promise<number> {
  return await withWriteLock(async () => {
    const store = loadStateStore(true);
    const current = store[serverId];
    const tokenRevision = nextTokenRevision(current?.tokenRevision);
    // Drop the file token first: if the vault delete fails, the credential is
    // already unusable (no metadata → "missing"), and the error still propagates.
    const next = { ...current, tokenRevision };
    delete next.token;
    store[serverId] = next;
    saveStateStoreUnlocked(store);
    await mutateSecrets(serverId, doc => {
      delete doc[SECRET_ACCESS];
      delete doc[SECRET_REFRESH];
      return doc;
    });
    return tokenRevision;
  });
}

/** Check if discovery cache is still valid */
export function isDiscoveryCacheValid(discovery: McpOAuthState['discovery']): boolean {
  if (!discovery?.discoveredAt) return false;
  return Date.now() - discovery.discoveredAt < DISCOVERY_TTL_MS;
}

export function resetStateStoreCacheForTests(): void {
  memoryCache = null;
  memoryCacheFile = null;
}
