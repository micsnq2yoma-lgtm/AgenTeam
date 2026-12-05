import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { APP_SHELL_POPOVER_CHROME } from '@/components/global-sidebar/appShellPopoverChrome';
import { EditIcon, LoaderIcon, LogOutIcon, UserIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { Popover } from '@/components/ui/Popover';
import { logoutHub, refreshHubProfile } from '@/config/services/hubAccountService';
import { useCloseLayer } from '@/hooks/useCloseLayer';

import { AccountAvatar } from './AccountAvatar';
import { accountDisplayName, maskIdentity } from './accountDisplay';
import { accountActions } from './accountStore';
import { ProfileDialog } from './ProfileDialog';
import { useAccount } from './useAccount';

/**
 * Sidebar footer entry for the AgenTeam account. Signed out (or expired): opens
 * Settings → Account to sign in. Signed in: avatar + name, with a menu to edit
 * the profile or sign out.
 */
export default function AccountEntry({
  expanded,
  onOpenAccountSettings,
}: {
  expanded: boolean;
  onOpenAccountSettings: () => void;
}) {
  const { t } = useTranslation('settings');
  const toast = useToast();
  const { status, avatarUrl, loadState } = useAccount();
  const [menuOpen, setMenuOpen] = useState(false);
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

  const closeMenu = () => {
    setMenuOpen(false);
    triggerRef.current?.focus();
  };
  useCloseLayer(() => {
    if (!menuOpen) return false;
    closeMenu();
    return true;
  }, 200);

  if (!expanded) return null;

  const name = signedIn ? accountDisplayName(status, t('account.signIn')) : t('account.signIn');
  const initialLoading = !status && (loadState === 'loading' || loadState === 'idle');

  const click = () => {
    if (!signedIn) {
      onOpenAccountSettings();
      return;
    }
    const opening = !menuOpen;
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

  const identity = status?.identities[0];
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={initialLoading}
        onClick={click}
        aria-haspopup={signedIn ? 'dialog' : undefined}
        aria-expanded={signedIn ? menuOpen : undefined}
        title={needsRelogin ? t('account.needsReloginHint') : undefined}
        className="global-sidebar-row relative flex h-8 min-w-0 items-center text-left text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-wait"
        data-global-account-trigger
      >
        <span className="absolute left-3 flex h-4 w-4 shrink-0 items-center justify-center">
          {signedIn ? (
            <AccountAvatar name={name} url={avatarUrl} size={20} />
          ) : initialLoading ? (
            <LoaderIcon className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <UserIcon className="h-4 w-4 shrink-0" />
          )}
          {needsRelogin && (
            <span
              className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-[var(--warning)] ring-2 ring-[var(--global-sidebar-bg)]"
              aria-hidden="true"
            />
          )}
        </span>
        <span className="global-sidebar-label min-w-0 flex-1 truncate pl-10 pr-3">
          {needsRelogin ? t('account.signInAgain') : name}
        </span>
      </button>
      <Popover
        open={menuOpen && signedIn}
        onClose={closeMenu}
        anchorRef={triggerRef}
        placement="top-start"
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
                  {identity && (
                    <span className="mt-0.5 block truncate text-xs font-medium leading-tight text-[var(--ink-muted)]">
                      {maskIdentity(identity)}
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
