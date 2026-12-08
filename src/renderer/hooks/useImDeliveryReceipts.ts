import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';

export type ImDeliveryStatus = 'sending' | 'sent' | 'failed';

export interface ImDeliveryReceipt {
  sessionId: string;
  messageId: string;
  channelId: string;
  platform: string;
  channelName?: string;
  status: ImDeliveryStatus;
  updatedAt: string;
  error?: string;
  canRetry: boolean;
}

export interface ImDeliverySummary {
  overallStatus: ImDeliveryStatus;
  failedRetryable: readonly ImDeliveryReceipt[];
}

export const IM_DELIVERY_RECEIPT_EVENT = 'im:delivery-receipt';
/** Maximum duration a receipt may stay in `sending` before client-side stale reconciliation kicks in. */
export const IM_DELIVERY_STALE_SENDING_MS = 90_000;

const EMPTY_RECEIPT_MAP: ReadonlyMap<string, readonly ImDeliveryReceipt[]> = new Map();

/** True when a `sending` receipt is older than `IM_DELIVERY_STALE_SENDING_MS` (or has an invalid timestamp). */
export function isStaleSendingReceipt(
  receipt: ImDeliveryReceipt,
  nowMs: number,
): boolean {
  if (receipt.status !== 'sending') return false;
  const ts = Date.parse(receipt.updatedAt);
  if (!Number.isFinite(ts)) return true;
  return nowMs - ts >= IM_DELIVERY_STALE_SENDING_MS;
}

/**
 * Coerce a stale `sending` receipt into `failed` so finished conversations
 * never spin forever if a backend event was dropped or a delivery task stalled.
 */
export function resolveEffectiveImDeliveryReceipt(
  receipt: ImDeliveryReceipt,
  nowMs: number,
): ImDeliveryReceipt {
  if (!isStaleSendingReceipt(receipt, nowMs)) return receipt;
  return {
    ...receipt,
    status: 'failed',
  };
}

/** Aggregate receipts for a single message across one or more IM channels. */
export function summarizeImDeliveryReceipts(
  receipts: readonly ImDeliveryReceipt[],
): ImDeliverySummary {
  let hasFailed = false;
  let hasSending = false;
  const failedRetryable: ImDeliveryReceipt[] = [];

  for (const receipt of receipts) {
    if (receipt.status === 'failed') {
      hasFailed = true;
      if (receipt.canRetry) {
        failedRetryable.push(receipt);
      }
    } else if (receipt.status === 'sending') {
      hasSending = true;
    }
  }

  return {
    overallStatus: hasFailed ? 'failed' : hasSending ? 'sending' : 'sent',
    failedRetryable,
  };
}

