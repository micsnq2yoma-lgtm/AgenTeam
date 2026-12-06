//! Transparent Proof-of-Work challenge solver for Hub auth send endpoints.
//!
//! Protocol (ISS-004 §1.2):
//! 1. Request `POST /v1/auth/challenge` with `{ purpose, kind, target_sha256, device_pubkey }`.
//! 2. Solve `SHA-256("{challenge_id}:{counter}")` with leading zero bits `>= difficulty`
//!    on a blocking worker thread (`tokio::task::spawn_blocking`).
//! 3. Sign `"{tag}\n{challenge_id}\n{kind}\n{normalized_identifier}\n{counter}"`
//!    (`hub-send-v1` for `send_code`, `hub-delete-v1` for `delete_account`) with
//!    the persistent OS Keychain Ed25519 device key.

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::types::{HubAccountError, LoginKind};

/// Defensive upper bound matching Hub schema (`CHECK (difficulty BETWEEN 8 AND 28)`).
pub const MAX_POW_DIFFICULTY: u8 = 28;

#[derive(Debug, Clone, Deserialize)]
pub struct WireChallengeResponse {
    pub challenge_id: String,
    #[serde(default)]
    pub difficulty: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SolvedChallenge {
    pub challenge_id: String,
    pub counter: u64,
    pub device_pubkey: String,
    pub device_sig: String,
}

pub fn leading_zero_bits(digest: &[u8; 32]) -> u8 {
    let mut total: u8 = 0;
    for &byte in digest {
        if byte == 0 {
            total = total.saturating_add(8);
        } else {
            total = total.saturating_add(byte.leading_zeros() as u8);
            break;
        }
    }
    total
}

pub fn verify_pow(challenge_id: &str, counter: u64, difficulty: u8) -> bool {
    let mut hasher = Sha256::new();
    hasher.update(challenge_id.as_bytes());
    hasher.update(b":");
    hasher.update(counter.to_string().as_bytes());
    let digest: [u8; 32] = hasher.finalize().into();
    leading_zero_bits(&digest) >= difficulty
}

pub fn solve_pow(challenge_id: &str, difficulty: u8) -> Result<u64, HubAccountError> {
    if difficulty > MAX_POW_DIFFICULTY {
        return Err(HubAccountError::new(
            "invalid_challenge",
            "服务端验证难度超出安全上限",
        ));
    }
    if difficulty == 0 {
        return Ok(0);
    }
    let mut prefix = Sha256::new();
    prefix.update(challenge_id.as_bytes());
    prefix.update(b":");

    for counter in 0u64.. {
        let mut hasher = prefix.clone();
        hasher.update(counter.to_string().as_bytes());
        let digest: [u8; 32] = hasher.finalize().into();
        if leading_zero_bits(&digest) >= difficulty {
            return Ok(counter);
        }
    }
    Err(HubAccountError::new(
        "invalid_challenge",
        "未能完成安全校验，请重试",
    ))
}

pub async fn solve_pow_async(challenge_id: String, difficulty: u8) -> Result<u64, HubAccountError> {
    tokio::task::spawn_blocking(move || solve_pow(&challenge_id, difficulty))
        .await
        .map_err(|_| HubAccountError::new("internal", "安全校验计算被中断"))?
}

fn is_mainland_mobile(national: &str) -> bool {
    let b = national.as_bytes();
    b.len() == 11
        && b[0] == b'1'
        && (b'3'..=b'9').contains(&b[1])
        && b.iter().all(u8::is_ascii_digit)
}

fn normalize_mainland_phone(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > 32 {
        return None;
    }
    let mut international = false;
    let mut digits = String::with_capacity(raw.len());
    for (i, c) in raw.chars().enumerate() {
        match c {
            '+' if i == 0 => international = true,
            '0'..='9' => digits.push(c),
            ' ' | '-' | '(' | ')' | '.' => {}
            _ => return None,
        }
    }
    if !international {
        if let Some(rest) = digits.strip_prefix("00") {
            digits = rest.to_string();
            international = true;
        }
    }
    let national = if international {
        digits.strip_prefix("86")?
    } else if digits.len() == 13 && digits.starts_with("86") {
        &digits[2..]
    } else {
        digits.as_str()
    };
    if is_mainland_mobile(national) {
        Some(format!("+86{national}"))
    } else {
        None
    }
}

/// Normalize a phone or email identifier identically to Hub's `identity.rs` so
/// `target_sha256` and Device PoP signatures match server-side verification.
pub fn normalize_challenge_identifier(kind: LoginKind, raw: &str) -> String {
    match kind {
        LoginKind::Sms => {
            normalize_mainland_phone(raw).unwrap_or_else(|| raw.trim().to_string())
        }
        LoginKind::Email => raw.trim().to_ascii_lowercase(),
    }
}

pub fn target_sha256_hex(normalized_identifier: &str) -> String {
    let digest: [u8; 32] = Sha256::digest(normalized_identifier.as_bytes()).into();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}
