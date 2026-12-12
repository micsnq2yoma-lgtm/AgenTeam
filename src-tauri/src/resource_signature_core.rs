//! Shared verification for first-party downloadable resource manifests.
//!
//! Required context: specs/handoff/upstream_cdn_migration.md §2.
//! AgenTeam component publishing and AgenTeam application updates use separate
//! keys. Release builds trust the active compiled-in component key plus the
//! previous AgenTeam component key during key rotation so already-published
//! components remain verifiable; the former upstream publisher key is not
//! trusted. Unit-test builds additionally trust a test-only key so fixtures
//! never need the production private key.

use base64::{engine::general_purpose, Engine as _};
use minisign_verify::{PublicKey, Signature};

const COMPONENT_MINISIGN_PUBKEY: &str = include_str!("../component-resources.pub");

/// Previous AgenTeam component publisher key (minisign key id B96CBCECCBDAC1C3).
/// Kept trusted alongside `COMPONENT_MINISIGN_PUBKEY` during rotation so existing
/// first-party R2 components (e.g. CLIProxy and earlier Managed Codex sets) keep
/// verifying cleanly. Never overlaps with the desktop updater key.
const PREVIOUS_COMPONENT_MINISIGN_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEI5NkNCQ0VDQ0JEQUMxQzMKUldURHdkckw3THhzdVpyc1VVeXh4anhZQXM0YmVpa0xvMjcyUExtMGxGMXd5MVdSVEpxSVJDUDQK";

#[cfg(test)]
const TEST_COMPONENT_MINISIGN_PUBKEY: &str =
    include_str!("cliproxy/fixtures/component-test-key.pub");

#[cfg(not(test))]
const TRUSTED_COMPONENT_KEYS: &[&str] = &[
    COMPONENT_MINISIGN_PUBKEY,
    PREVIOUS_COMPONENT_MINISIGN_PUBKEY,
];
#[cfg(test)]
const TRUSTED_COMPONENT_KEYS: &[&str] = &[
    COMPONENT_MINISIGN_PUBKEY,
    PREVIOUS_COMPONENT_MINISIGN_PUBKEY,
    TEST_COMPONENT_MINISIGN_PUBKEY,
];

fn decode_base64_text(value: &str, label: &str) -> Result<String, String> {
    let bytes = general_purpose::STANDARD
        .decode(value.trim())
        .map_err(|error| format!("invalid {label} base64: {error}"))?;
    String::from_utf8(bytes).map_err(|error| format!("invalid {label} UTF-8: {error}"))
}

fn decode_public_key(value: &str) -> Result<PublicKey, String> {
    let decoded = decode_base64_text(value, "public key")?;
    PublicKey::decode(&decoded).map_err(|error| format!("invalid minisign public key: {error}"))
}

/// Every component key this build trusts (active + previous rotation key outside unit tests).
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn public_keys() -> Result<Vec<PublicKey>, String> {
    TRUSTED_COMPONENT_KEYS.iter().map(|key| decode_public_key(key)).collect()
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn signature(value: &str, label: &str) -> Result<Signature, String> {
    let decoded = decode_base64_text(value, label)?;
    Signature::decode(&decoded).map_err(|error| format!("invalid {label}: {error}"))
}

/// Key number of the retired upstream publisher (minisign key id F7FD9B23118E82E9).
/// It is never trusted; owners use it only to recognise records persisted before
/// the trust-root rotation so they can be retired instead of failing forever.
const RETIRED_UPSTREAM_KEY_NUM: [u8; 8] = [233, 130, 142, 17, 35, 155, 253, 247];

/// True when a Tauri-wrapped minisign signature names the retired upstream key.
/// This reads the key id only and proves nothing about authenticity.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn names_retired_upstream_key(signature_value: &str) -> bool {
    let Ok(text) = decode_base64_text(signature_value, "signature") else {
        return false;
    };
    let Some(line) = text.lines().nth(1) else {
        return false;
    };
    general_purpose::STANDARD
        .decode(line.trim())
        .is_ok_and(|bytes| bytes.len() >= 10 && bytes[2..10] == RETIRED_UPSTREAM_KEY_NUM)
}

pub(crate) fn verify_minisign_bytes(
    bytes: &[u8],
    signature_value: &str,
    label: &str,
) -> Result<(), String> {
    let mut last_error = format!("{label} signature mismatch: no trusted key");
    for key in TRUSTED_COMPONENT_KEYS {
        match verify_with_key(bytes, signature_value, key, label) {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

pub(crate) fn verify_with_key(bytes: &[u8], signature_value: &str, key: &str, label: &str) -> Result<(), String> {
    let key = decode_base64_text(key, "public key")?;
    let public_key = PublicKey::decode(&key).map_err(|e| format!("Invalid {label} public key: {e}"))?;
    let signature = signature(signature_value, label)?;
    public_key
        .verify(bytes, &signature, true)
        .map_err(|error| format!("{label} signature mismatch: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::Path};

    #[test]
    fn component_and_desktop_updates_use_separate_publishers() {
        let conf_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json");
        let content = fs::read_to_string(conf_path).expect("tauri.conf.json");
        let json: serde_json::Value = serde_json::from_str(&content).expect("valid tauri config");
        let updater_pubkey = json
            .get("plugins")
            .and_then(|value| value.get("updater"))
            .and_then(|value| value.get("pubkey"))
            .and_then(|value| value.as_str())
            .expect("updater pubkey");
        assert_ne!(updater_pubkey, COMPONENT_MINISIGN_PUBKEY.trim());
        assert_ne!(updater_pubkey, PREVIOUS_COMPONENT_MINISIGN_PUBKEY.trim());
        assert_ne!(updater_pubkey, TEST_COMPONENT_MINISIGN_PUBKEY.trim());
        assert_ne!(
            COMPONENT_MINISIGN_PUBKEY.trim(),
            PREVIOUS_COMPONENT_MINISIGN_PUBKEY.trim()
        );
        assert_ne!(COMPONENT_MINISIGN_PUBKEY.trim(), TEST_COMPONENT_MINISIGN_PUBKEY.trim());
    }

    #[test]
    fn release_trust_root_contains_active_and_previous_component_keys() {
        let active_key = decode_base64_text(COMPONENT_MINISIGN_PUBKEY, "public key").unwrap();
        let previous_key =
            decode_base64_text(PREVIOUS_COMPONENT_MINISIGN_PUBKEY, "public key").unwrap();
        assert!(active_key.contains("minisign public key: 785311721CA0EAEE"));
        assert!(previous_key.contains("minisign public key: B96CBCECCBDAC1C3"));
        assert_eq!(TRUSTED_COMPONENT_KEYS[0], COMPONENT_MINISIGN_PUBKEY);
        assert_eq!(TRUSTED_COMPONENT_KEYS[1], PREVIOUS_COMPONENT_MINISIGN_PUBKEY);
        assert_eq!(
            public_keys().unwrap().len(),
            3,
            "active key + previous rotation key + unit-test key only"
        );
    }

    #[test]
    fn manifests_signed_by_the_former_upstream_key_are_rejected() {
        let json = include_str!("cliproxy/fixtures/upstream-signed-manifest.json");
        let signature = include_str!("cliproxy/fixtures/upstream-signed-manifest.json.sig");
        assert!(verify_minisign_bytes(json.as_bytes(), signature.trim(), "probe").is_err());
        assert!(names_retired_upstream_key(signature));
        let current = include_str!("cliproxy/fixtures/internal-manifest.json.sig");
        assert!(!names_retired_upstream_key(current));
        assert!(!names_retired_upstream_key("not base64"));
    }
}
