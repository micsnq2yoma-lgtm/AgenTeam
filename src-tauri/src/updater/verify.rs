//! Minisign verification for updater artifacts with the configured updater key.
//!
//! Uses the shared key-parameterized verifier where the component helper
//! exports it (Windows/macOS) and an identical local implementation elsewhere
//! so cache verification compiles on every platform.

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub(super) fn verify_with_key(
    bytes: &[u8],
    signature_value: &str,
    key: &str,
    label: &str,
) -> Result<(), String> {
    crate::resource_signature::verify_with_key(bytes, signature_value, key, label)
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub(super) fn verify_with_key(
    bytes: &[u8],
    signature_value: &str,
    key: &str,
    label: &str,
) -> Result<(), String> {
    use base64::{engine::general_purpose, Engine as _};
    use minisign_verify::{PublicKey, Signature};

    fn decode_base64_text(value: &str, label: &str) -> Result<String, String> {
        let bytes = general_purpose::STANDARD
            .decode(value.trim())
            .map_err(|error| format!("invalid {label} base64: {error}"))?;
        String::from_utf8(bytes).map_err(|error| format!("invalid {label} UTF-8: {error}"))
    }

    let key = decode_base64_text(key, "public key")?;
    let public_key =
        PublicKey::decode(&key).map_err(|e| format!("Invalid {label} public key: {e}"))?;
    let signature_text = decode_base64_text(signature_value, label)?;
    let signature =
        Signature::decode(&signature_text).map_err(|error| format!("invalid {label}: {error}"))?;
    public_key
        .verify(bytes, &signature, true)
        .map_err(|error| format!("{label} signature mismatch: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_key_signature_and_bytes() {
        assert!(verify_with_key(b"bytes", "not-base64!", "not-base64!", "test").is_err());
    }
}
