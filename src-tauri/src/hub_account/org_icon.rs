//! Private organization icon cache (`ISS-029 7A`).
//!
//! Organization icons are fetched with the active Hub bearer token from
//! `GET /v1/teams/{team_id}/icon` (with optional `If-None-Match` negotiation).
//! Before writing to disk or returning to the Renderer, bytes are strictly
//! validated:
//! * Magic bytes must be PNG or WebP (SVG and any other format are rejected).
//! * Byte length must not exceed `MAX_ORG_ICON_BYTES` (128 KiB).
//! * SHA-256 of the raw bytes must match the team's declared `icon_sha256`.
//!
//! Cached files live under `<agenteam_data_dir>/hub-icon-cache/<issuer>/<user_hash>/<team_id>/<sha256>`,
//! automatically inheriting `--qa-sandbox` isolation via `app_dirs::agenteam_data_dir()`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use sha2::{Digest, Sha256};

/// Maximum accepted size for a downloaded organization icon (128 KiB).
pub const MAX_ORG_ICON_BYTES: usize = 128 * 1024;

/// Allowed official organization icon preset keys (`agenteam` frameless brand mark + 10 Lucide glyphs).
pub const ORG_ICON_PRESETS: &[&str] = &[
    "agenteam",
    "building",
    "hospital",
    "flask",
    "graduation",
    "briefcase",
    "shield",
    "globe",
    "cpu",
    "stethoscope",
    "sparkles",
];

pub fn default_cache_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| dir.join("hub-icon-cache"))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn valid_sha256(sha: &str) -> bool {
    sha.len() == 64 && sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn valid_team_id(team_id: &str) -> bool {
    !team_id.is_empty()
        && team_id.len() <= 128
        && team_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn normalize_icon_mode(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("none") => Some("none".to_string()),
        Some("preset") => Some("preset".to_string()),
        Some("uploaded") => Some("uploaded".to_string()),
        _ => None,
    }
}

pub fn normalize_icon_preset(raw: Option<&str>) -> Option<String> {
    let normalized = raw.map(str::trim).map(str::to_ascii_lowercase)?;
    ORG_ICON_PRESETS
        .contains(&normalized.as_str())
        .then_some(normalized)
}

pub fn normalize_icon_sha256(raw: Option<&str>) -> Option<String> {
    let normalized = raw.map(str::trim).map(str::to_ascii_lowercase)?;
    valid_sha256(&normalized).then_some(normalized)
}

pub fn normalize_icon_content_type(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("image/png") => Some("image/png".to_string()),
        Some("image/webp") => Some("image/webp".to_string()),
        _ => None,
    }
}

/// Strict magic-byte check: only PNG and WebP are allowed. SVG, JPEG, HTML and
/// all other formats are unconditionally rejected.
pub fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// Validate size, magic bytes and SHA-256 before caching or exposing to Renderer.
pub fn validate_bytes(bytes: &[u8], expected_sha256: &str) -> Option<&'static str> {
    if bytes.is_empty() || bytes.len() > MAX_ORG_ICON_BYTES {
        return None;
    }
    if !valid_sha256(expected_sha256) {
        return None;
    }
    let mime = sniff_mime(bytes)?;
    (sha256_hex(bytes) == expected_sha256).then_some(mime)
}

pub fn data_url(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() || bytes.len() > MAX_ORG_ICON_BYTES {
        return None;
    }
    let mime = sniff_mime(bytes)?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

fn issuer_segment(issuer_id: &str) -> String {
    let trimmed = issuer_id.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        trimmed.to_string()
    } else {
        sha256_hex(trimmed.as_bytes())
    }
}

fn user_hash(user_id: &str) -> Option<String> {
    let trimmed = user_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(sha256_hex(trimmed.as_bytes()))
}

fn issuer_dir(root: &Path, issuer_id: &str) -> PathBuf {
    root.join(issuer_segment(issuer_id))
}

