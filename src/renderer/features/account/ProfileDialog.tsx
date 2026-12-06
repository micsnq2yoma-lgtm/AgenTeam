import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import { LoaderIcon } from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useToast } from '@/components/Toast';
import {
  clearHubAvatar,
  deleteHubAccount,
  isHubAccountError,
  joinHubTeam,
  leaveHubTeam,
  sendHubDeleteCode,
  setHubAvatar,
  updateHubProfile,
  type HubAccountStatus,
  type HubLoginKind,
  type HubTeamView,
} from '@/config/services/hubAccountService';
import { useCloseLayer } from '@/hooks/useCloseLayer';
import { useConfig } from '@/hooks/useConfig';

import { AccountAvatar } from './AccountAvatar';
import { accountDisplayName, maskIdentity } from './accountDisplay';
import { accountActions } from './accountStore';

const MAX_NAME = 32;

const TEAM_KNOWN_ERRORS = new Set([
  'invalid_team_code',
  'already_team_member',
  'rate_limited',
  'needs_relogin',
  'network',
]);

const DELETE_KNOWN_ERRORS = new Set([
  'sole_team_owner',
  'invalid_code',
  'rate_limited',
  'too_many_attempts',
  'needs_relogin',
  'network',
]);

function identityToLoginKind(kind: string): HubLoginKind {
  return kind === 'email' ? 'email' : 'sms';
}

