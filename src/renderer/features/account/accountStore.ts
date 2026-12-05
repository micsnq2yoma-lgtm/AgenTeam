import {
  getHubAccountStatus,
  getHubAvatar,
  HUB_ACCOUNT_CHANGED_EVENT,
  type HubAccountStatus,
} from '@/config/services/hubAccountService';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';

/**
 * The Renderer's single projection of the AgenTeam account. Rust owns the facts
 * (see specs/tech_docs/hub_account.md); this store only mirrors the status it
 * pushes on `hub-account:changed`, plus the avatar image for the current hash.
 * Every consumer (sidebar entry, settings, Records) reads from here.
 */
export interface AccountSnapshot {
  loadState: 'idle' | 'loading' | 'ready' | 'error';
  status: HubAccountStatus | null;
  /** `data:` URL of the current avatar, when loaded. */
  avatarUrl: string | null;
}

const initial = (): AccountSnapshot => ({ loadState: 'idle', status: null, avatarUrl: null });

let snapshot = initial();
const listeners = new Set<() => void>();
let retainCount = 0;
let projection: AbortController | null = null;
/** Bumped by every applied status, so a slower read never overwrites a newer push. */
let revision = 0;
let avatarRequest = 0;
let avatarFor: string | null = null;

function publish(patch: Partial<AccountSnapshot>) {
  snapshot = { ...snapshot, ...patch };
  for (const listener of listeners) listener();
}

export function getAccountSnapshot(): AccountSnapshot {
  return snapshot;
}

export function subscribeAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function avatarKey(status: HubAccountStatus | null): string | null {
  return status?.state === 'signedIn' && status.avatarSha256
    ? `${status.generation}:${status.avatarSha256}`
    : null;
}

function syncAvatar(status: HubAccountStatus) {
  const key = avatarKey(status);
  if (key === avatarFor) return;
  avatarFor = key;
  const request = ++avatarRequest;
  // A different account or hash: never keep showing the previous image.
  publish({ avatarUrl: null });
  if (!key) return;
  void getHubAvatar()
    .then((url) => {
      if (request === avatarRequest) publish({ avatarUrl: url });
    })
    .catch(() => {
      // Display-only; the initial/name fallback stays.
    });
}

function applyStatus(status: HubAccountStatus) {
  revision += 1;
  publish({ status, loadState: 'ready' });
  syncAvatar(status);
}

async function read() {
  const started = revision;
  if (!snapshot.status) publish({ loadState: 'loading' });
  try {
    const status = await getHubAccountStatus();
    if (started === revision) applyStatus(status);
  } catch {
    if (started === revision) publish({ loadState: 'error' });
  }
}

function start() {
  if (!isTauriEnvironment()) return;
  const controller = new AbortController();
  projection = controller;
  // Register before reading so a change in between is never lost.
  void listenWithCleanup<HubAccountStatus>(
    HUB_ACCOUNT_CHANGED_EVENT,
    (event) => applyStatus(event.payload),
    controller.signal,
  ).then(() => {
    if (!controller.signal.aborted) void read();
  });
}

/** Keep the projection alive while at least one consumer is mounted. */
export function retainAccountProjection(): () => void {
  retainCount += 1;
  if (retainCount === 1) start();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    retainCount -= 1;
    if (retainCount === 0) {
      projection?.abort();
      projection = null;
    }
  };
}

export const accountActions = {
  /** Apply a status returned by a command (the same status is also pushed). */
  apply: applyStatus,
  refresh: read,
};

export function __resetAccountStoreForTest() {
  projection?.abort();
  projection = null;
  retainCount = 0;
  revision = 0;
  avatarRequest = 0;
  avatarFor = null;
  snapshot = initial();
  listeners.clear();
}
