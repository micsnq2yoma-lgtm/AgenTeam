use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::mcp_credentials::SecretStore;

use super::types::{GrokAccountSummary, GrokAuthError, GrokAuthErrorCode};

pub const STORE_SCHEMA_VERSION: u32 = 1;
const GROK_KEYCHAIN_SERVICE: &str = "AgenTeam.GrokAuth.v1";
const KEYCHAIN_TOKEN_SENTINEL: &str = "__keychain__";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrokGrantSecrets {
    access_token: String,
    refresh_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id_token: Option<String>,
}

#[cfg(not(test))]
fn secret_store() -> Option<&'static dyn SecretStore> {
    static STORE: OnceLock<Option<Box<dyn SecretStore>>> = OnceLock::new();
    STORE
        .get_or_init(|| {
            crate::mcp_credentials::select_store(
                GROK_KEYCHAIN_SERVICE,
                "grok_vault.json",
                "grok-auth",
            )
        })
        .as_deref()
}

#[cfg(test)]
mod test_vault {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use zeroize::Zeroizing;

    use crate::mcp_credentials::{SecretStore, VaultUnavailable};

    pub struct MemorySecretStore {
        entries: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl MemorySecretStore {
        pub fn new() -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
            }
        }
    }

    impl SecretStore for MemorySecretStore {
        fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable> {
            let guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Ok(guard.get(key).cloned().map(Zeroizing::new))
        }

        fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable> {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(key.to_string(), bytes.to_vec());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(key);
            Ok(())
        }
    }
}

#[cfg(test)]
fn secret_store() -> Option<&'static dyn SecretStore> {
    static STORE: OnceLock<Box<dyn SecretStore>> = OnceLock::new();
    Some(STORE.get_or_init(|| Box::new(test_vault::MemorySecretStore::new())).as_ref())
}

fn secret_key_for_path(path: &Path) -> String {
    let normalized = path
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok())
        .and_then(|parent| path.file_name().map(|name| parent.join(name)))
        .unwrap_or_else(|| path.to_path_buf());
    let digest = Sha256::digest(normalized.to_string_lossy().as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("grok-grant:{hex}")
}

