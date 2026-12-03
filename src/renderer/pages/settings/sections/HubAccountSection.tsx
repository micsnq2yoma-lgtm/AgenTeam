import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import {
  getHubAccountStatus,
  HUB_ACCOUNT_CHANGED_EVENT,
  isHubAccountError,
  logoutHub,
  sendHubCode,
  setHubBaseUrl,
  verifyHubCode,
  type HubAccountStatus,
  type HubLoginKind,
} from '@/config/services/hubAccountService';
import { listenWithCleanup } from '@/utils/tauriListen';

import { HubSkillsPanel } from './HubSkillsPanel';
import { useConfig } from '@/hooks/useConfig';
import ConfirmDialog from '@/components/ConfirmDialog';

const KNOWN_ERRORS = new Set([
  'invalid_code',
  'not_invited',
  'rate_limited',
  'too_many_attempts',
  'invalid_phone',
  'unsupported_phone_region',
  'invalid_email',
  'upstream_unavailable',
  'network',
  'invalid_base_url',
  'keychain_unavailable',
  'not_configured',
]);

/**
 * Settings → 团队账号. Login to AgenTeam Hub by one-time code. All credential
 * handling happens in Rust; this view only renders the status it is given.
 */
export function HubAccountSection() {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const { config, updateConfig } = useConfig();
  const [confirmSpeech, setConfirmSpeech] = useState(false);
  const setSpeechConsent = async (allowed: boolean) => {
    setBusy(true);
    try {
      await updateConfig({ cloudSpeechUploadConsent: allowed });
      setConfirmSpeech(false);
      if (!allowed) toast.success(t('hubAccount.speechConsentRevoked'));
    } catch {
      toast.error(t('hubAccount.speechConsentSaveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const [status, setStatus] = useState<HubAccountStatus | null>(null);
  const [urlDraft, setUrlDraft] = useState('');
  const [kind, setKind] = useState<HubLoginKind>('email');
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);

  const apply = useCallback((next: HubAccountStatus) => {
    setStatus(next);
    setUrlDraft((current) => (current === '' ? next.baseUrl ?? '' : current));
  }, []);

  const refresh = useCallback(async () => {
    const r = ++revision.current;
    try {
      const next = await getHubAccountStatus();
      if (r === revision.current) apply(next);
    } catch {
      if (r === revision.current) toast.error(t('hubAccount.loadFailed'));
    }
  }, [apply, t, toast]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      await listenWithCleanup<HubAccountStatus>(
        HUB_ACCOUNT_CHANGED_EVENT,
        (event) => {
          revision.current += 1;
          apply(event.payload);
        },
        controller.signal,
      );
      // A change can land between the first read and listener registration.
      if (!controller.signal.aborted) await refresh();
    })();
    return () => controller.abort();
  }, [apply, refresh]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((s) => s - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const showError = useCallback(
    (error: unknown) => {
      if (isHubAccountError(error)) {
        const key = KNOWN_ERRORS.has(error.code) ? `hubAccount.errors.${error.code}` : 'hubAccount.errors.generic';
        toast.error(t(key, { seconds: error.retryAfterSeconds ?? 60 }));
        if (error.code === 'rate_limited' && error.retryAfterSeconds) setCooldown(error.retryAfterSeconds);
      } else {
        toast.error(t('hubAccount.errors.generic'));
      }
    },
    [t, toast],
  );

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      try {
        await action();
      } catch (error) {
        showError(error);
      } finally {
        setBusy(false);
      }
    },
    [busy, showError],
  );

  const saveUrl = () =>
    run(async () => {
      apply(await setHubBaseUrl(urlDraft.trim() === '' ? null : urlDraft.trim()));
      setCodeSent(false);
      toast.success(t('hubAccount.urlSaved'));
    });

  const sendCode = () =>
    run(async () => {
      const sent = await sendHubCode(kind, identifier.trim());
      setCodeSent(true);
      setCooldown(sent.cooldownSeconds);
      toast.success(t(kind === 'sms' ? 'hubAccount.codeSentSms' : 'hubAccount.codeSentEmail'));
    });

  const verify = () =>
    run(async () => {
      apply(await verifyHubCode(kind, identifier.trim(), code.trim()));
      setCode('');
      setCodeSent(false);
      toast.success(t('hubAccount.signedIn'));
    });

  const logout = () =>
    run(async () => {
      apply(await logoutHub());
      toast.success(t('hubAccount.signedOutToast'));
    });

  const configured = Boolean(status?.baseUrl);
  const signedIn = status?.state === 'signedIn';
  const urlDirty = urlDraft.trim().replace(/\/$/, '') !== (status?.baseUrl ?? '');

  return (
    <div className="mx-auto max-w-xl px-8 py-8 text-[var(--ink)]">
      <h1 className="mb-1 text-xl font-semibold">{t('sidebar.nav.hubAccount')}</h1>
      <p className="mb-6 text-sm text-[var(--ink-muted)]">{t('hubAccount.intro')}</p>

      <section className="mb-5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
        <label htmlFor="hub-base-url" className="text-sm font-medium">
          {t('hubAccount.urlLabel')}
        </label>
        <p className="mt-1 text-xs text-[var(--ink-muted)]">{t('hubAccount.urlHint')}</p>
        <div className="mt-3 flex gap-2">
          <input
            id="hub-base-url"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https://hub.example.com"
            className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm"
          />
          <button
            type="button"
            onClick={() => void saveUrl()}
            disabled={busy || !urlDirty}
            className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
          >
            {t('hubAccount.save')}
          </button>
        </div>
        {signedIn && urlDirty && (
          <p className="mt-2 text-xs text-[var(--ink-muted)]">{t('hubAccount.urlChangeSignsOut')}</p>
        )}
      </section>

      {configured && signedIn && status && (
        <section className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5" aria-label={t('hubAccount.accountTitle')}>
          <h2 className="text-sm font-medium">{t('hubAccount.signedInTitle')}</h2>
          <ul className="mt-2 space-y-1 text-sm text-[var(--ink-secondary)]">
            {status.identities.map((identity) => (
              <li key={`${identity.kind}:${identity.value}`}>
                {t(identity.kind === 'phone' ? 'hubAccount.phone' : 'hubAccount.email')}：{identity.value}
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={() => void logout()}
            disabled={busy}
            className="mt-4 rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
          >
            {t('hubAccount.logout')}
          </button>
        </section>
      )}

      {configured && signedIn && <HubSkillsPanel />}

      {configured && !signedIn && status && (
        <section className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5" aria-label={t('hubAccount.loginTitle')}>
          <h2 className="text-sm font-medium">{t('hubAccount.loginTitle')}</h2>
          {status.state === 'needsRelogin' && (
            <p role="status" className="mt-1 text-xs text-[var(--ink-muted)]">
              {t('hubAccount.needsRelogin')}
            </p>
          )}
          <div className="mt-3 flex gap-2" role="radiogroup" aria-label={t('hubAccount.methodLabel')}>
            {(['email', 'sms'] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => {
                  setKind(k);
                  setCodeSent(false);
                }}
                className={`rounded-lg px-3 py-1.5 text-sm ${kind === k ? 'bg-[var(--accent)]/10 text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]'}`}
              >
                {t(k === 'sms' ? 'hubAccount.phone' : 'hubAccount.email')}
              </button>
            ))}
          </div>
          <div className="mt-3 flex gap-2">
            <input
              aria-label={t(kind === 'sms' ? 'hubAccount.phone' : 'hubAccount.email')}
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder={kind === 'sms' ? '138 0000 0000' : 'name@example.com'}
              className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm"
            />
            <button
              type="button"
              onClick={() => void sendCode()}
              disabled={busy || cooldown > 0 || identifier.trim() === ''}
              className="shrink-0 rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
            >
              {cooldown > 0 ? t('hubAccount.resendIn', { seconds: cooldown }) : t('hubAccount.sendCode')}
            </button>
          </div>
          {codeSent && (
            <div className="mt-3 flex gap-2">
              <input
                aria-label={t('hubAccount.codeLabel')}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
                inputMode="numeric"
                autoComplete="one-time-code"
                className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm tracking-widest"
              />
              <button
                type="button"
                onClick={() => void verify()}
                disabled={busy || code.length < 4}
                className="shrink-0 rounded-lg bg-[var(--button-primary-bg)] px-3 py-2 text-sm font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
              >
                {t('hubAccount.login')}
              </button>
            </div>
          )}
        </section>
      )}
      {(config.cloudSpeechUploadConsent || status?.state === 'signedIn') && (
        <section className="mt-6">
          <button type="button" className="text-sm underline" disabled={busy}
            onClick={() => config.cloudSpeechUploadConsent ? void setSpeechConsent(false) : setConfirmSpeech(true)}>
            {t(config.cloudSpeechUploadConsent ? 'hubAccount.revokeSpeechConsent' : 'hubAccount.allowSpeechConsent')}
          </button>
        </section>
      )}
      {confirmSpeech && status?.state === 'signedIn' && (
        <ConfirmDialog
          title={t('task:records.cloudSpeechConsentTitle')}
          message={t('task:records.cloudSpeechConsentMessage')}
          confirmText={t('hubAccount.allowSpeechConsent')}
          loading={busy}
          disableEnterShortcut
          onCancel={() => setConfirmSpeech(false)}
          onConfirm={() => void setSpeechConsent(true)}
        />
      )}
    </div>
  );
}
