import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  LoaderIcon,
  RefreshIcon,
} from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  fetchLiteratureConfig,
  saveLiteratureConfig,
  testLiteratureConnectivity,
} from '@/api/literatureConfig';
import { isTauriEnvironment } from '@/utils/browserMock';
import {
  DEFAULT_LITERATURE_CONFIG,
  LITERATURE_CHANNEL_GROUPS,
  LITERATURE_DISCIPLINES,
  hasLiteratureInstitutionAccess,
  normalizeLiteratureConfig,
  type LiteratureChannelStatus,
  type LiteratureConfig,
  type LiteratureDiscipline,
  type LiteratureInstitutionConfig,
} from '../../../shared/literatureConfig';

type ConfigTab = 'basic' | 'institution' | 'tdm';
type SecretFieldKey = 'ncbiApiKey' | 'elsevierApiKey' | 'wileyTdmToken' | 'springerApiKey';

const CARD = 'rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5';
const INPUT =
  'h-9 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none';
const MONO_INPUT = `${INPUT} font-mono text-xs`;

/** Parse an HTTP(S) URL, tolerating a missing scheme by defaulting to https. */
function normalizeHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * Build the URL opened by the institution sign-in button. An EZproxy prefix
 * ending in `url=` gets Google Scholar appended, matching the documented
 * EZproxy login form (`…/login?url=<target>`). Returns null when neither field
 * yields a usable HTTP(S) URL so the caller can surface an error instead of
 * silently doing nothing.
 */
export function resolveInstitutionLoginUrl(
  institution: LiteratureInstitutionConfig | undefined,
): string | null {
  const rawTarget =
    institution?.ezproxyPrefix?.trim() || institution?.openUrlResolver?.trim() || '';
  const normalized = normalizeHttpUrl(rawTarget || 'https://scholar.google.com');
  if (!normalized) return null;
  return normalized.endsWith('url=')
    ? `${normalized}${encodeURIComponent('https://scholar.google.com')}`
    : normalized;
}

function buildDefaultChannelStatuses(config: LiteratureConfig): LiteratureChannelStatus[] {
  const hasInst = hasLiteratureInstitutionAccess(config);
  return LITERATURE_CHANNEL_GROUPS.flatMap((group) =>
    group.channels.map((ch) => {
      if (!ch.requiresConfig) {
        return { id: ch.id, name: ch.name, group: ch.group, ok: true, configured: true };
      }
      if (ch.id === 'institution-proxy') {
        return { id: ch.id, name: ch.name, group: ch.group, ok: hasInst, configured: hasInst };
      }
      if (ch.id === 'elsevier') {
        const configured = Boolean(config.tdm?.elsevierApiKey);
        return { id: ch.id, name: ch.name, group: ch.group, ok: configured, configured };
      }
      if (ch.id === 'wiley') {
        const configured = Boolean(config.tdm?.wileyTdmToken);
        return { id: ch.id, name: ch.name, group: ch.group, ok: configured, configured };
      }
      const configured = Boolean(config.tdm?.springerApiKey);
      return { id: ch.id, name: ch.name, group: ch.group, ok: configured, configured };
    }),
  );
}

