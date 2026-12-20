//! Plugins > Mail Connector: the only place accounts and credentials are
//! managed. The Agent cannot reach these commands (they are Tauri commands,
//! not Management API routes), and no command returns a credential: a password
//! or OAuth client secret travels Renderer -> Rust once and goes straight to the
//! OS keychain. See `specs/tech_docs/mail_connector.md`.
//!
//! Gmail OAuth is the optional "advanced" path (app passwords are the default).
//! A sign-in is two calls so the Renderer can open the browser itself:
//! `cmd_mail_oauth_begin` returns the Google URL, `cmd_mail_oauth_complete`
//! waits for the loopback redirect. Nothing here ever opens a browser on its
//! own, so an expired authorization never pops up unasked.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use zeroize::Zeroizing;

use sha2::{Digest, Sha256};

use super::account::{now_ms, MailAccessPolicy, MailAccount, MailAuthorizedTask};
use super::app::{global, MailApp};
use super::error::{MailError, MailErrorCode, MailResult};
use super::oauth::{
    begin_authorization, begin_reauthorization, PendingAuthorization, AUTHORIZATION_TIMEOUT,
    TESTING_REFRESH_TOKEN_LIFETIME_MS,
};
use super::provider::{AuthKind, Provider};
use super::vault::MailSecret;

/// One account as Settings shows it. No credential field exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSettingsAccount {
    pub name: String,
    pub provider: Provider,
    pub address: String,
    pub auth: AuthKind,
    pub enabled: bool,
    pub authorized_at_ms: Option<u64>,
    /// Estimate for Google "testing" apps (sign-in + 7 days); OAuth only.
    pub authorization_expires_at_ms: Option<u64>,
    pub reauthorization_required: bool,
}

