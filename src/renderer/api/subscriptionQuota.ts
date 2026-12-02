import { invoke } from '@tauri-apps/api/core';

import type { SubscriptionQuotaState } from '../../shared/subscriptionQuota';

/** Emitted by the Rust store whenever a window's newest reading changes. */
export const SUBSCRIPTION_QUOTA_CHANGED_EVENT = 'subscription-quota:changed';

export function getSubscriptionQuotaState(): Promise<SubscriptionQuotaState> {
  return invoke<SubscriptionQuotaState>('cmd_subscription_quota_state');
}
