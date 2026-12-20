//! Mail account metadata and its single persistence owner.
//!
//! Metadata (name, provider, address, auth kind, enabled) lives in
//! `config.json` under `mailAccounts`, written through `with_config_lock` so it
//! merges with every other config writer. **No credential is ever stored
//! there**: secrets go to the OS keychain through [`MailVault`], keyed by the
//! account's stable id.
//!
//! Ordering keeps a failure from leaving a half-account:
//! - add: secret is saved first, then the metadata; if the metadata write fails
//!   the secret is deleted again;
//! - remove: the secret is deleted first, then the metadata; if the keychain
//!   delete fails the account stays listed so the user can retry (an account
//!   without metadata could never be cleaned up later).

use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::error::{MailError, MailErrorCode, MailResult};
use super::provider::{AuthKind, Provider};
use super::vault::{MailSecret, MailVault};

const CONFIG_KEY: &str = "mailAccounts";
const ACCESS_POLICY_CONFIG_KEY: &str = "mailAccessPolicy";
pub const MAX_ACCOUNTS: usize = 16;
const MAX_NAME_LEN: usize = 32;
const MAX_ADDRESS_LEN: usize = 254;

/// Per-Task fingerprint authorization entry (Mail Connector Phase 2, Plan AAA).
/// Binds one scheduled Task ID to its authoritative `workspace_id` and the
/// exact SHA-256 hex digest of its on-disk `task.md` at authorization time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailAuthorizedTask {
    pub task_id: String,
    pub workspace_id: String,
    /// Lowercase 64-char hex SHA-256 of the Task's authoritative `task.md`.
    pub task_md_sha256: String,
    #[serde(default = "enabled_default")]
    pub allow_safe_attachments: bool,
    pub authorized_at_ms: u64,
}

/// Explicit opt-in mail access policy (Plan AAB + Phase 2 Plan AAA).
/// Stored in `config.json` under `mailAccessPolicy` and writable ONLY through
/// Settings Tauri commands (`cmd_mail_set_access_policy`,
/// `cmd_mail_authorize_task`, `cmd_mail_revoke_task`), never via Agent APIs.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailAccessPolicy {
    /// Allow read-only mail (`accounts`/`search`/`read`) during 1v1 private IM turns.
    #[serde(default)]
    pub allow_private_im: bool,
    /// Allow read-only mail (`accounts`/`search`/`read`) during same-team 1-hop delegated turns.
    #[serde(default)]
    pub allow_same_team_delegation: bool,
    /// Allow safe-whitelist attachments (`.pdf/.ofd/.png/.jpg/.jpeg`) in authorized
    /// 1v1 private IM and same-team 1-hop delegated contexts.
    #[serde(default)]
    pub allow_safe_attachments_in_authorized_contexts: bool,
    /// Per-Task fingerprint authorizations for unattended scheduled Tasks.
    #[serde(default)]
    pub authorized_tasks: Vec<MailAuthorizedTask>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MailAccount {
    /// Stable identity; the keychain key. Never shown as the account's name.
    pub id: String,
    /// Unique (case-insensitive) name the Agent selects with `--account`.
    pub name: String,
    pub provider: Provider,
    /// Mailbox address, also the IMAP login name.
    pub address: String,
    pub auth: AuthKind,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
    pub created_at_ms: u64,
    /// OAuth only: when the user last completed sign-in. Google expires
    /// "testing" refresh tokens about seven days later; Settings shows both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub authorized_at_ms: Option<u64>,
    /// OAuth only: a refresh was refused (`invalid_grant`). Cleared by the next
    /// successful sign-in; never triggers a browser on its own.
    #[serde(default, skip_serializing_if = "is_false")]
    pub reauthorization_required: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn enabled_default() -> bool {
    true
}

/// A name the Agent can type: `gmail-work`, `163_personal`.
pub fn validate_name(name: &str) -> MailResult<()> {
    let ok = !name.is_empty()
        && name.len() <= MAX_NAME_LEN
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(MailError::new(
            MailErrorCode::InvalidAccount,
            "account name must be 1-32 letters, digits, '-' or '_'",
        ))
    }
}

