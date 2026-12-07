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

const EMPTY_RECEIPT_MAP: ReadonlyMap<string, readonly ImDeliveryReceipt[]> = new Map();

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
  if (lower.includes('weixin') || lower.includes('wechat')) return 'weixin';
  if (lower.includes('feishu')) return 'feishu';
  if (lower.includes('lark')) return 'lark';
  if (lower.includes('telegram')) return 'telegram';
  if (lower.includes('dingtalk')) return 'dingtalk';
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
      // Preserve a newer live event that arrived while hydration was in flight.
      if (existing.updatedAt >= receipt.updatedAt) {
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

function ensureSessionLoaded(sessionId: string): void {
  if (!sessionId || !isTauriEnvironment()) return;
  if (loadedSessions.has(sessionId) || inflightLoads.has(sessionId)) return;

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
    if (normalizedSessionId) {
      ensureSessionLoaded(normalizedSessionId);
    }
  }, [normalizedSessionId]);

  const getSnapshot = useCallback((): ReadonlyMap<string, readonly ImDeliveryReceipt[]> => {
    if (!normalizedSessionId) return EMPTY_RECEIPT_MAP;
    return sessionReceiptMaps.get(normalizedSessionId) ?? EMPTY_RECEIPT_MAP;
  }, [normalizedSessionId]);

  const receiptsByMessageId = useSyncExternalStore(subscribeToStore, getSnapshot, getSnapshot);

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
