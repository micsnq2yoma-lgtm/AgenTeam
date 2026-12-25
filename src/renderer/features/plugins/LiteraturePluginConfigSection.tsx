import { useCallback, useEffect, useMemo, useState } from 'react';

import { ChevronDownIcon, ChevronRightIcon, LoaderIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { fetchLiteratureConfig, saveLiteratureConfig } from '@/api/literatureConfig';
import { isTauriEnvironment } from '@/utils/browserMock';
import {
  DEFAULT_LITERATURE_CONFIG,
  normalizeLiteratureConfig,
  recognizeLiteratureLibraryDomain,
  type LiteratureConfig,
  type LiteratureConfigUpdatePayload,
  type LiteratureInstitutionConfig,
  type LiteratureRedactedSecrets,
  type LiteratureSecretFieldName,
} from '../../../shared/literatureConfig';

type SchoolVisualState = 'unset' | 'logged' | 'relogin_needed';

const PRESET_SCHOOLS = ['北京大学', '清华大学', '复旦大学', '浙江大学'] as const;

const PUBLISHER_SECRET_ROWS: readonly {
  field: LiteratureSecretFieldName;
  label: string;
  placeholder: string;
  inTdm: boolean;
}[] = [
  {
    field: 'elsevierApiKey',
    label: 'Elsevier',
    placeholder: '粘贴 Elsevier 接口密钥',
    inTdm: true,
  },
  {
    field: 'wileyTdmToken',
    label: 'Wiley',
    placeholder: '粘贴 Wiley 接口密钥',
    inTdm: true,
  },
  {
    field: 'springerApiKey',
    label: 'Springer Nature',
    placeholder: '粘贴 Springer Nature 接口密钥',
    inTdm: true,
  },
  {
    field: 'ncbiApiKey',
    label: 'NCBI',
    placeholder: '粘贴 NCBI 接口密钥',
    inTdm: false,
  },
  {
    field: 'openAlexApiKey',
    label: 'OpenAlex',
    placeholder: '粘贴 OpenAlex 免费密钥',
    inTdm: false,
  },
];

const EMPTY_SECRETS: LiteratureRedactedSecrets = {
  ncbiApiKey: { configured: false },
  openAlexApiKey: { configured: false },
  elsevierApiKey: { configured: false },
  wileyTdmToken: { configured: false },
  springerApiKey: { configured: false },
};

const INPUT_CLASS =
  'h-8 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-2.5 text-xs text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none';

/** Parse an HTTP(S) URL, tolerating a missing scheme by defaulting to https. */
function normalizeHttpUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:/i.test(trimmed)) {
    return null;
  }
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
 * Build the URL opened by the school sign-in button. An EZProxy prefix ending
 * in `url=` gets Google Scholar appended. Returns null when the URL is invalid
 * or uses an unsafe scheme.
 */
export function resolveInstitutionLoginUrl(
  institution: LiteratureInstitutionConfig | undefined,
): string | null {
  const rawTarget =
    institution?.ezproxyPrefix?.trim() ||
    institution?.libraryUrl?.trim() ||
    institution?.openUrlResolver?.trim() ||
    '';
  const normalized = normalizeHttpUrl(rawTarget || 'https://scholar.google.com');
  if (!normalized) return null;
  return normalized.endsWith('url=')
    ? `${normalized}${encodeURIComponent('https://scholar.google.com')}`
    : normalized;
}

function buildTransportSafeConfig(config: LiteratureConfig): LiteratureConfig {
  return {
    ...(config.email?.trim() ? { email: config.email.trim() } : {}),
    defaultDiscipline: config.defaultDiscipline ?? 'all',
    ...(config.institution ? { institution: { ...config.institution } } : {}),
  };
}