/// Deliberately small: one `@`, no whitespace or control characters. The server
/// decides whether the login actually exists.
pub fn validate_address(address: &str) -> MailResult<()> {
    let mut parts = address.split('@');
    let (local, domain, extra) = (parts.next(), parts.next(), parts.next());
    let ok = address.len() <= MAX_ADDRESS_LEN
        && extra.is_none()
        && local.is_some_and(|l| !l.is_empty())
        && domain.is_some_and(|d| d.contains('.') && !d.starts_with('.') && !d.ends_with('.'))
        && !address.chars().any(|c| c.is_whitespace() || c.is_control());
    if ok {
        Ok(())
    } else {
        Err(MailError::new(
            MailErrorCode::InvalidAccount,
            "address must look like name@domain",
        ))
    }
}

pub(super) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub struct MailAccountStore {
    config_path: PathBuf,
    vault: Arc<dyn MailVault>,
}

impl MailAccountStore {
    pub fn new(config_path: PathBuf, vault: Arc<dyn MailVault>) -> Self {
        Self { config_path, vault }
    }

    fn read(&self) -> MailResult<Vec<MailAccount>> {
        if !self.config_path.try_exists().map_err(internal)? {
            return Ok(Vec::new());
        }
        let root =
            crate::config_io::read_config_json(&self.config_path).map_err(|_| internal(()))?;
        accounts_from(&root)
    }

    pub fn list(&self) -> MailResult<Vec<MailAccount>> {
        self.read()
    }

    pub fn access_policy(&self) -> MailResult<MailAccessPolicy> {
        if !self.config_path.try_exists().map_err(internal)? {
            return Ok(MailAccessPolicy::default());
        }
        let root =
            crate::config_io::read_config_json(&self.config_path).map_err(|_| internal(()))?;
        access_policy_from(&root)
    }