fn is_sentinel_grant(grant: &GrokGrant) -> bool {
    grant.access_token == KEYCHAIN_TOKEN_SENTINEL || grant.refresh_token == KEYCHAIN_TOKEN_SENTINEL
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedOauthEndpoints {
    pub authorization_endpoint: String,
    pub token_endpoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokGrant {
    /** Stable identity for the device-login grant across access/refresh rotation. */
    #[serde(default)]
    pub lineage: String,
    pub access_token: String,
    pub refresh_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_token: Option<String>,
    pub token_type: String,
    pub issued_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<u64>,
    pub credential_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_refresh_at: Option<String>,
    pub endpoints: ValidatedOauthEndpoints,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrokCredentialStore {
    pub schema_version: u32,
    pub next_credential_version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grant: Option<GrokGrant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<GrokAccountSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verification_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_auth_error: Option<GrokAuthError>,
    #[serde(default)]
    pub quarantined: bool,
}

impl Default for GrokCredentialStore {
    fn default() -> Self {
        Self {
            schema_version: STORE_SCHEMA_VERSION,
            next_credential_version: 1,
            grant: None,
            account: None,
            verified_at: None,
            verification_state: None,
            last_auth_error: None,
            quarantined: false,
        }
    }
}

pub fn auth_store_path() -> Result<PathBuf, GrokAuthError> {
    let root = crate::app_dirs::agenteam_data_dir().ok_or_else(|| {
        GrokAuthError::new(
            GrokAuthErrorCode::Internal,
            "Cannot determine AgenTeam data directory",
        )
    })?;
    Ok(root.join("credentials").join("grok-oauth.json"))
}

pub fn auth_lock_path(store_path: &Path) -> PathBuf {
    let mut value = store_path.as_os_str().to_os_string();
    value.push(".lock");
    PathBuf::from(value)
}

pub fn read_store(path: &Path) -> Result<GrokCredentialStore, GrokAuthError> {
    match fs::read_to_string(path) {
        Ok(raw) => {
            let mut state: GrokCredentialStore = serde_json::from_str(&raw).map_err(|_| {
                GrokAuthError::new(
                    GrokAuthErrorCode::StoreCorrupt,
                    "Grok 登录凭据已损坏，请重新登录",
                )
            })?;
            if state.schema_version != STORE_SCHEMA_VERSION {
                return Err(GrokAuthError::new(
                    GrokAuthErrorCode::StoreCorrupt,
                    "Grok 登录凭据版本不受支持，请重新登录",
                ));
            }
            let mut needs_plaintext_migration = false;
            if let Some(grant) = state.grant.as_mut() {
                if is_sentinel_grant(grant) {
                    let key = secret_key_for_path(path);
                    let secret_bytes = secret_store()
                        .and_then(|store| store.load(&key).ok().flatten())
                        .ok_or_else(|| {
                            GrokAuthError::new(
                                GrokAuthErrorCode::StoreCorrupt,
                                "Grok 登录凭据不完整，请重新登录",
                            )
                        })?;
                    let secrets: GrokGrantSecrets =
                        serde_json::from_slice(&secret_bytes).map_err(|_| {
                            GrokAuthError::new(
                                GrokAuthErrorCode::StoreCorrupt,
                                "Grok 登录凭据已损坏，请重新登录",
                            )
                        })?;
                    if secrets.access_token.trim().is_empty()
                        || secrets.refresh_token.trim().is_empty()
                    {
                        return Err(GrokAuthError::new(
                            GrokAuthErrorCode::StoreCorrupt,
                            "Grok 登录凭据不完整，请重新登录",
                        ));
                    }
                    grant.access_token = secrets.access_token;
                    grant.refresh_token = secrets.refresh_token;
                    grant.id_token = secrets.id_token;
                } else {
                    if grant.access_token.trim().is_empty()
                        || grant.refresh_token.trim().is_empty()
                    {
                        return Err(GrokAuthError::new(
                            GrokAuthErrorCode::StoreCorrupt,
                            "Grok 登录凭据不完整，请重新登录",
                        ));
                    }
                    needs_plaintext_migration = true;
                }
            }
            if needs_plaintext_migration && secret_store().is_some() {
                // Best-effort silent migration from legacy plaintext file to OS keychain.
                let _ = write_store_atomic(path, &state);
            }
            Ok(state)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Ok(GrokCredentialStore::default())
        }
        Err(_) => Err(GrokAuthError::new(
            GrokAuthErrorCode::Internal,
            "无法读取 Grok 登录凭据",
        )),
    }
}

pub fn write_store_atomic(path: &Path, state: &GrokCredentialStore) -> Result<(), GrokAuthError> {
    let parent = path.parent().ok_or_else(|| {
        GrokAuthError::new(GrokAuthErrorCode::Internal, "Invalid Grok credential path")
    })?;
    fs::create_dir_all(parent)
        .map_err(|_| GrokAuthError::new(GrokAuthErrorCode::Internal, "无法创建 Grok 凭据目录"))?;

    let key = secret_key_for_path(path);
    let mut persisted = state.clone();
    if let Some(grant) = persisted.grant.as_mut() {
        let secrets = GrokGrantSecrets {
            access_token: grant.access_token.clone(),
            refresh_token: grant.refresh_token.clone(),
            id_token: grant.id_token.clone(),
        };
        if let Some(store) = secret_store() {
            match serde_json::to_vec(&secrets)
                .map(Zeroizing::new)
                .ok()
                .and_then(|encoded| store.save(&key, &encoded).ok())
            {
                Some(()) => {
                    grant.access_token = KEYCHAIN_TOKEN_SENTINEL.to_string();
                    grant.refresh_token = KEYCHAIN_TOKEN_SENTINEL.to_string();
                    if grant.id_token.is_some() {
                        grant.id_token = Some(KEYCHAIN_TOKEN_SENTINEL.to_string());
                    }
                }
                None => {
                    crate::ulog_warn!(
                        "[grok-auth] secret store unavailable; falling back to 0600 file persistence"
                    );
                }
            }
        }
    } else if let Some(store) = secret_store() {
        let _ = store.delete(&key);
    }

    let tmp = parent.join(format!(
        ".grok-oauth.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4()
    ));
    let bytes = serde_json::to_vec_pretty(&persisted)
        .map_err(|_| GrokAuthError::new(GrokAuthErrorCode::Internal, "无法序列化 Grok 登录凭据"))?;

    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .map_err(|_| GrokAuthError::new(GrokAuthErrorCode::Internal, "无法写入 Grok 登录凭据"))?;
    let write_result = (|| -> Result<(), GrokAuthError> {
        file.write_all(&bytes).map_err(|_| {
            GrokAuthError::new(GrokAuthErrorCode::Internal, "无法写入 Grok 登录凭据")
        })?;
        file.sync_all().map_err(|_| {
            GrokAuthError::new(GrokAuthErrorCode::Internal, "无法同步 Grok 登录凭据")
        })?;
        drop(file);
        fs::rename(&tmp, path).map_err(|_| {
            GrokAuthError::new(GrokAuthErrorCode::Internal, "无法替换 Grok 登录凭据")
        })?;
        harden_permissions(path);
        fsync_parent(parent)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_result
}

pub fn quarantine_corrupt_store(path: &Path) {
    if fs::symlink_metadata(path).is_err() {
        return;
    }
    let suffix = Utc::now().format("%Y%m%d%H%M%S");
    let quarantine = path.with_file_name(format!("grok-oauth.corrupt-{}.json", suffix));
    let _ = fs::rename(path, quarantine);
}

fn fsync_parent(_parent: &Path) -> Result<(), GrokAuthError> {
    #[cfg(unix)]
    {
        let parent = _parent;
        let dir = fs::File::open(parent).map_err(|_| {
            GrokAuthError::new(GrokAuthErrorCode::Internal, "无法同步 Grok 凭据目录")
        })?;
        dir.sync_all().map_err(|_| {
            GrokAuthError::new(GrokAuthErrorCode::Internal, "无法同步 Grok 凭据目录")
        })?;
    }
    Ok(())
}

fn harden_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            crate::ulog_warn!(
                "[grok-auth] failed to harden credential permissions path={} error={}",
                path.display(),
                error
            );
        }
    }

    #[cfg(target_os = "windows")]
    harden_windows_acl(path);
}

#[cfg(target_os = "windows")]
fn harden_windows_acl(path: &Path) {
    let powershell =
        crate::system_binary::find("powershell").or_else(|| crate::system_binary::find("pwsh"));
    let Some(powershell) = powershell else {
        crate::ulog_warn!("[grok-auth] PowerShell unavailable; cannot harden credential ACL");
        return;
    };
    if let Err(error) = crate::credential_permissions::harden_windows_acl(path, &powershell) {
        crate::ulog_warn!("[grok-auth] failed to harden credential ACL: {}", error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_store_round_trips_atomically() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("credentials").join("grok-oauth.json");
        let mut state = GrokCredentialStore::default();
        state.account = Some(GrokAccountSummary {
            email: Some("user@example.com".to_string()),
            display_name: Some("User".to_string()),
        });
        state.verification_state = Some("valid".to_string());
        write_store_atomic(&path, &state).unwrap();
        let restored = read_store(&path).unwrap();
        assert_eq!(restored.schema_version, STORE_SCHEMA_VERSION);
        assert_eq!(
            restored
                .account
                .and_then(|account| account.email)
                .as_deref(),
            Some("user@example.com")
        );
        assert!(!temp
            .path()
            .join("credentials")
            .read_dir()
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().ends_with(".tmp")));
    }

    #[cfg(unix)]
    #[test]
    fn credential_store_is_owner_only_on_unix() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("grok-oauth.json");
        write_store_atomic(&path, &GrokCredentialStore::default()).unwrap();
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn corrupt_store_is_not_silently_treated_as_logged_out() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("grok-oauth.json");
        fs::write(&path, "{not-json").unwrap();
        let error = read_store(&path).unwrap_err();
        assert_eq!(error.code, GrokAuthErrorCode::StoreCorrupt);
        quarantine_corrupt_store(&path);
        assert!(!path.exists());
        assert!(temp.path().read_dir().unwrap().flatten().any(|entry| entry
            .file_name()
            .to_string_lossy()
            .starts_with("grok-oauth.corrupt-")));
    }

    #[test]
    fn structurally_valid_store_with_empty_tokens_is_corrupt() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("grok-oauth.json");
        fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "schemaVersion": STORE_SCHEMA_VERSION,
                "nextCredentialVersion": 2,
                "grant": {
                    "lineage": "login-1",
                    "accessToken": "",
                    "refreshToken": "refresh",
                    "tokenType": "Bearer",
                    "issuedAt": 1,
                    "credentialVersion": 1,
                    "endpoints": {
                        "authorizationEndpoint": "https://auth.x.ai/oauth2/authorize",
                        "tokenEndpoint": "https://auth.x.ai/oauth2/token"
                    }
                },
                "quarantined": false
            }))
            .unwrap(),
        )
        .unwrap();

        assert_eq!(
            read_store(&path).unwrap_err().code,
            GrokAuthErrorCode::StoreCorrupt
        );
    }

    fn sample_grant() -> GrokGrant {
        GrokGrant {
            lineage: "login-secret-1".to_string(),
            access_token: "sk-grok-access-secret-value".to_string(),
            refresh_token: "sk-grok-refresh-secret-value".to_string(),
            id_token: Some("eyJ.id-token-secret".to_string()),
            token_type: "Bearer".to_string(),
            issued_at: 1_700_000_000,
            expires_at: Some(1_700_003_600),
            expires_in: Some(3600),
            credential_version: 2,
            last_refresh_at: None,
            endpoints: ValidatedOauthEndpoints {
                authorization_endpoint: "https://auth.x.ai/oauth2/authorize".to_string(),
                token_endpoint: "https://auth.x.ai/oauth2/token".to_string(),
            },
        }
    }

    #[test]
    fn write_store_atomic_keeps_tokens_out_of_disk_json_and_round_trips() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("credentials").join("grok-oauth.json");
        let mut state = GrokCredentialStore::default();
        state.grant = Some(sample_grant());

        write_store_atomic(&path, &state).unwrap();

        let disk_raw = fs::read_to_string(&path).unwrap();
        assert!(!disk_raw.contains("sk-grok-access-secret-value"));
        assert!(!disk_raw.contains("sk-grok-refresh-secret-value"));
        assert!(!disk_raw.contains("eyJ.id-token-secret"));
        assert!(disk_raw.contains(KEYCHAIN_TOKEN_SENTINEL));

        let restored = read_store(&path).unwrap();
        let grant = restored.grant.as_ref().expect("grant restored from secret store");
        assert_eq!(grant.access_token, "sk-grok-access-secret-value");
        assert_eq!(grant.refresh_token, "sk-grok-refresh-secret-value");
        assert_eq!(grant.id_token.as_deref(), Some("eyJ.id-token-secret"));

        // Clearing grant removes secret store entry as well.
        let mut cleared = restored;
        cleared.grant = None;
        write_store_atomic(&path, &cleared).unwrap();
        let key = secret_key_for_path(&path);
        assert!(secret_store().unwrap().load(&key).unwrap().is_none());
    }

    #[test]
    fn read_store_migrates_legacy_plaintext_tokens_into_secret_store() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("credentials").join("grok-oauth.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut legacy = GrokCredentialStore::default();
        legacy.grant = Some(sample_grant());
        fs::write(&path, serde_json::to_vec_pretty(&legacy).unwrap()).unwrap();

        let restored = read_store(&path).unwrap();
        let grant = restored.grant.expect("legacy grant loaded");
        assert_eq!(grant.access_token, "sk-grok-access-secret-value");
        assert_eq!(grant.refresh_token, "sk-grok-refresh-secret-value");

        // After reading, on-disk file is migrated to keychain sentinel without plaintext tokens.
        let disk_after = fs::read_to_string(&path).unwrap();
        assert!(!disk_after.contains("sk-grok-access-secret-value"));
        assert!(!disk_after.contains("sk-grok-refresh-secret-value"));
        assert!(disk_after.contains(KEYCHAIN_TOKEN_SENTINEL));
    }
}
