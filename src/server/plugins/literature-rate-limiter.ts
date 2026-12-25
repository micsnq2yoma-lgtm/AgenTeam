/**
 * Cross-session global publisher rate limiter hosted in the Global Sidecar
 * (ISS-042 A8 + §3.6):
 *
 * - Default per-publisher hourly quota: 30 papers/hour, hard ceiling 50/hour.
 * - Shared across ALL sessions and concurrent jobs (never per-process only).
 * - Institutional downloads are strictly serialized (1-at-a-time).
 * - Triggering HTTP 429 / publisher throttle immediately pauses that publisher
 *   for 30 minutes and returns the exact recovery timestamp (`resumeAtIso`).
 */

import {
  DEFAULT_PUBLISHER_HOURLY_LIMIT,
  MAX_PUBLISHER_HOURLY_LIMIT,
  PUBLISHER_COOLDOWN_MS,
  type LiteraturePublisherRateLimitState,
} from '../../shared/literatureV2';

const ONE_HOUR_MS = 60 * 60 * 1000;

const HOST_TO_PUBLISHER: Array<[RegExp, string]> = [
  [/(?:^|\.)(?:elsevier\.com|sciencedirect\.com)$/i, 'elsevier'],
  [/(?:^|\.)wiley\.com$/i, 'wiley'],
  [/(?:^|\.)(?:springer\.com|springernature\.com|nature\.com|biomedcentral\.com)$/i, 'springer'],
  [/(?:^|\.)ieee\.org$/i, 'ieee'],
  [/(?:^|\.)acm\.org$/i, 'acm'],
  [/(?:^|\.)oup\.com$/i, 'oxford'],
  [/(?:^|\.)tandfonline\.com$/i, 'taylorfrancis'],
  [/(?:^|\.)sagepub\.com$/i, 'sage'],
  [/(?:^|\.)acs\.org$/i, 'acs'],
  [/(?:^|\.)nejm\.org$/i, 'nejm'],
  [/(?:^|\.)thelancet\.com$/i, 'elsevier'],
  [/(?:^|\.)bmj\.com$/i, 'bmj'],
  [/(?:^|\.)jamanetwork\.com$/i, 'jama'],
  [/(?:^|\.)arxiv\.org$/i, 'arxiv'],
  [/(?:^|\.)ncbi\.nlm\.nih\.gov$/i, 'ncbi'],
  [/(?:^|\.)(?:ebi\.ac\.uk|europepmc\.org)$/i, 'europepmc'],
  [/(?:^|\.)crossref\.org$/i, 'crossref'],
  [/(?:^|\.)openalex\.org$/i, 'openalex'],
  [/(?:^|\.)unpaywall\.org$/i, 'unpaywall'],
];

export function normalizePublisherKey(input: string): string {
  const raw = input.trim().toLowerCase();
  if (!raw) return 'unknown';

  let host = raw;
  if (raw.includes('://')) {
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      host = raw;
    }
  }
  for (const [pattern, publisher] of HOST_TO_PUBLISHER) {
    if (pattern.test(host)) return publisher;
  }
  return host.replace(/^www\./, '');
}

export interface AcquirePublisherSlotResult {
  allowed: boolean;
  publisher: string;
  usedInWindow: number;
  hourlyLimit: number;
  paused: boolean;
  resumeAtMs: number | null;
  resumeAtIso: string | null;
  reason?: 'cooldown_active' | 'hourly_quota_exceeded';
}

