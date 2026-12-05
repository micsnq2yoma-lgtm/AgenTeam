import { useEffect, useSyncExternalStore } from 'react';

import { getAccountSnapshot, retainAccountProjection, subscribeAccount } from './accountStore';

/** The AgenTeam account as seen by the Renderer (status pushed by Rust). */
export function useAccount() {
  const account = useSyncExternalStore(subscribeAccount, getAccountSnapshot);
  useEffect(() => retainAccountProjection(), []);
  return account;
}
