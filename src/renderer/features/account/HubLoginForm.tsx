import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { LoaderIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  isHubAccountError,
  sendHubCode,
  verifyHubCode,
  type HubLoginKind,
} from '@/config/services/hubAccountService';
import { accountActions } from './accountStore';

const KNOWN_ERRORS = new Set([
  'invalid_code',
  'not_invited',
  'upgrade_required',
  'unsupported_email_domain',
  'invalid_challenge',
  'challenge_required',
  'rate_limited',
  'too_many_attempts',
  'invalid_phone',
  'unsupported_phone_region',
  'invalid_email',
  'upstream_unavailable',
  'network',
  'keychain_unavailable',
]);

interface HubLoginFormProps {
  needsRelogin?: boolean;
  variant?: 'dialog' | 'section';
  autoFocusIdentifier?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSignedIn?: () => void;
}

/**
 * Shared one-time-code sign-in form for the official AgenTeam Hub account.
 * Used both in the sidebar's LoginDialog and Settings → AgenTeam account.
 */
export function HubLoginForm({
  needsRelogin = false,
  variant = 'section',
  autoFocusIdentifier = false,
  onBusyChange,
  onSignedIn,
}: HubLoginFormProps) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [kind, setKind] = useState<HubLoginKind>('sms');
  const [identifiers, setIdentifiers] = useState<Record<HubLoginKind, string>>({
    sms: '',
    email: '',
  });
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [busyAction, setBusyAction] = useState<'send' | 'verify' | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);

  const identifier = identifiers[kind];
  const busy = busyAction !== null;

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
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

  const sendCode = useCallback(async () => {
    if (busy || cooldown > 0 || identifier.trim() === '') return;
    setBusyAction('send');
    try {
      const sent = await sendHubCode(kind, identifier.trim());
      setCodeSent(true);
      setCooldown(sent.cooldownSeconds);
      toast.success(t(kind === 'sms' ? 'hubAccount.codeSentSms' : 'hubAccount.codeSentEmail'));
      window.requestAnimationFrame(() => codeInputRef.current?.focus());
    } catch (error) {
      showError(error);
    } finally {
      setBusyAction(null);
    }
  }, [busy, cooldown, identifier, kind, showError, t, toast]);

  const verify = useCallback(async () => {
    if (busy || identifier.trim() === '' || code.length < 4) return;
    setBusyAction('verify');
    try {
      accountActions.apply(await verifyHubCode(kind, identifier.trim(), code.trim()));
      setCode('');
      setCodeSent(false);
      toast.success(t('hubAccount.signedIn'));
      onSignedIn?.();
    } catch (error) {
      showError(error);
    } finally {
      setBusyAction(null);
    }
  }, [busy, code, identifier, kind, onSignedIn, showError, t, toast]);

  const isDialog = variant === 'dialog';
  const showCodeRow = isDialog || codeSent;

  return (
    <div className={isDialog ? 'space-y-3.5' : ''}>
      {needsRelogin && (
        <p
          role="status"
          className={
            isDialog
              ? 'rounded-lg border border-[var(--warning)]/30 bg-[var(--warning-bg)]/70 px-3 py-2 text-xs leading-5 text-[var(--ink)]'
              : 'mt-1 text-xs text-[var(--ink-muted)]'
          }
        >
          {t('hubAccount.needsRelogin')}
        </p>
      )}

      <div
        className={
          isDialog
            ? 'grid grid-cols-2 gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]/55 p-0.5'
            : 'mt-3 flex gap-2'
        }
        role="radiogroup"
        aria-label={t('hubAccount.methodLabel')}
      >
        {(['sms', 'email'] as const).map((method) => (
          <button
            key={method}
            type="button"
            role="radio"
            aria-checked={kind === method}
            disabled={busy}
            onClick={() => {
              if (method === kind) return;
              setKind(method);
              setCode('');
              setCodeSent(false);
            }}
            className={
              isDialog
                ? `rounded-md py-1.5 text-sm font-medium transition-colors ${
                    kind === method
                      ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`
                : `rounded-lg px-3 py-1.5 text-sm ${
                    kind === method ? 'bg-[var(--accent)]/10 text-[var(--accent)]' : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]'
                  }`
            }
          >
            {t(method === 'sms' ? 'hubAccount.phone' : 'hubAccount.email')}
          </button>
        ))}
      </div>

      <div className={isDialog ? 'flex gap-2' : 'mt-3 flex gap-2'}>
        <input
          key={kind}
          aria-label={t(kind === 'sms' ? 'hubAccount.phone' : 'hubAccount.email')}
          autoFocus={autoFocusIdentifier}
          type={kind === 'email' ? 'email' : 'tel'}
          value={identifier}
          onChange={(event) => {
            const next = event.target.value;
            setIdentifiers((prev) => ({ ...prev, [kind]: next }));
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void sendCode();
            }
          }}
          placeholder={kind === 'sms' ? '138 0000 0000' : 'name@example.com'}
          className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void sendCode()}
          disabled={busy || cooldown > 0 || identifier.trim() === ''}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-2 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busyAction === 'send' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
          {cooldown > 0 ? t('hubAccount.resendIn', { seconds: cooldown }) : t('hubAccount.sendCode')}
        </button>
      </div>

      {showCodeRow && (
        <div className={isDialog ? 'space-y-3' : 'mt-3 flex gap-2'}>
          <input
            ref={codeInputRef}
            aria-label={t('hubAccount.codeLabel')}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void verify();
              }
            }}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={isDialog ? t('account.codePlaceholder') : undefined}
            className="w-full min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm tracking-widest text-[var(--ink)] placeholder:tracking-normal placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void verify()}
            disabled={busy || identifier.trim() === '' || code.length < 4}
            className={
              isDialog
                ? 'flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-4 text-sm font-semibold text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50'
                : 'inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 py-2 text-sm font-medium text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50'
            }
          >
            {busyAction === 'verify' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
            {t('hubAccount.login')}
          </button>
        </div>
      )}
    </div>
  );
}
