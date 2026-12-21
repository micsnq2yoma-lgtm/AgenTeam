//! Where the Plaud credential lives: the OS keychain (service
//! `AgenTeam.Plaud.v1`). No file fallback.
//! The credential never reaches `config.json`, the Renderer, a Sidecar, an
//! Agent, a log or an error.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::error::{err, PlaudErrorCode, PlaudResult};
use super::region::PlaudRegion;
use crate::mcp_credentials::SecretStore;

const KEYCHAIN_SERVICE: &str = "AgenTeam.Plaud.v1";
const FILE_VAULT_NAME: &str = "plaud_vault.json";
const ENTRY_KEY: &str = "plaud:credential";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaudCredential {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub region: PlaudRegion,
    pub client_id: String,
    pub token_endpoint: String,
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at_ms: u64,
}

impl std::fmt::Debug for PlaudCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PlaudCredential(<redacted>)")
    }
}

impl Drop for PlaudCredential {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.access_token.zeroize();
        if let Some(token) = self.refresh_token.as_mut() {
            token.zeroize();
        }
    }
}

pub trait PlaudVault: Send + Sync {
    fn load(&self) -> PlaudResult<Option<PlaudCredential>>;
    fn save(&self, credential: &PlaudCredential) -> PlaudResult<()>;
    fn clear(&self) -> PlaudResult<()>;
}

fn unavailable() -> super::error::PlaudError {
    err(
        PlaudErrorCode::KeychainUnavailable,
        "the system keychain could not be used",
    )
}

pub struct OsPlaudVault;

fn keychain_only(
    legacy: &std::path::Path,
    open: impl FnOnce() -> Option<Box<dyn SecretStore>>,
) -> PlaudResult<Box<dyn SecretStore>> {
    match std::fs::remove_file(legacy) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(unavailable()),
    }
    open().ok_or_else(unavailable)
}

impl OsPlaudVault {
    fn store() -> PlaudResult<&'static dyn SecretStore> {
        static STORE: OnceLock<Option<Box<dyn SecretStore>>> = OnceLock::new();
        STORE
            .get_or_init(|| {
                let legacy = crate::app_dirs::agenteam_data_dir()?
                    .join("credentials")
                    .join(FILE_VAULT_NAME);
                keychain_only(&legacy, || crate::mcp_credentials::os_keychain(KEYCHAIN_SERVICE)).ok()
            })
            .as_deref()
            .ok_or_else(unavailable)
    }
}

impl PlaudVault for OsPlaudVault {
    fn load(&self) -> PlaudResult<Option<PlaudCredential>> {
        let Some(bytes) = Self::store()?.load(ENTRY_KEY).map_err(|_| unavailable())? else {
            return Ok(None);
        };
        // A corrupt entry reads as absent: the user reconnects.
        Ok(serde_json::from_slice(&bytes).ok())
    }

    fn save(&self, credential: &PlaudCredential) -> PlaudResult<()> {
        let bytes = Zeroizing::new(
            serde_json::to_vec(credential)
                .map_err(|_| err(PlaudErrorCode::Internal, "credential encoding failed"))?,
        );
        Self::store()?
            .save(ENTRY_KEY, &bytes)
            .map_err(|_| unavailable())
    }

    fn clear(&self) -> PlaudResult<()> {
        Self::store()?.delete(ENTRY_KEY).map_err(|_| unavailable())
    }
}

#[test]
fn unavailable_keychain_removes_legacy_plaintext_without_fallback() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(FILE_VAULT_NAME);
    std::fs::write(&path, b"legacy").unwrap();
    for _ in 0..2 {
        let Err(error) = keychain_only(&path, || None) else {
            panic!("unexpected file fallback");
        };
        assert_eq!(error.code, PlaudErrorCode::KeychainUnavailable);
        assert!(!path.exists());
    }
}

/// In-memory vault for tests.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryPlaudVault {
    entry: std::sync::Mutex<Option<PlaudCredential>>,
}

#[cfg(test)]
impl PlaudVault for MemoryPlaudVault {
    fn load(&self) -> PlaudResult<Option<PlaudCredential>> {
        Ok(self.entry.lock().unwrap().clone())
    }
    fn save(&self, credential: &PlaudCredential) -> PlaudResult<()> {
        *self.entry.lock().unwrap() = Some(credential.clone());
        Ok(())
    }
    fn clear(&self) -> PlaudResult<()> {
        *self.entry.lock().unwrap() = None;
        Ok(())
    }
}
