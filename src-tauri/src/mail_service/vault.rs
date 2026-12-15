//! Credential storage for mail accounts: the OS keychain only.
//!
//! Passwords, authorization codes and OAuth tokens never touch `config.json`,
//! environment variables, workspaces, logs or error text. Production uses the
//! OS keychain built per platform without keyring's process-global default
//! (the same construction as the Hub account and Agent network identity
//! stores); tests use [`MemoryVault`].

use std::fmt;

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

const KEYCHAIN_SERVICE: &str = "AgenTeam.Mail.v1";

/// What an account authenticates with. Serialized as JSON into one keychain
/// entry, so OAuth fields can be added later without a new storage shape.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MailSecret {
    Password {
        value: String,
    },
    #[serde(rename = "oauth")]
    OAuth {
        refresh_token: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        access_token: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        access_expires_at_ms: Option<u64>,
    },
}

impl fmt::Debug for MailSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print a credential, not even through `{:?}` in a log line.
        match self {
            MailSecret::Password { .. } => f.write_str("MailSecret::Password(<redacted>)"),
            MailSecret::OAuth { .. } => f.write_str("MailSecret::OAuth(<redacted>)"),
        }
    }
}

impl Drop for MailSecret {
    fn drop(&mut self) {
        match self {
            MailSecret::Password { value } => value.zeroize(),
            MailSecret::OAuth {
                refresh_token,
                access_token,
                ..
            } => {
                refresh_token.zeroize();
                if let Some(token) = access_token {
                    token.zeroize();
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultUnavailable;

/// Secret storage keyed by the account's stable id (not its display name, so a
/// rename never orphans a keychain entry).
pub trait MailVault: Send + Sync {
    fn load(&self, account_id: &str) -> Result<Option<MailSecret>, VaultUnavailable>;
    fn save(&self, account_id: &str, secret: &MailSecret) -> Result<(), VaultUnavailable>;
    fn delete(&self, account_id: &str) -> Result<(), VaultUnavailable>;
}

fn entry_key(account_id: &str) -> String {
    format!("account:{account_id}")
}

pub struct OsKeychainVault;

impl OsKeychainVault {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn entry(account_id: &str) -> Result<keyring::Entry, VaultUnavailable> {
        #[cfg(target_os = "macos")]
        let builder = keyring::macos::default_credential_builder();
        #[cfg(target_os = "windows")]
        let builder = keyring::windows::default_credential_builder();
        #[cfg(target_os = "linux")]
        let builder = keyring::secret_service::default_credential_builder();
        let credential = builder
            .build(None, KEYCHAIN_SERVICE, &entry_key(account_id))
            .map_err(|_| VaultUnavailable)?;
        Ok(keyring::Entry::new_with_credential(credential))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    fn entry(_account_id: &str) -> Result<keyring::Entry, VaultUnavailable> {
        Err(VaultUnavailable)
    }
}

impl MailVault for OsKeychainVault {
    fn load(&self, account_id: &str) -> Result<Option<MailSecret>, VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            let key = entry_key(account_id);
            let Some(bytes) = crate::qa_sandbox::vault_get_bytes(KEYCHAIN_SERVICE, &key)
                .map_err(|_| VaultUnavailable)?
            else {
                return Ok(None);
            };
            let bytes = Zeroizing::new(bytes);
            return Ok(serde_json::from_slice(&bytes).ok());
        }
        match Self::entry(account_id)?.get_secret() {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                // A corrupt entry is treated as absent: the user re-enters it.
                Ok(serde_json::from_slice(&bytes).ok())
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(VaultUnavailable),
        }
    }

    fn save(&self, account_id: &str, secret: &MailSecret) -> Result<(), VaultUnavailable> {
        let bytes = Zeroizing::new(serde_json::to_vec(secret).map_err(|_| VaultUnavailable)?);
        if crate::qa_sandbox::is_qa_sandbox() {
            let key = entry_key(account_id);
            return crate::qa_sandbox::vault_set_bytes(KEYCHAIN_SERVICE, &key, &bytes)
                .map_err(|_| VaultUnavailable);
        }
        Self::entry(account_id)?
            .set_secret(&bytes)
            .map_err(|_| VaultUnavailable)
    }

    fn delete(&self, account_id: &str) -> Result<(), VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            let key = entry_key(account_id);
            return crate::qa_sandbox::vault_delete(KEYCHAIN_SERVICE, &key)
                .map_err(|_| VaultUnavailable);
        }
        match Self::entry(account_id)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultUnavailable),
        }
    }
}

/// In-memory vault for tests; `fail` simulates a locked or missing keychain.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryVault {
    pub entries: std::sync::Mutex<std::collections::HashMap<String, MailSecret>>,
    pub fail: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl MemoryVault {
    fn check(&self) -> Result<(), VaultUnavailable> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            Err(VaultUnavailable)
        } else {
            Ok(())
        }
    }
}

#[cfg(test)]
impl MailVault for MemoryVault {
    fn load(&self, account_id: &str) -> Result<Option<MailSecret>, VaultUnavailable> {
        self.check()?;
        Ok(self.entries.lock().unwrap().get(account_id).cloned())
    }

    fn save(&self, account_id: &str, secret: &MailSecret) -> Result<(), VaultUnavailable> {
        self.check()?;
        self.entries
            .lock()
            .unwrap()
            .insert(account_id.to_string(), secret.clone());
        Ok(())
    }

    fn delete(&self, account_id: &str) -> Result<(), VaultUnavailable> {
        self.check()?;
        self.entries.lock().unwrap().remove(account_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_output_never_contains_the_credential() {
        let password = MailSecret::Password {
            value: "hunter2-secret".into(),
        };
        let oauth = MailSecret::OAuth {
            refresh_token: "refresh-secret".into(),
            access_token: Some("access-secret".into()),
            access_expires_at_ms: Some(1),
        };
        for secret in [&password, &oauth] {
            let text = format!("{secret:?}");
            assert!(!text.contains("secret"), "{text}");
            assert!(text.contains("redacted"));
        }
    }

    #[test]
    fn secret_round_trips_through_json_and_oauth_fields_are_optional() {
        let secret = MailSecret::Password { value: "pw".into() };
        let json = serde_json::to_string(&secret).unwrap();
        assert_eq!(json, r#"{"kind":"password","value":"pw"}"#);
        assert_eq!(serde_json::from_str::<MailSecret>(&json).unwrap(), secret);
        // The tag spelling is part of the stored format; pin it.
        let oauth: MailSecret =
            serde_json::from_str(r#"{"kind":"oauth","refresh_token":"r"}"#).unwrap();
        assert!(matches!(
            oauth,
            MailSecret::OAuth {
                access_token: None,
                access_expires_at_ms: None,
                ..
            }
        ));
    }

    #[test]
    fn keychain_entries_are_keyed_by_account_id() {
        assert_eq!(entry_key("abc"), "account:abc");
    }
}
