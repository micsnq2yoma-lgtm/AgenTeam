import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import { ExternalIcon as ExternalLinkIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  addMailAccount,
  authorizeMailTask,
  beginGmailOAuth,
  cancelGmailOAuth,
  completeGmailOAuth,
  getMailSettings,
  isMailCommandError,
  MAIL_PROVIDERS,
  removeGmailOAuthClient,
  removeMailAccount,
  revokeMailTask,
  setGmailOAuthClient,
  setMailAccessPolicy,
  setMailAccountEnabled,
  testMailConnection,
  type MailAccessPolicy,
  type MailCandidateTaskView,
  type MailProvider,
  type MailSettingsAccount,
  type MailSettingsState,
} from '@/config/services/mailAccountService';
import { openExternal } from '@/utils/openExternal';

const KNOWN_ERRORS = new Set([
  'auth_failed',
  'imap_disabled',
  'credential_invalid',
  'network_unreachable',
  'rate_limited',
  'timeout',
  'egress_blocked',
  'keychain_unavailable',
  'account_not_found',
  'account_exists',
  'invalid_account',
  'drafts_mailbox_not_found',
]);

const INPUT =
  'w-full min-w-0 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-1.5 text-sm text-[var(--ink)] outline-none transition-colors focus:border-[var(--accent)]';
const BUTTON =
  'shrink-0 rounded-lg border border-[var(--line)] px-2.5 py-1.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50';
const PRIMARY =
  'shrink-0 rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50';
const CARD = 'rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-3.5';

const AUTH_CODE_GUIDE_URLS: Partial<Record<MailProvider, string>> = {
  netease163: 'https://mail.163.com',
  qq: 'https://wx.mail.qq.com/list/readtemplate?name=app_intro.html#/agreement/authorizationCode',
};

function formatDate(ms: number | null, locale: string): string {
  return ms === null ? '' : new Date(ms).toLocaleDateString(locale);
}

interface MailPluginConfigSectionProps {
  onAccountsChanged?: () => void | Promise<void>;
}

/**
 * Mail connector account configuration embedded directly inside `PluginDetailDrawer`.
 * Reuses the Rust `mail_service` IPC + OS keychain (`AgenTeam.Mail.v1`) with zero
 * migration from legacy `config.json` `mailAccounts` / `mailOAuthClients`.
 */
