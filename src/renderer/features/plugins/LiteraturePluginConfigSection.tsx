import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ActivityIcon,
  BookIcon,
  CheckIcon,
  ExternalIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  LoaderIcon,
  RefreshIcon,
  SlidersIcon,
  type AppIconComponent,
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

type ConfigTab = 'status' | 'basic' | 'institution' | 'tdm';
type TdmSecretFieldKey = 'elsevierApiKey' | 'wileyTdmToken' | 'springerApiKey';
type SecretFieldKey = 'ncbiApiKey' | TdmSecretFieldKey;

const INPUT =
  'h-9 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none';
const MONO_INPUT = `${INPUT} font-mono text-xs`;
const OPTIONAL = 'text-xs font-normal text-[var(--ink-muted)]';

const TAB_ITEMS: readonly {
  id: ConfigTab;
  labelKey: string;
  Icon: AppIconComponent;
}[] = [
  { id: 'status', labelKey: 'literature.tabs.status', Icon: ActivityIcon },
  { id: 'basic', labelKey: 'literature.tabs.basic', Icon: SlidersIcon },
  { id: 'institution', labelKey: 'literature.tabs.institution', Icon: GlobeIcon },
  { id: 'tdm', labelKey: 'literature.tabs.tdm', Icon: BookIcon },
];

const SECRET_FIELDS: readonly {
  key: TdmSecretFieldKey;
  labelKey: string;
  placeholderKey: string;
}[] = [
  {
    key: 'elsevierApiKey',
    labelKey: 'literature.fields.elsevierApiKey',
    placeholderKey: 'literature.placeholders.elsevierApiKey',
  },
  {
    key: 'wileyTdmToken',
    labelKey: 'literature.fields.wileyTdmToken',
    placeholderKey: 'literature.placeholders.wileyTdmToken',
  },
  {
    key: 'springerApiKey',
    labelKey: 'literature.fields.springerApiKey',
    placeholderKey: 'literature.placeholders.springerApiKey',
  },
];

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

function SecretInput({
  id,
  label,
  optionalLabel,
  value,
  placeholder,
  revealed,
  toggleLabel,
  onChange,
  onToggle,
}: {
  id: string;
  label: string;
  optionalLabel?: string;
  value: string;
  placeholder: string;
  revealed: boolean;
  toggleLabel: string;
  onChange: (value: string) => void;
  onToggle: () => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-[var(--ink-secondary)]">
          {label}
        </label>
        {optionalLabel && <span className={OPTIONAL}>{optionalLabel}</span>}
      </div>
      <div className="relative">
        <input
          id={id}
          type={revealed ? 'text' : 'password'}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          className={`${MONO_INPUT} pr-9`}
        />
        <button
          type="button"
          aria-label={toggleLabel}
          onClick={onToggle}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]"
        >
          {revealed ? (
            <EyeOffIcon className="h-3.5 w-3.5" />
          ) : (
            <EyeIcon className="h-3.5 w-3.5" />
          )}
        </button>
      </div>
    </div>
  );
}

