import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { APP_SHELL_POPOVER_CHROME } from '@/components/global-sidebar/appShellPopoverChrome';
import { EditIcon, LoaderIcon, LogOutIcon, UserIcon } from '@/components/icons';
import Tip from '@/components/Tip';
import { useToast } from '@/components/Toast';
import { Popover } from '@/components/ui/Popover';
import { logoutHub, refreshHubProfile } from '@/config/services/hubAccountService';
import { useCloseLayer } from '@/hooks/useCloseLayer';

import { AccountAvatar } from './AccountAvatar';
import { accountDisplayName, maskIdentity } from './accountDisplay';
import { accountActions } from './accountStore';
import { LoginDialog } from './LoginDialog';
import { ProfileDialog } from './ProfileDialog';
import { useAccount } from './useAccount';

/**
 * Sidebar footer entry for the AgenTeam account (both expanded and rail modes).
 * Signed out or expired: opens the centered LoginDialog in place without leaving
 * the active tab. Signed in: avatar + identity, with a menu to edit the profile,
 * manage account settings, or sign out.
 */
export default function AccountEntry({
  expanded,
  onOpenAccountSettings,
  onOpenSurface,
}: {
  expanded: boolean;
  onOpenAccountSettings: () => void;
  onOpenSurface?: () => void;
}) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const { status, avatarUrl, loadState } = useAccount();
  const [menuOpen, setMenuOpen] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const signedIn = status?.state === 'signedIn';
  const needsRelogin = status?.state === 'needsRelogin';
  // A different account must never inherit the open menu of the previous one.
  const generation = status?.generation ?? 0;
  useEffect(() => {
    setMenuOpen(false);
    setProfileOpen(false);
  }, [generation]);

  useEffect(() => {
    if (signedIn) setLoginOpen(false);
  }, [signedIn]);

  const closeMenu = () => {
    setMenuOpen(false);
    triggerRef.current?.focus();
  };
  useCloseLayer(() => {
    if (!menuOpen) return false;
    closeMenu();
    return true;
  }, 200);

  const name = signedIn ? accountDisplayName(status, t('account.signIn')) : t('account.signIn');
  const primaryLabel = needsRelogin ? t('account.signInAgain') : name;
  const initialLoading = !status && (loadState === 'loading' || loadState === 'idle');
  const identity = status?.identities[0];
  const maskedIdentity = identity ? maskIdentity(identity) : null;
  const secondaryLabel = signedIn
    ? (status?.displayName?.trim() && maskedIdentity ? maskedIdentity : null)
    : needsRelogin
      ? t('account.needsReloginShort')
      : null;

  const click = () => {
    if (!signedIn) {
      onOpenSurface?.();
      setLoginOpen(true);
      return;
    }
    const opening = !menuOpen;
    if (opening) onOpenSurface?.();
    setMenuOpen(opening);
    // Pick up a name/avatar changed on another device.
    if (opening) void refreshHubProfile().then(accountActions.apply).catch(() => {});
  };

  const logout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      accountActions.apply(await logoutHub());
      if (!mountedRef.current) return;
      setMenuOpen(false);
      toast.success(t('hubAccount.signedOutToast'));
    } catch {
      if (mountedRef.current) toast.error(t('hubAccount.errors.generic'));
    } finally {
      if (mountedRef.current) setLoggingOut(false);
    }
  };

  const avatarSize = expanded ? 28 : 22;
  const avatarGlyph = signedIn ? (
    <AccountAvatar name={name} url={avatarUrl} size={avatarSize} />
  ) : initialLoading ? (
    <span
      className={`flex shrink-0 items-center justify-center rounded-full bg-[var(--paper-inset)]/70 text-[var(--ink-muted)] ${
        expanded ? 'h-7 w-7' : 'h-[22px] w-[22px]'
      }`}
    >
      <LoaderIcon className="h-3.5 w-3.5 shrink-0 animate-spin" />
    </span>
  ) : (
    <span
      className={`flex shrink-0 items-center justify-center rounded-full ${
        expanded ? 'h-7 w-7' : 'h-[22px] w-[22px]'
      } ${
        needsRelogin
          ? 'bg-[var(--warning-bg)] text-[var(--warning)]'
          : 'border border-dashed border-[var(--line-strong)] bg-[var(--paper)]/45 text-[var(--ink-muted)]'
      }`}
    >
      <UserIcon className="h-3.5 w-3.5 shrink-0" />
    </span>
  );

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      disabled={initialLoading}
      onClick={click}
      aria-label={primaryLabel}
      aria-haspopup="dialog"
      aria-expanded={signedIn ? menuOpen : loginOpen}
      title={expanded && needsRelogin ? t('account.needsReloginHint') : undefined}
      className={`global-sidebar-row relative flex items-center text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-wait ${
        expanded
          ? 'h-10 w-full min-w-0 gap-2.5 px-2'
          : 'h-8 w-10 justify-center'
      } ${
        (signedIn ? menuOpen : loginOpen)
          ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
          : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
      }`}
      data-global-account-trigger
    >
      <span className="relative flex shrink-0 items-center justify-center">
        {avatarGlyph}
        {needsRelogin && (
          <span
            className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-[var(--warning)] ring-2 ring-[var(--global-sidebar-bg)]"
            aria-hidden="true"
          />
        )}
      </span>
      {expanded && (
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium leading-tight text-[var(--ink)]">
            {primaryLabel}
          </span>
          {secondaryLabel && (
            <span
              className={`mt-0.5 block truncate text-[11px] leading-tight ${
                needsRelogin ? 'text-[var(--warning)]' : 'text-[var(--ink-muted)]'
              }`}
            >
              {secondaryLabel}
            </span>
          )}
        </span>
      )}
    </button>
  );

  return (
    <>
      <Tip
        label={needsRelogin ? t('account.needsReloginHint') : primaryLabel}
        position="right"
        disabled={expanded || menuOpen || loginOpen}
        className={expanded ? 'flex min-w-0 flex-1' : 'flex w-10'}
      >
        {triggerButton}
      </Tip>
      <Popover
        open={menuOpen && signedIn}
        onClose={closeMenu}
        anchorRef={triggerRef}
        placement={expanded ? 'top-start' : 'right-end'}
        offset={8}
        zIndex={200}
        className={`${APP_SHELL_POPOVER_CHROME} w-[280px] max-w-[calc(100vw-16px)] p-2`}
        unstyled
      >
        {signedIn && status && (
          <div role="dialog" aria-label={t('account.menu')}>
            <div className="mb-1 border-b border-dashed border-[var(--line-subtle)] pb-2.5">
              <button
                autoFocus
                type="button"
                aria-label={t('account.editProfile')}
                onClick={() => {
                  setMenuOpen(false);
                  setProfileOpen(true);
                }}
                className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2 py-2.5 text-left outline-none transition-colors hover:bg-[var(--hover-bg)]"
              >
                <AccountAvatar name={name} url={avatarUrl} size={40} />
                <span className="min-w-0">
                  <strong className="block truncate text-sm font-semibold leading-tight text-[var(--ink)]">{name}</strong>
                  {maskedIdentity && (
                    <span className="mt-0.5 block truncate text-xs font-medium leading-tight text-[var(--ink-muted)]">
                      {maskedIdentity}
                    </span>
                  )}
                </span>
                <EditIcon className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenAccountSettings();
              }}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-semibold text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
            >
              <UserIcon className="h-3.5 w-3.5" />
              {t('account.settings')}
            </button>
            <button
              type="button"
              disabled={loggingOut}
              onClick={() => void logout()}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-semibold text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:cursor-wait"
            >
              {loggingOut ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <LogOutIcon className="h-3.5 w-3.5" />}
              {t('hubAccount.logout')}
            </button>
          </div>
        )}
      </Popover>
      {loginOpen && !signedIn && (
        <LoginDialog
          needsRelogin={needsRelogin}
          onClose={() => {
            setLoginOpen(false);
            triggerRef.current?.focus();
          }}
        />
      )}
      {profileOpen && signedIn && status && (
        <ProfileDialog
          status={status}
          avatarUrl={avatarUrl}
          onClose={() => {
            setProfileOpen(false);
            triggerRef.current?.focus();
          }}
        />
      )}
    </>
  );
}
