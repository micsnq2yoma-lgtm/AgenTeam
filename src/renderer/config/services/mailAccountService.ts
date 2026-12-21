import { invoke } from '@tauri-apps/api/core';

/**
 * Plugins > Mail Connector. Rust owns accounts, the keychain and every mail
 * connection; a password or OAuth client secret goes Renderer -> Rust once and
 * no command ever returns one. The Agent reaches mail only through the
 * read-and-draft `agenteam mail` commands. See specs/tech_docs/mail_connector.md.
 */
export type MailProvider = 'gmail' | 'netease163' | 'qq';
export type MailAuthKind = 'password' | 'oauth';

export const MAIL_PROVIDERS: readonly MailProvider[] = ['gmail', 'netease163', 'qq'];

export interface MailSettingsAccount {
  name: string;
  provider: MailProvider;
  address: string;
  auth: MailAuthKind;
  enabled: boolean;
  authorizedAtMs: number | null;
  /** Estimate for Google "testing" apps: sign-in + 7 days. */
  authorizationExpiresAtMs: number | null;
  reauthorizationRequired: boolean;
}

export interface MailAccessPolicy {
  allowPrivateIm: boolean;
  allowSameTeamDelegation: boolean;
  allowSafeAttachmentsInAuthorizedContexts?: boolean;
}

interface MailTaskIdentity {
  teamName: string;
  effectiveRuntime: string;
  runtimeSupported: boolean;
  usesSharedExternalSession: boolean;
}

export interface MailAuthorizedTaskView extends MailTaskIdentity {
  taskId: string;
  taskName: string;
  workspaceId: string;
  allowSafeAttachments: boolean;
  authorizedAtMs: number;
  status: 'active' | 'stale' | 'missing';
}

export interface MailCandidateTaskView extends MailTaskIdentity {
  taskId: string;
  taskName: string;
  workspaceId: string;
  alreadyAuthorized: boolean;
}

export interface MailSettingsState {
  accounts: MailSettingsAccount[];
  gmailOAuthClientId: string | null;
  accessPolicy?: MailAccessPolicy;
  authorizedTaskViews?: MailAuthorizedTaskView[];
  candidateTasks?: MailCandidateTaskView[];
}

/** `code` is the stable mail error code (auth_failed, imap_disabled, ...). */
export interface MailCommandError {
  code: string;
  detail: string;
}

export function isMailCommandError(value: unknown): value is MailCommandError {
  return typeof value === 'object' && value !== null && typeof (value as MailCommandError).code === 'string';
}

export const getMailSettings = () => invoke<MailSettingsState>('cmd_mail_settings');

export const setMailAccessPolicy = (
  allowPrivateIm: boolean,
  allowSameTeamDelegation: boolean,
  allowSafeAttachmentsInAuthorizedContexts?: boolean,
) =>
  invoke<MailSettingsState>('cmd_mail_set_access_policy', {
    allowPrivateIm,
    allowSameTeamDelegation,
    ...(allowSafeAttachmentsInAuthorizedContexts !== undefined
      ? { allowSafeAttachmentsInAuthorizedContexts }
      : {}),
  });

export interface MailConsent extends MailCandidateTaskView {
  confirmationNonce: string;
  currentTaskMdSha256: string;
  enabledMailboxCount: number;
  singleMailboxAddress: string | null;
}

export const prepareMailTaskAuthorization = (taskId: string) =>
  invoke<MailConsent>('cmd_mail_prepare_task_authorization', { taskId });

export const authorizeMailTask = (taskId: string, confirmationNonce: string, allowSafeAttachments = false) =>
  invoke<MailSettingsState>('cmd_mail_authorize_task', {
    taskId,
    confirmationNonce,
    allowSafeAttachments,
  });

export const revokeMailTask = (taskId: string) =>
  invoke<MailSettingsState>('cmd_mail_revoke_task', { taskId });

export const addMailAccount = (name: string, provider: MailProvider, address: string, password: string) =>
  invoke<MailSettingsAccount>('cmd_mail_add_account', { name, provider, address, password });

export const testMailConnection = (name: string) =>
  invoke<{ draftsMailbox: string }>('cmd_mail_test_connection', { name });

export const setMailAccountEnabled = (name: string, enabled: boolean) =>
  invoke<MailSettingsAccount>('cmd_mail_set_enabled', { name, enabled });

export const removeMailAccount = (name: string) =>
  invoke<MailSettingsState>('cmd_mail_remove_account', { name });

export const setGmailOAuthClient = (clientId: string, clientSecret: string) =>
  invoke<MailSettingsState>('cmd_mail_set_oauth_client', { clientId, clientSecret });

export const removeGmailOAuthClient = () => invoke<MailSettingsState>('cmd_mail_remove_oauth_client');

export const beginGmailOAuth = (name: string, address: string | null, reauthorize: boolean) =>
  invoke<{ authorizationUrl: string }>('cmd_mail_oauth_begin', { name, address, reauthorize });

export const completeGmailOAuth = () => invoke<MailSettingsAccount>('cmd_mail_oauth_complete');

export const cancelGmailOAuth = () => invoke<void>('cmd_mail_oauth_cancel');