export function LiteraturePluginConfigSection() {
  const { t } = useTranslation('settings');
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [activeTab, setActiveTab] = useState<ConfigTab>('status');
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
  const configuredTdmCount = useMemo(
    () => SECRET_FIELDS.filter(({ key }) => Boolean(config.tdm?.[key])).length,
    [config.tdm],
  );
  const basicConfigured = Boolean(config.email || config.ncbiApiKey);

  const toggleReveal = useCallback((key: SecretFieldKey) => {
    setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const handleTestConnectivity = useCallback(async () => {
    setTesting(true);
    setActiveTab('status');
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
      <div
        className="-mx-5 -mt-4 flex min-h-[320px] items-center justify-center gap-2 border-b border-[var(--line)] text-xs text-[var(--ink-muted)]"
        data-literature-config-section
      >
        <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
        {t('literature.loading')}
      </div>
    );
  }

  const railMeta = (tabId: ConfigTab) => {
    if (tabId === 'status') {
      const ready = availableCount === channelStatuses.length;
      return (
        <span
          className={`shrink-0 text-xs font-semibold tabular-nums ${
            ready ? 'text-[var(--success)]' : 'text-[var(--warning)]'
          }`}
        >
          {availableCount}/{channelStatuses.length}
        </span>
      );
    }
    if (tabId === 'basic') {
      return (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            basicConfigured ? 'bg-[var(--success)]' : 'bg-[var(--ink-subtle)]'
          }`}
        />
      );
    }
    if (tabId === 'institution') {
      return (
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            institutionConnected ? 'bg-[var(--success)]' : 'bg-[var(--warning)]'
          }`}
        />
      );
    }
    return (
      <span
        className={`shrink-0 text-xs font-semibold tabular-nums ${
          configuredTdmCount === SECRET_FIELDS.length
            ? 'text-[var(--success)]'
            : 'text-[var(--ink-subtle)]'
        }`}
      >
        {configuredTdmCount}/{SECRET_FIELDS.length}
      </span>
    );
  };

  return (
    <div
      className="-mx-5 -mt-4 flex min-h-[520px] overflow-hidden border-b border-[var(--line)] bg-[var(--paper)]"
      data-literature-config-section
    >
      {/* Left section rail — same visual grammar as the model picker's provider rail. */}
      <div
        role="tablist"
        aria-label={t('literature.tabs.ariaLabel')}
        aria-orientation="vertical"
        className="flex w-[150px] shrink-0 flex-col gap-0.5 border-r border-[var(--line)] bg-[var(--paper-inset)]/45 px-2 py-3.5"
      >
        {TAB_ITEMS.map(({ id, labelKey, Icon }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              id={`literature-tab-${id}`}
              type="button"
              role="tab"
              aria-controls="literature-tabpanel"
              aria-selected={active}
              aria-label={t(labelKey)}
              data-literature-tab={id}
              data-institution-connected={
                id === 'institution' ? String(institutionConnected) : undefined
              }
              onClick={() => setActiveTab(id)}
              className={`relative flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                active
                  ? 'bg-[var(--hover-bg)] text-[var(--ink)]'
                  : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
              }`}
            >
              <Icon className="h-[15px] w-[15px] shrink-0" />
              <span
                className={`min-w-0 flex-1 truncate text-sm ${
                  active ? 'font-semibold' : 'font-medium'
                }`}
              >
                {t(labelKey)}
              </span>
              {railMeta(id)}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute -right-2 top-1.5 bottom-1.5 w-[2.5px] rounded-l-full bg-[var(--accent)]"
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Right content column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--line)] px-4">
          <h3 className="truncate text-sm font-semibold text-[var(--ink)]">
            {t(TAB_ITEMS.find((item) => item.id === activeTab)?.labelKey ?? 'literature.tabs.status')}
          </h3>
          {activeTab === 'status' && (
            <span className="shrink-0 text-xs font-medium text-[var(--ink-subtle)]">
              {t('literature.channelsAvailable', {
                available: availableCount,
                total: channelStatuses.length,
              })}
            </span>
          )}
          {activeTab === 'institution' && (
            <span
              className={`shrink-0 text-xs font-medium ${
                institutionConnected ? 'text-[var(--success)]' : 'text-[var(--warning)]'
              }`}
            >
              {institutionConnected
                ? t('literature.status.institutionConnected')
                : t('literature.channel.notConnected')}
            </span>
          )}
        </div>

        <div
          id="literature-tabpanel"
          role="tabpanel"
          aria-labelledby={`literature-tab-${activeTab}`}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2"
        >
          {activeTab === 'status' && (
            <div data-literature-panel="status" className="space-y-2">
              {LITERATURE_CHANNEL_GROUPS.map((group) => {
                const items = channelStatuses.filter((ch) => ch.group === group.id);
                const okCount = items.filter((ch) => ch.ok).length;
                const allOk = okCount === items.length;
                return (
                  <div key={group.id} data-literature-group={group.id}>
                    <div className="flex h-7 items-center gap-2 px-2">
                      <span className="truncate text-xs font-semibold text-[var(--ink-muted)]">
                        {t(`literature.groups.${group.id}`)}
                      </span>
                      <span
                        className={`ml-auto shrink-0 text-xs font-semibold tabular-nums ${
                          allOk ? 'text-[var(--success)]' : 'text-[var(--warning)]'
                        }`}
                      >
                        {okCount}/{items.length}
                      </span>
                    </div>
                    <div>
                      {items.map((ch) => (
                        <div
                          key={ch.id}
                          data-literature-channel={ch.id}
                          data-channel-ok={String(ch.ok)}
                          className="flex h-[30px] items-center gap-2 rounded-lg px-2 transition-colors hover:bg-[var(--hover-bg)]"
                        >
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              ch.ok ? 'bg-[var(--success)]' : 'bg-[var(--warning)]'
                            }`}
                          />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--ink)]">
                            {ch.name}
                          </span>
                          <span
                            className={`shrink-0 text-xs tabular-nums ${
                              typeof ch.latencyMs === 'number' ? 'font-mono' : ''
                            } ${ch.ok ? 'text-[var(--ink-subtle)]' : 'text-[var(--warning)]'}`}
                          >
                            {typeof ch.latencyMs === 'number'
                              ? `${ch.latencyMs} ms`
                              : ch.ok
                                ? t('literature.channel.ready')
                                : t('literature.channel.notConnected')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {activeTab === 'basic' && (
            <div data-literature-panel="basic" className="space-y-4 px-1 py-1">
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

              <SecretInput
                id="literature-ncbi-key"
                label={t('literature.fields.ncbiApiKey')}
                optionalLabel={t('literature.optional')}
                value={config.ncbiApiKey ?? ''}
                placeholder={t('literature.placeholders.ncbiApiKey')}
                revealed={revealedKeys.ncbiApiKey}
                toggleLabel={t('literature.toggleSecret')}
                onChange={(value) => setConfig((prev) => ({ ...prev, ncbiApiKey: value }))}
                onToggle={() => toggleReveal('ncbiApiKey')}
              />
            </div>
          )}

          {activeTab === 'institution' && (
            <div data-literature-panel="institution" className="space-y-4 px-1 py-1">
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
                  <span className="truncate font-medium">
                    {t('literature.fields.browserSession')}
                  </span>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs ${
                      browserSessionReady
                        ? 'bg-[var(--success-bg)] text-[var(--success)]'
                        : 'bg-[var(--paper-elevated)] text-[var(--ink-muted)]'
                    }`}
                  >
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-current"
                      aria-hidden="true"
                    />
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
            </div>
          )}

          {activeTab === 'tdm' && (
            <div data-literature-panel="tdm" className="space-y-4 px-1 py-1">
              {SECRET_FIELDS.map(({ key, labelKey, placeholderKey }) => (
                <SecretInput
                  key={key}
                  id={`literature-${key}`}
                  label={t(labelKey)}
                  optionalLabel={t('literature.optional')}
                  value={config.tdm?.[key] ?? ''}
                  placeholder={t(placeholderKey)}
                  revealed={revealedKeys[key]}
                  toggleLabel={t('literature.toggleSecret')}
                  onChange={(value) =>
                    setConfig((prev) => ({ ...prev, tdm: { ...prev.tdm, [key]: value } }))
                  }
                  onToggle={() => toggleReveal(key)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Compact bottom action bar */}
        <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-t border-[var(--line)] px-4">
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestConnectivity()}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--paper-inset)] disabled:opacity-50"
          >
            {testing ? (
              <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshIcon className="h-3.5 w-3.5" />
            )}
            {t('literature.testConnectivity')}
          </button>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={handleReset}
              className="h-8 rounded-lg bg-[var(--button-secondary-bg)] px-3 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--line)] disabled:opacity-50"
            >
              {t('literature.resetDefault')}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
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
      </div>
    </div>
  );
}