/** Format an ISO timestamp into local HH:mm for compact tooltip display. */
export function formatImDeliveryTime(updatedAt: string): string {
  const date = new Date(updatedAt);
  if (!Number.isFinite(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Normalize raw backend platform id into an i18n key or clean fallback name. */
export function normalizeImPlatformKey(platform: string): string {
  const lower = platform.trim().toLowerCase();
  if (!lower || lower === 'unknown') return 'unknown';
  if (lower.includes('wecom') || lower.includes('qiwei') || lower.includes('work-wechat')) return 'wecom';
  if (lower.includes('weixin') || lower.includes('wechat')) return 'weixin';
  if (lower.includes('feishu')) return 'feishu';
  if (lower.includes('lark')) return 'lark';
  if (lower.includes('telegram')) return 'telegram';
  if (lower.includes('dingtalk')) return 'dingtalk';
  if (lower.includes('qqbot') || lower === 'qq' || lower.endsWith(':qq')) return 'qqbot';
  if (lower.includes('discord')) return 'discord';
  return lower.replace(/^openclaw:/, '');
}

// ── Lightweight module-level store ────────────────────────────────────────────
// Shares one Tauri event listener across mounted MessageLists and keeps per-message
// array references stable so unrelated memoized <Message> rows never re-render.

const sessionReceiptMaps = new Map<string, Map<string, readonly ImDeliveryReceipt[]>>();
const loadedSessions = new Set<string>();
const inflightLoads = new Map<string, Promise<void>>();
const subscribers = new Set<() => void>();
let listenerController: AbortController | null = null;

function notifySubscribers(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function upsertReceiptIntoStore(receipt: ImDeliveryReceipt): void {
  if (!receipt.sessionId || !receipt.messageId || !receipt.channelId) return;

  const existingSessionMap = sessionReceiptMaps.get(receipt.sessionId);
  const nextSessionMap = new Map(existingSessionMap ?? []);
  const prevList = nextSessionMap.get(receipt.messageId) ?? [];
  const existingIdx = prevList.findIndex((item) => item.channelId === receipt.channelId);

  let nextList: readonly ImDeliveryReceipt[];
  if (existingIdx >= 0) {
    const prev = prevList[existingIdx];
    if (
      prev.status === receipt.status &&
      prev.updatedAt === receipt.updatedAt &&
      prev.error === receipt.error &&
      prev.canRetry === receipt.canRetry &&
      prev.channelName === receipt.channelName &&
      prev.platform === receipt.platform
    ) {
      return;
    }
    const copy = prevList.slice();
    copy[existingIdx] = receipt;
    nextList = copy;
  } else {
    nextList = [...prevList, receipt];
  }

  nextSessionMap.set(receipt.messageId, nextList);
  sessionReceiptMaps.set(receipt.sessionId, nextSessionMap);
  notifySubscribers();
}

function hydrateSessionReceipts(sessionId: string, receipts: readonly ImDeliveryReceipt[]): void {
  if (receipts.length === 0) {
    if (!sessionReceiptMaps.has(sessionId)) {
      sessionReceiptMaps.set(sessionId, new Map());
    }
    return;
  }

  const prevSessionMap = sessionReceiptMaps.get(sessionId);
  const nextSessionMap = new Map(prevSessionMap ?? []);
  let changed = !prevSessionMap;

  for (const receipt of receipts) {
    if (!receipt.messageId || !receipt.channelId) continue;
    const prevList = nextSessionMap.get(receipt.messageId) ?? [];
    const existingIdx = prevList.findIndex((item) => item.channelId === receipt.channelId);
    if (existingIdx >= 0) {
      const existing = prevList[existingIdx];
      // Preserve a strictly newer live event that arrived while hydration was in flight,
      // but always accept a terminal (`sent`/`failed`) transition over a stale `sending`
      // even when timestamps match (e.g. same-ms completion or disk recovery).
      const existingIsSending = existing.status === 'sending';
      const incomingIsTerminal = receipt.status !== 'sending';
      if (
        existing.updatedAt > receipt.updatedAt ||
        (existing.updatedAt === receipt.updatedAt && !(existingIsSending && incomingIsTerminal))
      ) {
        continue;
      }
      const copy = prevList.slice();
      copy[existingIdx] = receipt;
      nextSessionMap.set(receipt.messageId, copy);
      changed = true;
    } else {
      nextSessionMap.set(receipt.messageId, [...prevList, receipt]);
      changed = true;
    }
  }

  if (changed) {
    sessionReceiptMaps.set(sessionId, nextSessionMap);
    notifySubscribers();
  }
}

function ensureGlobalListener(): void {
  if (listenerController || !isTauriEnvironment()) return;
  const controller = new AbortController();
  listenerController = controller;
  void listenWithCleanup<ImDeliveryReceipt>(
    IM_DELIVERY_RECEIPT_EVENT,
    (event) => {
      if (event.payload) {
        upsertReceiptIntoStore(event.payload);
      }
    },
    controller.signal,
  );
}

function teardownGlobalListenerIfUnused(): void {
  if (subscribers.size > 0 || !listenerController) return;
  listenerController.abort();
  listenerController = null;
}

function subscribeToStore(listener: () => void): () => void {
  subscribers.add(listener);
  ensureGlobalListener();
  return () => {
    subscribers.delete(listener);
    teardownGlobalListenerIfUnused();
  };
}

function sessionHasSendingReceipts(sessionId: string): boolean {
  const map = sessionReceiptMaps.get(sessionId);
  if (!map) return false;
  for (const list of map.values()) {
    if (list.some((item) => item.status === 'sending')) {
      return true;
    }
  }
  return false;
}

function nextSendingExpiryDelayMs(sessionId: string, nowMs: number): number | null {
  const map = sessionReceiptMaps.get(sessionId);
  if (!map) return null;
  let earliestRemaining: number | null = null;
  for (const list of map.values()) {
    for (const item of list) {
      if (item.status !== 'sending') continue;
      const ts = Date.parse(item.updatedAt);
      const remaining = Number.isFinite(ts)
        ? Math.max(50, ts + IM_DELIVERY_STALE_SENDING_MS - nowMs)
        : 50;
      if (earliestRemaining === null || remaining < earliestRemaining) {
        earliestRemaining = remaining;
      }
    }
  }
  return earliestRemaining;
}

function reconcileStaleSendingInSession(sessionId: string, nowMs: number): boolean {
  const prevSessionMap = sessionReceiptMaps.get(sessionId);
  if (!prevSessionMap) return false;

  let changed = false;
  const nextSessionMap = new Map(prevSessionMap);

  for (const [messageId, list] of prevSessionMap.entries()) {
    let listChanged = false;
    const nextList = list.map((item) => {
      if (!isStaleSendingReceipt(item, nowMs)) return item;
      listChanged = true;
      return {
        ...item,
        status: 'failed' as const,
      };
    });
    if (listChanged) {
      nextSessionMap.set(messageId, nextList);
      changed = true;
    }
  }

  if (changed) {
    sessionReceiptMaps.set(sessionId, nextSessionMap);
    notifySubscribers();
  }
  return changed;
}

function ensureSessionLoaded(sessionId: string, options?: { force?: boolean }): void {
  if (!sessionId || !isTauriEnvironment()) return;
  if (inflightLoads.has(sessionId)) return;
  if (!options?.force && loadedSessions.has(sessionId)) return;

  const loadPromise = invoke<ImDeliveryReceipt[]>('cmd_get_im_delivery_receipts', { sessionId })
    .then((receipts) => {
      loadedSessions.add(sessionId);
      if (Array.isArray(receipts)) {
        hydrateSessionReceipts(sessionId, receipts);
      }
    })
    .catch((err) => {
      console.warn('[useImDeliveryReceipts] failed to load persisted receipts:', err);
    })
    .finally(() => {
      inflightLoads.delete(sessionId);
    });

  inflightLoads.set(sessionId, loadPromise);
}

/** Retry a failed IM outbound delivery for one message on one channel. */
export async function retryImDelivery(
  sessionId: string,
  messageId: string,
  channelId: string,
): Promise<ImDeliveryReceipt | null> {
  if (!sessionId || !messageId || !channelId || !isTauriEnvironment()) {
    return null;
  }
  const receipt = await invoke<ImDeliveryReceipt>('cmd_retry_im_delivery', {
    sessionId,
    messageId,
    channelId,
  });
  if (receipt) {
    upsertReceiptIntoStore(receipt);
  }
  return receipt ?? null;
}

/**
 * Subscribe to IM outbound delivery receipts for the given session.
 * Returns an empty map for desktop-only sessions or non-Tauri environments.
 */
export function useImDeliveryReceipts(sessionId: string | null | undefined): {
  receiptsByMessageId: ReadonlyMap<string, readonly ImDeliveryReceipt[]>;
  retryDelivery: (messageId: string, channelId: string) => Promise<void>;
} {
  const normalizedSessionId = sessionId?.trim() || '';

  useEffect(() => {
    if (!normalizedSessionId) return;
    // Re-fetch from backend when switching back to a session that still has in-flight
    // `sending` receipts so any missed terminal event is recovered immediately.
    ensureSessionLoaded(normalizedSessionId, {
      force: sessionHasSendingReceipts(normalizedSessionId),
    });
  }, [normalizedSessionId]);

  const getSnapshot = useCallback((): ReadonlyMap<string, readonly ImDeliveryReceipt[]> => {
    if (!normalizedSessionId) return EMPTY_RECEIPT_MAP;
    return sessionReceiptMaps.get(normalizedSessionId) ?? EMPTY_RECEIPT_MAP;
  }, [normalizedSessionId]);

  const receiptsByMessageId = useSyncExternalStore(subscribeToStore, getSnapshot, getSnapshot);

  // Guard against stuck `sending` receipts while the session stays mounted:
  // once the earliest in-flight receipt ages past IM_DELIVERY_STALE_SENDING_MS,
  // reconcile it locally and re-query the backend for authoritative terminal state.
  useEffect(() => {
    if (!normalizedSessionId) return;
    const delayMs = nextSendingExpiryDelayMs(normalizedSessionId, Date.now());
    if (delayMs === null) return;

    const timer = window.setTimeout(() => {
      reconcileStaleSendingInSession(normalizedSessionId, Date.now());
      ensureSessionLoaded(normalizedSessionId, { force: true });
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [normalizedSessionId, receiptsByMessageId]);

  const retryDelivery = useCallback(
    async (messageId: string, channelId: string) => {
      if (!normalizedSessionId) return;
      try {
        await retryImDelivery(normalizedSessionId, messageId, channelId);
      } catch (err) {
        console.warn('[useImDeliveryReceipts] retry failed:', err);
      }
    },
    [normalizedSessionId],
  );

  return { receiptsByMessageId, retryDelivery };
}

/** Test-only helper to reset store state between unit tests. */
export function __resetImDeliveryReceiptsStoreForTest(): void {
  sessionReceiptMaps.clear();
  loadedSessions.clear();
  inflightLoads.clear();
  subscribers.clear();
  if (listenerController) {
    listenerController.abort();
    listenerController = null;
  }
}
