import {
  getHubAccountStatus,
  getHubAvatar,
  getHubOrgIcon,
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
  /** Verified `data:image/png|webp;base64,...` URLs keyed by `${teamId}:${iconSha256}`. */
  orgIcons: Record<string, string>;
}

const initial = (): AccountSnapshot => ({
  loadState: 'idle',
  status: null,
  avatarUrl: null,
  orgIcons: {},
});

let snapshot = initial();
const listeners = new Set<() => void>();
let retainCount = 0;
let projection: AbortController | null = null;
/** Bumped by every applied status, so a slower read never overwrites a newer push. */
let revision = 0;
let avatarRequest = 0;
let avatarFor: string | null = null;
let orgIconsGeneration: number | null = null;
const orgIconInFlight = new Set<string>();
const orgIconLastRevalidatedAt = new Map<string, number>();
/** Minimum interval between conditional `If-None-Match` (304) revalidations per icon key. */
export const ORG_ICON_REVALIDATE_MIN_INTERVAL_MS = 5 * 60 * 1000;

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

function orgIconCacheKey(teamId: string, sha256: string): string {
  return `${teamId}:${sha256}`;
}

function syncOrgIcons(status: HubAccountStatus) {
  if (status.state !== 'signedIn') {
    orgIconsGeneration = status.generation;
    orgIconInFlight.clear();
    orgIconLastRevalidatedAt.clear();
    if (Object.keys(snapshot.orgIcons).length > 0) {
      publish({ orgIcons: {} });
    }
    return;
  }

  const generationChanged = orgIconsGeneration !== status.generation;
  orgIconsGeneration = status.generation;

  const activeKeys = new Set<string>();
  const toFetch: Array<{ teamId: string; key: string }> = [];
  for (const team of status.teams ?? []) {
    if (team.iconMode === 'uploaded' && team.iconSha256) {
      const key = orgIconCacheKey(team.id, team.iconSha256);
      activeKeys.add(key);
    }
  }

  const nextIcons: Record<string, string> = {};
  if (!generationChanged) {
    for (const [key, url] of Object.entries(snapshot.orgIcons)) {
      if (activeKeys.has(key)) {
        nextIcons[key] = url;
      }
    }
    for (const key of orgIconLastRevalidatedAt.keys()) {
      if (!activeKeys.has(key)) {
        orgIconLastRevalidatedAt.delete(key);
      }
    }
  } else {
    orgIconInFlight.clear();
    orgIconLastRevalidatedAt.clear();
  }

  const now = Date.now();
  for (const team of status.teams ?? []) {
    if (team.iconMode === 'uploaded' && team.iconSha256) {
      const key = orgIconCacheKey(team.id, team.iconSha256);
      if (orgIconInFlight.has(key)) continue;
      const lastChecked = orgIconLastRevalidatedAt.get(key);
      const dueForRevalidation =
        lastChecked === undefined ||
        now - lastChecked >= ORG_ICON_REVALIDATE_MIN_INTERVAL_MS;
      if (dueForRevalidation) {
        toFetch.push({ teamId: team.id, key });
      }
    }
  }

  const prevKeys = Object.keys(snapshot.orgIcons);
  const nextKeys = Object.keys(nextIcons);
  if (
    prevKeys.length !== nextKeys.length ||
    prevKeys.some((key) => snapshot.orgIcons[key] !== nextIcons[key])
  ) {
    publish({ orgIcons: nextIcons });
  }

  const targetGeneration = status.generation;
  for (const { teamId, key } of toFetch) {
    orgIconInFlight.add(key);
    // Use conditional revalidation (`If-None-Match` -> 304) so cached icons
    // verify freshness on load/refresh while falling back cleanly offline.
    void getHubOrgIcon(teamId, true)
      .then((url) => {
        orgIconInFlight.delete(key);
        const current = snapshot.status;
        if (
          current?.state !== 'signedIn' ||
          current.generation !== targetGeneration ||
          !(current.teams ?? []).some(
            (team) =>
              team.id === teamId &&
              team.iconMode === 'uploaded' &&
              team.iconSha256 &&
              orgIconCacheKey(team.id, team.iconSha256) === key,
          )
        ) {
          return;
        }
        orgIconLastRevalidatedAt.set(key, Date.now());
        if (!url) {
          if (key in snapshot.orgIcons) {
            const next = { ...snapshot.orgIcons };
            delete next[key];
            publish({ orgIcons: next });
          }
          return;
        }
        if (snapshot.orgIcons[key] !== url) {
          publish({ orgIcons: { ...snapshot.orgIcons, [key]: url } });
        }
      })
      .catch(() => {
        orgIconInFlight.delete(key);
      });
  }
}

function applyStatus(status: HubAccountStatus) {
  revision += 1;
  publish({ status, loadState: 'ready' });
  syncAvatar(status);
  syncOrgIcons(status);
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
  orgIconsGeneration = null;
  orgIconInFlight.clear();
  orgIconLastRevalidatedAt.clear();
  snapshot = initial();
  listeners.clear();
}