    pub fn set_access_policy(&self, policy: &MailAccessPolicy) -> MailResult<MailAccessPolicy> {
        let saved = policy.clone();
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            store_access_policy(config, &saved)
        })
        .map(|_| saved)
        .map_err(|e| code_from_lock_error(&e))
    }

    pub fn update_access_policy_toggles(
        &self,
        allow_private_im: bool,
        allow_same_team_delegation: bool,
        allow_safe_attachments_in_authorized_contexts: Option<bool>,
    ) -> MailResult<MailAccessPolicy> {
        let mut updated = None;
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut policy = access_policy_from(config).map_err(|e| e.code.as_str().to_string())?;
            policy.allow_private_im = allow_private_im;
            policy.allow_same_team_delegation = allow_same_team_delegation;
            if let Some(allow_safe) = allow_safe_attachments_in_authorized_contexts {
                policy.allow_safe_attachments_in_authorized_contexts = allow_safe;
            }
            updated = Some(policy.clone());
            store_access_policy(config, &policy)
        })
        .map_err(|e| code_from_lock_error(&e))?;
        updated.ok_or(internal(()))
    }

    pub fn upsert_authorized_task(
        &self,
        entry: MailAuthorizedTask,
    ) -> MailResult<MailAccessPolicy> {
        let mut updated = None;
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut policy = access_policy_from(config).map_err(|e| e.code.as_str().to_string())?;
            policy.authorized_tasks.retain(|t| t.task_id != entry.task_id);
            policy.authorized_tasks.push(entry.clone());
            updated = Some(policy.clone());
            store_access_policy(config, &policy)
        })
        .map_err(|e| code_from_lock_error(&e))?;
        updated.ok_or(internal(()))
    }

    pub fn revoke_authorized_task(&self, task_id: &str) -> MailResult<MailAccessPolicy> {
        let mut updated = None;
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut policy = access_policy_from(config).map_err(|e| e.code.as_str().to_string())?;
            policy.authorized_tasks.retain(|t| t.task_id != task_id);
            updated = Some(policy.clone());
            store_access_policy(config, &policy)
        })
        .map_err(|e| code_from_lock_error(&e))?;
        updated.ok_or(internal(()))
    }

    /// Case-insensitive lookup by the Agent-facing name.
    pub fn find(&self, name: &str) -> MailResult<MailAccount> {
        let wanted = name.to_ascii_lowercase();
        self.read()?
            .into_iter()
            .find(|account| account.name.to_ascii_lowercase() == wanted)
            .ok_or(MailError::new(
                MailErrorCode::AccountNotFound,
                "no account with that name",
            ))
    }

    /// Enabled accounts, optionally narrowed to one name.
    pub fn select(&self, name: Option<&str>) -> MailResult<Vec<MailAccount>> {
        match name {
            Some(name) => {
                let account = self.find(name)?;
                if account.enabled {
                    Ok(vec![account])
                } else {
                    Err(MailError::new(
                        MailErrorCode::AccountNotFound,
                        "that account is disabled",
                    ))
                }
            }
            None => Ok(self.read()?.into_iter().filter(|a| a.enabled).collect()),
        }
    }

    pub fn add(
        &self,
        name: &str,
        provider: Provider,
        address: &str,
        auth: AuthKind,
        secret: &MailSecret,
    ) -> MailResult<MailAccount> {
        validate_name(name)?;
        validate_address(address)?;
        if !provider.allows(auth) || !secret_matches_auth(secret, auth) {
            return Err(MailError::new(
                MailErrorCode::InvalidAccount,
                "this provider does not support that sign-in method",
            ));
        }
        let account = MailAccount {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.to_string(),
            provider,
            address: address.to_string(),
            auth,
            enabled: true,
            created_at_ms: now_ms(),
            authorized_at_ms: (auth == AuthKind::OAuth).then(now_ms),
            reauthorization_required: false,
        };

        self.vault
            .save(&account.id, secret)
            .map_err(|_| keychain_error())?;
        let saved = account.clone();
        let write = crate::config_io::with_config_lock(&self.config_path, false, move |config| {
            let mut accounts = accounts_from(config).map_err(|e| e.code.as_str().to_string())?;
            let wanted = saved.name.to_ascii_lowercase();
            if accounts
                .iter()
                .any(|a| a.name.to_ascii_lowercase() == wanted)
            {
                return Err(MailErrorCode::AccountExists.as_str().to_string());
            }
            if accounts.len() >= MAX_ACCOUNTS {
                return Err(MailErrorCode::InvalidAccount.as_str().to_string());
            }
            accounts.push(saved);
            store_accounts(config, &accounts)
        });
        match write {
            Ok(_) => Ok(account),
            Err(error) => {
                // The account never became visible: do not keep its secret.
                let _ = self.vault.delete(&account.id);
                Err(code_from_lock_error(&error))
            }
        }
    }

    pub fn set_enabled(&self, name: &str, enabled: bool) -> MailResult<MailAccount> {
        let target = self.find(name)?.id;
        let mut updated = None;
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut accounts = accounts_from(config).map_err(|e| e.code.as_str().to_string())?;
            let account = accounts
                .iter_mut()
                .find(|a| a.id == target)
                .ok_or_else(|| MailErrorCode::AccountNotFound.as_str().to_string())?;
            account.enabled = enabled;
            updated = Some(account.clone());
            store_accounts(config, &accounts)
        })
        .map_err(|e| code_from_lock_error(&e))?;
        updated.ok_or(internal(()))
    }

    /// OAuth bookkeeping: `Some(now)` records a completed sign-in and clears
    /// the re-authorization flag; `None` sets the flag after a refused refresh.
    pub fn record_authorization(&self, id: &str, authorized_at_ms: Option<u64>) -> MailResult<()> {
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut accounts = accounts_from(config).map_err(|e| e.code.as_str().to_string())?;
            let account = accounts
                .iter_mut()
                .find(|a| a.id == id)
                .ok_or_else(|| MailErrorCode::AccountNotFound.as_str().to_string())?;
            match authorized_at_ms {
                Some(at) => {
                    account.authorized_at_ms = Some(at);
                    account.reauthorization_required = false;
                }
                None => account.reauthorization_required = true,
            }
            store_accounts(config, &accounts)
        })
        .map(|_| ())
        .map_err(|e| code_from_lock_error(&e))
    }

    pub fn remove(&self, name: &str) -> MailResult<()> {
        let account = self.find(name)?;
        self.vault
            .delete(&account.id)
            .map_err(|_| keychain_error())?;
        crate::config_io::with_config_lock(&self.config_path, false, |config| {
            let mut accounts = accounts_from(config).map_err(|e| e.code.as_str().to_string())?;
            accounts.retain(|a| a.id != account.id);
            store_accounts(config, &accounts)
        })
        .map(|_| ())
        .map_err(|e| code_from_lock_error(&e))
    }

    /// Replace an account's stored credential (an OAuth refresh keeps the same
    /// account). The new secret must fit the account's sign-in method.
    pub fn update_secret(&self, account: &MailAccount, secret: &MailSecret) -> MailResult<()> {
        if !secret_matches_auth(secret, account.auth) {
            return Err(MailError::new(
                MailErrorCode::InvalidAccount,
                "the credential does not match the account's sign-in method",
            ));
        }
        self.vault
            .save(&account.id, secret)
            .map_err(|_| keychain_error())
    }

    /// Credential for an account. Callers must hold it only for the duration of
    /// one connection and never log it.
    pub fn secret(&self, account: &MailAccount) -> MailResult<MailSecret> {
        match self.vault.load(&account.id) {
            Ok(Some(secret)) if secret_matches_auth(&secret, account.auth) => Ok(secret),
            Ok(_) => Err(MailError::new(
                MailErrorCode::CredentialInvalid,
                "no usable credential is stored for this account",
            )),
            Err(_) => Err(keychain_error()),
        }
    }
}