impl From<MailAccount> for MailSettingsAccount {
    fn from(account: MailAccount) -> Self {
        let oauth = account.auth == AuthKind::OAuth;
        Self {
            authorization_expires_at_ms: account
                .authorized_at_ms
                .filter(|_| oauth)
                .map(|at| at.saturating_add(TESTING_REFRESH_TOKEN_LIFETIME_MS)),
            authorized_at_ms: account.authorized_at_ms.filter(|_| oauth),
            reauthorization_required: oauth && account.reauthorization_required,
            name: account.name,
            provider: account.provider,
            address: account.address,
            auth: account.auth,
            enabled: account.enabled,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailAuthorizedTaskView {
    pub task_id: String,
    pub task_name: String,
    pub workspace_id: String,
    pub allow_safe_attachments: bool,
    pub authorized_at_ms: u64,
    /// `"active"` | `"stale"` | `"missing"`
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailCandidateTaskView {
    pub task_id: String,
    pub task_name: String,
    pub workspace_id: String,
    pub already_authorized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MailSettingsState {
    pub accounts: Vec<MailSettingsAccount>,
    /// The user's own Google OAuth client id, when registered (not secret).
    pub gmail_oauth_client_id: Option<String>,
    /// Explicit opt-in mail access policy (Plan AAB + Phase 2 Plan AAA).
    pub access_policy: MailAccessPolicy,
    /// Live projection of authorized scheduled Tasks with real-time `task.md` SHA-256 verification.
    pub authorized_task_views: Vec<MailAuthorizedTaskView>,
    /// Existing active scheduled Tasks available to authorize from Settings.
    pub candidate_tasks: Vec<MailCandidateTaskView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionCheck {
    pub drafts_mailbox: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationStart {
    pub authorization_url: String,
}

fn app() -> MailResult<&'static MailApp> {
    global().ok_or(MailError::new(
        MailErrorCode::Internal,
        "the AgenTeam data directory is unavailable",
    ))
}

/// Keychain and network work never runs on the async executor.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce(&'static MailApp) -> MailResult<T> + Send + 'static,
) -> MailResult<T> {
    let app = app()?;
    tauri::async_runtime::spawn_blocking(move || work(app))
        .await
        .map_err(|_| MailError::new(MailErrorCode::Internal, "mail settings task failed"))?
}

/// Compute the lowercase 64-char hex SHA-256 of an on-disk `task.md` file.
pub(crate) fn compute_file_sha256_hex(path: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    let digest = Sha256::digest(&bytes);
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Some(hex)
}

fn project_task_views(
    policy: &MailAccessPolicy,
) -> (Vec<MailAuthorizedTaskView>, Vec<MailCandidateTaskView>) {
    let Some(task_store) = crate::task::get_task_store() else {
        let views = policy
            .authorized_tasks
            .iter()
            .map(|entry| MailAuthorizedTaskView {
                task_id: entry.task_id.clone(),
                task_name: entry.task_id.clone(),
                workspace_id: entry.workspace_id.clone(),
                allow_safe_attachments: entry.allow_safe_attachments,
                authorized_at_ms: entry.authorized_at_ms,
                status: "missing".to_string(),
            })
            .collect();
        return (views, Vec::new());
    };

    let views = policy
        .authorized_tasks
        .iter()
        .map(|entry| {
            let live_task = task_store
                .blocking_get_task_snapshot(&entry.task_id)
                .filter(|t| !t.deleted);
            let (task_name, status) = match live_task {
                None => (entry.task_id.clone(), "missing".to_string()),
                Some(task) => {
                    let md_path = task_store.task_md_file_path(&task.id);
                    let current_hash = compute_file_sha256_hex(&md_path);
                    let active = task.workspace_id == entry.workspace_id
                        && current_hash.as_deref() == Some(entry.task_md_sha256.as_str());
                    (
                        task.name,
                        if active {
                            "active".to_string()
                        } else {
                            "stale".to_string()
                        },
                    )
                }
            };
            MailAuthorizedTaskView {
                task_id: entry.task_id.clone(),
                task_name,
                workspace_id: entry.workspace_id.clone(),
                allow_safe_attachments: entry.allow_safe_attachments,
                authorized_at_ms: entry.authorized_at_ms,
                status,
            }
        })
        .collect();

    let authorized_ids: std::collections::HashSet<&str> = policy
        .authorized_tasks
        .iter()
        .map(|t| t.task_id.as_str())
        .collect();
    let candidates = task_store
        .blocking_list_active_tasks_snapshot()
        .into_iter()
        .map(|task| MailCandidateTaskView {
            already_authorized: authorized_ids.contains(task.id.as_str()),
            task_id: task.id,
            task_name: task.name,
            workspace_id: task.workspace_id,
        })
        .collect();

    (views, candidates)
}

pub(crate) fn settings_state(app: &MailApp) -> MailResult<MailSettingsState> {
    let access_policy = app.store.access_policy()?;
    let (authorized_task_views, candidate_tasks) = project_task_views(&access_policy);
    Ok(MailSettingsState {
        accounts: app.store.list()?.into_iter().map(Into::into).collect(),
        gmail_oauth_client_id: app.clients.client_id(Provider::Gmail)?,
        access_policy,
        authorized_task_views,
        candidate_tasks,
    })
}

#[tauri::command]
pub async fn cmd_mail_settings() -> Result<MailSettingsState, MailError> {
    blocking(settings_state).await
}

/// Update mail access policy toggles. Desktop Settings Tauri command
/// only — never exposed on the Agent-reachable Management API.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_mail_set_access_policy(
    allowPrivateIm: bool,
    allowSameTeamDelegation: bool,
    allowSafeAttachmentsInAuthorizedContexts: Option<bool>,
) -> Result<MailSettingsState, MailError> {
    blocking(move |app| {
        app.store.update_access_policy_toggles(
            allowPrivateIm,
            allowSameTeamDelegation,
            allowSafeAttachmentsInAuthorizedContexts,
        )?;
        settings_state(app)
    })
    .await
}

/// Authorize (or re-authorize) one scheduled Task by reading its authoritative
/// `workspaceId` and computing its on-disk `task.md` SHA-256 directly in Rust.
/// Never accepts a hash or workspaceId from the frontend.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_mail_authorize_task(
    taskId: String,
    allowSafeAttachments: Option<bool>,
) -> Result<MailSettingsState, MailError> {
    blocking(move |app| {
        let task_id = taskId.trim().to_string();
        if task_id.is_empty() {
            return Err(MailError::new(
                MailErrorCode::InvalidRequest,
                "taskId is required",
            ));
        }
        let task_store = crate::task::get_task_store().ok_or_else(|| {
            MailError::new(MailErrorCode::Internal, "task store is unavailable")
        })?;
        let task = task_store
            .blocking_get_task_snapshot(&task_id)
            .filter(|t| !t.deleted)
            .ok_or_else(|| {
                MailError::new(MailErrorCode::InvalidRequest, "scheduled task not found")
            })?;
        let md_path = task_store.task_md_file_path(&task.id);
        let task_md_sha256 = compute_file_sha256_hex(&md_path).ok_or_else(|| {
            MailError::new(
                MailErrorCode::InvalidRequest,
                "task.md is missing or unreadable",
            )
        })?;
        app.store.upsert_authorized_task(MailAuthorizedTask {
            task_id: task.id,
            workspace_id: task.workspace_id,
            task_md_sha256,
            allow_safe_attachments: allowSafeAttachments.unwrap_or(true),
            authorized_at_ms: now_ms(),
        })?;
        settings_state(app)
    })
    .await
}

/// Revoke mail authorization for one scheduled Task. Desktop Settings only.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_mail_revoke_task(taskId: String) -> Result<MailSettingsState, MailError> {
    blocking(move |app| {
        app.store.revoke_authorized_task(taskId.trim())?;
        settings_state(app)
    })
    .await
}

/// Add an account signed in with an app password (Gmail) or client
/// authorization code (163, QQ). The value is never echoed back or logged.
#[tauri::command]
pub async fn cmd_mail_add_account(
    name: String,
    provider: Provider,
    address: String,
    password: String,
) -> Result<MailSettingsAccount, MailError> {
    let password = Zeroizing::new(password);
    blocking(move |app| {
        let value = password.trim();
        if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
            return Err(MailError::new(
                MailErrorCode::InvalidAccount,
                "enter the app password or authorization code",
            ));
        }
        let secret = MailSecret::Password {
            value: value.to_string(),
        };
        app.store
            .add(
                name.trim(),
                provider,
                address.trim(),
                AuthKind::Password,
                &secret,
            )
            .map(Into::into)
    })
    .await
}

#[tauri::command]
pub async fn cmd_mail_test_connection(name: String) -> Result<ConnectionCheck, MailError> {
    blocking(move |app| {
        app.service
            .test_connection(&name)
            .map(|drafts_mailbox| ConnectionCheck { drafts_mailbox })
    })
    .await
}

#[tauri::command]
pub async fn cmd_mail_set_enabled(
    name: String,
    enabled: bool,
) -> Result<MailSettingsAccount, MailError> {
    blocking(move |app| app.store.set_enabled(&name, enabled).map(Into::into)).await
}

#[tauri::command]
pub async fn cmd_mail_remove_account(name: String) -> Result<MailSettingsState, MailError> {
    blocking(move |app| {
        app.store.remove(&name)?;
        settings_state(app)
    })
    .await
}

/// Register the user's own Google "desktop app" OAuth client. The id goes to
/// config.json, the secret to the keychain.
#[tauri::command]
pub async fn cmd_mail_set_oauth_client(
    client_id: String,
    client_secret: String,
) -> Result<MailSettingsState, MailError> {
    let client_secret = Zeroizing::new(client_secret);
    blocking(move |app| {
        app.clients
            .set(Provider::Gmail, &client_id, client_secret.trim())?;
        settings_state(app)
    })
    .await
}

#[tauri::command]
pub async fn cmd_mail_remove_oauth_client() -> Result<MailSettingsState, MailError> {
    blocking(|app| {
        app.clients.remove(Provider::Gmail)?;
        settings_state(app)
    })
    .await
}

/// At most one sign-in at a time. `pending` holds it between begin and
/// complete; `cancel` stays set for the whole sign-in so Cancel also ends a
/// wait that `complete` is already in.
#[derive(Default)]
struct SignIn {
    pending: Option<PendingAuthorization>,
    cancel: Option<Arc<AtomicBool>>,
}

static SIGN_IN: Mutex<SignIn> = Mutex::new(SignIn {
    pending: None,
    cancel: None,
});

fn sign_in() -> std::sync::MutexGuard<'static, SignIn> {
    SIGN_IN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn cancel_sign_in(slot: &mut SignIn) {
    if let Some(flag) = slot.cancel.take() {
        flag.store(true, Ordering::SeqCst);
    }
    // Dropping a pending sign-in closes its loopback listener.
    slot.pending = None;
}

/// Start a Gmail OAuth sign-in: a new account (`address` given) or the
/// re-authorization of an existing one (`reauthorize`). Returns the URL for
/// the Renderer to open in the system browser.
#[tauri::command]
pub async fn cmd_mail_oauth_begin(
    name: String,
    address: Option<String>,
    reauthorize: bool,
) -> Result<AuthorizationStart, MailError> {
    blocking(move |app| {
        let pending = if reauthorize {
            begin_reauthorization(&app.store, &app.clients, app.egress.as_ref(), &name)?
        } else {
            let address = address.ok_or(MailError::new(
                MailErrorCode::InvalidAccount,
                "enter the Gmail address",
            ))?;
            begin_authorization(
                &app.store,
                &app.clients,
                app.egress.as_ref(),
                name.trim(),
                address.trim(),
            )?
        };
        let authorization_url = pending.authorization_url();
        let mut slot = sign_in();
        cancel_sign_in(&mut slot);
        slot.cancel = Some(pending.canceller());
        slot.pending = Some(pending);
        Ok(AuthorizationStart { authorization_url })
    })
    .await
}

/// Wait (up to five minutes) for the browser redirect of the sign-in started
/// by `cmd_mail_oauth_begin`, then save the account or its new credential.
#[tauri::command]
pub async fn cmd_mail_oauth_complete() -> Result<MailSettingsAccount, MailError> {
    blocking(|app| {
        let pending = sign_in().pending.take().ok_or(MailError::new(
            MailErrorCode::InvalidRequest,
            "no sign-in is in progress; start again",
        ))?;
        pending
            .complete(app.endpoint.as_ref(), &app.store, AUTHORIZATION_TIMEOUT)
            .map(Into::into)
    })
    .await
}

/// Stop the current sign-in, including one `cmd_mail_oauth_complete` is
/// waiting on (it then fails with `cancelled`).
#[tauri::command]
pub async fn cmd_mail_oauth_cancel() -> Result<(), MailError> {
    cancel_sign_in(&mut sign_in());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(auth: AuthKind) -> MailAccount {
        MailAccount {
            id: "id-1".into(),
            name: "work".into(),
            provider: Provider::Gmail,
            address: "me@gmail.example".into(),
            auth,
            enabled: true,
            created_at_ms: 1,
            authorized_at_ms: Some(1_000),
            reauthorization_required: true,
        }
    }

    #[test]
    fn oauth_accounts_show_their_sign_in_time_and_expected_expiry() {
        let view = MailSettingsAccount::from(account(AuthKind::OAuth));
        assert_eq!(view.authorized_at_ms, Some(1_000));
        assert_eq!(
            view.authorization_expires_at_ms,
            Some(1_000 + 7 * 24 * 60 * 60 * 1000)
        );
        assert!(view.reauthorization_required);
    }

    #[test]
    fn password_accounts_carry_no_authorization_state() {
        let view = MailSettingsAccount::from(account(AuthKind::Password));
        assert_eq!(view.authorized_at_ms, None);
        assert_eq!(view.authorization_expires_at_ms, None);
        assert!(!view.reauthorization_required);
    }

    #[test]
    fn no_settings_view_has_a_credential_field() {
        let json = serde_json::to_value(MailSettingsState {
            accounts: vec![account(AuthKind::OAuth).into()],
            gmail_oauth_client_id: Some("123.apps.googleusercontent.com".into()),
            access_policy: MailAccessPolicy::default(),
            authorized_task_views: vec![],
            candidate_tasks: vec![],
        })
        .unwrap()
        .to_string()
        .to_ascii_lowercase();
        for field in ["password", "secret", "token", "\"id\":\"id-1\""] {
            assert!(!json.contains(field), "{field} must not reach the Renderer");
        }
    }
}
