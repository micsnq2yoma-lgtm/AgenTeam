import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGetJson } from '@/api/apiFetch';
import { isTauriEnvironment } from '@/utils/browserMock';
import { shouldUseCachedValidSubscriptionVerify } from '@/utils/subscriptionVerifyPolicy';
import type { SubscriptionStatus } from '@/types/subscription';
import { getGrokAuthStatus } from './services/grokSubscriptionService';
import { SUBSCRIPTION_PROVIDER_ID as claude, XAI_SUBSCRIPTION_PROVIDER_ID as grok, type ProviderVerifyStatus } from './types';

type Id = typeof claude | typeof grok;
type Report = (id: Id, ready: boolean) => void;
export const SubscriptionReportContext = createContext<Report>(() => {});

// Local credential observations override persisted success without writing
// transient failures to disk or deleting a historical session's route metadata.
export function useLiveSubscriptionStatus(cached: Record<string, ProviderVerifyStatus>) {
  const [live, setLive] = useState<Partial<Record<Id, boolean>>>({});
  const revisions = useRef({ [claude]: 0, [grok]: 0 });
  const rejected = useRef(false);
  const report = useCallback<Report>((id, ready) => {
    if (id === claude) rejected.current = !ready;
    revisions.current[id]++;
    setLive(prev => prev[id] === ready ? prev : { ...prev, [id]: ready });
  }, []);
  const anthropic = cached[claude];
  const xai = cached[grok];

  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let cancelled = false;
    const check = (id: Id, probe: () => Promise<boolean>) => {
      const revision = ++revisions.current[id];
      void probe().catch(() => false).then(ready => {
        if (cancelled || revisions.current[id] !== revision) return;
        // A local token check cannot reverse an explicit SDK rejection.
        if (id === claude && rejected.current) return;
        setLive(prev => prev[id] === ready ? prev : { ...prev, [id]: ready });
      });
    };
    const refresh = () => {
      if (anthropic?.status === 'valid') {
        check(claude, async () => {
          for (let attempt = 0; !cancelled; attempt++) {
            try {
              const state = await apiGetJson<SubscriptionStatus>('/api/subscription/status');
              return shouldUseCachedValidSubscriptionVerify(state, anthropic);
            } catch (error) {
              if (attempt >= 3 || !String(error).includes('sidecar')) return false;
              await new Promise(resolve => setTimeout(resolve, 1500));
            }
          }
          return false;
        });
      }
      if (xai?.status === 'valid') {
        check(grok, async () => {
          const state = await getGrokAuthStatus();
          return state.hasGrant && state.verified;
        });
      }
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, [anthropic, xai]);

  const status = useMemo(() => {
    if (!isTauriEnvironment()) return cached;
    const result = { ...cached };
    for (const id of [claude, grok] as const) {
      if (cached[id]?.status === 'valid' && !live[id]) {
        result[id] = { ...cached[id], status: 'invalid' };
      }
    }
    return result;
  }, [cached, live]);
  return { status, report };
}
