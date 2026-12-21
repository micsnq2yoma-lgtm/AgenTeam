//! Persistence for the Hub account.
//!
//! * Non-secret facts (the Hub that issued the tokens, state, user / device ids,
//!   identities, display name, avatar hash) live in
//!   `~/.agenteam/hub/account.json`, written atomically. The avatar image is
//!   cached beside it in `avatar/<sha256>`.
//! * Tokens live only in the OS keychain (`AgenTeam.Hub.v1`), keyed by the Hub
//!   URL. They never reach the file, logs or the Renderer.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::types::{AccountState, HubIdentityView, HubSpeechQuotaSummary, HubTeamView};

pub const FILE_SCHEMA_VERSION: u32 = 1;
const KEYCHAIN_SERVICE: &str = "AgenTeam.Hub.v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountFile {
    pub schema_version: u32,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub state: AccountState,
    #[serde(default)]
    pub user_id: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub identities: Vec<HubIdentityView>,
    #[serde(default)]
    pub teams: Vec<HubTeamView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speech_quota: Option<HubSpeechQuotaSummary>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub avatar_sha256: Option<String>,
}

impl Default for AccountFile {
    fn default() -> Self {
        AccountFile {
            schema_version: FILE_SCHEMA_VERSION,
            base_url: None,
            state: AccountState::SignedOut,
            user_id: None,
            device_id: None,
            identities: Vec::new(),
            teams: Vec::new(),
            speech_quota: None,
            display_name: None,
            avatar_sha256: None,
        }
    }
}

pub fn default_file_path() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|d| d.join("hub").join("account.json"))
}

/// Missing or unreadable file means "not configured"; a corrupt file is not
/// fatal because every fact in it can be re-established by logging in again.
pub fn load_file(path: &Path) -> AccountFile {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            crate::ulog_warn!("[hub-account] ignoring unreadable account file: {}", error);
            AccountFile::default()
        }),
        Err(_) => AccountFile::default(),
    }
}

pub fn save_file(path: &Path, file: &AccountFile) -> std::io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("account file has no parent directory"))?;
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".account.json.{}.tmp", std::process::id()));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&serde_json::to_vec_pretty(file).map_err(std::io::Error::other)?)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    crate::durable_fs::sync_directory(dir)
}

// --------------------------------------------------------------------- tokens

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TokenSet {
    pub access_token: String,
    /// Unix seconds.
    pub access_expires_at: i64,
    pub refresh_token: String,
    pub refresh_expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<(String, i64)>,
    #[serde(default)]
    pub issued_at: i64,
}

impl std::fmt::Debug for TokenSet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenSet")
            .field("access_expires_at", &self.access_expires_at)
            .field("refresh_expires_at", &self.refresh_expires_at)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultUnavailable;

/// Token storage. Production uses the OS keychain; tests use [`MemoryVault`].
pub trait TokenVault: Send + Sync {
    fn load(&self, key: &str) -> Result<Option<TokenSet>, VaultUnavailable>;
    fn save(&self, key: &str, tokens: &TokenSet) -> Result<(), VaultUnavailable>;
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable>;
}

/// The OS keychain, built per platform without keyring's process-global
/// default (same construction as the Agent network identity store).
pub struct OsKeychainVault;

impl OsKeychainVault {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn entry(key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        #[cfg(target_os = "macos")]
        let builder = keyring::macos::default_credential_builder();
        #[cfg(target_os = "windows")]
        let builder = keyring::windows::default_credential_builder();
        #[cfg(target_os = "linux")]
        let builder = keyring::secret_service::default_credential_builder();
        let credential = builder
            .build(None, KEYCHAIN_SERVICE, key)
            .map_err(|_| VaultUnavailable)?;
        Ok(keyring::Entry::new_with_credential(credential))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    fn entry(_key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        Err(VaultUnavailable)
    }
}

impl TokenVault for OsKeychainVault {
    fn load(&self, key: &str) -> Result<Option<TokenSet>, VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            let Some(bytes) = crate::qa_sandbox::vault_get_bytes(KEYCHAIN_SERVICE, key)
                .map_err(|_| VaultUnavailable)?
            else {
                return Ok(None);
            };
            let bytes = Zeroizing::new(bytes);
            return Ok(serde_json::from_slice(&bytes).ok());
        }
        match Self::entry(key)?.get_secret() {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                // A corrupt entry is treated as absent: the user simply logs in again.
                Ok(serde_json::from_slice(&bytes).ok())
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(VaultUnavailable),
        }
    }

    fn save(&self, key: &str, tokens: &TokenSet) -> Result<(), VaultUnavailable> {
        let bytes = Zeroizing::new(serde_json::to_vec(tokens).map_err(|_| VaultUnavailable)?);
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_set_bytes(KEYCHAIN_SERVICE, key, &bytes)
                .map_err(|_| VaultUnavailable);
        }
        Self::entry(key)?
            .set_secret(&bytes)
            .map_err(|_| VaultUnavailable)
    }

    fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_delete(KEYCHAIN_SERVICE, key)
                .map_err(|_| VaultUnavailable);
        }
        match Self::entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultUnavailable),
        }
    }
}

/// In-memory vault for tests; `fail` simulates a locked / missing keychain.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryVault {
    pub entries: std::sync::Mutex<std::collections::HashMap<String, TokenSet>>,
    pub fail: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl TokenVault for MemoryVault {
    fn load(&self, key: &str) -> Result<Option<TokenSet>, VaultUnavailable> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(VaultUnavailable);
        }
        Ok(self.entries.lock().unwrap().get(key).cloned())
    }
    fn save(&self, key: &str, tokens: &TokenSet) -> Result<(), VaultUnavailable> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(VaultUnavailable);
        }
        self.entries
            .lock()
            .unwrap()
            .insert(key.to_string(), tokens.clone());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(VaultUnavailable);
        }
        self.entries.lock().unwrap().remove(key);
        Ok(())
    }
}
