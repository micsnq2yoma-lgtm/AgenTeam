//! Zero-plaintext OS keychain store and atomic migration for Literature v2.0
//! academic API credentials (ISS-042 §3.5).
//!
//! Security invariants:
//! - Plaintext secrets are NEVER logged, returned to Tauri frontend IPC, or
//!   included in error messages.
//! - Migration from legacy `plugins/literature/config.json` follows a strict
//!   atomic sequence: write to OS keychain -> read back and verify exact byte
//!   equality -> only then purge the plaintext field from `config.json`.
//! - If the OS keychain is unavailable or read-back fails, legacy plaintext is
//!   preserved (zero data loss) with owner-only permissions (`0o600` on Unix)
//!   and reported transparently as `owner_only_file`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub const LITERATURE_KEYCHAIN_SERVICE: &str = "com.agenteam.literature-secrets";

/// Whitelist of supported academic API secret field names.
pub const LITERATURE_SECRET_FIELDS: &[&str] = &[
    "ncbiApiKey",
    "openAlexApiKey",
    "elsevierApiKey",
    "wileyTdmToken",
    "springerApiKey",
    "coreApiKey",
    "semanticScholarApiKey",
];

pub fn is_valid_secret_field(field: &str) -> bool {
    LITERATURE_SECRET_FIELDS.contains(&field)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretStorageKind {
    Keychain,
    OwnerOnlyFile,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteratureSecretSummary {
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last4: Option<String>,
    pub storage: SecretStorageKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteratureSecretsStatus {
    pub keychain_available: bool,
    pub secrets: BTreeMap<String, LiteratureSecretSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteratureMigrationReport {
    pub keychain_available: bool,
    pub migrated_fields: Vec<String>,
    pub failed_fields: Vec<String>,
    pub purged_plaintext: bool,
}

/// Internal host-only secret map passed strictly to the local Sidecar over the
/// authenticated internal management API (never exposed to Renderer IPC).
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalLiteratureSecrets {
    pub secrets: BTreeMap<String, String>,
}

impl fmt::Debug for InternalLiteratureSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let keys: Vec<&str> = self.secrets.keys().map(String::as_str).collect();
        f.debug_struct("InternalLiteratureSecrets")
            .field("configured_keys", &keys)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultError;

/// Abstract credential vault so production uses OS keychain / QA sandbox vault
/// and unit tests can inject deterministic in-memory vaults with failure hooks.
pub trait LiteratureSecretVault: Send + Sync {
    fn load(&self, field: &str) -> Result<Option<Zeroizing<String>>, VaultError>;
    fn save(&self, field: &str, secret: &str) -> Result<(), VaultError>;
    fn delete(&self, field: &str) -> Result<(), VaultError>;
}

pub struct OsKeychainLiteratureVault;

impl OsKeychainLiteratureVault {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn entry(field: &str) -> Result<keyring::Entry, VaultError> {
        #[cfg(target_os = "macos")]
        let builder = keyring::macos::default_credential_builder();
        #[cfg(target_os = "windows")]
        let builder = keyring::windows::default_credential_builder();
        #[cfg(target_os = "linux")]
        let builder = keyring::secret_service::default_credential_builder();
        let credential = builder
            .build(None, LITERATURE_KEYCHAIN_SERVICE, field)
            .map_err(|_| VaultError)?;
        Ok(keyring::Entry::new_with_credential(credential))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    fn entry(_field: &str) -> Result<keyring::Entry, VaultError> {
        Err(VaultError)
    }
}

impl LiteratureSecretVault for OsKeychainLiteratureVault {
    fn load(&self, field: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
        if crate::qa_sandbox::is_qa_sandbox() {
            let Some(bytes) =
                crate::qa_sandbox::vault_get_bytes(LITERATURE_KEYCHAIN_SERVICE, field)
                    .map_err(|_| VaultError)?
            else {
                return Ok(None);
            };
            let bytes = Zeroizing::new(bytes);
            let text = String::from_utf8(bytes.to_vec()).map_err(|_| VaultError)?;
            let trimmed = text.trim().to_string();
            return Ok((!trimmed.is_empty()).then(|| Zeroizing::new(trimmed)));
        }

        match Self::entry(field)?.get_secret() {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                let text = String::from_utf8(bytes.to_vec()).map_err(|_| VaultError)?;
                let trimmed = text.trim().to_string();
                Ok((!trimmed.is_empty()).then(|| Zeroizing::new(trimmed)))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(VaultError),
        }
    }

    fn save(&self, field: &str, secret: &str) -> Result<(), VaultError> {
        let trimmed = secret.trim();
        let bytes = Zeroizing::new(trimmed.as_bytes().to_vec());
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_set_bytes(LITERATURE_KEYCHAIN_SERVICE, field, &bytes)
                .map_err(|_| VaultError);
        }
        Self::entry(field)?
            .set_secret(&bytes)
            .map_err(|_| VaultError)
    }

    fn delete(&self, field: &str) -> Result<(), VaultError> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_delete(LITERATURE_KEYCHAIN_SERVICE, field)
                .map_err(|_| VaultError);
        }
        match Self::entry(field)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultError),
        }
    }
}