fn user_dir(root: &Path, issuer_id: &str, user_id: &str) -> Option<PathBuf> {
    Some(issuer_dir(root, issuer_id).join(user_hash(user_id)?))
}

fn team_dir(root: &Path, issuer_id: &str, user_id: &str, team_id: &str) -> Option<PathBuf> {
    if !valid_team_id(team_id) {
        return None;
    }
    Some(user_dir(root, issuer_id, user_id)?.join(team_id))
}

pub fn icon_file_path(
    root: &Path,
    issuer_id: &str,
    user_id: &str,
    team_id: &str,
    sha256: &str,
) -> Option<PathBuf> {
    if !valid_sha256(sha256) {
        return None;
    }
    Some(team_dir(root, issuer_id, user_id, team_id)?.join(sha256))
}

/// Load a cached organization icon, re-verifying magic bytes, size and SHA-256.
pub fn load_cached(
    root: &Path,
    issuer_id: &str,
    user_id: &str,
    team_id: &str,
    sha256: &str,
) -> Option<Vec<u8>> {
    let path = icon_file_path(root, issuer_id, user_id, team_id, sha256)?;
    let bytes = fs::read(&path).ok()?;
    if validate_bytes(&bytes, sha256).is_some() {
        Some(bytes)
    } else {
        let _ = fs::remove_file(&path);
        None
    }
}