export function LiteraturePluginConfigSection() {
  const toast = useToast();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedHint, setSavedHint] = useState('');
  const [browserSessionReady, setBrowserSessionReady] = useState(false);

  const [config, setConfig] = useState<LiteratureConfig>(DEFAULT_LITERATURE_CONFIG);
  const [secrets, setSecrets] = useState<LiteratureRedactedSecrets>(EMPTY_SECRETS);

  const [schoolPickerOpen, setSchoolPickerOpen] = useState(false);
  const [customSchoolDraft, setCustomSchoolDraft] = useState('');
  const [advOpen, setAdvOpen] = useState(false);

  const [emailDraft, setEmailDraft] = useState('');
  const [libraryUrlDraft, setLibraryUrlDraft] = useState('');
  const [editingSecretField, setEditingSecretField] = useState<LiteratureSecretFieldName | null>(
    null,
  );
  const [secretDraftValue, setSecretDraftValue] = useState('');

  useEffect(() => {
    let active = true;
    void fetchLiteratureConfig()
      .then((resp) => {
        if (!active) return;
        if (resp.success && resp.config) {
          const normalized = normalizeLiteratureConfig(resp.config);
          setConfig(buildTransportSafeConfig(normalized));
          setSecrets(resp.secrets ?? EMPTY_SECRETS);
          setBrowserSessionReady(Boolean(resp.browserSessionReady));
          setEmailDraft(normalized.email ?? '');
          setLibraryUrlDraft(
            normalized.institution?.libraryUrl ?? normalized.institution?.ezproxyPrefix ?? '',
          );
        }
      })
      .catch(() => {
        /* Keep default zero-config state when offline */
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const schoolName = config.institution?.schoolName?.trim() || '';
  const hasSchoolConfigured = Boolean(
    schoolName ||
      config.institution?.ezproxyPrefix ||
      config.institution?.libraryUrl ||
      config.institution?.openUrlResolver,
  );

  const schoolVisualState: SchoolVisualState = browserSessionReady
    ? 'logged'
    : hasSchoolConfigured
      ? 'relogin_needed'
      : 'unset';

  const recognizedLibrary = useMemo(
    () => recognizeLiteratureLibraryDomain(libraryUrlDraft),
    [libraryUrlDraft],
  );

  const persistUpdate = useCallback(
    async (payload: LiteratureConfigUpdatePayload, hintLabel = '已保存') => {
      setSaving(true);
      try {
        const resp = await saveLiteratureConfig(payload);
        if (!resp.success) {
          toast.error(resp.error || '保存失败，请稍后重试');
          return false;
        }
        const normalized = normalizeLiteratureConfig(resp.config);
        setConfig(buildTransportSafeConfig(normalized));
        if (resp.secrets) {
          setSecrets(resp.secrets);
        }
        setBrowserSessionReady(Boolean(resp.browserSessionReady));
        setSavedHint(hintLabel);
        return true;
      } catch {
        toast.error('保存失败，请稍后重试');
        return false;
      } finally {
        setSaving(false);
      }
    },
    [toast],
  );

  const handlePickSchool = useCallback(
    async (nextSchool: string) => {
      const cleaned = nextSchool.trim();
      const nextInstitution: LiteratureInstitutionConfig | undefined = cleaned
        ? {
            ...config.institution,
            schoolName: cleaned,
          }
        : config.institution?.ezproxyPrefix ||
            config.institution?.libraryUrl ||
            config.institution?.openUrlResolver
          ? {
              ...(config.institution?.libraryUrl
                ? { libraryUrl: config.institution.libraryUrl }
                : {}),
              ...(config.institution?.ezproxyPrefix
                ? { ezproxyPrefix: config.institution.ezproxyPrefix }
                : {}),
              ...(config.institution?.openUrlResolver
                ? { openUrlResolver: config.institution.openUrlResolver }
                : {}),
            }
          : undefined;

      const nextConfig: LiteratureConfig = {
        ...buildTransportSafeConfig(config),
        ...(nextInstitution ? { institution: nextInstitution } : { institution: undefined }),
      };
      setSchoolPickerOpen(false);
      setCustomSchoolDraft('');
      await persistUpdate(nextConfig, '已保存');
    },
    [config, persistUpdate],
  );

  const handleOpenSchoolLogin = useCallback(async () => {
    const targetUrl = resolveInstitutionLoginUrl(config.institution);
    if (!targetUrl) {
      toast.error('学校链接格式无效，请检查以 https:// 开头的完整网址');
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
      console.error('[LiteraturePluginConfigSection] Failed to open school login URL:', error);
      toast.error('无法打开学校登录窗口，请稍后重试');
    }
  }, [config.institution, toast]);

  const handleCommitEmail = useCallback(async () => {
    const trimmed = emailDraft.trim();
    if (trimmed === (config.email ?? '')) return;
    await persistUpdate(
      {
        ...buildTransportSafeConfig(config),
        email: trimmed || undefined,
      },
      '已保存',
    );
  }, [config, emailDraft, persistUpdate]);

  const handleCommitLibraryUrl = useCallback(async () => {
    const trimmed = libraryUrlDraft.trim();
    const prevRaw = config.institution?.libraryUrl ?? config.institution?.ezproxyPrefix ?? '';
    if (trimmed === prevRaw) return;

    if (!trimmed) {
      const nextInst = config.institution?.schoolName
        ? { schoolName: config.institution.schoolName }
        : undefined;
      await persistUpdate(
        {
          ...buildTransportSafeConfig(config),
          institution: nextInst,
        },
        '已保存',
      );
      return;
    }

    const parsed = recognizeLiteratureLibraryDomain(trimmed);
    if (!parsed) {
      toast.error('请输入以 https:// 开头的图书馆论文网址');
      return;
    }

    await persistUpdate(
      {
        ...buildTransportSafeConfig(config),
        institution: {
          ...config.institution,
          libraryUrl: trimmed,
          ...(parsed.ezproxyPrefix ? { ezproxyPrefix: parsed.ezproxyPrefix } : {}),
        },
      },
      '已保存',
    );
  }, [config, libraryUrlDraft, persistUpdate, toast]);

  const handleSaveSecret = useCallback(
    async (field: LiteratureSecretFieldName, inTdm: boolean) => {
      const value = secretDraftValue.trim();
      if (!value) {
        setEditingSecretField(null);
        setSecretDraftValue('');
        return;
      }

      const payload: LiteratureConfigUpdatePayload = {
        ...buildTransportSafeConfig(config),
        ...(inTdm
          ? { tdm: { [field]: value } }
          : { [field]: value }),
      };

      const ok = await persistUpdate(payload, '密钥已更新');
      if (ok) {
        setEditingSecretField(null);
        setSecretDraftValue('');
      }
    },
    [config, persistUpdate, secretDraftValue],
  );

  const handleRemoveSecret = useCallback(
    async (field: LiteratureSecretFieldName) => {
      await persistUpdate(
        {
          ...buildTransportSafeConfig(config),
          clearSecrets: [field],
        },
        '密钥已移除',
      );
      if (editingSecretField === field) {
        setEditingSecretField(null);
        setSecretDraftValue('');
      }
    },
    [config, editingSecretField, persistUpdate],
  );

  const handleClearLogin = useCallback(async () => {
    await persistUpdate(
      {
        ...buildTransportSafeConfig(config),
        clearInstitutionSession: true,
      },
      '已清除登录状态',
    );
  }, [config, persistUpdate]);

  if (loading) {
    return (
      <div
        className="flex min-h-[140px] items-center justify-center gap-2 text-xs text-[var(--ink-muted)]"
        data-literature-config-section
      >
        <LoaderIcon className="h-3.5 w-3.5 animate-spin" />
        <span>加载设置中…</span>
      </div>
    );
  }

  const statusDotClass =
    schoolVisualState === 'logged'
      ? 'bg-[var(--success)]'
      : schoolVisualState === 'relogin_needed'
        ? 'bg-[var(--accent-warm)]'
        : 'bg-[var(--ink-faint)]';

  const statusLabel =
    schoolVisualState === 'logged'
      ? '已登录'
      : schoolVisualState === 'relogin_needed'
        ? '需要重新登录'
        : '未设置';

  const pickerButtonLabel = schoolPickerOpen
    ? '收起'
    : schoolVisualState === 'logged'
      ? '更换学校'
      : hasSchoolConfigured
        ? '换学校'
        : '选择学校';

  return (
    <div className="space-y-3" data-literature-config-section>
      {/* First screen: single School row */}
      <section
        aria-label="学校设置"
        className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-4"
      >
        <div className="flex min-h-8 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="shrink-0 text-sm font-semibold text-[var(--ink)]">学校</span>
            {schoolName && (
              <span className="truncate text-sm font-medium text-[var(--ink)]">{schoolName}</span>
            )}
            <span
              data-testid="literature-school-status"
              data-school-state={schoolVisualState}
              className="inline-flex shrink-0 items-center gap-1.5 text-xs text-[var(--ink-muted)]"
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
              />
              <span>{statusLabel}</span>
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {hasSchoolConfigured && schoolVisualState !== 'logged' && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleOpenSchoolLogin()}
                className="inline-flex h-7 items-center rounded-lg bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)] disabled:opacity-50"
              >
                登录学校
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => setSchoolPickerOpen((prev) => !prev)}
              className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
            >
              {pickerButtonLabel}
            </button>
          </div>
        </div>

        <div className="mt-2.5 flex items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
          <span>
            {hasSchoolConfigured
              ? '遇到学校订阅论文时将通过该校入口获取全文。'
              : '开放获取论文无需设置，遇到付费论文时再登录学校即可。'}
          </span>
          {saving ? (
            <span className="shrink-0 text-[var(--ink-muted)]">保存中…</span>
          ) : savedHint ? (
            <span className="shrink-0 text-[var(--success)]" data-testid="literature-saved-hint">
              {savedHint}
            </span>
          ) : null}
        </div>

        {schoolPickerOpen && (
          <div className="mt-3 space-y-2.5 border-t border-[var(--line-subtle)] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {PRESET_SCHOOLS.map((name) => {
                const selected = schoolName === name;
                return (
                  <button
                    key={name}
                    type="button"
                    onClick={() => void handlePickSchool(name)}
                    className={`h-7 rounded-lg border px-2.5 text-xs transition-colors ${
                      selected
                        ? 'border-[var(--line-strong)] bg-[var(--selected-bg)] font-semibold text-[var(--ink)]'
                        : 'border-transparent bg-[var(--paper-inset)] text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                    }`}
                  >
                    {name}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => void handlePickSchool('')}
                className={`h-7 rounded-lg border px-2.5 text-xs transition-colors ${
                  !schoolName
                    ? 'border-[var(--line-strong)] bg-[var(--selected-bg)] font-semibold text-[var(--ink)]'
                    : 'border-transparent bg-[var(--paper-inset)] text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
                }`}
              >
                留空（不设学校）
              </button>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={customSchoolDraft}
                onChange={(e) => setCustomSchoolDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customSchoolDraft.trim()) {
                    void handlePickSchool(customSchoolDraft);
                  }
                }}
                placeholder="或输入其他学校名称"
                aria-label="输入其他学校名称"
                className={INPUT_CLASS}
              />
              <button
                type="button"
                disabled={!customSchoolDraft.trim() || saving}
                onClick={() => void handlePickSchool(customSchoolDraft)}
                className="inline-flex h-8 shrink-0 items-center rounded-lg bg-[var(--button-primary-bg)] px-3 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-45"
              >
                确定
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Collapsed Advanced section */}
      <section
        aria-label="高级设置"
        className="overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper)]"
      >
        <button
          type="button"
          aria-expanded={advOpen}
          onClick={() => setAdvOpen((prev) => !prev)}
          className="flex h-11 w-full items-center justify-between px-4 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
        >
          <span>高级</span>
          {advOpen ? (
            <ChevronDownIcon className="h-3.5 w-3.5" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5" />
          )}
        </button>

        {advOpen && (
          <div className="space-y-4 border-t border-[var(--line-subtle)] px-4 pb-4 pt-3">
            {/* 1. Contact email */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="literature-adv-email"
                  className="text-xs font-semibold text-[var(--ink-secondary)]"
                >
                  联系邮箱（选填）
                </label>
                <span className="text-xs text-[var(--ink-muted)]">补充开放获取全文查询来源</span>
              </div>
              <input
                id="literature-adv-email"
                type="email"
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                onBlur={() => void handleCommitEmail()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCommitEmail();
                }}
                placeholder="name@university.edu.cn"
                className={`${INPUT_CLASS} font-mono`}
              />
            </div>

            {/* 2. Publisher API keys (redacted last4 only — never pre-fills plaintext) */}
            <div className="space-y-1.5">
              <span className="block text-xs font-semibold text-[var(--ink-secondary)]">
                出版商密钥（选填）
              </span>
              <div className="overflow-hidden rounded-lg border border-[var(--line)]">
                {PUBLISHER_SECRET_ROWS.map((row, idx) => {
                  const summary = secrets[row.field];
                  const isEditing = editingSecretField === row.field;
                  const maskedTail = summary?.configured
                    ? `••••${summary.last4 || '****'}`
                    : '未配置';
                  return (
                    <div
                      key={row.field}
                      className={idx > 0 ? 'border-t border-[var(--line-subtle)]' : undefined}
                    >
                      <div className="flex min-h-9 items-center justify-between gap-2 bg-[var(--paper-elevated)] px-3 py-1 text-xs">
                        <span className="w-28 shrink-0 font-medium text-[var(--ink)]">
                          {row.label}
                        </span>
                        <span className="min-w-0 flex-1 font-mono text-[var(--ink-muted)]">
                          {maskedTail}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            data-testid={`literature-key-edit-${row.field}`}
                            onClick={() => {
                              setEditingSecretField(row.field);
                              setSecretDraftValue('');
                            }}
                            className="h-7 rounded-md px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            {summary?.configured ? '更换' : '填写'}
                          </button>
                          {summary?.configured && (
                            <button
                              type="button"
                              data-testid={`literature-key-remove-${row.field}`}
                              disabled={saving}
                              onClick={() => void handleRemoveSecret(row.field)}
                              className="h-7 rounded-md px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
                            >
                              移除
                            </button>
                          )}
                        </div>
                      </div>

                      {isEditing && (
                        <div className="flex items-center gap-2 border-t border-[var(--line-subtle)] bg-[var(--paper-inset)] px-3 py-2">
                          <input
                            type="password"
                            autoComplete="new-password"
                            data-testid={`literature-key-input-${row.field}`}
                            value={secretDraftValue}
                            onChange={(e) => setSecretDraftValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                void handleSaveSecret(row.field, row.inTdm);
                              } else if (e.key === 'Escape') {
                                setEditingSecretField(null);
                                setSecretDraftValue('');
                              }
                            }}
                            placeholder={row.placeholder}
                            aria-label={row.placeholder}
                            className={`${INPUT_CLASS} font-mono`}
                          />
                          <button
                            type="button"
                            disabled={saving || !secretDraftValue.trim()}
                            onClick={() => void handleSaveSecret(row.field, row.inTdm)}
                            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-45"
                          >
                            保存
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSecretField(null);
                              setSecretDraftValue('');
                            }}
                            className="inline-flex h-8 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                          >
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 3. Single Library Link input with automatic EZProxy domain recognition */}
            <div className="space-y-1.5">
              <label
                htmlFor="literature-adv-lib-url"
                className="block text-xs font-semibold text-[var(--ink-secondary)]"
              >
                图书馆链接（选填）
              </label>
              <input
                id="literature-adv-lib-url"
                type="text"
                value={libraryUrlDraft}
                onChange={(e) => setLibraryUrlDraft(e.target.value)}
                onBlur={() => void handleCommitLibraryUrl()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleCommitLibraryUrl();
                }}
                placeholder="粘贴一条从学校图书馆打开的论文网址"
                className={`${INPUT_CLASS} font-mono`}
              />
              {recognizedLibrary && (
                <div
                  data-testid="literature-recognized-domain"
                  className="text-xs text-[var(--ink-muted)]"
                >
                  已识别图书馆域名：
                  <span className="font-mono text-[var(--ink)]">{recognizedLibrary.domain}</span>
                </div>
              )}
            </div>

            {/* 4. Clear institutional login */}
            <div className="space-y-1.5 border-t border-[var(--line-subtle)] pt-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--ink-secondary)]">
                  下载目录与登录状态
                </span>
                <span className="font-mono text-xs text-[var(--ink-muted)]">工作区 / papers/</span>
              </div>
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <span className="text-xs text-[var(--ink-muted)]">
                  {browserSessionReady ? '当前保留学校登录状态' : '当前无已保存的登录状态'}
                </span>
                <button
                  type="button"
                  disabled={!browserSessionReady || saving}
                  onClick={() => void handleClearLogin()}
                  className="inline-flex h-7 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-45"
                >
                  清除登录
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
