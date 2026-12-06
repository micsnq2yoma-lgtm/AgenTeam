//! Transparent Proof-of-Work challenge solver for Hub auth send endpoints.
//!
//! Protocol (ISS-004 §1.2):
//! 1. Request `POST /v1/auth/challenge` with `{ purpose, kind, target_sha256, device_pubkey }`.
//! 2. Solve `SHA-256("{challenge_id}:{counter}")` with leading zero bits `>= difficulty`
//!    on a blocking worker thread (`tokio::task::spawn_blocking`).
//! 3. Sign `"hub-send-v1\n{challenge_id}\n{kind}\n{identifier}\n{counter}"` with
//!    the persistent OS Keychain Ed25519 device key.

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::types::HubAccountError;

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

pub fn target_sha256_hex(identifier: &str) -> String {
    let normalized = identifier.trim().to_ascii_lowercase();
    let digest: [u8; 32] = Sha256::digest(normalized.as_bytes()).into();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}
