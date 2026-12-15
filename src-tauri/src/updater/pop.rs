//! `AT-UPD-POP-1` device-key request signing.
//!
//! Contract: specs/tech_docs/iss023-desktop-beta-channel.md §2.
//! The production private key lives only in the existing Hub device identity
//! keychain (`AgenTeam.Hub.DeviceKey.v1`); the deterministic seed below is
//! compiled exclusively into tests.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};

pub const POP_VERSION: &str = "AT-UPD-POP-1";

pub const HEADER_AUTHORIZATION: &str = "Authorization";
pub const HEADER_DEVICE_ID: &str = "X-AgenTeam-Device-Id";
pub const HEADER_POP_VERSION: &str = "X-AgenTeam-Pop-Version";
pub const HEADER_POP_PURPOSE: &str = "X-AgenTeam-Pop-Purpose";
pub const HEADER_TIMESTAMP: &str = "X-AgenTeam-Timestamp";
pub const HEADER_NONCE: &str = "X-AgenTeam-Nonce";
pub const HEADER_SIGNATURE: &str = "X-AgenTeam-Signature";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PopPurpose {
    Eligibility,
    BetaCheck,
    AuthorizeInstall,
}

impl PopPurpose {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Eligibility => "eligibility",
            Self::BetaCheck => "beta-check",
            Self::AuthorizeInstall => "authorize-install",
        }
    }
}

