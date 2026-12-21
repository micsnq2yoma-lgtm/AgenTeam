import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import {
  CameraIcon,
  CloseIcon,
  LoaderIcon,
  MailIcon,
  MicIcon,
  PlusIcon,
  SmartphoneIcon,
} from '@/components/icons';
import OverlayBackdrop from '@/components/OverlayBackdrop';
import { useToast } from '@/components/Toast';
import {
  clearHubAvatar,
  deleteHubAccount,
  isHubAccountError,
  joinHubTeam,
  leaveHubTeam,
  sendHubDeleteCode,
  setHubAvatarBytes,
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
import { AvatarCropDialog } from './AvatarCropDialog';
import { OrgEmblem } from './OrgEmblem';

const MAX_NAME = 32;
const MAX_AVATAR_SOURCE_BYTES = 20 * 1024 * 1024;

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

/** Edit display name, avatar (with circular crop), organizations, cloud speech consent, and account deletion. */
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
  const fileInputRef = useRef<HTMLInputElement>(null);
  const joinInputRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(status.displayName ?? '');
  const [teamCode, setTeamCode] = useState('');
  const [joinExpanded, setJoinExpanded] = useState(false);
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | 'name' | 'avatar' | 'speech' | 'team'>(null);
  const [confirmSpeech, setConfirmSpeech] = useState(false);
  const [confirmLeaveTeam, setConfirmLeaveTeam] = useState<HubTeamView | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const hasSubModal =
    confirmSpeech ||
    confirmLeaveTeam !== null ||
    deleteDialogOpen ||
    cropImageSrc !== null;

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

  const triggerAvatarPick = () => {
    if (busy !== null) return;
    fileInputRef.current?.click();
  };

  const handleAvatarFileSelected = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > MAX_AVATAR_SOURCE_BYTES) {
      toast.error(t('account.profileErrors.payload_too_large'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCropImageSrc(reader.result);
      } else {
        toast.error(t('account.profileErrors.invalid_avatar'));
      }
    };
    reader.onerror = () => {
      toast.error(t('account.profileErrors.invalid_avatar'));
    };
    reader.readAsDataURL(file);
  };

  const handleConfirmCroppedAvatar = async (base64DataUrl: string) => {
    setBusy('avatar');
    try {
      accountActions.apply(await setHubAvatarBytes(base64DataUrl));
      setCropImageSrc(null);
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
      setJoinExpanded(false);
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
  const nameLength = Array.from(trimmed).length;
  const nameChanged = trimmed !== (status.displayName ?? '');
  const nameTooLong = nameLength > MAX_NAME;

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
  const showJoinForm = teams.length === 0 || joinExpanded;
  const speechEnabled = Boolean(config.cloudSpeechUploadConsent);

  return createPortal(
    <OverlayBackdrop onClose={busy || hasSubModal ? undefined : onClose} className="z-[300] px-4">
      <div
        className="glass-panel w-full max-w-[436px] overflow-hidden"
        role="dialog"
        aria-modal="true"
        aria-label={t('account.profileTitle')}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--line)] px-5 py-3.5">
          <div className="text-base font-semibold text-[var(--ink)]">{t('account.profileTitle')}</div>
          <button
            type="button"
            disabled={busy !== null}
            onClick={onClose}
            aria-label={t('account.close')}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <CloseIcon className="h-4 w-4" />
          </button>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          aria-label={t('account.changeAvatar')}
          onChange={handleAvatarFileSelected}
          className="hidden"
          data-avatar-file-input
        />

        <div className="space-y-4 px-5 py-4">
          {/* Identity header card (Plan A) */}
          <div className="flex items-center gap-3.5 rounded-xl border border-[var(--line)] bg-[var(--paper-inset)]/55 p-3.5">
            <div className="relative shrink-0">
              <AccountAvatar name={shownName} url={avatarUrl} size={60} />
              <button
                type="button"
                disabled={busy !== null}
                onClick={triggerAvatarPick}
                aria-label={t('account.changeAvatar')}
                data-avatar-camera-trigger
                className="absolute -bottom-0.5 -right-0.5 flex h-6 w-6 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--paper)] shadow-sm ring-2 ring-[var(--paper-elevated)] transition-transform hover:scale-105 disabled:opacity-50"
              >
                {busy === 'avatar' ? (
                  <LoaderIcon className="h-3 w-3 animate-spin" />
                ) : (
                  <CameraIcon className="h-3 w-3" />
                )}
              </button>
            </div>

            <div className="min-w-0 flex-1">
              <div className="truncate text-base font-semibold leading-tight text-[var(--ink)]">
                {shownName}
              </div>
              {status.identities.length > 0 && (
                <div className="mt-1 space-y-0.5">
                  {status.identities.map((identity) => (
                    <div
                      key={`${identity.kind}:${identity.value}`}
                      className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]"
                    >
                      {identity.kind === 'phone' ? (
                        <SmartphoneIcon className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <MailIcon className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="truncate font-medium">{maskIdentity(identity)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {status.avatarSha256 && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => void removeAvatar()}
                className="shrink-0 self-start rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--error)] disabled:opacity-50"
              >
                {t('account.removeAvatar')}
              </button>
            )}
          </div>

          {/* Display name with inline live character counter */}
          <div>
            <label htmlFor="account-display-name" className="text-xs font-medium text-[var(--ink-secondary)]">
              {t('account.displayName')}
            </label>
            <div className="relative mt-1.5">
              <input
                id="account-display-name"
                value={name}
                autoFocus
                maxLength={64}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('account.displayNamePlaceholder')}
                className={`w-full rounded-lg border bg-[var(--paper)] py-2 pl-3 pr-12 text-sm text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:outline-none ${
                  nameTooLong
                    ? 'border-[var(--error)] focus:border-[var(--error)]'
                    : 'border-[var(--line)] focus:border-[var(--accent)]'
                }`}
              />
              <span
                data-display-name-counter
                className={`pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs ${
                  nameTooLong ? 'font-semibold text-[var(--error)]' : 'text-[var(--ink-subtle)]'
                }`}
              >
                {nameLength}/{MAX_NAME}
              </span>
            </div>
            {nameTooLong && (
              <p className="mt-1 text-xs text-[var(--error)]">
                {t('account.displayNameHint', { max: MAX_NAME })}
              </p>
            )}
          </div>

          {/* Organizations section (Plan A) */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--ink-secondary)]">
                {t('account.teams.title')}
              </span>
              {teams.length > 0 && (
                <span className="text-xs font-medium text-[var(--success)]" data-org-verified-label>
                  {t('account.teams.verified')}
                </span>
              )}
            </div>

            {teams.length > 0 && (
              <div className="space-y-2">
                {teams.map((team) => {
                  const roleKey = team.role === 'owner' || team.role === 'admin' ? team.role : 'member';
                  const roleBadgeClass =
                    roleKey === 'owner' || roleKey === 'admin'
                      ? 'bg-[var(--accent)]/12 text-[var(--accent)]'
                      : 'bg-[var(--success)]/12 text-[var(--success)]';
                  return (
                    <div
                      key={team.id}
                      data-org-card={team.slug || team.id}
                      className="flex items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5"
                    >
                      <OrgEmblem
                        name={team.name}
                        slug={team.slug}
                        seed={team.slug || team.id}
                        teamId={team.id}
                        iconMode={team.iconMode}
                        iconPreset={team.iconPreset}
                        iconSha256={team.iconSha256}
                        size="md"
                        verified
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-[var(--ink)]">
                            {team.name}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium leading-none ${roleBadgeClass}`}
                          >
                            {t(`account.teams.roles.${roleKey}`)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          {status.speechQuota?.enabled && (
                            <span
                              data-org-speech-quota
                              className="inline-flex items-center gap-1 rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-secondary)]"
                            >
                              <MicIcon className="h-3 w-3 text-[var(--ink-muted)]" />
                              {t('account.teams.speechQuotaDaily', {
                                minutes: status.speechQuota.dailyMinutes,
                              })}
                            </span>
                          )}
                          {team.slug && (
                            <span className="rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 font-mono text-xs text-[var(--ink-muted)]">
                              @{team.slug}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => setConfirmLeaveTeam(team)}
                        aria-label={`${t('account.teams.leave')} ${team.name}`}
                        className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--error-bg)] hover:text-[var(--error)] disabled:opacity-50"
                      >
                        {t('account.teams.leave')}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            {showJoinForm ? (
              <div className="flex items-center gap-2" data-org-join-form>
                <input
                  ref={joinInputRef}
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
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === 'team' && <LoaderIcon className="h-3.5 w-3.5 animate-spin" />}
                  {t('account.teams.join')}
                </button>
                {teams.length > 0 && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => {
                      setJoinExpanded(false);
                      setTeamCode('');
                    }}
                    className="shrink-0 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
                  >
                    {t('account.teams.collapseJoin')}
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                disabled={busy !== null}
                data-org-add-another
                onClick={() => {
                  setJoinExpanded(true);
                  window.requestAnimationFrame(() => joinInputRef.current?.focus());
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--line-strong)] py-2 text-xs font-medium text-[var(--ink-secondary)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
              >
                <PlusIcon className="h-3.5 w-3.5" />
                {t('account.teams.addAnother')}
              </button>
            )}
          </div>

          {/* Bottom control strip: Cloud speech Switch + Delete account */}
          <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] pt-3.5">
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-medium text-[var(--ink-secondary)]">
                {t('account.cloudSpeechAuth')}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={speechEnabled}
                aria-label={t('account.cloudSpeechAuth')}
                disabled={busy !== null}
                onClick={() => (speechEnabled ? void setSpeechConsent(false) : setConfirmSpeech(true))}
                className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
                  speechEnabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                    speechEnabled ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setDeleteDialogOpen(true)}
              className="shrink-0 text-sm font-medium text-[var(--error)] transition-colors hover:underline disabled:opacity-50"
            >
              {t('account.deleteAccount.trigger')}
            </button>
          </div>
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 border-t border-[var(--line)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy !== null}
            className="rounded-full bg-[var(--button-secondary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
          >
            {t('account.close')}
          </button>
          <button
            type="button"
            onClick={() => void saveName()}
            disabled={busy !== null || !nameChanged || nameTooLong}
            className="flex items-center gap-1.5 rounded-full bg-[var(--button-primary-bg)] px-4 py-1.5 text-sm font-semibold text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
          >
            {busy === 'name' && <LoaderIcon className="h-3 w-3 animate-spin" />}
            {t('account.saveName')}
          </button>
        </div>
      </div>

      {cropImageSrc && (
        <AvatarCropDialog
          imageSrc={cropImageSrc}
          saving={busy === 'avatar'}
          onCancel={() => setCropImageSrc(null)}
          onRepick={triggerAvatarPick}
          onLoadError={() => {
            setCropImageSrc(null);
            toast.error(t('account.profileErrors.invalid_avatar'));
          }}
          onConfirm={handleConfirmCroppedAvatar}
        />
      )}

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
