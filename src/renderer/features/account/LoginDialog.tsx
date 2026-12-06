import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import brandMark from '@/assets/brand/agenteam-mark.svg';
import { CloseIcon } from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { openExternal } from '@/utils/openExternal';

import { HubLoginForm } from './HubLoginForm';

export const HUB_TERMS_URL = 'https://agenteamhub.com/terms';
export const HUB_PRIVACY_URL = 'https://agenteamhub.com/privacy';

/**
 * Centered sign-in modal opened directly from the sidebar account trigger so
 * signing in never interrupts the active chat or tab context.
 */
export function LoginDialog({
  needsRelogin,
  onClose,
}: {
  needsRelogin: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('settings');
  const [busy, setBusy] = useState(false);

  useCloseLayer(() => {
    if (!busy) onClose();
    return true;
  }, 300);

  const title = needsRelogin ? t('account.reloginDialogTitle') : t('hubAccount.loginTitle');

  return createPortal(
    <OverlayBackdrop onClose={busy ? undefined : onClose} className="z-[300] px-4">
      <div
        className="glass-panel w-full max-w-sm overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-account-login-dialog
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <img
              src={brandMark}
              alt=""
              aria-hidden="true"
              draggable={false}
              className="h-8 w-8 shrink-0 object-contain"
            />
            <h2 className="min-w-0 truncate text-base font-semibold leading-tight text-[var(--ink)]">{title}</h2>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t('account.close')}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-40"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 py-4">
          <HubLoginForm
            variant="dialog"
            needsRelogin={needsRelogin}
            autoFocusIdentifier
            onBusyChange={setBusy}
            onSignedIn={onClose}
          />
        </div>

        <div className="border-t border-[var(--line)] px-5 py-3 text-center text-xs text-[var(--ink-muted)]">
          <span>{t('account.legal.prefix')} </span>
          <button
            type="button"
            onClick={() => void openExternal(HUB_TERMS_URL)}
            className="underline transition-colors hover:text-[var(--ink)]"
          >
            {t('account.legal.terms')}
          </button>
          <span> {t('account.legal.and')} </span>
          <button
            type="button"
            onClick={() => void openExternal(HUB_PRIVACY_URL)}
            className="underline transition-colors hover:text-[var(--ink)]"
          >
            {t('account.legal.privacy')}
          </button>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}
