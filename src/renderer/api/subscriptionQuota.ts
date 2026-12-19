import { invoke } from '@tauri-apps/api/core';

import type { SubscriptionQuotaState } from '../../shared/subscriptionQuota';

export type QuotaRefreshStatus = 'refreshed' | 'throttled' | 'unavailable' | 'failed';

export interface QuotaRefreshResult {
  status: QuotaRefreshStatus;
  refreshedAt: number | null;
}

/** Emitted by the Rust store whenever a window's newest reading changes. */
export const SUBSCRIPTION_QUOTA_CHANGED_EVENT = 'subscription-quota:changed';

export function getSubscriptionQuotaState(): Promise<SubscriptionQuotaState> {
  return invoke<SubscriptionQuotaState>('cmd_subscription_quota_state');
}

/**
 * Reads Antigravity quota through the official `agy` CLI in the Rust process.
 * The Rust side owns throttling and the quota store; errors never expose CLI output.
 */
export function refreshAntigravityQuota(): Promise<QuotaRefreshResult> {
  return invoke<QuotaRefreshResult>('cmd_refresh_antigravity_quota');
}