function DeleteAccountDialog({
  status,
  onCancel,
  onDeleted,
}: {
  status: HubAccountStatus;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const availableMethods = status.identities.map((identity) => ({
    identity,
    kind: identityToLoginKind(identity.kind),
  }));
  const [selectedKind, setSelectedKind] = useState<HubLoginKind>(
    availableMethods[0]?.kind ?? 'sms',
  );
  const [code, setCode] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [busyAction, setBusyAction] = useState<'send' | 'delete' | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);

  const busy = busyAction !== null;

  useCloseLayer(() => {
    if (!busy) onCancel();
    return true;
  }, 320);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const showDeleteError = (error: unknown) => {
    if (isHubAccountError(error)) {
      const key = DELETE_KNOWN_ERRORS.has(error.code)
        ? `account.deleteAccount.errors.${error.code}`
        : 'hubAccount.errors.generic';
      toast.error(t(key, { seconds: error.retryAfterSeconds ?? 60 }));
      if (error.code === 'rate_limited' && error.retryAfterSeconds) {
        setCooldown(error.retryAfterSeconds);
      }
    } else {
      toast.error(t('hubAccount.errors.generic'));
    }
  };

  const handleSendCode = async () => {
    if (busy || cooldown > 0) return;
    setBusyAction('send');
    try {
      const sent = await sendHubDeleteCode(selectedKind);
      setCooldown(sent.cooldownSeconds || 60);
      toast.success(t(selectedKind === 'sms' ? 'hubAccount.codeSentSms' : 'hubAccount.codeSentEmail'));
      window.requestAnimationFrame(() => codeInputRef.current?.focus());
    } catch (error) {
      showDeleteError(error);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDelete = async () => {
    const trimmedCode = code.trim();
    if (busy || trimmedCode.length < 4) return;
    setBusyAction('delete');
    try {
      await deleteHubAccount(selectedKind, trimmedCode);
      accountActions.apply({
        ...status,
        state: 'signedOut',
        userId: null,
        deviceId: null,
        identities: [],
        displayName: null,
        avatarSha256: null,
        teams: [],
        speechQuota: null,
        generation: status.generation + 1,
      });
      toast.success(t('account.deleteAccount.deleted'));
      onDeleted();
    } catch (error) {
      showDeleteError(error);
    } finally {
      setBusyAction(null);
    }
  };

  const activeIdentity = availableMethods.find((m) => m.kind === selectedKind)?.identity ?? availableMethods[0]?.identity;

  return createPortal(
    <OverlayBackdrop onClose={busy ? undefined : onCancel} className="z-[320] px-4">
      <div
        className="glass-panel w-full max-w-sm"
        role="dialog"
        aria-modal="true"
        aria-label={t('account.deleteAccount.title')}
      >
        <div className="border-b border-[var(--line)] px-5 py-4">
          <div className="text-lg font-semibold text-[var(--ink)]">{t('account.deleteAccount.title')}</div>
        </div>
        <div className="space-y-3.5 px-5 py-4">
          {availableMethods.length > 1 && (
            <div
              className="grid grid-cols-2 gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]/55 p-0.5"
              role="radiogroup"
              aria-label={t('hubAccount.methodLabel')}
            >
              {availableMethods.map(({ kind }) => (
                <button
                  key={kind}
                  type="button"
                  role="radio"
                  aria-checked={selectedKind === kind}
                  disabled={busy}
                  onClick={() => {
                    if (kind === selectedKind) return;
                    setSelectedKind(kind);
                    setCode('');
                  }}
                  className={`rounded-md py-1.5 text-sm font-medium transition-colors ${
                    selectedKind === kind
                      ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  {t(kind === 'sms' ? 'hubAccount.phone' : 'hubAccount.email')}
                </button>
              ))}
            </div>
          )}

          {activeIdentity && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)]/55 px-3 py-2 text-sm">
              <span className="text-[var(--ink-muted)]">
                {t(activeIdentity.kind === 'phone' ? 'hubAccount.phone' : 'hubAccount.email')}
              </span>
              <span className="truncate font-medium text-[var(--ink)]">{maskIdentity(activeIdentity)}</span>
            </div>
          )}

          <div className="flex gap-2">
            <input
              ref={codeInputRef}
              aria-label={t('hubAccount.codeLabel')}
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void handleConfirmDelete();
                }
              }}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder={t('account.codePlaceholder')}
              className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-sm tracking-widest text-[var(--ink)] placeholder:tracking-normal placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
            />
            <button
              type="button"
              disabled={busy || cooldown > 0}
              onClick={() => void handleSendCode()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-2 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {busyAction === 'send' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
              {cooldown > 0 ? t('hubAccount.resendIn', { seconds: cooldown }) : t('hubAccount.sendCode')}
            </button>
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
          >
            {t('account.deleteAccount.cancel')}
          </button>
          <button
            type="button"
            disabled={busy || code.trim().length < 4}
            onClick={() => void handleConfirmDelete()}
            className="flex items-center gap-1.5 rounded-full bg-[var(--error)] px-4 py-1.5 text-sm font-semibold text-[var(--on-error)] transition-colors hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyAction === 'delete' && <LoaderIcon className="h-3 w-3 animate-spin" />}
            {t('account.deleteAccount.confirm')}
          </button>
        </div>
      </div>
    </OverlayBackdrop>,
    document.body,
  );
}

/** Edit display name, avatar, teams, cloud speech consent, and account deletion. */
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
  const { config, updateConfig } = useConfig();
  const [name, setName] = useState(status.displayName ?? '');
  const [teamCode, setTeamCode] = useState('');
  const [busy, setBusy] = useState<null | 'name' | 'avatar' | 'speech' | 'team'>(null);
  const [confirmSpeech, setConfirmSpeech] = useState(false);
  const [confirmLeaveTeam, setConfirmLeaveTeam] = useState<HubTeamView | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const hasSubModal = confirmSpeech || confirmLeaveTeam !== null || deleteDialogOpen;
  useCloseLayer(() => {
    if (!busy && !hasSubModal) onClose();
    return true;
  }, 300);

  const setSpeechConsent = async (allowed: boolean) => {
    setBusy('speech');
    try {
      await updateConfig({ cloudSpeechUploadConsent: allowed });
      setConfirmSpeech(false);
      if (!allowed) toast.success(t('hubAccount.speechConsentRevoked'));
    } catch {
      toast.error(t('hubAccount.speechConsentSaveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const fail = (error: unknown) => {
    const code = isHubAccountError(error) ? error.code : '';
    const known = ['invalid_profile', 'invalid_avatar', 'payload_too_large', 'network', 'needs_relogin'];
    toast.error(t(known.includes(code) ? `account.profileErrors.${code}` : 'hubAccount.errors.generic'));
  };

  const failTeam = (error: unknown) => {
    const code = isHubAccountError(error) ? error.code : '';
    toast.error(
      t(TEAM_KNOWN_ERRORS.has(code) ? `account.teams.errors.${code}` : 'hubAccount.errors.generic'),
    );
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

  const handleJoinTeam = async () => {
    const trimmedCode = teamCode.trim();
    if (busy !== null || trimmedCode === '') return;
    setBusy('team');
    try {
      accountActions.apply(await joinHubTeam(trimmedCode));
      setTeamCode('');
      toast.success(t('account.teams.joined'));
    } catch (error) {
      failTeam(error);
    } finally {
      setBusy(null);
    }
  };

  const handleLeaveTeam = async (team: HubTeamView) => {
    setBusy('team');
    try {
      accountActions.apply(await leaveHubTeam(team.id));
      setConfirmLeaveTeam(null);
      toast.success(t('account.teams.left'));
    } catch (error) {
      failTeam(error);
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

  const teams = status.teams ?? [];
  const shownName = accountDisplayName(status, t('account.signIn'));

  return createPortal(
    <OverlayBackdrop onClose={busy || hasSubModal ? undefined : onClose} className="z-[300] px-4">
      <div className="glass-panel w-full max-w-sm" role="dialog" aria-label={t('account.editProfile')}>
        <div className="border-b border-[var(--line)] px-5 py-4">
          <div className="text-lg font-semibold text-[var(--ink)]">{t('account.editProfile')}</div>
        </div>
        <div className="space-y-4 px-5 py-4">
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
            {nameTooLong && (
              <p className="mt-1 text-xs text-[var(--error)]">
                {t('account.displayNameHint', { max: MAX_NAME })}
              </p>
            )}
          </div>

          {status.identities.length > 0 && (
            <ul className="space-y-1 border-t border-[var(--line)] pt-3.5 text-sm text-[var(--ink-secondary)]">
              {status.identities.map((identity) => (
                <li key={`${identity.kind}:${identity.value}`} className="flex items-center justify-between gap-3">
                  <span className="text-[var(--ink-muted)]">
                    {t(identity.kind === 'phone' ? 'hubAccount.phone' : 'hubAccount.email')}
                  </span>
                  <span className="truncate font-medium text-[var(--ink)]">{maskIdentity(identity)}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="space-y-2.5 border-t border-[var(--line)] pt-3.5">
            <div className="text-sm font-medium text-[var(--ink)]">{t('account.teams.title')}</div>
            {teams.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {teams.map((team) => (
                  <span
                    key={team.id}
                    className="inline-flex items-center gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper-inset)] px-2.5 py-1 text-xs text-[var(--ink)]"
                  >
                    <span>{team.name}</span>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => setConfirmLeaveTeam(team)}
                      aria-label={`${t('account.teams.leave')} ${team.name}`}
                      className="text-[var(--ink-muted)] transition-colors hover:text-[var(--error)] disabled:opacity-50"
                    >
                      {t('account.teams.leave')}
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="flex gap-2">
              <input
                aria-label={t('account.teams.codePlaceholder')}
                value={teamCode}
                disabled={busy !== null}
                onChange={(e) => setTeamCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleJoinTeam();
                  }
                }}
                placeholder={t('account.teams.codePlaceholder')}
                className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)] focus:outline-none"
              />
              <button
                type="button"
                disabled={busy !== null || teamCode.trim() === ''}
                onClick={() => void handleJoinTeam()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busy === 'team' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
                {t('account.teams.join')}
              </button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] pt-3">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => (config.cloudSpeechUploadConsent ? void setSpeechConsent(false) : setConfirmSpeech(true))}
              className="text-sm text-[var(--ink-secondary)] underline transition-colors hover:text-[var(--ink)] disabled:opacity-50"
            >
              {t(config.cloudSpeechUploadConsent ? 'hubAccount.revokeSpeechConsent' : 'hubAccount.allowSpeechConsent')}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setDeleteDialogOpen(true)}
              className="shrink-0 text-sm text-[var(--error)] transition-colors hover:underline disabled:opacity-50"
            >
              {t('account.deleteAccount.trigger')}
            </button>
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

      {confirmSpeech && (
        <ConfirmDialog
          title={t('task:records.cloudSpeechConsentTitle')}
          message={t('task:records.cloudSpeechConsentMessage')}
          confirmText={t('hubAccount.allowSpeechConsent')}
          loading={busy === 'speech'}
          disableEnterShortcut
          onCancel={() => setConfirmSpeech(false)}
          onConfirm={() => void setSpeechConsent(true)}
        />
      )}

      {confirmLeaveTeam && (
        <ConfirmDialog
          title={t('account.teams.leaveConfirmTitle')}
          message={t('account.teams.leaveConfirmMessage', { name: confirmLeaveTeam.name })}
          confirmText={t('account.teams.leave')}
          confirmVariant="danger"
          loading={busy === 'team'}
          disableEnterShortcut
          onCancel={() => setConfirmLeaveTeam(null)}
          onConfirm={() => void handleLeaveTeam(confirmLeaveTeam)}
        />
      )}

      {deleteDialogOpen && (
        <DeleteAccountDialog
          status={status}
          onCancel={() => setDeleteDialogOpen(false)}
          onDeleted={() => {
            setDeleteDialogOpen(false);
            onClose();
          }}
        />
      )}
    </OverlayBackdrop>,
    document.body,
  );
}