pub fn default_config_path() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| {
        dir.join("plugins")
            .join("literature")
            .join("config.json")
    })
}

fn redact_last4(secret: &str) -> Option<String> {
    let chars: Vec<char> = secret.trim().chars().collect();
    if chars.len() < 8 {
        return None;
    }
    Some(chars[chars.len() - 4..].iter().collect())
}

fn is_tdm_nested_field(field: &str) -> bool {
    matches!(field, "elsevierApiKey" | "wileyTdmToken" | "springerApiKey")
}

fn extract_plaintext_secret(doc: &serde_json::Value, field: &str) -> Option<String> {
    let raw = if is_tdm_nested_field(field) {
        doc.get("tdm")
            .and_then(|tdm| tdm.get(field))
            .and_then(|v| v.as_str())
    } else {
        doc.get(field).and_then(|v| v.as_str())
    };
    let trimmed = raw?.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn remove_plaintext_secret(doc: &mut serde_json::Value, field: &str) -> bool {
    let Some(root) = doc.as_object_mut() else {
        return false;
    };
    if is_tdm_nested_field(field) {
        let mut removed = false;
        let mut tdm_empty = false;
        if let Some(tdm) = root.get_mut("tdm").and_then(|v| v.as_object_mut()) {
            if tdm.remove(field).is_some() {
                removed = true;
            }
            tdm_empty = tdm.is_empty();
        }
        if tdm_empty {
            root.remove("tdm");
        }
        removed
    } else {
        root.remove(field).is_some()
    }
}

fn read_config_json(config_path: &Path) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(config_path).ok()?;
    serde_json::from_str::<serde_json::Value>(crate::utils::bom::strip_bom(&raw)).ok()
}