fn secret_matches_auth(secret: &MailSecret, auth: AuthKind) -> bool {
    matches!(
        (secret, auth),
        (MailSecret::Password { .. }, AuthKind::Password)
            | (MailSecret::OAuth { .. }, AuthKind::OAuth)
    )
}

fn accounts_from(config: &serde_json::Value) -> MailResult<Vec<MailAccount>> {
    match config.get(CONFIG_KEY) {
        None | Some(serde_json::Value::Null) => Ok(Vec::new()),
        Some(value) => serde_json::from_value(value.clone()).map_err(|_| internal(())),
    }
}

fn access_policy_from(config: &serde_json::Value) -> MailResult<MailAccessPolicy> {
    match config.get(ACCESS_POLICY_CONFIG_KEY) {
        None | Some(serde_json::Value::Null) => Ok(MailAccessPolicy::default()),
        Some(value) => serde_json::from_value(value.clone()).map_err(|_| internal(())),
    }
}

fn store_accounts(config: &mut serde_json::Value, accounts: &[MailAccount]) -> Result<(), String> {
    let object = config
        .as_object_mut()
        .ok_or_else(|| MailErrorCode::Internal.as_str().to_string())?;
    object.insert(
        CONFIG_KEY.to_string(),
        serde_json::to_value(accounts).map_err(|_| MailErrorCode::Internal.as_str().to_string())?,
    );
    Ok(())
}

fn store_access_policy(
    config: &mut serde_json::Value,
    policy: &MailAccessPolicy,
) -> Result<(), String> {
    let object = config
        .as_object_mut()
        .ok_or_else(|| MailErrorCode::Internal.as_str().to_string())?;
    object.insert(
        ACCESS_POLICY_CONFIG_KEY.to_string(),
        serde_json::to_value(policy).map_err(|_| MailErrorCode::Internal.as_str().to_string())?,
    );
    Ok(())
}

fn keychain_error() -> MailError {
    MailError::new(
        MailErrorCode::KeychainUnavailable,
        "the system keychain is unavailable",
    )
}

fn internal<E>(_: E) -> MailError {
    MailError::new(MailErrorCode::Internal, "mail configuration is unreadable")
}

