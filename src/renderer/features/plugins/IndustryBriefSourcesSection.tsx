import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import braveIcon from '@/assets/brief-source-icons/brave.svg';
import producthuntIcon from '@/assets/brief-source-icons/producthunt.svg';
import xIcon from '@/assets/brief-source-icons/x.svg';
import youtubeIcon from '@/assets/brief-source-icons/youtube.svg';
import githubIcon from '@/assets/plugin-icons/github.svg';
import { KeyIcon, LinkIcon, RefreshIcon } from '@/components/icons';
import { extractErrorMessage } from '@/components/task-center/errors';
import { useToast } from '@/components/Toast';
import {
  type BriefSourceProvider,
  connectBriefSource,
  disconnectBriefSource,
  getBriefSources,
  setBriefSourceBudget,
  testBriefSource,
} from '@/config/services/briefSourcesService';
import { openExternal } from '@/utils/openExternal';

/** Official marks (Simple Icons, CC0). Monochrome ones render as a mask so they follow the theme. */
const PROVIDER_ICONS: Record<string, { src: string; mono: boolean }> = {
  twitterapi: { src: xIcon, mono: true },
  socialdata: { src: xIcon, mono: true },
  github: { src: githubIcon, mono: true },
  brave: { src: braveIcon, mono: false },
  youtube: { src: youtubeIcon, mono: false },
  producthunt: { src: producthuntIcon, mono: false },
};

const KNOWN_ERRORS = new Set([
  'credential_invalid', 'quota_exhausted', 'rate_limited', 'provider_unavailable', 'vault_unavailable',
  'invalid_secret', 'invalid_budget', 'credential_missing', 'budget_exhausted',
]);

function ProviderIcon({ id }: { id: string }) {
  const icon = PROVIDER_ICONS[id];
  if (!icon) return <KeyIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />;
  if (!icon.mono) return <img src={icon.src} alt="" aria-hidden="true" className="h-4 w-4 shrink-0" />;
  return (
    <span
      aria-hidden="true"
      className="h-4 w-4 shrink-0 bg-[var(--ink)]"
      style={{ maskImage: `url(${icon.src})`, WebkitMaskImage: `url(${icon.src})`, maskSize: 'contain', WebkitMaskSize: 'contain', maskRepeat: 'no-repeat', WebkitMaskRepeat: 'no-repeat' }}
    />
  );
}