export function MailPluginConfigSection({ onAccountsChanged }: MailPluginConfigSectionProps) {
  const { t, i18n } = useTranslation('settings');
  const toast = useToast();
  const [state, setState] = useState<MailSettingsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<MailProvider>('gmail');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [oauthName, setOauthName] = useState('');
  const [oauthAddress, setOauthAddress] = useState('');
  const [waitingForGoogle, setWaitingForGoogle] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [pickingTask, setPickingTask] = useState(false);
  const [confirmAuthorizeTask, setConfirmAuthorizeTask] = useState<MailCandidateTaskView | null>(null);
  const revision = useRef(0);

  const showError = useCallback(
    (error: unknown) => {
      const code = isMailCommandError(error) && KNOWN_ERRORS.has(error.code) ? error.code : 'generic';
      toast.error(t(`mailAccounts.errors.${code}`));
    },
    [t, toast],
  );

  const refresh = useCallback(async () => {
    const r = ++revision.current;
    try {
      const next = await getMailSettings();
      if (r === revision.current) setState(next);
    } catch (error) {
      if (r === revision.current) showError(error);
    }
  }, [showError]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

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

  const testConnection = useCallback(
    async (account: string) => {
      await testMailConnection(account);
      toast.success(t('mailAccounts.testSucceeded', { name: account }));
    },
    [t, toast],
  );

  const add = () => {
    const secret = password;
    // The credential leaves component state as soon as it is handed to Rust.
    setPassword('');
    return run(async () => {
      const created = await addMailAccount(name.trim(), provider, address.trim(), secret);
      setName('');
      setAddress('');
      await refresh();
      await onAccountsChanged?.();
      toast.success(t('mailAccounts.added', { name: created.name }));
      await testConnection(created.name);
    });
  };

  const toggle = (account: MailSettingsAccount) =>
    run(async () => {
      await setMailAccountEnabled(account.name, !account.enabled);
      await refresh();
      await onAccountsChanged?.();
    });

  const toggleAccessPolicy = (
    key: 'allowPrivateIm' | 'allowSameTeamDelegation' | 'allowSafeAttachmentsInAuthorizedContexts',
  ) =>
    run(async () => {
      const previous = state;
      const current = {
        allowPrivateIm: state?.accessPolicy?.allowPrivateIm ?? false,
        allowSameTeamDelegation: state?.accessPolicy?.allowSameTeamDelegation ?? false,
        allowSafeAttachmentsInAuthorizedContexts:
          state?.accessPolicy?.allowSafeAttachmentsInAuthorizedContexts ?? false,
      };
      const next = { ...current, [key]: !current[key] };
      if (state) {
        setState({ ...state, accessPolicy: next });
      }
      try {
        setState(
          await setMailAccessPolicy(
            next.allowPrivateIm,
            next.allowSameTeamDelegation,
            next.allowSafeAttachmentsInAuthorizedContexts,
          ),
        );
      } catch (error) {
        setState(previous);
        throw error;
      }
    });

  const handleAuthorizeTask = (taskId: string) =>
    run(async () => {
      setState(await authorizeMailTask(taskId, true));
      setConfirmAuthorizeTask(null);
      setPickingTask(false);
    });

  const handleRevokeTask = (taskId: string) =>
    run(async () => {
      setState(await revokeMailTask(taskId));
    });

  const remove = (account: string) =>
    run(async () => {
      setState(await removeMailAccount(account));
      setConfirmRemove(null);
      await onAccountsChanged?.();
      toast.success(t('mailAccounts.removed', { name: account }));
    });

  const saveClient = () => {
    const secret = clientSecret;
    setClientSecret('');
    return run(async () => {
      setState(await setGmailOAuthClient(clientId.trim(), secret));
      setClientId('');
      toast.success(t('mailAccounts.oauth.clientSaved'));
    });
  };

  const removeClient = () =>
    run(async () => {
      setState(await removeGmailOAuthClient());
    });

  /** Only ever started by a click: an expired grant never opens a browser. */
  const authorize = (accountName: string, gmailAddress: string | null, reauthorize: boolean) =>
    run(async () => {
      const { authorizationUrl } = await beginGmailOAuth(accountName, gmailAddress, reauthorize);
      setWaitingForGoogle(true);
      try {
        await openExternal(authorizationUrl);
        const account = await completeGmailOAuth();
        setOauthName('');
        setOauthAddress('');
        await refresh();
        await onAccountsChanged?.();
        toast.success(t('mailAccounts.oauth.authorized', { name: account.name }));
      } finally {
        setWaitingForGoogle(false);
      }
    });

  const accounts = state?.accounts ?? [];
  const accessPolicy: Required<MailAccessPolicy> = {
    allowPrivateIm: state?.accessPolicy?.allowPrivateIm ?? false,
    allowSameTeamDelegation: state?.accessPolicy?.allowSameTeamDelegation ?? false,
    allowSafeAttachmentsInAuthorizedContexts:
      state?.accessPolicy?.allowSafeAttachmentsInAuthorizedContexts ?? false,
  };
  const authorizedTasks = state?.authorizedTaskViews ?? [];
  const candidateTasks = (state?.candidateTasks ?? []).filter((task) => !task.alreadyAuthorized);
  const clientConfigured = Boolean(state?.gmailOAuthClientId);
  const locale = i18n.language;
  const authCodeGuideUrl = AUTH_CODE_GUIDE_URLS[provider];

  return (
    <div className="space-y-3" data-mail-plugin-config>
      {/* Read-only access policy toggles */}
      <section className={CARD} aria-label={t('mailAccounts.accessPolicy.title')}>
        <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
          {t('mailAccounts.accessPolicy.title')}
        </h3>
        <div className="mt-2.5 space-y-2.5">
          {(
            [
              ['allowPrivateIm', 'mailAccounts.accessPolicy.allowPrivateIm'],
              ['allowSameTeamDelegation', 'mailAccounts.accessPolicy.allowSameTeamDelegation'],
              [
                'allowSafeAttachmentsInAuthorizedContexts',
                'mailAccounts.accessPolicy.allowSafeAttachments',
              ],
            ] as const
          ).map(([key, labelKey]) => {
            const checked = accessPolicy[key];
            return (
              <div
                key={key}
                className="flex items-center justify-between gap-3 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5"
              >
                <span className="text-sm text-[var(--ink)]">{t(labelKey)}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-label={t(labelKey)}
                  disabled={busy || !state}
                  onClick={() => void toggleAccessPolicy(key)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent transition-colors disabled:opacity-50 ${
                    checked ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                  }`}
                >
                  <span
                    className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm transition-transform ${
                      checked ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {/* Authorized Scheduled Tasks */}
      <section className={CARD} aria-label={t('mailAccounts.authorizedTasks.title')}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
            {t('mailAccounts.authorizedTasks.title')}
          </h3>
          <button
            type="button"
            className={BUTTON}
            disabled={busy || !state}
            onClick={() => setPickingTask((prev) => !prev)}
          >
            {t('mailAccounts.authorizedTasks.add')}
          </button>
        </div>

        {pickingTask && (
          <div className="mt-2.5 rounded-lg border border-[var(--line)] bg-[var(--paper)] p-2.5">
            {candidateTasks.length === 0 ? (
              <p className="text-xs text-[var(--ink-muted)]">
                {t('mailAccounts.authorizedTasks.noCandidates')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {candidateTasks.map((task) => (
                  <li
                    key={task.taskId}
                    className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 hover:bg-[var(--hover-bg)]"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm text-[var(--ink)]">{task.taskName}</p>
                      <p className="truncate text-xs text-[var(--ink-muted)]">{task.workspaceId}</p>
                    </div>
                    <button
                      type="button"
                      className={PRIMARY}
                      disabled={busy}
                      onClick={() => setConfirmAuthorizeTask(task)}
                    >
                      {t('mailAccounts.authorizedTasks.authorize')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {authorizedTasks.length > 0 && (
          <ul className="mt-2.5 space-y-2">
            {authorizedTasks.map((task) => (
              <li
                key={task.taskId}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium text-[var(--ink)]">
                      {task.taskName}
                    </p>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                        task.status === 'active'
                          ? 'bg-[var(--paper-inset)] text-[var(--success)]'
                          : 'bg-[var(--paper-inset)] text-[var(--warning)]'
                      }`}
                    >
                      {t(`mailAccounts.authorizedTasks.status.${task.status}`)}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                    {task.workspaceId}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {task.status === 'stale' && (
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={busy}
                      onClick={() => void handleAuthorizeTask(task.taskId)}
                    >
                      {t('mailAccounts.authorizedTasks.reauthorize')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={BUTTON}
                    disabled={busy}
                    onClick={() => void handleRevokeTask(task.taskId)}
                  >
                    {t('mailAccounts.authorizedTasks.revoke')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {confirmAuthorizeTask && (
        <ConfirmDialog
          title={t('mailAccounts.authorizedTasks.confirmTitle')}
          message={t('mailAccounts.authorizedTasks.confirmMessage', {
            name: confirmAuthorizeTask.taskName,
          })}
          confirmText={t('mailAccounts.authorizedTasks.confirmButton')}
          cancelText={t('common:cancel', { defaultValue: 'Cancel' })}
          onConfirm={() => void handleAuthorizeTask(confirmAuthorizeTask.taskId)}
          onCancel={() => setConfirmAuthorizeTask(null)}
        />
      )}

      {/* Connected Accounts */}
      <section className={CARD} aria-label={t('mailAccounts.listTitle')}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
            {t('mailAccounts.listTitle')}
          </h3>
          <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
            {accounts.length}
          </span>
        </div>

        {state && accounts.length === 0 && (
          <p className="mt-2 text-xs text-[var(--ink-muted)]">{t('mailAccounts.empty')}</p>
        )}

        {accounts.length > 0 && (
          <ul className="mt-2.5 space-y-2.5">
            {accounts.map((account) => {
              const statusDotClass = !account.enabled
                ? 'bg-[var(--ink-subtle)]'
                : account.auth === 'oauth' && account.reauthorizationRequired
                  ? 'bg-[var(--warning)]'
                  : 'bg-[var(--success)]';

              return (
                <li
                  key={account.name}
                  className="rounded-lg border border-[var(--line)] bg-[var(--paper)] p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass}`}
                          aria-hidden="true"
                        />
                        <p className="truncate text-sm font-medium text-[var(--ink)]">
                          {account.name}
                        </p>
                        <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                          {t(`mailAccounts.providers.${account.provider}`)}
                          {account.auth === 'oauth' ? ` · ${t('mailAccounts.oauth.badge')}` : ''}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
                        {account.address}
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={account.enabled}
                      aria-label={t('mailAccounts.enabledLabel', { name: account.name })}
                      disabled={busy}
                      onClick={() => void toggle(account)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border-2 border-transparent transition-colors ${
                        account.enabled ? 'bg-[var(--accent)]' : 'bg-[var(--line-strong)]'
                      }`}
                    >
                      <span
                        className={`pointer-events-none inline-block h-3.5 w-3.5 rounded-full bg-[var(--toggle-thumb)] shadow-sm transition-transform ${
                          account.enabled ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>

                  {account.auth === 'oauth' && (
                    <div className="mt-2 text-xs text-[var(--ink-muted)]">
                      {account.reauthorizationRequired ? (
                        <p role="status" className="text-[var(--warning)]">
                          {t('mailAccounts.oauth.needsReauthorization')}
                        </p>
                      ) : (
                        account.authorizedAtMs !== null && (
                          <p>
                            {t('mailAccounts.oauth.authorizedOn', {
                              date: formatDate(account.authorizedAtMs, locale),
                              expires: formatDate(account.authorizationExpiresAtMs, locale),
                            })}
                          </p>
                        )
                      )}
                    </div>
                  )}

                  <div className="mt-2.5 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={busy}
                      onClick={() => void run(() => testConnection(account.name))}
                    >
                      {t('mailAccounts.test')}
                    </button>
                    {account.auth === 'oauth' && (
                      <button
                        type="button"
                        className={BUTTON}
                        disabled={busy || !clientConfigured}
                        onClick={() => void authorize(account.name, null, true)}
                      >
                        {t('mailAccounts.oauth.reauthorize')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={busy}
                      onClick={() => setConfirmRemove(account.name)}
                    >
                      {t('mailAccounts.remove')}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Add Account */}
      <section className={CARD} aria-label={t('mailAccounts.addTitle')}>
        <h3 className="text-xs font-semibold text-[var(--ink-muted)]">
          {t('mailAccounts.addTitle')}
        </h3>
        <div
          className="mt-2.5 flex gap-1.5"
          role="radiogroup"
          aria-label={t('mailAccounts.providerLabel')}
        >
          {MAIL_PROVIDERS.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={provider === p}
              onClick={() => setProvider(p)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                provider === p
                  ? 'bg-[var(--accent)]/10 text-[var(--accent)]'
                  : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]'
              }`}
            >
              {t(`mailAccounts.providers.${p}`)}
            </button>
          ))}
        </div>

        <div className="mt-2.5 space-y-2">
          <input
            aria-label={t('mailAccounts.nameLabel')}
            placeholder={t('mailAccounts.namePlaceholder')}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={INPUT}
          />
          <input
            aria-label={t('mailAccounts.addressLabel')}
            placeholder="name@example.com"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            className={INPUT}
          />
          <input
            aria-label={t(provider === 'gmail' ? 'mailAccounts.appPasswordLabel' : 'mailAccounts.authCodeLabel')}
            placeholder={t(provider === 'gmail' ? 'mailAccounts.appPasswordLabel' : 'mailAccounts.authCodeLabel')}
            type="password"
            autoComplete="off"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={INPUT}
          />
          {provider !== 'gmail' && authCodeGuideUrl && (
            <p
              className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[var(--ink-muted)]"
              data-mail-auth-code-guide={provider}
            >
              <span>{t(`mailAccounts.authCodeGuide.${provider}`)}</span>
              <button
                type="button"
                onClick={() => void openExternal(authCodeGuideUrl)}
                className="inline-flex shrink-0 items-center gap-0.5 font-medium text-[var(--accent)] transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              >
                <span>{t(`mailAccounts.authCodeGuideLink.${provider}`)}</span>
                <ExternalLinkIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
              </button>
            </p>
          )}
        </div>

        <button
          type="button"
          className={`${PRIMARY} mt-3`}
          disabled={busy || !name.trim() || !address.trim() || !password.trim()}
          onClick={() => void add()}
        >
          {t('mailAccounts.add')}
        </button>
      </section>

      {/* Gmail OAuth (collapsible, Gmail only) */}
      {provider === 'gmail' && (
        <details className={CARD}>
          <summary className="cursor-pointer text-xs font-semibold text-[var(--ink-muted)]">
            {t('mailAccounts.oauth.title')}
          </summary>
          {clientConfigured ? (
            <div className="mt-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="min-w-0 truncate text-xs text-[var(--ink-muted)]">
                  {t('mailAccounts.oauth.clientInUse', { clientId: state?.gmailOAuthClientId ?? '' })}
                </p>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => void removeClient()}
                >
                  {t('mailAccounts.oauth.removeClient')}
                </button>
              </div>
              <input
                aria-label={t('mailAccounts.nameLabel')}
                placeholder={t('mailAccounts.namePlaceholder')}
                value={oauthName}
                onChange={(e) => setOauthName(e.target.value)}
                className={INPUT}
              />
              <input
                aria-label={t('mailAccounts.oauth.gmailAddressLabel')}
                placeholder="name@gmail.com"
                value={oauthAddress}
                onChange={(e) => setOauthAddress(e.target.value)}
                className={INPUT}
              />
              <div className="flex gap-2">
                <button
                  type="button"
                  className={PRIMARY}
                  disabled={busy || !oauthName.trim() || !oauthAddress.trim()}
                  onClick={() => void authorize(oauthName.trim(), oauthAddress.trim(), false)}
                >
                  {t('mailAccounts.oauth.signIn')}
                </button>
                {waitingForGoogle && (
                  <button
                    type="button"
                    className={BUTTON}
                    onClick={() => void cancelGmailOAuth()}
                  >
                    {t('mailAccounts.oauth.cancel')}
                  </button>
                )}
              </div>
              {waitingForGoogle && (
                <p role="status" className="text-xs text-[var(--ink-muted)]">
                  {t('mailAccounts.oauth.waiting')}
                </p>
              )}
            </div>
          ) : (
            <div className="mt-2.5 space-y-2">
              <input
                aria-label={t('mailAccounts.oauth.clientIdLabel')}
                placeholder={t('mailAccounts.oauth.clientIdLabel')}
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                className={INPUT}
              />
              <input
                aria-label={t('mailAccounts.oauth.clientSecretLabel')}
                placeholder={t('mailAccounts.oauth.clientSecretLabel')}
                type="password"
                autoComplete="off"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                className={INPUT}
              />
              <button
                type="button"
                className={BUTTON}
                disabled={busy || !clientId.trim() || !clientSecret.trim()}
                onClick={() => void saveClient()}
              >
                {t('mailAccounts.oauth.saveClient')}
              </button>
            </div>
          )}
        </details>
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={t('mailAccounts.removeTitle')}
          message={t('mailAccounts.removeMessage', { name: confirmRemove })}
          confirmText={t('mailAccounts.remove')}
          confirmVariant="danger"
          loading={busy}
          onCancel={() => setConfirmRemove(null)}
          onConfirm={() => void remove(confirmRemove)}
        />
      )}
    </div>
  );
}