/// Validate and atomically store an organization icon, removing any older hash
/// files for the same `(issuer_id, user_id, team_id)`.
pub fn store_cached(
    root: &Path,
    issuer_id: &str,
    user_id: &str,
    team_id: &str,
    sha256: &str,
    bytes: &[u8],
) -> bool {
    if validate_bytes(bytes, sha256).is_none() {
        return false;
    }
    let Some(dir) = team_dir(root, issuer_id, user_id, team_id) else {
        return false;
    };
    if fs::create_dir_all(&dir).is_err() {
        return false;
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_str() != Some(sha256) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let tmp = dir.join(format!(".{sha256}.{}.tmp", std::process::id()));
    if fs::write(&tmp, bytes).is_err() {
        let _ = fs::remove_file(&tmp);
        return false;
    }
    if fs::rename(&tmp, dir.join(sha256)).is_err() {
        let _ = fs::remove_file(&tmp);
        return false;
    }
    true
}

/// Remove cached icons for one team under `(issuer_id, user_id)`.
pub fn clear_team_cache(root: &Path, issuer_id: &str, user_id: &str, team_id: &str) {
    if let Some(dir) = team_dir(root, issuer_id, user_id, team_id) {
        let _ = fs::remove_dir_all(dir);
    }
}

/// Reconcile cached icons for the currently signed-in account:
/// * Drops other accounts' directories under the same `issuer_id` (account switch).
/// * Drops directories for teams no longer in `active_teams` (left / removed).
/// * For active teams, keeps only the active `icon_sha256` file when
///   `icon_mode == "uploaded"`, removing stale hashes or the whole team folder.
pub fn reconcile_active_teams(
    root: &Path,
    issuer_id: &str,
    user_id: &str,
    active_teams: &[(String, Option<String>)],
) {
    let Some(current_user_hash) = user_hash(user_id) else {
        clear_issuer_cache(root, issuer_id);
        return;
    };
    let issuer_path = issuer_dir(root, issuer_id);
    if let Ok(users) = fs::read_dir(&issuer_path) {
        for entry in users.flatten() {
            if entry.file_name().to_str() != Some(current_user_hash.as_str()) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }

    let current_user_dir = issuer_path.join(&current_user_hash);
    let Ok(team_entries) = fs::read_dir(&current_user_dir) else {
        return;
    };

    let mut expected: HashMap<&str, Option<&str>> = HashMap::new();
    for (team_id, sha) in active_teams {
        if valid_team_id(team_id) {
            let valid_sha = sha.as_deref().filter(|s| valid_sha256(s));
            expected.insert(team_id.as_str(), valid_sha);
        }
    }

    for entry in team_entries.flatten() {
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            let _ = fs::remove_dir_all(&path);
            continue;
        };
        match expected.get(name.as_str()) {
            None | Some(None) => {
                let _ = fs::remove_dir_all(&path);
            }
            Some(Some(active_sha)) => {
                if let Ok(files) = fs::read_dir(&path) {
                    for file in files.flatten() {
                        if file.file_name().to_str() != Some(*active_sha) {
                            let _ = fs::remove_file(file.path());
                        }
                    }
                }
            }
        }
    }
}

/// Remove every cached organization icon under `issuer_id` (logout / delete / URL switch).
pub fn clear_issuer_cache(root: &Path, issuer_id: &str) {
    let dir = issuer_dir(root, issuer_id);
    let _ = fs::remove_dir_all(dir);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn sample_png(seed: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([seed, 100, 180, 255]));
        let mut out = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    fn sample_webp(seed: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(4, 4, image::Rgba([seed, 120, 90, 255]));
        let mut out = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut out)
            .encode(&img, 4, 4, image::ExtendedColorType::Rgba8)
            .unwrap();
        out
    }

    #[test]
    fn rejects_svg_jpeg_oversize_and_sha_mismatch() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#;
        assert_eq!(sniff_mime(svg), None);
        assert_eq!(validate_bytes(svg, &sha256_hex(svg)), None);
        assert_eq!(data_url(svg), None);

        let jpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        assert_eq!(sniff_mime(&jpeg), None);
        assert_eq!(validate_bytes(&jpeg, &sha256_hex(&jpeg)), None);

        let png = sample_png(1);
        let wrong_sha = "0".repeat(64);
        assert_eq!(validate_bytes(&png, &wrong_sha), None);
        assert_eq!(validate_bytes(&png, &sha256_hex(&png)), Some("image/png"));

        let webp = sample_webp(2);
        assert_eq!(validate_bytes(&webp, &sha256_hex(&webp)), Some("image/webp"));

        let mut oversize = png;
        oversize.resize(MAX_ORG_ICON_BYTES + 1, 0);
        assert_eq!(validate_bytes(&oversize, &sha256_hex(&oversize)), None);
    }

    #[test]
    fn isolates_by_issuer_user_team_hash_and_cleans_on_revoke_switch_and_logout() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let png_a = sample_png(10);
        let png_b = sample_png(20);
        let sha_a = sha256_hex(&png_a);
        let sha_b = sha256_hex(&png_b);

        assert!(store_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_a, &png_a));
        assert!(store_cached(root, "agenteam-production-v1", "user-1", "team-2", &sha_b, &png_b));
        assert!(store_cached(root, "agenteam-production-v1", "user-2", "team-1", &sha_a, &png_a));

        // Isolation: user-1 cannot read user-2's path and path traversal is rejected
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_a), Some(png_a.clone()));
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "../team-1", &sha_a), None);

        // Hash rotation cleans previous hash file in the same team directory
        assert!(store_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_b, &png_b));
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_a), None);
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_b), Some(png_b.clone()));

        // Reconcile for user-1 with only team-1 active: removes team-2 (left team) and user-2 (account switch)
        reconcile_active_teams(
            root,
            "agenteam-production-v1",
            "user-1",
            &[("team-1".to_string(), Some(sha_b.clone()))],
        );
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_b), Some(png_b));
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-2", &sha_b), None);
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-2", "team-1", &sha_a), None);

        // Logout clears the whole issuer cache
        clear_issuer_cache(root, "agenteam-production-v1");
        assert_eq!(load_cached(root, "agenteam-production-v1", "user-1", "team-1", &sha_b), None);
    }

    #[test]
    fn normalizes_agenteam_official_org_icon_preset() {
        assert_eq!(normalize_icon_preset(Some("agenteam")), Some("agenteam".to_string()));
        assert_eq!(normalize_icon_preset(Some(" AgenTeam ")), Some("agenteam".to_string()));
        assert_eq!(normalize_icon_preset(Some("unknown-preset")), None);
    }
}
