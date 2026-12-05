import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { isHubAccountError, logoutHub } from '@/config/services/hubAccountService';
import { AccountAvatar } from '@/features/account/AccountAvatar';
import { accountDisplayName, maskIdentity } from '@/features/account/accountDisplay';
import { accountActions } from '@/features/account/accountStore';
import { HubLoginForm } from '@/features/account/HubLoginForm';
import { ProfileDialog } from '@/features/account/ProfileDialog';
import { useAccount } from '@/features/account/useAccount';

import { HubSkillsPanel } from './HubSkillsPanel';
import { useConfig } from '@/hooks/useConfig';
import ConfirmDialog from '@/components/ConfirmDialog';

/**
 * Settings → AgenTeam account. Sign in to the official AgenTeam Hub by one-time
 * code and edit the profile. All credential handling happens in Rust; this view
 * renders the account projection (`useAccount`).
 */
export function HubAccountSection() {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const { config, updateConfig } = useConfig();
  const { status, avatarUrl, loadState } = useAccount();
  const [confirmSpeech, setConfirmSpeech] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (loadState === 'error') toast.error(t('hubAccount.loadFailed'));
  }, [loadState, t, toast]);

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

  const logout = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      accountActions.apply(await logoutHub());
      toast.success(t('hubAccount.signedOutToast'));
    } catch (error) {
      toast.error(
        isHubAccountError(error) && error.code === 'network'
          ? t('hubAccount.errors.network')
          : t('hubAccount.errors.generic'),
      );
    } finally {
      setBusy(false);
    }
  }, [busy, t, toast]);

  const signedIn = status?.state === 'signedIn';
  const name = accountDisplayName(status, t('account.signIn'));

  return (
    <div className="mx-auto max-w-xl px-8 py-8 text-[var(--ink)]">
      <h1 className="mb-1 text-xl font-semibold">{t('sidebar.nav.hubAccount')}</h1>
      <p className="mb-6 text-sm text-[var(--ink-muted)]">{t('hubAccount.intro')}</p>

      {signedIn && status && (
        <section className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5" aria-label={t('hubAccount.accountTitle')}>
          <div className="flex items-center gap-4">
            <AccountAvatar name={name} url={avatarUrl} size={48} />
            <div className="min-w-0 flex-1">
              <div className="truncate text-base font-semibold">{name}</div>
              <ul className="mt-1 space-y-0.5 text-sm text-[var(--ink-secondary)]">
                {status.identities.map((identity) => (
                  <li key={`${identity.kind}:${identity.value}`}>
                    {t(identity.kind === 'phone' ? 'hubAccount.phone' : 'hubAccount.email')}：{maskIdentity(identity)}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              onClick={() => setProfileOpen(true)}
              disabled={busy}
              className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
            >
              {t('account.editProfile')}
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              disabled={busy}
              className="rounded-lg border border-[var(--line)] px-3 py-2 text-sm hover:bg-[var(--hover-bg)] disabled:opacity-50"
            >
              {t('hubAccount.logout')}
            </button>
          </div>
        </section>
      )}

      {signedIn && <HubSkillsPanel />}

      {!signedIn && status && (
        <section className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5" aria-label={t('hubAccount.loginTitle')}>
          <h2 className="text-sm font-medium">{t('hubAccount.loginTitle')}</h2>
          <HubLoginForm variant="section" needsRelogin={status.state === 'needsRelogin'} />
        </section>
      )}
      {(config.cloudSpeechUploadConsent || signedIn) && (
        <section className="mt-6">
          <button type="button" className="text-sm underline" disabled={busy}
            onClick={() => config.cloudSpeechUploadConsent ? void setSpeechConsent(false) : setConfirmSpeech(true)}>
            {t(config.cloudSpeechUploadConsent ? 'hubAccount.revokeSpeechConsent' : 'hubAccount.allowSpeechConsent')}
          </button>
        </section>
      )}
      {confirmSpeech && signedIn && (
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
      {profileOpen && signedIn && status && (
        <ProfileDialog status={status} avatarUrl={avatarUrl} onClose={() => setProfileOpen(false)} />
      )}
    </div>
  );
}