export function IndustryBriefSourcesSection() {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const mounted = useRef(true);
  const [providers, setProviders] = useState<BriefSourceProvider[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [secret, setSecret] = useState('');
  const [budget, setBudget] = useState('');

  const errorText = useCallback(
    (error: unknown) => {
      const code = typeof error === 'string' ? error : extractErrorMessage(error);
      return KNOWN_ERRORS.has(code) ? t(`plugins.hub.industryBrief.sources.errors.${code}`) : code;
    },
    [t],
  );

  useEffect(() => {
    mounted.current = true;
    getBriefSources()
      .then((state) => { if (mounted.current) setProviders(state.providers); })
      .catch((error) => {
        if (!mounted.current) return;
        setProviders([]);
        toastRef.current.error(extractErrorMessage(error));
      });
    return () => { mounted.current = false; };
  }, []);

  const run = useCallback(
    async (id: string, action: () => Promise<{ providers: BriefSourceProvider[] }>, onDone?: () => void) => {
      setBusyId(id);
      try {
        const state = await action();
        if (!mounted.current) return;
        setProviders(state.providers);
        onDone?.();
      } catch (error) {
        toastRef.current.error(errorText(error));
      } finally {
        if (mounted.current) setBusyId(null);
      }
    },
    [errorText],
  );

  const toggleOpen = useCallback((provider: BriefSourceProvider) => {
    setOpenId((current) => (current === provider.id ? null : provider.id));
    setSecret('');
    setBudget(String(provider.dailyBudget));
  }, []);

  const platformLabel = useCallback(
    (platform: string) => t(`plugins.hub.industryBrief.sources.platforms.${platform}`, { defaultValue: platform }),
    [t],
  );

  const list = providers ?? [];

  return (
    <section
      className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5"
      aria-label={t('plugins.hub.industryBrief.sources.title')}
      data-industry-brief-sources
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-[var(--ink-muted)]">{t('plugins.hub.industryBrief.sources.title')}</h3>
        <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
          {list.filter((p) => p.connected).length}/{list.length}
        </span>
      </div>

      {list.length > 0 && (
        <ul className="mt-2.5 space-y-2">
          {list.map((provider) => {
            const open = openId === provider.id;
            const busy = busyId === provider.id;
            const failed = provider.connected && provider.lastCheck && !provider.lastCheck.ok;
            return (
              <li
                key={provider.id}
                data-brief-source={provider.id}
                className="rounded-lg border border-[var(--line)] bg-[var(--paper)]"
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggleOpen(provider)}
                  className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left"
                >
                  <ProviderIcon id={provider.id} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-[var(--ink)]">{provider.name}</p>
                    <p className="truncate text-xs text-[var(--ink-muted)]">{provider.platforms.map(platformLabel).join(' · ')}</p>
                  </div>
                  {provider.connected ? (
                    <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-[var(--ink-muted)]">
                      <span
                        aria-hidden="true"
                        className={`h-2 w-2 rounded-full ${failed ? 'bg-[var(--warning)]' : 'bg-[var(--success)]'}`}
                      />
                      {provider.usedToday}/{provider.dailyBudget}
                    </span>
                  ) : (
                    <span className="shrink-0 text-xs font-medium text-[var(--accent)]">{t('plugins.hub.industryBrief.sources.connect')}</span>
                  )}
                </button>

                {open && (
                  <div className="space-y-2 border-t border-[var(--line)] px-3 py-2.5">
                    {failed && provider.lastCheck?.code && (
                      <p className="text-xs text-[var(--warning)]">{errorText(provider.lastCheck.code)}</p>
                    )}
                    {provider.connected ? (
                      <>
                        {provider.lastCheck?.balance && (
                          <p className="text-xs text-[var(--ink-muted)]">
                            {t('plugins.hub.industryBrief.sources.balance', { value: provider.lastCheck.balance })}
                          </p>
                        )}
                        <form
                          className="flex items-center gap-2"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const value = Number(budget);
                            void run(provider.id, () => setBriefSourceBudget(provider.id, value));
                          }}
                        >
                          <label className="text-xs text-[var(--ink-muted)]" htmlFor={`brief-budget-${provider.id}`}>
                            {t('plugins.hub.industryBrief.sources.budget')}
                          </label>
                          <input
                            id={`brief-budget-${provider.id}`}
                            type="number"
                            min={1}
                            max={10000}
                            value={budget}
                            onChange={(event) => setBudget(event.target.value)}
                            className="w-20 rounded-md border border-[var(--line)] bg-[var(--paper)] px-2 py-1 text-xs text-[var(--ink)]"
                          />
                          <button
                            type="submit"
                            disabled={busy || Number(budget) === provider.dailyBudget}
                            className="rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] hover:bg-[var(--hover-bg)] disabled:opacity-40"
                          >
                            {t('plugins.hub.industryBrief.sources.save')}
                          </button>
                          <span className="flex-1" />
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={t('plugins.hub.industryBrief.sources.test')}
                            title={t('plugins.hub.industryBrief.sources.test')}
                            onClick={() => void run(provider.id, () => testBriefSource(provider.id))}
                            className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-40"
                          >
                            <RefreshIcon className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void run(provider.id, () => disconnectBriefSource(provider.id), () => setOpenId(null))}
                            className="rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--error)] disabled:opacity-40"
                          >
                            {t('plugins.hub.industryBrief.sources.disconnect')}
                          </button>
                        </form>
                      </>
                    ) : (
                      <form
                        className="flex items-center gap-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const value = secret;
                          void run(provider.id, () => connectBriefSource(provider.id, value), () => setSecret(''));
                        }}
                      >
                        <input
                          type="password"
                          autoComplete="off"
                          spellCheck={false}
                          value={secret}
                          aria-label={t('plugins.hub.industryBrief.sources.key', { name: provider.name })}
                          placeholder={t('plugins.hub.industryBrief.sources.keyPlaceholder')}
                          onChange={(event) => setSecret(event.target.value)}
                          className="min-w-0 flex-1 rounded-md border border-[var(--line)] bg-[var(--paper)] px-2 py-1 text-xs text-[var(--ink)]"
                        />
                        <button
                          type="button"
                          aria-label={t('plugins.hub.industryBrief.sources.getKey', { name: provider.name })}
                          title={t('plugins.hub.industryBrief.sources.getKey', { name: provider.name })}
                          onClick={() => void openExternal(provider.signupUrl)}
                          className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
                        >
                          <LinkIcon className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="submit"
                          disabled={busy || !secret.trim()}
                          className="rounded-md bg-[var(--button-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-primary-text)] disabled:opacity-40"
                        >
                          {busy ? t('plugins.hub.industryBrief.sources.connecting') : t('plugins.hub.industryBrief.sources.connect')}
                        </button>
                      </form>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
