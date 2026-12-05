import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { LoaderIcon } from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useToast } from '@/components/Toast';
import {
  clearHubAvatar,
  isHubAccountError,
  setHubAvatar,
  updateHubProfile,
  type HubAccountStatus,
} from '@/config/services/hubAccountService';
import { useCloseLayer } from '@/hooks/useCloseLayer';

import { AccountAvatar } from './AccountAvatar';
import { accountDisplayName } from './accountDisplay';
import { accountActions } from './accountStore';

const MAX_NAME = 32;

/** Edit display name and avatar. Rust validates, crops and uploads. */
export function ProfileDialog({
  status,
  avatarUrl,
  onClose,
}: {
  status: HubAccountStatus;
  avatarUrl: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const [name, setName] = useState(status.displayName ?? '');
  const [busy, setBusy] = useState<null | 'name' | 'avatar'>(null);
  useCloseLayer(() => {
    if (!busy) onClose();
    return true;
  }, 300);

  const fail = (error: unknown) => {
    const code = isHubAccountError(error) ? error.code : '';
    const known = ['invalid_profile', 'invalid_avatar', 'payload_too_large', 'network', 'needs_relogin'];
    toast.error(t(known.includes(code) ? `account.profileErrors.${code}` : 'hubAccount.errors.generic'));
  };

  const pickAvatar = async () => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const picked = await open({
      multiple: false,
      directory: false,
      filters: [{ name: t('account.imageFilter'), extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (typeof picked !== 'string') return;
    setBusy('avatar');
    try {
      accountActions.apply(await setHubAvatar(picked));
      toast.success(t('account.avatarSaved'));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const removeAvatar = async () => {
    setBusy('avatar');
    try {
      accountActions.apply(await clearHubAvatar());
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const trimmed = name.trim();
  const nameChanged = trimmed !== (status.displayName ?? '');
  const nameTooLong = Array.from(trimmed).length > MAX_NAME;

  const saveName = async () => {
    setBusy('name');
    try {
      accountActions.apply(await updateHubProfile(trimmed === '' ? null : trimmed));
      toast.success(t('account.nameSaved'));
      onClose();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const shownName = accountDisplayName(status, t('account.signIn'));
  return createPortal(
    <OverlayBackdrop onClose={busy ? undefined : onClose} className="z-[300] px-4">
      <div className="glass-panel w-full max-w-sm" role="dialog" aria-label={t('account.editProfile')}>
        <div className="border-b border-[var(--line)] px-5 py-4">
          <div className="text-lg font-semibold text-[var(--ink)]">{t('account.editProfile')}</div>
        </div>
        <div className="space-y-5 px-5 py-4">
          <div className="flex items-center gap-4">
            <AccountAvatar name={shownName} url={avatarUrl} size={56} />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void pickAvatar()}
                className="flex items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
              >
                {busy === 'avatar' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
                {t('account.changeAvatar')}
              </button>
              {status.avatarSha256 && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void removeAvatar()}
                  className="rounded-lg px-3 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
                >
                  {t('account.removeAvatar')}
                </button>
              )}
            </div>
          </div>
          <div>
            <label htmlFor="account-display-name" className="text-sm font-medium text-[var(--ink)]">
              {t('account.displayName')}
            </label>
            <input
              id="account-display-name"
              value={name}
              autoFocus
              maxLength={64}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('account.displayNamePlaceholder')}
              className="mt-2 w-full rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm"
            />
            <p className={`mt-1 text-xs ${nameTooLong ? 'text-[var(--error)]' : 'text-[var(--ink-muted)]'}`}>
              {t('account.displayNameHint', { max: MAX_NAME })}
            </p>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy !== null}
            className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
          >
            {t('account.close')}
          </button>
          <button
            type="button"
            onClick={() => void saveName()}
            disabled={busy !== null || !nameChanged || nameTooLong}
            className="flex items-center gap-1.5 rounded-full bg-[var(--button-primary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-primary-text)] hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
          >
            {busy === 'name' && <LoaderIcon className="h-3 w-3 animate-spin" />}
            {t('account.saveName')}
          </button>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}