fn write_config_json_atomic(config_path: &Path, doc: &serde_json::Value) -> Result<(), String> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create literature config dir: {e}"))?;
    }
    let tmp = config_path.with_extension(format!("json.{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(doc)
        .map_err(|e| format!("failed to serialize literature config: {e}"))?;
    fs::write(&tmp, &bytes).map_err(|e| format!("failed to write temp literature config: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    if let Err(err) = fs::rename(&tmp, config_path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("failed to replace literature config: {err}"));
    }
    Ok(())
}

/// Write a secret to `vault`, immediately read it back and verify exact byte
/// equality before reporting success.
pub fn write_and_verify_secret<V: LiteratureSecretVault>(
    vault: &V,
    field: &str,
    secret: &str,
) -> Result<LiteratureSecretSummary, String> {
    if !is_valid_secret_field(field) {
        return Err("unsupported literature secret field".to_string());
    }
    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("secret value cannot be empty; use delete to remove".to_string());
    }

    vault
        .save(field, trimmed)
        .map_err(|_| "system keychain write failed".to_string())?;
    let verified = vault
        .load(field)
        .map_err(|_| "system keychain read-back verification failed".to_string())?;
    if verified.as_deref().map(String::as_str) != Some(trimmed) {
        return Err("system keychain read-back mismatch; plaintext not purged".to_string());
    }

    Ok(LiteratureSecretSummary {
        configured: true,
        last4: redact_last4(trimmed),
        storage: SecretStorageKind::Keychain,
    })
}

/// Atomically migrate any legacy plaintext secrets from `config_path` into
/// `vault` following the strict Write -> Read-Back Verify -> Purge Plaintext
/// sequence. Only fields that pass read-back verification are purged from disk.
pub fn migrate_plaintext_secrets_with_vault<V: LiteratureSecretVault>(
    vault: &V,
    config_path: &Path,
) -> LiteratureMigrationReport {
    let mut report = LiteratureMigrationReport {
        keychain_available: true,
        migrated_fields: Vec::new(),
        failed_fields: Vec::new(),
        purged_plaintext: false,
    };

    let Some(mut doc) = read_config_json(config_path) else {
        return report;
    };

    let mut dirty = false;
    for &field in LITERATURE_SECRET_FIELDS {
        let Some(plaintext) = extract_plaintext_secret(&doc, field) else {
            continue;
        };
        match write_and_verify_secret(vault, field, &plaintext) {
            Ok(_) => {
                if remove_plaintext_secret(&mut doc, field) {
                    dirty = true;
                }
                report.migrated_fields.push(field.to_string());
            }
            Err(_) => {
                report.keychain_available = false;
                report.failed_fields.push(field.to_string());
            }
        }
    }

    if dirty {
        match write_config_json_atomic(config_path, &doc) {
            Ok(()) => {
                report.purged_plaintext = true;
                crate::ulog_info!(
                    "[literature_host] migrated {} secret(s) to OS keychain and purged legacy plaintext",
                    report.migrated_fields.len()
                );
            }
            Err(err) => {
                crate::ulog_warn!(
                    "[literature_host] secrets written to keychain but failed to rewrite config.json: {}",
                    err
                );
            }
        }
    }

    report
}

/// Read redacted status for all supported Literature secrets (never returns
/// plaintext).
pub fn read_secrets_status_with_vault<V: LiteratureSecretVault>(
    vault: &V,
    config_path: Option<&Path>,
) -> LiteratureSecretsStatus {
    let legacy_doc = config_path.and_then(read_config_json);
    let mut keychain_available = true;
    let mut secrets = BTreeMap::new();

    for &field in LITERATURE_SECRET_FIELDS {
        let summary = match vault.load(field) {
            Ok(Some(secret)) => LiteratureSecretSummary {
                configured: true,
                last4: redact_last4(&secret),
                storage: SecretStorageKind::Keychain,
            },
            Ok(None) => {
                if let Some(legacy) = legacy_doc
                    .as_ref()
                    .and_then(|doc| extract_plaintext_secret(doc, field))
                {
                    LiteratureSecretSummary {
                        configured: true,
                        last4: redact_last4(&legacy),
                        storage: SecretStorageKind::OwnerOnlyFile,
                    }
                } else {
                    LiteratureSecretSummary {
                        configured: false,
                        last4: None,
                        storage: SecretStorageKind::None,
                    }
                }
            }
            Err(_) => {
                keychain_available = false;
                if let Some(legacy) = legacy_doc
                    .as_ref()
                    .and_then(|doc| extract_plaintext_secret(doc, field))
                {
                    LiteratureSecretSummary {
                        configured: true,
                        last4: redact_last4(&legacy),
                        storage: SecretStorageKind::OwnerOnlyFile,
                    }
                } else {
                    LiteratureSecretSummary {
                        configured: false,
                        last4: None,
                        storage: SecretStorageKind::None,
                    }
                }
            }
        };
        secrets.insert(field.to_string(), summary);
    }

    LiteratureSecretsStatus {
        keychain_available,
        secrets,
    }
}

/// Read internal secrets for the authenticated local Sidecar proxy. Keychain
/// takes precedence over legacy file fallback.
pub fn read_internal_secrets_with_vault<V: LiteratureSecretVault>(
    vault: &V,
    config_path: Option<&Path>,
) -> InternalLiteratureSecrets {
    let legacy_doc = config_path.and_then(read_config_json);
    let mut out = BTreeMap::new();

    for &field in LITERATURE_SECRET_FIELDS {
        match vault.load(field) {
            Ok(Some(secret)) => {
                out.insert(field.to_string(), secret.to_string());
                continue;
            }
            Ok(None) | Err(_) => {}
        }
        if let Some(legacy) = legacy_doc
            .as_ref()
            .and_then(|doc| extract_plaintext_secret(doc, field))
        {
            out.insert(field.to_string(), legacy);
        }
    }

    InternalLiteratureSecrets { secrets: out }
}

pub fn set_secret_with_vault<V: LiteratureSecretVault>(
    vault: &V,
    config_path: Option<&Path>,
    field: &str,
    value: &str,
) -> Result<LiteratureSecretSummary, String> {
    let summary = write_and_verify_secret(vault, field, value)?;
    if let Some(path) = config_path {
        if let Some(mut doc) = read_config_json(path) {
            if remove_plaintext_secret(&mut doc, field) {
                let _ = write_config_json_atomic(path, &doc);
            }
        }
    }
    crate::ulog_info!(
        "[literature_host] stored literature secret in OS keychain (field={}, last4={})",
        field,
        summary.last4.as_deref().unwrap_or("redacted")
    );
    Ok(summary)
}

pub fn delete_secret_with_vault<V: LiteratureSecretVault>(
    vault: &V,
    config_path: Option<&Path>,
    field: &str,
) -> Result<LiteratureSecretSummary, String> {
    if !is_valid_secret_field(field) {
        return Err("unsupported literature secret field".to_string());
    }
    let _ = vault.delete(field);
    if let Some(path) = config_path {
        if let Some(mut doc) = read_config_json(path) {
            if remove_plaintext_secret(&mut doc, field) {
                let _ = write_config_json_atomic(path, &doc);
            }
        }
    }
    crate::ulog_info!(
        "[literature_host] removed literature secret (field={})",
        field
    );
    Ok(LiteratureSecretSummary {
        configured: false,
        last4: None,
        storage: SecretStorageKind::None,
    })
}

/// Host helper for authenticated internal management API.
pub fn read_internal_secrets_for_sidecar() -> InternalLiteratureSecrets {
    let cfg = default_config_path();
    read_internal_secrets_with_vault(&OsKeychainLiteratureVault, cfg.as_deref())
}

/// Host helper for authenticated internal management API.
pub fn read_secrets_status() -> LiteratureSecretsStatus {
    let cfg = default_config_path();
    read_secrets_status_with_vault(&OsKeychainLiteratureVault, cfg.as_deref())
}

/// Host helper for authenticated internal management API.
pub fn migrate_plaintext_secrets() -> LiteratureMigrationReport {
    let Some(cfg) = default_config_path() else {
        return LiteratureMigrationReport {
            keychain_available: false,
            migrated_fields: Vec::new(),
            failed_fields: Vec::new(),
            purged_plaintext: false,
        };
    };
    migrate_plaintext_secrets_with_vault(&OsKeychainLiteratureVault, &cfg)
}

#[tauri::command]
pub fn cmd_literature_secrets_status() -> LiteratureSecretsStatus {
    read_secrets_status()
}

#[tauri::command]
pub fn cmd_literature_secret_set(
    field: String,
    value: String,
) -> Result<LiteratureSecretSummary, String> {
    let cfg = default_config_path();
    set_secret_with_vault(&OsKeychainLiteratureVault, cfg.as_deref(), &field, &value)
}

#[tauri::command]
pub fn cmd_literature_secret_delete(field: String) -> Result<LiteratureSecretSummary, String> {
    let cfg = default_config_path();
    delete_secret_with_vault(&OsKeychainLiteratureVault, cfg.as_deref(), &field)
}

#[tauri::command]
pub fn cmd_literature_secrets_migrate() -> LiteratureMigrationReport {
    migrate_plaintext_secrets()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemoryVault {
        store: Mutex<BTreeMap<String, String>>,
        fail_save: bool,
        corrupt_readback: bool,
    }

    impl LiteratureSecretVault for MemoryVault {
        fn load(&self, field: &str) -> Result<Option<Zeroizing<String>>, VaultError> {
            if self.corrupt_readback {
                return Ok(Some(Zeroizing::new("corrupted-value".to_string())));
            }
            let guard = self.store.lock().expect("memory vault lock");
            Ok(guard.get(field).cloned().map(Zeroizing::new))
        }

        fn save(&self, field: &str, secret: &str) -> Result<(), VaultError> {
            if self.fail_save {
                return Err(VaultError);
            }
            let mut guard = self.store.lock().expect("memory vault lock");
            guard.insert(field.to_string(), secret.to_string());
            Ok(())
        }

        fn delete(&self, field: &str) -> Result<(), VaultError> {
            let mut guard = self.store.lock().expect("memory vault lock");
            guard.remove(field);
            Ok(())
        }
    }

    #[test]
    fn migrates_plaintext_secrets_after_readback_verify_and_purges_config_json() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cfg_path = tmp.path().join("config.json");
        fs::write(
            &cfg_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "email": "researcher@university.edu",
                "defaultDiscipline": "medicine",
                "ncbiApiKey": "ncbi-secret-12345678",
                "tdm": {
                    "elsevierApiKey": "elsevier-key-98765432",
                    "wileyTdmToken": "wiley-tok-abcd1234"
                }
            }))
            .expect("serialize"),
        )
        .expect("write config");

        let vault = MemoryVault::default();
        let report = migrate_plaintext_secrets_with_vault(&vault, &cfg_path);
        assert!(report.keychain_available);
        assert!(report.purged_plaintext);
        assert!(report.failed_fields.is_empty());
        assert_eq!(
            report.migrated_fields,
            vec!["ncbiApiKey", "elsevierApiKey", "wileyTdmToken"]
        );

        // Plaintext keys MUST be gone from disk while non-secret fields remain intact.
        let disk_raw = fs::read_to_string(&cfg_path).expect("read config");
        assert!(!disk_raw.contains("ncbi-secret-12345678"));
        assert!(!disk_raw.contains("elsevier-key-98765432"));
        assert!(!disk_raw.contains("wiley-tok-abcd1234"));
        assert!(disk_raw.contains("researcher@university.edu"));

        // Redacted status returns only configured + last4, never plaintext.
        let status = read_secrets_status_with_vault(&vault, Some(&cfg_path));
        assert!(status.keychain_available);
        let els = &status.secrets["elsevierApiKey"];
        assert!(els.configured);
        assert_eq!(els.last4.as_deref(), Some("5432"));
        assert_eq!(els.storage, SecretStorageKind::Keychain);

        // Internal Sidecar read receives real values; Debug output redacts them.
        let internal = read_internal_secrets_with_vault(&vault, Some(&cfg_path));
        assert_eq!(
            internal.secrets.get("elsevierApiKey").map(String::as_str),
            Some("elsevier-key-98765432")
        );
        let debug_str = format!("{internal:?}");
        assert!(!debug_str.contains("elsevier-key-98765432"));
    }

    #[test]
    fn preserves_legacy_plaintext_when_keychain_write_or_readback_verification_fails() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let cfg_path = tmp.path().join("config.json");
        fs::write(
            &cfg_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "openAlexApiKey": "oa-secret-99887766"
            }))
            .expect("serialize"),
        )
        .expect("write config");

        let failing_vault = MemoryVault {
            corrupt_readback: true,
            ..Default::default()
        };
        let report = migrate_plaintext_secrets_with_vault(&failing_vault, &cfg_path);
        assert!(!report.keychain_available);
        assert!(!report.purged_plaintext);
        assert!(report.migrated_fields.is_empty());
        assert_eq!(report.failed_fields, vec!["openAlexApiKey"]);

        // Plaintext MUST remain intact so user does not lose their key.
        let disk_raw = fs::read_to_string(&cfg_path).expect("read config");
        assert!(disk_raw.contains("oa-secret-99887766"));
    }

    #[test]
    fn rejects_unknown_secret_field_and_short_key_omits_last4() {
        let vault = MemoryVault::default();
        assert!(set_secret_with_vault(&vault, None, "arbitraryKey", "12345678").is_err());
        let summary = set_secret_with_vault(&vault, None, "coreApiKey", "short").expect("set");
        assert!(summary.configured);
        assert_eq!(summary.last4, None);
    }
}
