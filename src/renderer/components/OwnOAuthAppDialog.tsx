/**
 * OwnOAuthAppDialog — "bring your own OAuth app" wizard (connector catalog C4).
 *
 * Google and Slack offer no dynamic client registration, and one-click access
 * needs the product itself to pass their app review. Until then the user
 * creates an OAuth app in the provider console and enters its Client ID /
 * Secret here. The values go to `/api/mcp/oauth/start` as the existing manual
 * OAuth config; the Sidecar moves the secret into the keychain vault.
 */

import { CloseIcon, LoaderIcon } from '@/components/icons';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { copyPlainText } from '@/utils/clipboard';
import { ownOAuthRedirectUri, type MarketplacePlugin } from '@/plugin-marketplace/catalog';

export interface OwnOAuthAppCredentials {
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  callbackPort: number;
}

export function parseScopeInput(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
}

export default function OwnOAuthAppDialog({
  plugin,
  busy,
  onSubmit,
  onClose,
  onOpenLink,
}: {
  plugin: MarketplacePlugin;
  busy: boolean;
  onSubmit: (credentials: OwnOAuthAppCredentials) => void;
  onClose: () => void;
  onOpenLink: (url: string) => void;
}) {
  const { t } = useTranslation('settings');
  useCloseLayer(() => { onClose(); return true; }, 310);
  const spec = plugin.ownOAuthApp;
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [scopeText, setScopeText] = useState(spec?.scopes.join('\n') ?? '');
  const [copied, setCopied] = useState(false);
  if (!spec) return null;

  const redirectUri = ownOAuthRedirectUri(spec);
  const scopes = parseScopeInput(scopeText);
  const secretMissing = spec.clientSecretRequired && !clientSecret.trim();
  const canSubmit = !busy && clientId.trim().length > 0 && !secretMissing && scopes.length > 0;
  const i18nPrefix = 'plugins.marketplace.ownApp';
  const provider = plugin.name.startsWith('google-') ? 'google' : plugin.name;

  const copyRedirect = async () => {
    try {
      await copyPlainText(redirectUri);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return createPortal(
    <OverlayBackdrop onClose={onClose} className="z-[310] px-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-label={t(`${i18nPrefix}.title`, { name: plugin.displayName })}
        className="max-h-[calc(100vh-64px)] w-[540px] max-w-[calc(100vw-32px)] space-y-4 overflow-y-auto rounded-2xl bg-[var(--paper)] p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
        onSubmit={e => {
          e.preventDefault();
          if (!canSubmit) return;
          onSubmit({
            clientId: clientId.trim(),
            clientSecret: clientSecret.trim() || undefined,
            scopes,
            callbackPort: spec.callbackPort,
          });
        }}
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold text-[var(--ink)]">
              {t(`${i18nPrefix}.title`, { name: plugin.displayName })}
            </h2>
            <p className="text-sm text-[var(--ink-muted)]">{t(`${i18nPrefix}.why`)}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('plugins.marketplace.detail.close')}
            className="rounded-lg p-1 text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed text-[var(--ink)]">
          <li>
            {t(`${i18nPrefix}.steps.${provider}.create`)}{' '}
            <button
              type="button"
              className="text-[var(--accent)] underline"
              onClick={() => onOpenLink(spec.consoleUrl)}
            >
              {t(`${i18nPrefix}.openConsole`)}
            </button>
          </li>
          <li>
            {t(`${i18nPrefix}.steps.${provider}.redirect`)}
            <div className="mt-1 flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md bg-[var(--paper-inset)] px-2 py-1 text-xs">{redirectUri}</code>
              <button
                type="button"
                onClick={() => void copyRedirect()}
                className="shrink-0 rounded-md border border-[var(--line)] px-2 py-1 text-xs hover:bg-[var(--paper-inset)]"
              >
                {copied ? t(`${i18nPrefix}.copied`) : t(`${i18nPrefix}.copy`)}
              </button>
            </div>
          </li>
          <li>{t(`${i18nPrefix}.steps.${provider}.credentials`)}</li>
        </ol>

        <label className="block space-y-1 text-sm">
          <span className="text-[var(--ink-muted)]">Client ID</span>
          <input
            value={clientId}
            onChange={e => setClientId(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="text-[var(--ink-muted)]">
            Client Secret{spec.clientSecretRequired ? '' : ` (${t(`${i18nPrefix}.optional`)})`}
          </span>
          <input
            type="password"
            value={clientSecret}
            onChange={e => setClientSecret(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)]"
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span className="text-[var(--ink-muted)]">{t(`${i18nPrefix}.scopes`)}</span>
          <textarea
            value={scopeText}
            onChange={e => setScopeText(e.target.value)}
            rows={Math.min(6, Math.max(2, spec.scopes.length))}
            spellCheck={false}
            className="w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 font-mono text-xs text-[var(--ink)]"
          />
          <span className="block text-xs text-[var(--ink-muted)]">{t(`${i18nPrefix}.scopesHint`)}</span>
        </label>
        <p className="text-xs text-[var(--ink-muted)]">{t(`${i18nPrefix}.storage`)}</p>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm text-[var(--ink-muted)] hover:bg-[var(--paper-inset)]"
          >
            {t(`${i18nPrefix}.cancel`)}
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="inline-flex items-center gap-2 rounded-lg bg-[var(--button-primary-bg)] px-4 py-2 text-sm font-medium text-[var(--button-primary-text)] disabled:opacity-50"
          >
            {busy && <LoaderIcon className="h-4 w-4 animate-spin" />}
            {t(`${i18nPrefix}.connect`)}
          </button>
        </div>
      </form>
    </OverlayBackdrop>,
    document.body,
  );
}