export function LiteraturePluginConfigSection() {
  const { t } = useTranslation('settings');
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [activeTab, setActiveTab] = useState<ConfigTab>('basic');
  const [channelsExpanded, setChannelsExpanded] = useState(false);
  const [browserSessionReady, setBrowserSessionReady] = useState(false);

  const [config, setConfig] = useState<LiteratureConfig>(DEFAULT_LITERATURE_CONFIG);
  const [testedChannels, setTestedChannels] = useState<LiteratureChannelStatus[] | null>(null);
  const [revealedKeys, setRevealedKeys] = useState<Record<SecretFieldKey, boolean>>({
    ncbiApiKey: false,
    elsevierApiKey: false,
    wileyTdmToken: false,
    springerApiKey: false,
  });

  useEffect(() => {
    let active = true;
    void fetchLiteratureConfig()
      .then((resp) => {
        if (!active) return;
        if (resp.success && resp.config) {
          setConfig(normalizeLiteratureConfig(resp.config));
          setBrowserSessionReady(Boolean(resp.browserSessionReady));
        }
      })
      .catch(() => {
        /* keep default config when offline */
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const channelStatuses = useMemo(
    () => testedChannels ?? buildDefaultChannelStatuses(config),
    [config, testedChannels],
  );

  const availableCount = useMemo(
    () => channelStatuses.filter((c) => c.ok).length,
    [channelStatuses],
  );

  const institutionConnected = hasLiteratureInstitutionAccess(config) || browserSessionReady;

  const toggleReveal = useCallback((key: SecretFieldKey) => {
    setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleTestConnectivity = useCallback(async () => {
    setTesting(true);
    setChannelsExpanded(true);
    try {
      const resp = await testLiteratureConnectivity(config);
      if (resp.success && Array.isArray(resp.channels)) {
        setTestedChannels(resp.channels);
      } else {
        toast.error(resp.error || t('literature.errors.testFailed'));
      }
    } catch {
      toast.error(t('literature.errors.testFailed'));
    } finally {
      setTesting(false);
    }
  }, [config, t, toast]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const normalized = normalizeLiteratureConfig(config);
      const resp = await saveLiteratureConfig(normalized);
      if (!resp.success) {
        toast.error(resp.error || t('literature.errors.saveFailed'));
        return;
      }
      setConfig(normalizeLiteratureConfig(resp.config));
      setBrowserSessionReady(Boolean(resp.browserSessionReady));
      setTestedChannels(null);
      toast.success(t('literature.saved'));
    } catch {
      toast.error(t('literature.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [config, t, toast]);

  const handleReset = useCallback(() => {
    setConfig({ ...DEFAULT_LITERATURE_CONFIG });
    setTestedChannels(null);
  }, []);

  const handleOpenInstitutionLogin = useCallback(async () => {
    const targetUrl = resolveInstitutionLoginUrl(config.institution);
    if (!targetUrl) {
      toast.error(t('literature.errors.openLoginInvalidUrl'));
      return;
    }
    try {
      if (isTauriEnvironment()) {
        const { open } = await import('@tauri-apps/plugin-shell');
        await open(targetUrl);
      } else {
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
      }
    } catch (error) {
      console.error('[LiteraturePluginConfigSection] Failed to open sign-in URL:', error);
      toast.error(t('literature.errors.openLoginFailed'));
    }
  }, [config.institution, t, toast]);

  if (loading) {
    return (
      <div className={`${CARD} flex items-center justify-center py-6 text-xs text-[var(--ink-muted)]`}>
        <LoaderIcon className="mr-2 h-3.5 w-3.5 animate-spin" />
        {t('literature.loading')}
      </div>
    );
  }

  return (
    <div className="space-y-3" data-literature-config-section>
      {/* Top Status & Connectivity Card */}
      <section className={`${CARD} space-y-2.5`}>
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setChannelsExpanded((prev) => !prev)}
            className="inline-flex min-w-0 items-center gap-2 text-left"
          >
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                institutionConnected
                  ? 'bg-[var(--info-bg)] text-[var(--info)]'
                  : 'bg-[var(--success-bg)] text-[var(--success)]'
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
              {institutionConnected
                ? t('literature.status.institutionConnected')
                : t('literature.status.oaReady')}
            </span>
            <span className="text-xs text-[var(--ink-muted)]">
              {availableCount}/{channelStatuses.length}
            </span>
            {channelsExpanded ? (
              <ChevronUpIcon className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
            ) : (
              <ChevronDownIcon className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
            )}
          </button>

          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnectivity()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--paper-inset)] disabled:opacity-50"
          >
            {testing ? (
              <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshIcon className="h-3.5 w-3.5" />
            )}
            {t('literature.testConnectivity')}
          </button>
        </div>

        {/* Discipline-grouped channel status */}
        {channelsExpanded && (
          <div
            data-literature-channel-groups
            className="space-y-2 border-t border-[var(--line)] pt-2.5"
          >
            {LITERATURE_CHANNEL_GROUPS.map((group) => {
              const items = channelStatuses.filter((ch) => ch.group === group.id);
              return (
                <div key={group.id} data-literature-group={group.id} className="space-y-1">
                  <div className="text-xs font-medium text-[var(--ink-muted)]">
                    {t(`literature.groups.${group.id}`)}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {items.map((ch) => (
                      <span
                        key={ch.id}
                        data-literature-channel={ch.id}
                        data-channel-ok={String(ch.ok)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--paper-inset)] px-2 py-1 text-xs text-[var(--ink-secondary)]"
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            ch.ok ? 'bg-[var(--success)]' : 'bg-[var(--ink-subtle)]'
                          }`}
                          aria-hidden="true"
                        />
                        <span>{ch.name}</span>
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Compact Segmented Tab Switcher (Model-Picker inspired: avoids long stacked forms) */}
      <div
        role="tablist"
        aria-label={t('literature.tabs.ariaLabel')}
        className="grid grid-cols-3 rounded-xl bg-[var(--paper-inset)] p-1 text-xs font-medium"
      >
        {(
          [
            ['basic', 'literature.tabs.basic'],
            ['institution', 'literature.tabs.institution'],
            ['tdm', 'literature.tabs.tdm'],
          ] as const
        ).map(([tabId, labelKey]) => {
          const active = activeTab === tabId;
          return (
            <button
              key={tabId}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tabId)}
              className={`rounded-lg px-2 py-1.5 transition-colors ${
                active
                  ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
              }`}
            >
              {t(labelKey)}
            </button>
          );
        })}
      </div>

      {/* Tab 1: Basic & Polite Pool */}
      {activeTab === 'basic' && (
        <section className={`${CARD} space-y-3`} data-literature-panel="basic">
          <div className="space-y-1.5">
            <label className="block text-xs font-medium text-[var(--ink-secondary)]">
              {t('literature.fields.defaultDiscipline')}
            </label>
            <div
              role="radiogroup"
              aria-label={t('literature.fields.defaultDiscipline')}
              className="grid grid-cols-4 rounded-lg bg-[var(--paper-inset)] p-0.5 text-xs"
            >
              {LITERATURE_DISCIPLINES.map((discipline: LiteratureDiscipline) => {
                const selected = (config.defaultDiscipline ?? 'all') === discipline;
                return (
                  <button
                    key={discipline}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() =>
                      setConfig((prev) => ({ ...prev, defaultDiscipline: discipline }))
                    }
                    className={`rounded-md px-2 py-1 font-medium transition-colors ${
                      selected
                        ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-xs'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {t(`literature.disciplines.${discipline}`)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="literature-email"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              {t('literature.fields.email')}
            </label>
            <input
              id="literature-email"
              type="email"
              value={config.email ?? ''}
              placeholder={t('literature.placeholders.email')}
              onChange={(e) => setConfig((prev) => ({ ...prev, email: e.target.value }))}
              className={INPUT}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label
                htmlFor="literature-ncbi-key"
                className="text-xs font-medium text-[var(--ink-secondary)]"
              >
                {t('literature.fields.ncbiApiKey')}
              </label>
              <span className="text-xs text-[var(--ink-muted)]">{t('literature.optional')}</span>
            </div>
            <div className="relative">
              <input
                id="literature-ncbi-key"
                type={revealedKeys.ncbiApiKey ? 'text' : 'password'}
                value={config.ncbiApiKey ?? ''}
                placeholder={t('literature.placeholders.ncbiApiKey')}
                onChange={(e) => setConfig((prev) => ({ ...prev, ncbiApiKey: e.target.value }))}
                className={`${MONO_INPUT} pr-9`}
              />
              <button
                type="button"
                aria-label={t('literature.toggleSecret')}
                onClick={() => toggleReveal('ncbiApiKey')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] hover:text-[var(--ink)]"
              >
                {revealedKeys.ncbiApiKey ? (
                  <EyeOffIcon className="h-3.5 w-3.5" />
                ) : (
                  <EyeIcon className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Tab 2: Institution Subscription */}
      {activeTab === 'institution' && (
        <section className={`${CARD} space-y-3`} data-literature-panel="institution">
          <div className="space-y-1.5">
            <label
              htmlFor="literature-ezproxy"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              {t('literature.fields.ezproxyPrefix')}
            </label>
            <input
              id="literature-ezproxy"
              type="url"
              value={config.institution?.ezproxyPrefix ?? ''}
              placeholder="https://ezproxy.example.edu/login?url="
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  institution: { ...prev.institution, ezproxyPrefix: e.target.value },
                }))
              }
              className={MONO_INPUT}
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="literature-openurl"
              className="block text-xs font-medium text-[var(--ink-secondary)]"
            >
              {t('literature.fields.openUrlResolver')}
            </label>
            <input
              id="literature-openurl"
              type="url"
              value={config.institution?.openUrlResolver ?? ''}
              placeholder="https://resolver.example.edu/openurl"
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  institution: { ...prev.institution, openUrlResolver: e.target.value },
                }))
              }
              className={MONO_INPUT}
            />
          </div>

          <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--paper-inset)] px-3 py-2">
            <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--ink)]">
              <GlobeIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]" />
              <span className="truncate font-medium">{t('literature.fields.browserSession')}</span>
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${
                  browserSessionReady
                    ? 'bg-[var(--success-bg)] text-[var(--success)]'
                    : 'bg-[var(--paper-elevated)] text-[var(--ink-muted)]'
                }`}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
                {browserSessionReady
                  ? t('literature.browserSession.ready')
                  : t('literature.browserSession.idle')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleOpenInstitutionLogin()}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--paper)]"
            >
              <ExternalIcon className="h-3 w-3" />
              {t('literature.browserSession.openLogin')}
            </button>
          </div>
        </section>
      )}

      {/* Tab 3: Publisher Official TDM APIs */}
      {activeTab === 'tdm' && (
        <section className={`${CARD} space-y-3`} data-literature-panel="tdm">
          {(
            [
              ['elsevierApiKey', 'literature.fields.elsevierApiKey', 'literature.placeholders.elsevierApiKey'],
              ['wileyTdmToken', 'literature.fields.wileyTdmToken', 'literature.placeholders.wileyTdmToken'],
              ['springerApiKey', 'literature.fields.springerApiKey', 'literature.placeholders.springerApiKey'],
            ] as const
          ).map(([fieldKey, labelKey, placeholderKey]) => (
            <div key={fieldKey} className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor={`literature-${fieldKey}`}
                  className="text-xs font-medium text-[var(--ink-secondary)]"
                >
                  {t(labelKey)}
                </label>
                <span className="text-xs text-[var(--ink-muted)]">{t('literature.optional')}</span>
              </div>
              <div className="relative">
                <input
                  id={`literature-${fieldKey}`}
                  type={revealedKeys[fieldKey] ? 'text' : 'password'}
                  value={config.tdm?.[fieldKey] ?? ''}
                  placeholder={t(placeholderKey)}
                  onChange={(e) =>
                    setConfig((prev) => ({
                      ...prev,
                      tdm: { ...prev.tdm, [fieldKey]: e.target.value },
                    }))
                  }
                  className={`${MONO_INPUT} pr-9`}
                />
                <button
                  type="button"
                  aria-label={t('literature.toggleSecret')}
                  onClick={() => toggleReveal(fieldKey)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] hover:text-[var(--ink)]"
                >
                  {revealedKeys[fieldKey] ? (
                    <EyeOffIcon className="h-3.5 w-3.5" />
                  ) : (
                    <EyeIcon className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Footer Actions */}
      <div className="flex items-center justify-between pt-1">
        <button
          type="button"
          disabled={saving}
          onClick={handleReset}
          className="rounded-lg bg-[var(--button-secondary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--line)] disabled:opacity-50"
        >
          {t('literature.resetDefault')}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
        >
          {saving ? (
            <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <CheckIcon className="h-3.5 w-3.5" />
          )}
          {t('literature.save')}
        </button>
      </div>
    </div>
  );
}