/// Lowercase SHA-256 hex digest of the request body's raw bytes.
pub fn body_sha256_hex(body: &[u8]) -> String {
    let digest = Sha256::digest(body);
    let mut output = String::with_capacity(digest.len() * 2);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

/// 16 random bytes rendered as 32 lowercase hex characters (`^[0-9a-f]{16,64}$`).
pub fn generate_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub fn is_valid_nonce(nonce: &str) -> bool {
    (16..=64).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Ed25519 signature in unpadded Base64url, decoding to exactly 64 bytes.
pub fn is_valid_signature_format(signature: &str) -> bool {
    if signature.is_empty()
        || signature.contains('=')
        || signature.contains('+')
        || signature.contains('/')
        || !signature
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return false;
    }
    URL_SAFE_NO_PAD
        .decode(signature)
        .is_ok_and(|bytes| bytes.len() == 64)
}

/// Build the eight-line canonical string (single `\n` separators, no trailing
/// newline). `path_and_query` must be the exact request-target on the wire.
pub fn canonical_string(
    method: &str,
    path_and_query: &str,
    timestamp: &str,
    nonce: &str,
    body_sha256_hex: &str,
    device_id: &str,
    purpose: PopPurpose,
) -> String {
    [
        POP_VERSION,
        method,
        path_and_query,
        timestamp,
        nonce,
        body_sha256_hex,
        device_id,
        purpose.as_str(),
    ]
    .join("\n")
}

/// Build the canonical string directly from the raw body bytes, returning the
/// canonical string and its computed SHA-256 hex digest.
pub fn canonical_string_for_body(
    method: &str,
    path_and_query: &str,
    timestamp: &str,
    nonce: &str,
    body: &[u8],
    device_id: &str,
    purpose: PopPurpose,
) -> (String, String) {
    let digest = body_sha256_hex(body);
    let canonical = canonical_string(
        method,
        path_and_query,
        timestamp,
        nonce,
        &digest,
        device_id,
        purpose,
    );
    (canonical, digest)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopHeaders {
    pub authorization: String,
    pub device_id: String,
    pub pop_version: String,
    pub pop_purpose: String,
    pub timestamp: String,
    pub nonce: String,
    pub signature: String,
}

impl PopHeaders {
    pub fn new(
        access_token: &str,
        device_id: &str,
        purpose: PopPurpose,
        timestamp: &str,
        nonce: &str,
        signature: &str,
    ) -> Self {
        Self {
            authorization: format!("Bearer {access_token}"),
            device_id: device_id.to_string(),
            pop_version: POP_VERSION.to_string(),
            pop_purpose: purpose.as_str().to_string(),
            timestamp: timestamp.to_string(),
            nonce: nonce.to_string(),
            signature: signature.to_string(),
        }
    }

    /// All seven signed/auth request headers in contract order.
    pub fn pairs(&self) -> [(&'static str, &str); 7] {
        [
            (HEADER_AUTHORIZATION, self.authorization.as_str()),
            (HEADER_DEVICE_ID, self.device_id.as_str()),
            (HEADER_POP_VERSION, self.pop_version.as_str()),
            (HEADER_POP_PURPOSE, self.pop_purpose.as_str()),
            (HEADER_TIMESTAMP, self.timestamp.as_str()),
            (HEADER_NONCE, self.nonce.as_str()),
            (HEADER_SIGNATURE, self.signature.as_str()),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey, VerifyingKey};

    const TEST_SEED_HEX: &str = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
    const TEST_PUBLIC_RAW_HEX: &str =
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
    const TEST_PUBLIC_B64URL: &str = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
    const TEST_DEVICE_ID: &str = "11111111-2222-4333-8444-555555555555";

    fn decode_lower_hex(value: &str) -> Vec<u8> {
        assert_eq!(value.len() % 2, 0);
        let mut bytes = Vec::with_capacity(value.len() / 2);
        for pair in value.as_bytes().chunks(2) {
            let hi = (pair[0] as char).to_digit(16).expect("hex hi") as u8;
            let lo = (pair[1] as char).to_digit(16).expect("hex lo") as u8;
            bytes.push((hi << 4) | lo);
        }
        bytes
    }

    fn test_signing_key() -> SigningKey {
        let seed_bytes = decode_lower_hex(TEST_SEED_HEX);
        let seed: [u8; 32] = seed_bytes.as_slice().try_into().expect("32-byte seed");
        SigningKey::from_bytes(&seed)
    }

    fn sign_b64url(key: &SigningKey, canonical: &str) -> String {
        URL_SAFE_NO_PAD.encode(key.sign(canonical.as_bytes()).to_bytes())
    }

    #[test]
    fn test_key_matches_contract_fixture() {
        let key = test_signing_key();
        let public = key.verifying_key();
        let raw_hex: String = public
            .to_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(raw_hex, TEST_PUBLIC_RAW_HEX);
        assert_eq!(URL_SAFE_NO_PAD.encode(public.to_bytes()), TEST_PUBLIC_B64URL);
    }

    #[test]
    fn vector_v1_beta_check_canonical_and_signature() {
        let key = test_signing_key();
        let path = "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14";
        let (canonical, body_hash) = canonical_string_for_body(
            "GET",
            path,
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            b"",
            TEST_DEVICE_ID,
            PopPurpose::BetaCheck,
        );
        assert_eq!(
            body_hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let expected_canonical = [
            "AT-UPD-POP-1",
            "GET",
            "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14",
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "11111111-2222-4333-8444-555555555555",
            "beta-check",
        ]
        .join("\n");
        assert_eq!(canonical, expected_canonical);
        assert_eq!(canonical.len(), 243, "contract vector V1 is 243 UTF-8 bytes");
        assert!(!canonical.ends_with('\n'));

        let signature = sign_b64url(&key, &canonical);
        assert_eq!(
            signature,
            "nEJtKBOVMglp2zG7Rs6mL4EK_DuXyB1UPhRF__ky5wcrZjNTIR9iJZsahT1u-LpfCKpVsdrBoyG0gCyiwW9FCQ"
        );
        let expected_hex = "9c426d281395320969db31bb46cea62f810afc3b97c81d543e1445fff932e7072b663353211f62259b1a853d6ef8ba5f08aa55b1dac1a321b4802ca2c16f4509";
        let actual_hex: String = URL_SAFE_NO_PAD
            .decode(&signature)
            .unwrap()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(actual_hex, expected_hex);
        assert!(is_valid_signature_format(&signature));

        let headers = PopHeaders::new(
            "session_token",
            TEST_DEVICE_ID,
            PopPurpose::BetaCheck,
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            &signature,
        );
        let pairs = headers.pairs();
        assert_eq!(pairs[0], ("Authorization", "Bearer session_token"));
        assert_eq!(pairs[1], ("X-AgenTeam-Device-Id", TEST_DEVICE_ID));
        assert_eq!(pairs[2], ("X-AgenTeam-Pop-Version", "AT-UPD-POP-1"));
        assert_eq!(pairs[3], ("X-AgenTeam-Pop-Purpose", "beta-check"));
        assert_eq!(pairs[4], ("X-AgenTeam-Timestamp", "1797310800"));
        assert_eq!(pairs[5], ("X-AgenTeam-Nonce", "0123456789abcdef0123456789abcdef"));
        assert_eq!(pairs[6], ("X-AgenTeam-Signature", signature.as_str()));

        // Server-side style verification with the RFC 8032 test public key.
        let public_bytes = decode_lower_hex(TEST_PUBLIC_RAW_HEX);
        let public_array: [u8; 32] = public_bytes.as_slice().try_into().unwrap();
        let verifying = VerifyingKey::from_bytes(&public_array).unwrap();
        let sig_bytes = URL_SAFE_NO_PAD.decode(&signature).unwrap();
        let sig = ed25519_dalek::Signature::from_slice(&sig_bytes).unwrap();
        verifying.verify_strict(canonical.as_bytes(), &sig).unwrap();
    }

    #[test]
    fn vector_v2_authorize_install_canonical_and_signature() {
        let key = test_signing_key();
        let body = r#"{"release_id":"rel_01j9z3k4m5n6p7q8r9s0t1u2v3","target":"windows-x86_64","version":"0.8.16","sha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}"#;
        assert_eq!(body.len(), 168, "contract vector V2 body is 168 UTF-8 bytes");
        let (canonical, body_hash) = canonical_string_for_body(
            "POST",
            "/v1/desktop-updates/beta/authorize-install",
            "1797310805",
            "fedcba9876543210fedcba9876543210",
            body.as_bytes(),
            TEST_DEVICE_ID,
            PopPurpose::AuthorizeInstall,
        );
        assert_eq!(
            body_hash,
            "ff01053e2353fcf491adf9e6f3a51fca2d5977c7893530d74dc636f7c6815080"
        );
        let expected_canonical = [
            "AT-UPD-POP-1",
            "POST",
            "/v1/desktop-updates/beta/authorize-install",
            "1797310805",
            "fedcba9876543210fedcba9876543210",
            "ff01053e2353fcf491adf9e6f3a51fca2d5977c7893530d74dc636f7c6815080",
            "11111111-2222-4333-8444-555555555555",
            "authorize-install",
        ]
        .join("\n");
        assert_eq!(canonical, expected_canonical);
        assert_eq!(canonical.len(), 224, "contract vector V2 is 224 UTF-8 bytes");
        assert!(!canonical.ends_with('\n'));

        let signature = sign_b64url(&key, &canonical);
        assert_eq!(
            signature,
            "GT2Jf372kTm7jJ8F-_ftE0ABotcU3F1MrIJjHrlZqWvFVL6KbDweM1FAJ8EIAvPsy7AziTyUYgPSrQNSv5EABQ"
        );
        let expected_hex = "193d897f7ef69139bb8c9f05fbf7ed134001a2d714dc5d4cac82631eb959a96bc554be8a6c3c1e33514027c10802f3eccbb033893c946203d2ad0352bf910005";
        let actual_hex: String = URL_SAFE_NO_PAD
            .decode(&signature)
            .unwrap()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(actual_hex, expected_hex);
        assert_eq!(
            POP_VERSION,
            "AT-UPD-POP-1",
            "canonical line 1 is the fixed protocol version"
        );
    }

    #[test]
    fn tampering_or_malformed_signatures_are_rejected() {
        assert!(!is_valid_signature_format("abc="));
        assert!(!is_valid_signature_format("abc+def/ghi"));
        assert!(!is_valid_signature_format("short"));
        assert!(!is_valid_signature_format("not-base64!"));
        let signature = "nEJtKBOVMglp2zG7Rs6mL4EK_DuXyB1UPhRF__ky5wcrZjNTIR9iJZsahT1u-LpfCKpVsdrBoyG0gCyiwW9FCQ";
        assert!(is_valid_signature_format(signature));
        assert!(!is_valid_signature_format(&format!("{signature}=")));
        assert!(!is_valid_signature_format(&signature[..signature.len() - 1]));

        let nonce = generate_nonce();
        assert_eq!(nonce.len(), 32);
        assert!(is_valid_nonce(&nonce));
        assert!(!is_valid_nonce("XYZ0123456789abcdef"));
        assert!(!is_valid_nonce("short"));
        assert_ne!(generate_nonce(), generate_nonce());

        let original = canonical_string(
            "GET",
            "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14",
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            TEST_DEVICE_ID,
            PopPurpose::BetaCheck,
        );
        let changed_path = canonical_string(
            "GET",
            "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.15",
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            TEST_DEVICE_ID,
            PopPurpose::BetaCheck,
        );
        assert_ne!(original, changed_path);
        let expired = canonical_string(
            "GET",
            "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14",
            "1797310499",
            "0123456789abcdef0123456789abcdef",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            TEST_DEVICE_ID,
            PopPurpose::BetaCheck,
        );
        assert_ne!(original, expired);
        let wrong_purpose = canonical_string(
            "GET",
            "/v1/desktop-updates/beta/latest/windows-x86_64?current_version=0.8.14",
            "1797310800",
            "0123456789abcdef0123456789abcdef",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            TEST_DEVICE_ID,
            PopPurpose::Eligibility,
        );
        assert_ne!(original, wrong_purpose);
    }
}