/// `with_config_lock` reports our closure's `Err(String)` verbatim; map the few
/// codes we raise back, and anything else (IO, lock timeout) to `internal`.
fn code_from_lock_error(error: &str) -> MailError {
    if error.contains(MailErrorCode::AccountExists.as_str()) {
        MailError::new(
            MailErrorCode::AccountExists,
            "an account with that name exists",
        )
    } else if error.contains(MailErrorCode::AccountNotFound.as_str()) {
        MailError::new(MailErrorCode::AccountNotFound, "no account with that name")
    } else if error.contains(MailErrorCode::InvalidAccount.as_str()) {
        MailError::new(MailErrorCode::InvalidAccount, "too many accounts")
    } else {
        internal(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::vault::MemoryVault;
    use super::*;

    fn store() -> (tempfile::TempDir, MailAccountStore, Arc<MemoryVault>) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(MemoryVault::default());
        let store = MailAccountStore::new(dir.path().join("config.json"), vault.clone());
        (dir, store, vault)
    }

    fn password(value: &str) -> MailSecret {
        MailSecret::Password {
            value: value.into(),
        }
    }

    #[test]
    fn names_and_addresses_are_validated() {
        for ok in ["gmail-work", "163_personal", "A", "a1"] {
            assert!(validate_name(ok).is_ok(), "{ok}");
        }
        for bad in ["", "has space", "名字", "a/b", &"x".repeat(33)] {
            assert!(validate_name(bad).is_err(), "{bad}");
        }
        assert!(validate_address("me@example.com").is_ok());
        for bad in [
            "",
            "me",
            "@example.com",
            "me@",
            "me@localhost",
            "a@b@c.com",
            "me @x.com",
        ] {
            assert!(validate_address(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn add_keeps_the_secret_in_the_vault_and_out_of_config_json() {
        let (dir, store, vault) = store();
        let account = store
            .add(
                "gmail-work",
                Provider::Gmail,
                "me@gmail.com",
                AuthKind::Password,
                &password("super-secret-code"),
            )
            .unwrap();
        assert_eq!(store.list().unwrap(), vec![account.clone()]);
        assert!(vault.entries.lock().unwrap().contains_key(&account.id));

        let raw = std::fs::read_to_string(dir.path().join("config.json")).unwrap();
        assert!(raw.contains("mailAccounts") && raw.contains("me@gmail.com"));
        assert!(
            !raw.contains("super-secret-code"),
            "credential leaked into config.json"
        );
        let stored = store.secret(&account).unwrap();
        assert!(matches!(
            &stored,
            MailSecret::Password { value } if value == "super-secret-code"
        ));
    }

    #[test]
    fn names_are_unique_ignoring_case_and_a_failed_add_leaves_no_secret() {
        let (_dir, store, vault) = store();
        store
            .add(
                "Work",
                Provider::Qq,
                "a@qq.com",
                AuthKind::Password,
                &password("p"),
            )
            .unwrap();
        let error = store
            .add(
                "work",
                Provider::Qq,
                "b@qq.com",
                AuthKind::Password,
                &password("q"),
            )
            .unwrap_err();
        assert_eq!(error.code, MailErrorCode::AccountExists);
        assert_eq!(
            vault.entries.lock().unwrap().len(),
            1,
            "orphan secret left behind"
        );
        assert_eq!(store.find("WORK").unwrap().address, "a@qq.com");
    }

    #[test]
    fn oauth_is_refused_for_providers_without_it_and_for_mismatched_secrets() {
        let (_dir, store, vault) = store();
        let oauth = MailSecret::OAuth {
            refresh_token: "r".into(),
            access_token: None,
            access_expires_at_ms: None,
        };
        let error = store
            .add(
                "n",
                Provider::Netease163,
                "a@163.com",
                AuthKind::OAuth,
                &oauth,
            )
            .unwrap_err();
        assert_eq!(error.code, MailErrorCode::InvalidAccount);
        let error = store
            .add(
                "g",
                Provider::Gmail,
                "a@gmail.com",
                AuthKind::OAuth,
                &password("p"),
            )
            .unwrap_err();
        assert_eq!(error.code, MailErrorCode::InvalidAccount);
        assert!(vault.entries.lock().unwrap().is_empty());
        store
            .add("g", Provider::Gmail, "a@gmail.com", AuthKind::OAuth, &oauth)
            .unwrap();
    }

    #[test]
    fn keychain_failures_surface_as_a_code_and_create_no_account() {
        let (_dir, store, vault) = store();
        vault.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        let error = store
            .add(
                "n",
                Provider::Qq,
                "a@qq.com",
                AuthKind::Password,
                &password("p"),
            )
            .unwrap_err();
        assert_eq!(error.code, MailErrorCode::KeychainUnavailable);
        assert!(store.list().unwrap().is_empty());
    }

    #[test]
    fn remove_deletes_the_keychain_entry_and_keeps_the_account_if_that_fails() {
        let (_dir, store, vault) = store();
        let account = store
            .add(
                "n",
                Provider::Qq,
                "a@qq.com",
                AuthKind::Password,
                &password("p"),
            )
            .unwrap();
        vault.fail.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            store.remove("n").unwrap_err().code,
            MailErrorCode::KeychainUnavailable
        );
        assert_eq!(
            store.list().unwrap().len(),
            1,
            "account must stay listed for a retry"
        );
        vault.fail.store(false, std::sync::atomic::Ordering::SeqCst);
        store.remove("N").unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(!vault.entries.lock().unwrap().contains_key(&account.id));
        assert_eq!(
            store.remove("n").unwrap_err().code,
            MailErrorCode::AccountNotFound
        );
    }

    #[test]
    fn disabled_accounts_are_skipped_unless_named_and_missing_secrets_are_invalid() {
        let (_dir, store, vault) = store();
        let a = store
            .add(
                "a",
                Provider::Qq,
                "a@qq.com",
                AuthKind::Password,
                &password("p"),
            )
            .unwrap();
        store
            .add(
                "b",
                Provider::Qq,
                "b@qq.com",
                AuthKind::Password,
                &password("q"),
            )
            .unwrap();
        store.set_enabled("a", false).unwrap();
        let names: Vec<_> = store
            .select(None)
            .unwrap()
            .into_iter()
            .map(|x| x.name)
            .collect();
        assert_eq!(names, vec!["b"]);
        assert_eq!(
            store.select(Some("a")).unwrap_err().code,
            MailErrorCode::AccountNotFound
        );
        vault.entries.lock().unwrap().remove(&a.id);
        assert_eq!(
            store.secret(&a).unwrap_err().code,
            MailErrorCode::CredentialInvalid
        );
    }

    #[test]
    fn other_config_keys_survive_account_writes() {
        let (dir, store, _vault) = store();
        std::fs::write(
            dir.path().join("config.json"),
            r#"{"defaultPermissionMode":"auto","proxySettings":{"enabled":false}}"#,
        )
        .unwrap();
        store
            .add(
                "n",
                Provider::Qq,
                "a@qq.com",
                AuthKind::Password,
                &password("p"),
            )
            .unwrap();
        let root: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.path().join("config.json")).unwrap())
                .unwrap();
        assert_eq!(root["defaultPermissionMode"], "auto");
        assert_eq!(root["proxySettings"]["enabled"], false);
        assert_eq!(root["mailAccounts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn access_policy_defaults_off_and_persists_without_clobbering_other_keys() {
        let (dir, store, _vault) = store();
        // Missing config.json -> both toggles default to false.
        assert_eq!(store.access_policy().unwrap(), MailAccessPolicy::default());

        // Legacy config.json without mailAccessPolicy -> zero migration, defaults to false.
        std::fs::write(
            dir.path().join("config.json"),
            r#"{"defaultPermissionMode":"auto","mailAccounts":[]}"#,
        )
        .unwrap();
        assert_eq!(store.access_policy().unwrap(), MailAccessPolicy::default());

        let updated = store
            .set_access_policy(&MailAccessPolicy {
                allow_private_im: true,
                allow_same_team_delegation: false,
                allow_safe_attachments_in_authorized_contexts: true,
                authorized_tasks: vec![],
            })
            .unwrap();
        assert!(updated.allow_private_im);
        assert!(!updated.allow_same_team_delegation);
        assert!(updated.allow_safe_attachments_in_authorized_contexts);
        assert_eq!(store.access_policy().unwrap(), updated);

        let root: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.path().join("config.json")).unwrap())
                .unwrap();
        assert_eq!(root["defaultPermissionMode"], "auto");
        assert_eq!(root["mailAccessPolicy"]["allowPrivateIm"], true);
        assert_eq!(root["mailAccessPolicy"]["allowSameTeamDelegation"], false);
        assert_eq!(
            root["mailAccessPolicy"]["allowSafeAttachmentsInAuthorizedContexts"],
            true
        );

        // Upsert + revoke authorized task preserves toggles without clobbering.
        let with_task = store
            .upsert_authorized_task(MailAuthorizedTask {
                task_id: "task-1".into(),
                workspace_id: "ws-1".into(),
                task_md_sha256: "a".repeat(64),
                allow_safe_attachments: true,
                authorized_at_ms: 1234,
            })
            .unwrap();
        assert_eq!(with_task.authorized_tasks.len(), 1);
        let toggled = store
            .update_access_policy_toggles(false, true, Some(false))
            .unwrap();
        assert_eq!(toggled.authorized_tasks.len(), 1);
        assert!(!toggled.allow_safe_attachments_in_authorized_contexts);
        let revoked = store.revoke_authorized_task("task-1").unwrap();
        assert!(revoked.authorized_tasks.is_empty());
    }
}