export class GlobalLiteratureRateLimiter {
  private readonly now: () => number;
  private readonly defaultHourlyLimit: number;
  private readonly cooldownMs: number;
  private readonly timestampsByPublisher = new Map<string, number[]>();
  private readonly pausedUntilByPublisher = new Map<string, number>();
  private readonly customLimitByPublisher = new Map<string, number>();
  private institutionChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    now?: () => number;
    defaultHourlyLimit?: number;
    cooldownMs?: number;
  }) {
    this.now = options?.now ?? (() => Date.now());
    this.defaultHourlyLimit = this.clampHourlyLimit(
      options?.defaultHourlyLimit ?? DEFAULT_PUBLISHER_HOURLY_LIMIT,
    );
    this.cooldownMs = options?.cooldownMs ?? PUBLISHER_COOLDOWN_MS;
  }

  private clampHourlyLimit(limit: number): number {
    if (!Number.isFinite(limit) || limit < 1) return DEFAULT_PUBLISHER_HOURLY_LIMIT;
    return Math.min(Math.floor(limit), MAX_PUBLISHER_HOURLY_LIMIT);
  }

  setPublisherHourlyLimit(publisherOrUrl: string, limit: number): number {
    const key = normalizePublisherKey(publisherOrUrl);
    const clamped = this.clampHourlyLimit(limit);
    this.customLimitByPublisher.set(key, clamped);
    return clamped;
  }

  getPublisherHourlyLimit(publisherOrUrl: string): number {
    const key = normalizePublisherKey(publisherOrUrl);
    return this.customLimitByPublisher.get(key) ?? this.defaultHourlyLimit;
  }

  private pruneWindow(key: string, currentMs: number): number[] {
    const cutoff = currentMs - ONE_HOUR_MS;
    const list = this.timestampsByPublisher.get(key) ?? [];
    const active = list.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.timestampsByPublisher.delete(key);
    } else {
      this.timestampsByPublisher.set(key, active);
    }
    return active;
  }

  /**
   * Check and atomically consume one quota slot for `publisherOrUrl`.
   * Shared across all sessions; returns exact `resumeAtIso` when blocked.
   */
  acquireSlot(publisherOrUrl: string): AcquirePublisherSlotResult {
    const key = normalizePublisherKey(publisherOrUrl);
    const currentMs = this.now();
    const limit = this.getPublisherHourlyLimit(key);
    const active = this.pruneWindow(key, currentMs);

    const pausedUntil = this.pausedUntilByPublisher.get(key) ?? 0;
    if (pausedUntil > currentMs) {
      return {
        allowed: false,
        publisher: key,
        usedInWindow: active.length,
        hourlyLimit: limit,
        paused: true,
        resumeAtMs: pausedUntil,
        resumeAtIso: new Date(pausedUntil).toISOString(),
        reason: 'cooldown_active',
      };
    }
    if (pausedUntil > 0 && pausedUntil <= currentMs) {
      this.pausedUntilByPublisher.delete(key);
    }

    if (active.length >= limit) {
      const oldest = active[0] ?? currentMs;
      const resumeAtMs = oldest + ONE_HOUR_MS;
      return {
        allowed: false,
        publisher: key,
        usedInWindow: active.length,
        hourlyLimit: limit,
        paused: false,
        resumeAtMs,
        resumeAtIso: new Date(resumeAtMs).toISOString(),
        reason: 'hourly_quota_exceeded',
      };
    }

    active.push(currentMs);
    this.timestampsByPublisher.set(key, active);
    return {
      allowed: true,
      publisher: key,
      usedInWindow: active.length,
      hourlyLimit: limit,
      paused: false,
      resumeAtMs: null,
      resumeAtIso: null,
    };
  }

  /**
   * Record HTTP 429 or publisher throttle: immediately pauses this publisher
   * for at least 30 minutes (`PUBLISHER_COOLDOWN_MS`) and returns the recovery time.
   */
  recordRateLimitHit(
    publisherOrUrl: string,
    options?: { retryAfterSeconds?: number },
  ): LiteraturePublisherRateLimitState {
    const key = normalizePublisherKey(publisherOrUrl);
    const currentMs = this.now();
    const requestedMs =
      options?.retryAfterSeconds && Number.isFinite(options.retryAfterSeconds) && options.retryAfterSeconds > 0
        ? Math.round(options.retryAfterSeconds * 1000)
        : 0;
    // Enforce minimum 30-minute pause (capped at 4 hours to avoid absurd upstream headers).
    const pauseDurationMs = Math.min(Math.max(this.cooldownMs, requestedMs), 4 * ONE_HOUR_MS);
    const existingUntil = this.pausedUntilByPublisher.get(key) ?? 0;
    const resumeAtMs = Math.max(existingUntil, currentMs + pauseDurationMs);
    this.pausedUntilByPublisher.set(key, resumeAtMs);

    const active = this.pruneWindow(key, currentMs);
    return {
      publisher: key,
      usedInWindow: active.length,
      hourlyLimit: this.getPublisherHourlyLimit(key),
      paused: true,
      resumeAtMs,
      resumeAtIso: new Date(resumeAtMs).toISOString(),
    };
  }

  /**
   * Strictly serialize institutional paper downloads so school accounts never
   * suffer concurrent download bursts (Advisory §3.6).
   */
  runInstitutionSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.institutionChain;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.institutionChain = prev.then(() => next);
    return prev
      .then(() => fn())
      .finally(() => {
        release();
      });
  }

  getPublisherState(publisherOrUrl: string): LiteraturePublisherRateLimitState {
    const key = normalizePublisherKey(publisherOrUrl);
    const currentMs = this.now();
    const active = this.pruneWindow(key, currentMs);
    const pausedUntil = this.pausedUntilByPublisher.get(key) ?? 0;
    const paused = pausedUntil > currentMs;
    if (!paused && pausedUntil > 0) {
      this.pausedUntilByPublisher.delete(key);
    }
    return {
      publisher: key,
      usedInWindow: active.length,
      hourlyLimit: this.getPublisherHourlyLimit(key),
      paused,
      resumeAtMs: paused ? pausedUntil : null,
      resumeAtIso: paused ? new Date(pausedUntil).toISOString() : null,
    };
  }

  getSnapshot(): LiteraturePublisherRateLimitState[] {
    const keys = new Set<string>([
      ...this.timestampsByPublisher.keys(),
      ...this.pausedUntilByPublisher.keys(),
    ]);
    return [...keys].sort().map((k) => this.getPublisherState(k));
  }

  reset(): void {
    this.timestampsByPublisher.clear();
    this.pausedUntilByPublisher.clear();
  }
}

let sharedRateLimiter: GlobalLiteratureRateLimiter | null = null;

export function getGlobalLiteratureRateLimiter(): GlobalLiteratureRateLimiter {
  if (!sharedRateLimiter) {
    sharedRateLimiter = new GlobalLiteratureRateLimiter();
  }
  return sharedRateLimiter;
}
