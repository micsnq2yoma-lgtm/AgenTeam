//! Persistent Ed25519 device key pair for Hub anti-abuse Device PoP.
//!
//! Stored in the OS keychain under `AgenTeam.Hub.DeviceKey.v1`, keyed by the
//! Hub base URL. Tests inject [`MemoryDeviceKeyStore`] so they never touch the
//! real keychain.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ed25519_dalek::{Signer, SigningKey};
use zeroize::Zeroizing;

use super::store::VaultUnavailable;

const KEYCHAIN_DEVICE_KEY_SERVICE: &str = "AgenTeam.Hub.DeviceKey.v1";

pub trait DeviceKeyStore: Send + Sync {
    fn load_or_create(&self, key: &str) -> Result<SigningKey, VaultUnavailable>;
}

pub struct OsKeychainDeviceKeyStore;

impl OsKeychainDeviceKeyStore {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn entry(key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        #[cfg(target_os = "macos")]
        let builder = keyring::macos::default_credential_builder();
        #[cfg(target_os = "windows")]
        let builder = keyring::windows::default_credential_builder();
        #[cfg(target_os = "linux")]
        let builder = keyring::secret_service::default_credential_builder();
        let credential = builder
            .build(None, KEYCHAIN_DEVICE_KEY_SERVICE, key)
            .map_err(|_| VaultUnavailable)?;
        Ok(keyring::Entry::new_with_credential(credential))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    fn entry(_key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        Err(VaultUnavailable)
    }
}

/// Generates a 32-byte Ed25519 secret seed from the OS CSPRNG via `uuid::Uuid::new_v4`.
pub fn generate_signing_key() -> SigningKey {
    let mut seed = Zeroizing::new([0u8; 32]);
    let a = uuid::Uuid::new_v4();
    let b = uuid::Uuid::new_v4();
    seed[..16].copy_from_slice(a.as_bytes());
    seed[16..].copy_from_slice(b.as_bytes());
    SigningKey::from_bytes(&seed)
}

impl DeviceKeyStore for OsKeychainDeviceKeyStore {
    fn load_or_create(&self, key: &str) -> Result<SigningKey, VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            if let Some(bytes) = crate::qa_sandbox::vault_get_bytes(KEYCHAIN_DEVICE_KEY_SERVICE, key)
                .map_err(|_| VaultUnavailable)?
            {
                let bytes = Zeroizing::new(bytes);
                if bytes.len() == 32 {
                    let mut raw = Zeroizing::new([0u8; 32]);
                    raw.copy_from_slice(&bytes);
                    return Ok(SigningKey::from_bytes(&raw));
                }
            }
            let signing_key = generate_signing_key();
            let secret_bytes = Zeroizing::new(signing_key.to_bytes());
            crate::qa_sandbox::vault_set_bytes(
                KEYCHAIN_DEVICE_KEY_SERVICE,
                key,
                secret_bytes.as_slice(),
            )
            .map_err(|_| VaultUnavailable)?;
            return Ok(signing_key);
        }
        let entry = Self::entry(key)?;
        match entry.get_secret() {
            Ok(bytes) => {
                let bytes = Zeroizing::new(bytes);
                if bytes.len() == 32 {
                    let mut raw = Zeroizing::new([0u8; 32]);
                    raw.copy_from_slice(&bytes);
                    return Ok(SigningKey::from_bytes(&raw));
                }
            }
            Err(keyring::Error::NoEntry) => {}
            Err(_) => return Err(VaultUnavailable),
        }
        let signing_key = generate_signing_key();
        let secret_bytes = Zeroizing::new(signing_key.to_bytes());
        entry
            .set_secret(secret_bytes.as_slice())
            .map_err(|_| VaultUnavailable)?;
        Ok(signing_key)
    }
}

pub fn public_key_b64(key: &SigningKey) -> String {
    URL_SAFE_NO_PAD.encode(key.verifying_key().as_bytes())
}

pub fn challenge_signing_tag(purpose: &str) -> &'static str {
    match purpose {
        "delete_account" => "hub-delete-v1",
        _ => "hub-send-v1",
    }
}

pub fn challenge_signing_message(
    purpose: &str,
    challenge_id: &str,
    kind: &str,
    normalized_identifier: &str,
    counter: u64,
) -> String {
    let tag = challenge_signing_tag(purpose);
    format!("{tag}\n{challenge_id}\n{kind}\n{normalized_identifier}\n{counter}")
}

pub fn sign_challenge(
    key: &SigningKey,
    purpose: &str,
    challenge_id: &str,
    kind: &str,
    normalized_identifier: &str,
    counter: u64,
) -> String {
    let msg = challenge_signing_message(
        purpose,
        challenge_id,
        kind,
        normalized_identifier,
        counter,
    );
    let sig = key.sign(msg.as_bytes());
    URL_SAFE_NO_PAD.encode(sig.to_bytes())
}

/// Sign one Hub request's canonical string (Device PoP, ISS-008 §3).
pub fn sign_request(key: &SigningKey, canonical: &str) -> String {
    URL_SAFE_NO_PAD.encode(key.sign(canonical.as_bytes()).to_bytes())
}

#[cfg(test)]
pub fn verify_challenge(
    pubkey_b64: &str,
    purpose: &str,
    challenge_id: &str,
    kind: &str,
    normalized_identifier: &str,
    counter: u64,
    sig_b64: &str,
) -> bool {
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    let Ok(pk_bytes) = URL_SAFE_NO_PAD.decode(pubkey_b64) else {
        return false;
    };
    let Ok(pk_arr): Result<[u8; 32], _> = pk_bytes.try_into() else {
        return false;
    };
    let Ok(vk) = VerifyingKey::from_bytes(&pk_arr) else {
        return false;
    };
    let Ok(sig_bytes) = URL_SAFE_NO_PAD.decode(sig_b64) else {
        return false;
    };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let sig = Signature::from_bytes(&sig_arr);
    let msg = challenge_signing_message(
        purpose,
        challenge_id,
        kind,
        normalized_identifier,
        counter,
    );
    vk.verify(msg.as_bytes(), &sig).is_ok()
}

#[cfg(test)]
#[derive(Default)]
pub struct MemoryDeviceKeyStore {
    pub keys: std::sync::Mutex<std::collections::HashMap<String, [u8; 32]>>,
    pub fail: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl DeviceKeyStore for MemoryDeviceKeyStore {
    fn load_or_create(&self, key: &str) -> Result<SigningKey, VaultUnavailable> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(VaultUnavailable);
        }
        let mut map = self.keys.lock().unwrap();
        if let Some(bytes) = map.get(key) {
            return Ok(SigningKey::from_bytes(bytes));
        }
        let signing_key = generate_signing_key();
        map.insert(key.to_string(), signing_key.to_bytes());
        Ok(signing_key)
    }
}
