//! Version-2 atomic update cache and legacy v1 quarantine.
//!
//! Layout (relative to the `updates` directory):
//! ```text
//! updates/v2/<scope>/<target>/active.json
//! updates/v2/<scope>/<target>/<release_id>/package.bin
//! updates/v2/<scope>/<target>/<release_id>/meta.json
//! updates/v2/<scope>/<target>/.tmp-<release_id>-<pid>-<rand>/
//! updates/quarantine/legacy-v1-<epoch_ms>/
//! ```
//! Contract: specs/tech_docs/iss023-desktop-beta-channel.md §4.1-4.3.

use super::version::{
    beta_scope, is_strict_version, is_valid_org_slug, is_valid_release_id, is_valid_scope,
    is_valid_sha256, is_valid_skipped_version, is_valid_target, is_valid_user_id,
    stable_release_id,
};
use crate::durable_fs;
use crate::ulog_warn;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const CACHE_SCHEMA_VERSION: u32 = 2;
pub const UPDATE_PREFERENCES_SCHEMA_VERSION: u32 = 1;
pub const CHANNEL_PREFERENCE_FILE_NAME: &str = "channel-preference.json";
pub const UPDATE_PREFERENCES_FILE_NAME: &str = "update-preferences.json";
pub const ACTIVE_FILE_NAME: &str = "active.json";
pub const META_FILE_NAME: &str = "meta.json";
pub const NOTES_FILE_NAME: &str = "notes.md";
pub const PACKAGE_FILE_NAME: &str = "package.bin";
pub const MAX_RELEASE_NOTES_BYTES: usize = 16 * 1024;
pub const LEGACY_PENDING_BIN: &str = "pending_update.bin";
pub const LEGACY_PENDING_JSON: &str = "pending_update.json";
pub const LEGACY_PENDING_TMP: &str = "pending_update.bin.tmp";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CacheChannel {
    Stable,
    Beta,
}

impl CacheChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

/// Exact 11-field cache metadata schema (`additionalProperties: false`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CacheMeta {
    pub schema_version: u32,
    pub channel: CacheChannel,
    pub target: String,
    pub scope: String,
    pub release_id: String,
    pub version: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub signature: String,
    pub generation: u64,
    pub downloaded_at: String,
}

impl CacheMeta {
    /// Validate every schema regex/type/range plus channel-scope semantics.
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != CACHE_SCHEMA_VERSION {
            return Err("unsupported cache schema version".into());
        }
        if !is_valid_target(&self.target) {
            return Err("invalid cache target".into());
        }
        if !is_valid_scope(&self.scope) {
            return Err("invalid cache scope".into());
        }
        if !is_valid_release_id(&self.release_id) {
            return Err("invalid cache release id".into());
        }
        if !is_strict_version(&self.version) {
            return Err("invalid cache version".into());
        }
        if !is_valid_sha256(&self.sha256) {
            return Err("invalid cache sha256".into());
        }
        if self.size_bytes == 0 {
            return Err("cache size_bytes must be positive".into());
        }
        if self.signature.trim().is_empty() {
            return Err("cache signature must not be empty".into());
        }
        if self.downloaded_at.trim().is_empty()
            || chrono::DateTime::parse_from_rfc3339(&self.downloaded_at).is_err()
        {
            return Err("invalid cache downloaded_at".into());
        }
        match self.channel {
            CacheChannel::Stable => {
                if self.scope != "stable" {
                    return Err("stable cache must use stable scope".into());
                }
                if self.generation != 0 {
                    return Err("stable cache generation must be 0".into());
                }
                if stable_release_id(&self.sha256).as_deref() != Some(self.release_id.as_str()) {
                    return Err("stable cache release id must derive from sha256".into());
                }
            }
            CacheChannel::Beta => {
                if !self.scope.starts_with("beta-") {
                    return Err("beta cache must use beta scope".into());
                }
                if self.generation == 0 {
                    return Err("beta cache generation must be >= 1".into());
                }
            }
        }
        Ok(())
    }
}

/// Persisted local channel preference bound to the signed-in official Hub
/// identity. Stored atomically under `updates/v2/channel-preference.json`.
/// Exact six-field schema (`additionalProperties: false`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelPreference {
    pub official_origin: String,
    pub user_id: String,
    pub device_id: String,
    pub org_slug: String,
    pub scope: String,
    pub selected_channel: CacheChannel,
}

impl ChannelPreference {
    pub fn validate(&self) -> Result<(), String> {
        if self.official_origin != crate::hub_account::OFFICIAL_HUB_URL {
            return Err("channel preference must bind the official Hub origin".into());
        }
        if !is_valid_user_id(&self.user_id) {
            return Err("invalid channel preference user id".into());
        }
        if self.device_id.is_empty()
            || self.device_id.len() > 128
            || !self.device_id.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err("invalid channel preference device id".into());
        }
        if !is_valid_org_slug(&self.org_slug) {
            return Err("invalid channel preference org slug".into());
        }
        if beta_scope(&self.org_slug, &self.user_id).as_deref() != Some(self.scope.as_str())
            || !is_valid_scope(&self.scope)
        {
            return Err("invalid channel preference scope".into());
        }
        Ok(())
    }
}

pub fn channel_preference_path(updates_root: &Path) -> PathBuf {
    v2_root(updates_root).join(CHANNEL_PREFERENCE_FILE_NAME)
}

/// Strict parser: missing, extra or malformed fields are rejected without
/// filling defaults.
pub fn parse_channel_preference_bytes(bytes: &[u8]) -> Result<ChannelPreference, String> {
    let preference: ChannelPreference = serde_json::from_slice(bytes)
        .map_err(|_| "invalid channel preference json".to_string())?;
    preference.validate()?;
    Ok(preference)
}

pub fn read_channel_preference(updates_root: &Path) -> Result<Option<ChannelPreference>, String> {
    let path = channel_preference_path(updates_root);
    match fs::read(&path) {
        Ok(bytes) => parse_channel_preference_bytes(&bytes).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("failed to read channel preference".into()),
    }
}

pub fn write_channel_preference_atomic(
    updates_root: &Path,
    preference: &ChannelPreference,
) -> Result<(), String> {
    preference.validate()?;
    let bytes = serde_json::to_vec(preference)
        .map_err(|_| "failed to serialize channel preference".to_string())?;
    let path = channel_preference_path(updates_root);
    let parent = path
        .parent()
        .ok_or_else(|| "invalid channel preference path".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|_| "failed to create channel preference directory".to_string())?;
    write_file_atomic(&path, &bytes, CHANNEL_PREFERENCE_FILE_NAME)
}

pub fn clear_channel_preference(updates_root: &Path) -> Result<bool, String> {
    let path = channel_preference_path(updates_root);
    match fs::remove_file(&path) {
        Ok(()) => {
            if let Some(parent) = path.parent() {
                let _ = durable_fs::sync_directory(parent);
            }
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("failed to remove channel preference".into()),
    }
}

/// Persisted user update preferences (auto-check toggle & per-channel skipped
/// versions). Stored atomically under `updates/v2/update-preferences.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdatePreferences {
    pub schema_version: u32,
    pub auto_check_enabled: bool,
    pub skipped_stable_version: Option<String>,
    pub skipped_beta_version: Option<String>,
}

impl Default for UpdatePreferences {
    fn default() -> Self {
        Self {
            schema_version: UPDATE_PREFERENCES_SCHEMA_VERSION,
            auto_check_enabled: true,
            skipped_stable_version: None,
            skipped_beta_version: None,
        }
    }
}

impl UpdatePreferences {
    pub fn validate(&self) -> Result<(), String> {
        if self.schema_version != UPDATE_PREFERENCES_SCHEMA_VERSION {
            return Err("unsupported update preferences schema version".into());
        }
        if let Some(version) = self.skipped_stable_version.as_deref() {
            if !is_valid_skipped_version(version) {
                return Err("invalid skipped_stable_version".into());
            }
        }
        if let Some(version) = self.skipped_beta_version.as_deref() {
            if !is_valid_skipped_version(version) {
                return Err("invalid skipped_beta_version".into());
            }
        }
        Ok(())
    }
}

pub fn update_preferences_path(updates_root: &Path) -> PathBuf {
    v2_root(updates_root).join(UPDATE_PREFERENCES_FILE_NAME)
}

pub fn parse_update_preferences_bytes(bytes: &[u8]) -> Result<UpdatePreferences, String> {
    let prefs: UpdatePreferences = serde_json::from_slice(bytes)
        .map_err(|_| "invalid update preferences json".to_string())?;
    prefs.validate()?;
    Ok(prefs)
}

pub fn read_update_preferences(updates_root: &Path) -> Result<Option<UpdatePreferences>, String> {
    let path = update_preferences_path(updates_root);
    match fs::read(&path) {
        Ok(bytes) => parse_update_preferences_bytes(&bytes).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("failed to read update preferences".into()),
    }
}

/// Load persisted update preferences, falling back to safe defaults whenever
/// the file is missing or corrupted (never panics).
pub fn read_update_preferences_or_default(updates_root: &Path) -> UpdatePreferences {
    match read_update_preferences(updates_root) {
        Ok(Some(prefs)) => prefs,
        Ok(None) => UpdatePreferences::default(),
        Err(_) => {
            ulog_warn!("[updater/cache] ignoring invalid update preferences; using defaults");
            UpdatePreferences::default()
        }
    }
}

pub fn write_update_preferences_atomic(
    updates_root: &Path,
    preferences: &UpdatePreferences,
) -> Result<(), String> {
    preferences.validate()?;
    let bytes = serde_json::to_vec_pretty(preferences)
        .map_err(|_| "failed to serialize update preferences".to_string())?;
    let path = update_preferences_path(updates_root);
    let parent = path
        .parent()
        .ok_or_else(|| "invalid update preferences path".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|_| "failed to create update preferences directory".to_string())?;
    write_file_atomic(&path, &bytes, UPDATE_PREFERENCES_FILE_NAME)
}

/// Normalize release notes markdown: trim whitespace, turn blank strings into
/// `None`, and truncate safely on a UTF-8 char boundary to `MAX_RELEASE_NOTES_BYTES`.
pub fn sanitize_release_notes(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.len() <= MAX_RELEASE_NOTES_BYTES {
        return Some(trimmed.to_string());
    }
    let mut end = MAX_RELEASE_NOTES_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    let sliced = trimmed[..end].trim_end();
    if sliced.is_empty() {
        None
    } else {
        Some(sliced.to_string())
    }
}

/// Strict JSON parser: missing fields, wrong types, unknown fields and regex
/// violations are all corrupt. Never fills defaults.
pub fn parse_meta_json(json: &str) -> Result<CacheMeta, String> {
    let meta: CacheMeta =
        serde_json::from_str(json).map_err(|_| "invalid cache metadata json".to_string())?;
    meta.validate()?;
    Ok(meta)
}

pub fn parse_meta_bytes(bytes: &[u8]) -> Result<CacheMeta, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "cache metadata is not utf-8".to_string())?;
    parse_meta_json(text)
}

pub fn serialize_meta(meta: &CacheMeta) -> Result<Vec<u8>, String> {
    meta.validate()?;
    serde_json::to_vec(meta).map_err(|_| "failed to serialize cache metadata".to_string())
}

fn validate_segment(scope: &str, target: &str) -> Result<(), String> {
    if !is_valid_scope(scope) {
        return Err("invalid cache scope".into());
    }
    if !is_valid_target(target) {
        return Err("invalid cache target".into());
    }
    Ok(())
}

fn validate_release_dir_name(release_id: &str) -> Result<(), String> {
    if !is_valid_release_id(release_id) {
        return Err("invalid cache release id".into());
    }
    Ok(())
}

pub fn v2_root(updates_root: &Path) -> PathBuf {
    updates_root.join("v2")
}

pub fn scope_target_dir(updates_root: &Path, scope: &str, target: &str) -> Result<PathBuf, String> {
    validate_segment(scope, target)?;
    Ok(v2_root(updates_root).join(scope).join(target))
}

pub fn active_path(updates_root: &Path, scope: &str, target: &str) -> Result<PathBuf, String> {
    Ok(scope_target_dir(updates_root, scope, target)?.join(ACTIVE_FILE_NAME))
}

pub fn release_dir(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Result<PathBuf, String> {
    validate_release_dir_name(release_id)?;
    Ok(scope_target_dir(updates_root, scope, target)?.join(release_id))
}

pub fn package_path(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Result<PathBuf, String> {
    Ok(release_dir(updates_root, scope, target, release_id)?.join(PACKAGE_FILE_NAME))
}

pub fn meta_path(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Result<PathBuf, String> {
    Ok(release_dir(updates_root, scope, target, release_id)?.join(META_FILE_NAME))
}

pub fn notes_path(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Result<PathBuf, String> {
    Ok(release_dir(updates_root, scope, target, release_id)?.join(NOTES_FILE_NAME))
}

/// Read the optional `notes.md` sidecar file for a cached release. Missing or
/// unreadable files gracefully resolve to `None` without affecting cache validity.
pub fn read_release_notes(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Option<String> {
    let path = notes_path(updates_root, scope, target, release_id).ok()?;
    let raw = fs::read_to_string(&path).ok()?;
    sanitize_release_notes(Some(&raw))
}

/// Atomically write or remove the `notes.md` sidecar next to `meta.json`
/// without altering `CacheMeta`'s strict 11-field schema.
pub fn write_release_notes_atomic(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
    notes: Option<&str>,
) -> Result<(), String> {
    let path = notes_path(updates_root, scope, target, release_id)?;
    match sanitize_release_notes(notes) {
        Some(sanitized) => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|_| "failed to create release notes directory".to_string())?;
            }
            write_file_atomic(&path, sanitized.as_bytes(), NOTES_FILE_NAME)
        }
        None => match fs::remove_file(&path) {
            Ok(()) => {
                if let Some(parent) = path.parent() {
                    let _ = durable_fs::sync_directory(parent);
                }
                Ok(())
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("failed to remove release notes sidecar".into()),
        },
    }
}

pub fn updates_dir_from_data_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("updates")
}

fn read_active_meta(updates_root: &Path, scope: &str, target: &str) -> Result<Option<CacheMeta>, String> {
    let active = active_path(updates_root, scope, target)?;
    if !active.exists() {
        return Ok(None);
    }
    let active_bytes = fs::read(&active).map_err(|_| "failed to read active cache reference".to_string())?;
    let meta = parse_meta_bytes(&active_bytes)?;
    if !meta.is_for_scope_target(scope, target) {
        return Err("active cache scope/target mismatch".into());
    }
    let release_meta_path = meta_path(updates_root, scope, target, &meta.release_id)?;
    let release_meta_bytes =
        fs::read(&release_meta_path).map_err(|_| "failed to read release cache metadata".to_string())?;
    let release_meta = parse_meta_bytes(&release_meta_bytes)?;
    if meta != release_meta {
        return Err("active cache metadata differs from release metadata".into());
    }
    Ok(Some(meta))
}

impl CacheMeta {
    pub fn is_for_scope_target(&self, scope: &str, target: &str) -> bool {
        self.scope == scope && self.target == target
    }
}

/// Read and validate `active.json` plus its paired `meta.json` (full-field
/// equality). Returns `Ok(None)` when no active reference exists.
pub fn read_active(
    updates_root: &Path,
    scope: &str,
    target: &str,
) -> Result<Option<CacheMeta>, String> {
    validate_segment(scope, target)?;
    read_active_meta(updates_root, scope, target)
}

/// Validate that `active.json` and `meta.json` still agree and that the
/// package file matches the recorded size and SHA-256. Returns verified bytes.
pub fn load_verified_active(
    updates_root: &Path,
    scope: &str,
    target: &str,
    verify_signature: &dyn Fn(&[u8], &str) -> Result<(), String>,
) -> Result<Option<(CacheMeta, Vec<u8>)>, String> {
    let Some(meta) = read_active(updates_root, scope, target)? else {
        return Ok(None);
    };
    let pkg = package_path(updates_root, scope, target, &meta.release_id)?;
    let bytes = fs::read(&pkg).map_err(|_| "failed to read cached package".to_string())?;
    if bytes.len() as u64 != meta.size_bytes {
        return Err("cached package size mismatch".into());
    }
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if digest != meta.sha256 {
        return Err("cached package sha256 mismatch".into());
    }
    verify_signature(&bytes, &meta.signature)?;
    Ok(Some((meta, bytes)))
}

/// Atomically replace `active.json` with validated metadata.
pub fn write_active_atomic(
    updates_root: &Path,
    scope: &str,
    target: &str,
    meta: &CacheMeta,
) -> Result<(), String> {
    if !meta.is_for_scope_target(scope, target) {
        return Err("active metadata scope/target mismatch".into());
    }
    let bytes = serialize_meta(meta)?;
    let dir = scope_target_dir(updates_root, scope, target)?;
    fs::create_dir_all(&dir).map_err(|_| "failed to create cache scope directory".to_string())?;
    let tmp = dir.join(format!("active.json.tmp-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()));
    {
        let mut file = File::create(&tmp).map_err(|_| "failed to create active cache temp file".to_string())?;
        file.write_all(&bytes).map_err(|_| "failed to write active cache temp file".to_string())?;
        file.sync_all().map_err(|_| "failed to sync active cache temp file".to_string())?;
    }
    let destination = dir.join(ACTIVE_FILE_NAME);
    atomic_replace_file(&tmp, &destination)?;
    let _ = durable_fs::sync_directory(&dir);
    Ok(())
}

/// Update only `generation` in both `meta.json` and `active.json` atomically.
pub fn update_active_generation(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
    new_generation: u64,
) -> Result<CacheMeta, String> {
    let Some(mut meta) = read_active(updates_root, scope, target)? else {
        return Err("no active cache entry".into());
    };
    if meta.release_id != release_id {
        return Err("active cache release id mismatch".into());
    }
    if new_generation < meta.generation {
        return Err("generation must not decrease".into());
    }
    if meta.channel == CacheChannel::Stable && new_generation != 0 {
        return Err("stable cache generation must be 0".into());
    }
    if meta.channel == CacheChannel::Beta && new_generation == 0 {
        return Err("beta cache generation must be >= 1".into());
    }
    meta.generation = new_generation;
    let bytes = serialize_meta(&meta)?;
    let release_meta = meta_path(updates_root, scope, target, release_id)?;
    write_file_atomic(&release_meta, &bytes, "meta.json")?;
    write_active_atomic(updates_root, scope, target, &meta)?;
    Ok(meta)
}

fn write_file_atomic(destination: &Path, bytes: &[u8], label: &str) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "invalid cache path".to_string())?;
    let tmp = parent.join(format!(
        ".{label}.tmp-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    {
        let mut file = File::create(&tmp).map_err(|_| format!("failed to create {label} temp file"))?;
        file.write_all(bytes)
            .map_err(|_| format!("failed to write {label} temp file"))?;
        file.sync_all()
            .map_err(|_| format!("failed to sync {label} temp file"))?;
    }
    atomic_replace_file(&tmp, destination)?;
    let _ = durable_fs::sync_directory(parent);
    Ok(())
}

fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let mut last_error = None;
        for attempt in 0..4 {
            if dst.exists() {
                let _ = fs::remove_file(dst);
            }
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(error) => {
                    last_error = Some(error);
                    if attempt < 3 {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            }
        }
        let _ = last_error;
        let _ = fs::remove_file(src);
        Err("failed to atomically replace cache file".into())
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(src, dst).map_err(|_| {
            let _ = fs::remove_file(src);
            "failed to atomically replace cache file".to_string()
        })
    }
}

/// Remove up to 64 bytes of sensitive payload-free diagnostic: only paths and
/// byte counts are ever logged.
fn log_path_event(action: &str, path: &Path, extra: Option<u64>) {
    match extra {
        Some(bytes) => ulog_warn!(
            "[updater/cache] action={} path={} bytes={}",
            action,
            path.display(),
            bytes
        ),
        None => ulog_warn!("[updater/cache] action={} path={}", action, path.display()),
    }
}

/// Delete `active.json` for a scope/target immediately. Returns whether a file
/// was removed.
pub fn clear_active(updates_root: &Path, scope: &str, target: &str) -> Result<bool, String> {
    let active = active_path(updates_root, scope, target)?;
    match fs::remove_file(&active) {
        Ok(()) => {
            log_path_event("clear-active", &active, None);
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("failed to remove active cache reference".into()),
    }
}

/// Physically delete one release directory under the validated target dir.
pub fn delete_release_dir(
    updates_root: &Path,
    scope: &str,
    target: &str,
    release_id: &str,
) -> Result<bool, String> {
    let dir = release_dir(updates_root, scope, target, release_id)?;
    if !dir.exists() {
        return Ok(false);
    }
    remove_tree_best_effort(&dir);
    Ok(!dir.exists())
}

/// Physically delete every release directory and temp directory for a scope
/// while keeping the scope/target directory itself.
pub fn clear_scope_artifacts(updates_root: &Path, scope: &str, target: &str) -> Result<(), String> {
    let _ = clear_active(updates_root, scope, target)?;
    let dir = scope_target_dir(updates_root, scope, target)?;
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err("failed to enumerate cache scope directory".into()),
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let path = entry.path();
        if name_str == ACTIVE_FILE_NAME {
            continue;
        }
        if name_str.starts_with(ACTIVE_FILE_NAME) && name_str.contains(".tmp-") {
            let _ = fs::remove_file(&path);
            continue;
        }
        let is_tmp_dir = name_str.starts_with(".tmp-");
        let is_release_dir = is_valid_release_id(&name_str);
        if (is_tmp_dir || is_release_dir) && path.is_dir() {
            remove_tree_best_effort(&path);
        }
    }
    Ok(())
}

/// Clean only temporary download directories for a scope/target.
pub fn cleanup_temp_dirs(updates_root: &Path, scope: &str, target: &str) {
    let Ok(dir) = scope_target_dir(updates_root, scope, target) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".tmp-") {
            let path = entry.path();
            if path.is_dir() {
                remove_tree_best_effort(&path);
            }
        }
    }
}

fn remove_tree_best_effort(path: &Path) {
    for attempt in 0..4 {
        match fs::remove_dir_all(path) {
            Ok(()) => return,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return,
            Err(_) => {
                if attempt < 3 {
                    std::thread::sleep(std::time::Duration::from_millis(15));
                }
            }
        }
    }
    // Fall back to removing individual files if a directory stubbornly resists.
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let child = entry.path();
            if child.is_dir() {
                let _ = fs::remove_dir_all(&child);
            } else {
                let _ = fs::remove_file(&child);
            }
        }
    }
    let _ = fs::remove_dir(path);
}

/// Staged streaming download writer: writes into a same-volume temp directory,
/// computes byte count and SHA-256, aborts when `size_bytes` is exceeded, and
/// finalizes atomically (dir rename then active.json replace).
pub struct StagedDownload {
    updates_root: PathBuf,
    meta: CacheMeta,
    staged_notes: Option<String>,
    temp_dir: PathBuf,
    package_file: Option<File>,
    partial: Option<crate::resource_download::Partial>,
    bytes_written: u64,
    expected_size: Option<u64>,
    dynamic_identity: bool,
    committed: bool,
}

/// Upper bound for stable packages whose manifest carries no size/sha256.
const MAX_DYNAMIC_PACKAGE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

impl StagedDownload {
    pub fn begin(
        updates_root: &Path,
        scope: &str,
        target: &str,
        meta: CacheMeta,
    ) -> Result<Self, String> {
        meta.validate()?;
        if !meta.is_for_scope_target(scope, target) {
            return Err("staged download metadata scope/target mismatch".into());
        }
        let parent = scope_target_dir(updates_root, scope, target)?;
        fs::create_dir_all(&parent)
            .map_err(|_| "failed to create update cache directory".to_string())?;
        let temp_dir = parent.join(format!(
            ".tmp-{}-{}-{}",
            meta.release_id,
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir(&temp_dir).map_err(|_| "failed to create update temp directory".to_string())?;
        let package_path = temp_dir.join(PACKAGE_FILE_NAME);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&package_path)
            .map_err(|_| "failed to create update temp package".to_string())?;
        let expected = meta.size_bytes;
        Ok(Self {
            updates_root: updates_root.to_path_buf(),
            meta,
            staged_notes: None,
            temp_dir,
            package_file: Some(file),
            partial: None,
            bytes_written: 0,
            expected_size: Some(expected),
            dynamic_identity: false,
            committed: false,
        })
    }

    /// Begin a stream whose final size/sha256/release_id are derived from the
    /// downloaded bytes (stable manifests have no size/hash fields). The caller
    /// supplies a template metadata; `size_bytes`, `sha256` and `release_id`
    /// are replaced during finalize.
    pub fn begin_dynamic(
        updates_root: &Path,
        scope: &str,
        target: &str,
        template: CacheMeta,
    ) -> Result<Self, String> {
        if template.channel != CacheChannel::Stable {
            return Err("dynamic identity is only supported for stable packages".into());
        }
        if template.scope != scope || template.target != target {
            return Err("dynamic metadata scope/target mismatch".into());
        }
        if template.size_bytes == 0 || !is_valid_sha256(&template.sha256) || !is_valid_release_id(&template.release_id) {
            return Err("invalid dynamic metadata template".into());
        }
        let mut meta = template;
        meta.validate()?;
        let parent = scope_target_dir(updates_root, scope, target)?;
        fs::create_dir_all(&parent)
            .map_err(|_| "failed to create update cache directory".to_string())?;
        let temp_dir = parent.join(format!(
            ".tmp-{}-{}-{}",
            meta.release_id,
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir(&temp_dir).map_err(|_| "failed to create update temp directory".to_string())?;
        let package_path = temp_dir.join(PACKAGE_FILE_NAME);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&package_path)
            .map_err(|_| "failed to create update temp package".to_string())?;
        Ok(Self {
            updates_root: updates_root.to_path_buf(),
            meta,
            staged_notes: None,
            temp_dir,
            package_file: Some(file),
            partial: None,
            bytes_written: 0,
            expected_size: None,
            dynamic_identity: true,
            committed: false,
        })
    }

    pub(super) fn resume(&mut self, url: &str) -> Result<(), String> {
        let dir = self.temp_dir.parent().ok_or("missing cache parent")?;
        self.partial = Some(crate::resource_download::Partial::open(
            dir, "update", url, self.expected_size.unwrap_or(MAX_DYNAMIC_PACKAGE_BYTES), self.expected_size,
        ).map_err(|e| e.to_string())?);
        Ok(())
    }

    pub(super) fn partial(&mut self) -> &mut crate::resource_download::Partial {
        self.partial.as_mut().expect("resume opens the partial before sending")
    }

    pub(super) fn adopt_partial(&mut self, range_end: bool, key: Option<&str>) -> Result<bool, String> {
        let mut part = self.partial.take().ok_or("missing partial")?;
        let digest = part.digest().map_err(|e| e.to_string())?;
        if (!self.dynamic_identity && digest != self.meta.sha256)
            || (range_end && !part.verify_cached(|bytes| key.is_some_and(|k|
                super::verify::verify_with_key(bytes, &self.meta.signature, k, "Desktop update").is_ok())))
        {
            part.reset();
            self.partial = Some(part);
            return Ok(false);
        }
        self.package_file.take();
        part.publish(&self.temp_dir.join(PACKAGE_FILE_NAME)).map_err(|e| e.to_string())?;
        self.bytes_written = part.written;
        Ok(true)
    }

    pub fn set_notes(&mut self, notes: Option<&str>) {
        self.staged_notes = sanitize_release_notes(notes);
    }

    #[cfg(test)]
    pub fn bytes_written(&self) -> u64 {
        self.partial.as_ref().map_or(self.bytes_written, |p| p.written)
    }

    pub fn write_chunk(&mut self, chunk: &[u8]) -> Result<u64, String> {
        if let Some(part) = &mut self.partial {
            part.write(chunk).map_err(|e| e.to_string())?;
            return Ok(part.written);
        }
        let next = self
            .bytes_written
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| "update package size overflow".to_string())?;
        let limit = self.expected_size.unwrap_or(MAX_DYNAMIC_PACKAGE_BYTES);
        if next > limit {
            return Err("update package exceeds declared size".into());
        }
        if let Some(file) = self.package_file.as_mut() {
            file.write_all(chunk)
                .map_err(|_| "failed to write update package chunk".to_string())?;
        } else {
            return Err("staged update already finalized".into());
        }
        self.bytes_written = next;
        Ok(self.bytes_written)
    }

    fn finish_inner(
        mut self,
        verify_signature: &dyn Fn(&[u8], &str) -> Result<(), String>,
    ) -> Result<CacheMeta, String> {
        if self.dynamic_identity {
            if self.bytes_written == 0 {
                return Err("update package must not be empty".into());
            }
        } else if Some(self.bytes_written) != self.expected_size {
            return Err("update package size mismatch".into());
        }
        if let Some(mut file) = self.package_file.take() {
            file.sync_all()
                .map_err(|_| "failed to sync update package".to_string())?;
        }
        let package_path = self.temp_dir.join(PACKAGE_FILE_NAME);
        let mut bytes = Vec::with_capacity(self.bytes_written as usize);
        File::open(&package_path)
            .and_then(|mut file| file.read_to_end(&mut bytes))
            .map_err(|_| "failed to re-read staged update package".to_string())?;
        if bytes.len() as u64 != self.bytes_written {
            return Err("update package size mismatch".into());
        }
        let digest = format!("{:x}", Sha256::digest(&bytes));
        if self.dynamic_identity {
            self.meta.size_bytes = self.bytes_written;
            self.meta.sha256 = digest.clone();
            self.meta.release_id = stable_release_id(&digest)
                .ok_or_else(|| "failed to derive stable release id".to_string())?;
            self.meta.validate()?;
        } else if digest != self.meta.sha256 {
            return Err("update package sha256 mismatch".into());
        }
        verify_signature(&bytes, &self.meta.signature)?;

        let meta_bytes = serialize_meta(&self.meta)?;
        let meta_tmp = self.temp_dir.join(META_FILE_NAME);
        {
            let mut file =
                File::create(&meta_tmp).map_err(|_| "failed to write staged metadata".to_string())?;
            file.write_all(&meta_bytes)
                .map_err(|_| "failed to write staged metadata".to_string())?;
            file.sync_all()
                .map_err(|_| "failed to sync staged metadata".to_string())?;
        }
        if let Some(notes) = self.staged_notes.as_deref() {
            let notes_tmp = self.temp_dir.join(NOTES_FILE_NAME);
            let mut file = File::create(&notes_tmp)
                .map_err(|_| "failed to write staged release notes".to_string())?;
            file.write_all(notes.as_bytes())
                .map_err(|_| "failed to write staged release notes".to_string())?;
            file.sync_all()
                .map_err(|_| "failed to sync staged release notes".to_string())?;
        }
        let _ = durable_fs::sync_directory(&self.temp_dir);

        let scope = self.meta.scope.clone();
        let target = self.meta.target.clone();
        let release = release_dir(&self.updates_root, &scope, &target, &self.meta.release_id)?;
        let parent = scope_target_dir(&self.updates_root, &scope, &target)?;

        // If an identical release directory already exists, drop the duplicate
        // temp staging without disturbing the already-installed release.
        if release.exists() {
            let existing_meta_ok = fs::read(release.join(META_FILE_NAME))
                .ok()
                .and_then(|raw| parse_meta_bytes(&raw).ok())
                .is_some_and(|existing| existing == self.meta);
            let existing_pkg_ok = fs::read(release.join(PACKAGE_FILE_NAME))
                .is_ok_and(|existing_bytes| existing_bytes == bytes);
            if existing_meta_ok && existing_pkg_ok {
                let _ = fs::remove_dir_all(&self.temp_dir);
                self.committed = true;
                if let Err(error) = write_release_notes_atomic(
                    &self.updates_root,
                    &scope,
                    &target,
                    &self.meta.release_id,
                    self.staged_notes.as_deref(),
                ) {
                    ulog_warn!("[updater/cache] failed to sync reused package notes: {error}");
                }
                write_active_atomic(&self.updates_root, &scope, &target, &self.meta)?;
                return Ok(self.meta.clone());
            }
            remove_tree_best_effort(&release);
        }
        let mut last_error = None;
        for attempt in 0..4 {
            match durable_fs::rename_directory_noreplace(&self.temp_dir, &release) {
                Ok(()) => {
                    last_error = None;
                    break;
                }
                Err(error) => {
                    last_error = Some(error);
                    if release.exists() {
                        remove_tree_best_effort(&release);
                    }
                    if attempt < 3 {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            }
        }
        if let Some(error) = last_error {
            let _ = error;
            return Err("failed to promote staged update directory".into());
        }
        let _ = durable_fs::sync_directory(&parent);
        self.committed = true;
        write_active_atomic(&self.updates_root, &scope, &target, &self.meta)?;
        Ok(self.meta.clone())
    }

    pub fn finish(self, pubkey: &str) -> Result<CacheMeta, String> {
        self.finish_inner(&|bytes, signature| {
            super::verify::verify_with_key(
                bytes,
                signature,
                pubkey,
                "Desktop update",
            )
        })
    }

    #[cfg(test)]
    pub(super) fn finish_with_verifier(
        self,
        verify_signature: &dyn Fn(&[u8], &str) -> Result<(), String>,
    ) -> Result<CacheMeta, String> {
        self.finish_inner(verify_signature)
    }
}

impl Drop for StagedDownload {
    fn drop(&mut self) {
        if !self.committed {
            self.package_file.take();
            remove_tree_best_effort(&self.temp_dir);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyQuarantineReport {
    pub quarantined_dir: Option<PathBuf>,
    pub removed_files: u32,
    pub renamed_files: u32,
}

/// Once-per-startup legacy v1 cache quarantine. Never reads legacy JSON to
/// infer channel/scope (it lacks those fields); renames intact legacy files
/// into `updates/quarantine/legacy-v1-<epoch_ms>/` or deletes them if the
/// quarantine rename fails.
pub fn quarantine_legacy_cache(updates_root: &Path) -> LegacyQuarantineReport {
    let mut report = LegacyQuarantineReport {
        quarantined_dir: None,
        removed_files: 0,
        renamed_files: 0,
    };
    let legacy_names = [LEGACY_PENDING_BIN, LEGACY_PENDING_TMP, LEGACY_PENDING_JSON];
    let existing: Vec<&str> = legacy_names
        .iter()
        .copied()
        .filter(|name| updates_root.join(name).exists())
        .collect();
    if existing.is_empty() {
        return report;
    }
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let quarantine_root = updates_root.join("quarantine");
    let quarantine_dir = quarantine_root.join(format!("legacy-v1-{epoch_ms}"));
    let mut dir_ready = fs::create_dir_all(&quarantine_dir).is_ok();
    if dir_ready {
        report.quarantined_dir = Some(quarantine_dir.clone());
    }
    for name in existing {
        let source = updates_root.join(name);
        let bytes = fs::metadata(&source).map(|m| m.len()).unwrap_or(0);
        let mut renamed = false;
        if dir_ready {
            let destination = quarantine_dir.join(name);
            match fs::rename(&source, &destination) {
                Ok(()) => {
                    renamed = true;
                    report.renamed_files += 1;
                    log_path_event("legacy-quarantine-renamed", &destination, Some(bytes));
                }
                Err(_) => {
                    dir_ready = false;
                }
            }
        }
        if !renamed {
            match fs::remove_file(&source) {
                Ok(()) => {
                    report.removed_files += 1;
                    log_path_event("legacy-quarantine-deleted", &source, Some(bytes));
                }
                Err(_) => {
                    log_path_event("legacy-quarantine-delete-failed", &source, Some(bytes));
                }
            }
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA_A: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const SHA_B: &str = "1111111111111111111111111111111111111111111111111111111111111111";
    const SIG: &str = "untrusted signature";

    fn beta_meta(release: &str, sha: &str, size: u64, generation: u64) -> CacheMeta {
        CacheMeta {
            schema_version: 2,
            channel: CacheChannel::Beta,
            target: "windows-x86_64".into(),
            scope: "beta-agenteam-dev-user_1".into(),
            release_id: release.into(),
            version: "0.8.16".into(),
            sha256: sha.into(),
            size_bytes: size,
            signature: SIG.into(),
            generation,
            downloaded_at: "2026-12-15T05:00:00Z".into(),
        }
    }

    fn stable_meta() -> CacheMeta {
        CacheMeta {
            schema_version: 2,
            channel: CacheChannel::Stable,
            target: "windows-x86_64".into(),
            scope: "stable".into(),
            release_id: stable_release_id(SHA_A).unwrap(),
            version: "0.8.15".into(),
            sha256: SHA_A.into(),
            size_bytes: 5,
            signature: SIG.into(),
            generation: 0,
            downloaded_at: "2026-12-15T05:00:00Z".into(),
        }
    }

    fn verify_ok(_bytes: &[u8], _sig: &str) -> Result<(), String> {
        Ok(())
    }

    fn stage_bytes(root: &Path, meta: &CacheMeta, bytes: &[u8]) -> Result<CacheMeta, String> {
        let mut staged = StagedDownload::begin(root, &meta.scope, &meta.target, meta.clone())?;
        staged.write_chunk(bytes)?;
        staged.finish_with_verifier(&verify_ok)
    }

    #[test]
    fn v2_layout_and_atomic_commit_roundtrip() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello";
        let meta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", SHA_A /* mismatch fixed below */, 5, 1);
        let mut meta = meta;
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        let committed = stage_bytes(&updates, &meta, payload).unwrap();
        assert_eq!(committed, meta);

        let active = active_path(&updates, &meta.scope, &meta.target).unwrap();
        assert!(active.exists());
        let release = release_dir(&updates, &meta.scope, &meta.target, &meta.release_id).unwrap();
        assert!(release.join("package.bin").exists());
        assert!(release.join("meta.json").exists());
        // Temp directories are removed after commit.
        let leftovers: Vec<_> = fs::read_dir(release.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());

        let loaded = read_active(&updates, &meta.scope, &meta.target).unwrap().unwrap();
        assert_eq!(loaded, meta);
        let (verified_meta, bytes) =
            load_verified_active(&updates, &meta.scope, &meta.target, &verify_ok)
                .unwrap()
                .unwrap();
        assert_eq!(verified_meta, meta);
        assert_eq!(bytes, payload);
    }

    #[test]
    fn restarted_stage_reuses_prefix_but_still_requires_signature() {
        use crate::resource_download::Action;
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let hash = crate::updater::pop::body_sha256_hex(b"hello");
        let meta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", &hash, 5, 1);
        let begin = || {
            let mut stage = StagedDownload::begin(&updates, &meta.scope, &meta.target, meta.clone()).unwrap();
            stage.resume("https://download.agenteamhub.com/test").unwrap();
            stage
        };
        let mut first = begin();
        let response = tauri::http::Response::builder().header("etag", "\"v1\"")
            .header("content-length", "5").body("hello").unwrap().into();
        first.partial().accept(&response, Some(5)).unwrap();
        first.write_chunk(b"he").unwrap();
        drop(first);
        let mut second = begin();
        assert_eq!(second.partial().written, 2);
        let response = tauri::http::Response::builder().status(206)
            .header("content-range", "bytes 2-4/5").body("llo").unwrap().into();
        assert_eq!(second.partial().accept(&response, Some(5)).unwrap().0, Action::Stream);
        second.write_chunk(b"llo").unwrap();
        assert!(second.adopt_partial(false, None).unwrap());
        assert!(second.finish_with_verifier(&|bytes, _| {
            assert_eq!(bytes, b"hello");
            Err("signature rejected".into())
        }).is_err());
        assert!(read_active(&updates, &meta.scope, &meta.target).unwrap().is_none());
    }

    #[test]
    fn staging_rejects_oversized_or_incomplete_or_tampered_payloads_and_keeps_old_active() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello";
        let meta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", &crate::updater::pop::body_sha256_hex(payload), 5, 1);
        stage_bytes(&updates, &meta, payload).unwrap();

        // Oversized chunk aborts.
        let mut staged = StagedDownload::begin(&updates, &meta.scope, &meta.target, meta.clone()).unwrap();
        staged.write_chunk(b"abc").unwrap();
        assert!(staged.write_chunk(b"def").is_err());
        drop(staged);

        // Short payload fails finalize.
        let mut staged = StagedDownload::begin(&updates, &meta.scope, &meta.target, meta.clone()).unwrap();
        staged.write_chunk(b"hel").unwrap();
        assert!(staged.finish_with_verifier(&verify_ok).is_err());

        // SHA mismatch fails finalize.
        let mut wrong_hash = meta.clone();
        wrong_hash.sha256 = SHA_B.into();
        wrong_hash.release_id = "rel_01j9z3k4m5n6p7q8r9s0t1u2v4".into();
        let mut staged = StagedDownload::begin(
            &updates,
            &wrong_hash.scope.clone(),
            &wrong_hash.target.clone(),
            wrong_hash,
        )
        .unwrap();
        staged.write_chunk(payload).unwrap();
        assert!(staged.finish_with_verifier(&verify_ok).is_err());

        // Signature rejection fails finalize.
        let mut bad_sig = meta.clone();
        bad_sig.release_id = "rel_01j9z3k4m5n6p7q8r9s0t1u2v5".into();
        let mut staged = StagedDownload::begin(
            &updates,
            &bad_sig.scope.clone(),
            &bad_sig.target.clone(),
            bad_sig,
        )
        .unwrap();
        staged.write_chunk(payload).unwrap();
        assert!(staged
            .finish_with_verifier(&|_, _| Err("signature mismatch".into()))
            .is_err());

        // Original active remains intact and no temp dirs remain.
        assert_eq!(read_active(&updates, &meta.scope, &meta.target).unwrap().unwrap(), meta);
        let dir = scope_target_dir(&updates, &meta.scope, &meta.target).unwrap();
        let leftovers: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());

        // Tampering with cached bytes is detected by load_verified_active.
        let pkg = package_path(&updates, &meta.scope, &meta.target, &meta.release_id).unwrap();
        fs::write(&pkg, b"hell0").unwrap();
        assert!(load_verified_active(&updates, &meta.scope, &meta.target, &verify_ok).is_err());
    }

    #[test]
    fn strict_schema_rejects_unknown_missing_wrong_type_and_invalid_values() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello";
        let meta = stable_meta();
        // Fix size/sha semantics for stable.
        let mut meta = meta;
        meta.size_bytes = 5;
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        meta.release_id = stable_release_id(&meta.sha256).unwrap();
        stage_bytes(&updates, &meta, payload).unwrap();

        let active = active_path(&updates, &meta.scope, &meta.target).unwrap();
        let raw = fs::read_to_string(&active).unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap();

        // Unknown field rejected.
        let mut with_extra = value.clone();
        with_extra
            .as_object_mut()
            .unwrap()
            .insert("unknown".into(), serde_json::json!("x"));
        fs::write(&active, with_extra.to_string()).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).is_err());

        // Missing field rejected.
        let mut missing = value.clone();
        missing.as_object_mut().unwrap().remove("generation");
        fs::write(&active, missing.to_string()).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).is_err());

        // Wrong type rejected.
        let mut wrong_type = value.clone();
        wrong_type["size_bytes"] = serde_json::json!("5");
        fs::write(&active, wrong_type.to_string()).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).is_err());

        // v-prefixed version rejected.
        let mut with_v = value.clone();
        with_v["version"] = serde_json::json!("v0.8.15");
        fs::write(&active, with_v.to_string()).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).is_err());

        // Beta requires generation >= 1 and beta scope; stable generation is 0.
        let mut bad_beta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", &meta.sha256, 5, 0);
        bad_beta.downloaded_at = "2026-12-15T05:00:00Z".into();
        assert!(bad_beta.validate().is_err());
        let mut bad_scope = bad_beta.clone();
        bad_scope.generation = 1;
        bad_scope.scope = "stable".into();
        assert!(bad_scope.validate().is_err());
        let mut bad_stable_gen = stable_meta();
        bad_stable_gen.generation = 1;
        assert!(bad_stable_gen.validate().is_err());

        // Path traversal / slash injection rejected at path derivation.
        assert!(scope_target_dir(&updates, "../stable", "windows-x86_64").is_err());
        assert!(scope_target_dir(&updates, "stable", "../windows-x86_64").is_err());
        assert!(release_dir(&updates, "stable", "windows-x86_64", "../escape").is_err());
        assert!(active_path(&updates, "stable", "linux-x86_64").is_err());

        // Restore valid metadata and ensure active/meta divergence is rejected.
        fs::write(&active, &raw).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).unwrap().is_some());
        let release_meta = meta_path(&updates, &meta.scope, &meta.target, &meta.release_id).unwrap();
        let mut other = meta.clone();
        other.downloaded_at = "2026-12-15T06:00:00Z".into();
        fs::write(&release_meta, serde_json::to_vec(&other).unwrap()).unwrap();
        assert!(read_active(&updates, &meta.scope, &meta.target).is_err());

        // Empty or malformed JSON.
        assert!(parse_meta_json("{}").is_err());
        assert!(parse_meta_json("[]").is_err());
        assert!(parse_meta_json("not json").is_err());
    }

    #[test]
    fn update_generation_refreshes_both_meta_and_active_without_decrease() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello";
        let mut meta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", "", 5, 1);
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        stage_bytes(&updates, &meta, payload).unwrap();

        let updated = update_active_generation(
            &updates,
            &meta.scope,
            &meta.target,
            &meta.release_id,
            7,
        )
        .unwrap();
        assert_eq!(updated.generation, 7);
        let active = read_active(&updates, &meta.scope, &meta.target).unwrap().unwrap();
        assert_eq!(active.generation, 7);
        let disk_meta = parse_meta_bytes(
            &fs::read(meta_path(&updates, &meta.scope, &meta.target, &meta.release_id).unwrap())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(disk_meta, active);
        assert!(update_active_generation(
            &updates,
            &meta.scope,
            &meta.target,
            &meta.release_id,
            6
        )
        .is_err());
    }

    #[test]
    fn legacy_v1_cache_is_quarantined_without_reading_json_or_backfill() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        fs::create_dir_all(&updates).unwrap();
        // Old metadata lacks channel/scope/release_id/generation/sha256.
        fs::write(
            updates.join(LEGACY_PENDING_JSON),
            r#"{"version":"0.8.14"}"#,
        )
        .unwrap();
        fs::write(updates.join(LEGACY_PENDING_BIN), b"old-package").unwrap();
        fs::write(updates.join(LEGACY_PENDING_TMP), b"partial").unwrap();

        let report = quarantine_legacy_cache(&updates);
        assert_eq!(report.renamed_files, 3);
        assert_eq!(report.removed_files, 0);
        let quarantine_dir = report.quarantined_dir.expect("quarantine dir");
        assert!(quarantine_dir.starts_with(updates.join("quarantine")));
        assert!(quarantine_dir
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("legacy-v1-"));
        assert!(quarantine_dir.join(LEGACY_PENDING_JSON).exists());
        assert!(quarantine_dir.join(LEGACY_PENDING_BIN).exists());
        assert!(quarantine_dir.join(LEGACY_PENDING_TMP).exists());

        for name in [LEGACY_PENDING_BIN, LEGACY_PENDING_JSON, LEGACY_PENDING_TMP] {
            assert!(!updates.join(name).exists());
        }
        // Nothing is backfilled into v2.
        assert!(!v2_root(&updates).exists());
        assert!(read_active(&updates, "stable", "windows-x86_64")
            .unwrap()
            .is_none());

        // Second startup is a no-op.
        let second = quarantine_legacy_cache(&updates);
        assert_eq!(second.renamed_files, 0);
        assert_eq!(second.removed_files, 0);
        assert!(second.quarantined_dir.is_none());
    }

    #[test]
    fn clear_scope_artifacts_removes_active_release_and_temp_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello";
        let mut meta = beta_meta("rel_01j9z3k4m5n6p7q8r9s0t1u2v3", "", 5, 1);
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        stage_bytes(&updates, &meta, payload).unwrap();
        let dir = scope_target_dir(&updates, &meta.scope, &meta.target).unwrap();
        fs::create_dir_all(dir.join(".tmp-rel_01j9z3k4m5n6p7q8r9s0t1u2v9-1-abc")).unwrap();

        clear_scope_artifacts(&updates, &meta.scope, &meta.target).unwrap();
        assert!(!active_path(&updates, &meta.scope, &meta.target).unwrap().exists());
        assert!(!release_dir(&updates, &meta.scope, &meta.target, &meta.release_id)
            .unwrap()
            .exists());
        assert!(!dir.join(".tmp-rel_01j9z3k4m5n6p7q8r9s0t1u2v9-1-abc").exists());
    }

    #[test]
    fn update_preferences_atomic_roundtrip_and_corrupt_or_missing_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());

        // Missing file falls back to safe defaults.
        assert_eq!(read_update_preferences(&updates).unwrap(), None);
        assert_eq!(
            read_update_preferences_or_default(&updates),
            UpdatePreferences::default()
        );

        let prefs = UpdatePreferences {
            schema_version: UPDATE_PREFERENCES_SCHEMA_VERSION,
            auto_check_enabled: false,
            skipped_stable_version: Some("0.8.20".to_string()),
            skipped_beta_version: Some("0.8.21-beta.2".to_string()),
        };
        write_update_preferences_atomic(&updates, &prefs).unwrap();
        assert_eq!(
            read_update_preferences(&updates).unwrap(),
            Some(prefs.clone())
        );
        assert_eq!(read_update_preferences_or_default(&updates), prefs);

        // Exact 4-field JSON contract.
        let path = update_preferences_path(&updates);
        let raw = fs::read_to_string(&path).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let obj = value.as_object().unwrap();
        assert_eq!(obj.len(), 4);
        assert_eq!(obj["schema_version"], serde_json::json!(1));
        assert_eq!(obj["auto_check_enabled"], serde_json::json!(false));
        assert_eq!(obj["skipped_stable_version"], serde_json::json!("0.8.20"));
        assert_eq!(
            obj["skipped_beta_version"],
            serde_json::json!("0.8.21-beta.2")
        );

        // Corrupt JSON, unknown fields, and bad versions fail strict parse and
        // gracefully fall back to defaults via read_update_preferences_or_default.
        fs::write(&path, b"{not valid json").unwrap();
        assert!(read_update_preferences(&updates).is_err());
        assert_eq!(
            read_update_preferences_or_default(&updates),
            UpdatePreferences::default()
        );

        let mut extra = value.clone();
        extra
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), serde_json::json!(true));
        fs::write(&path, serde_json::to_vec(&extra).unwrap()).unwrap();
        assert!(read_update_preferences(&updates).is_err());
        assert_eq!(
            read_update_preferences_or_default(&updates),
            UpdatePreferences::default()
        );

        let invalid_ver = UpdatePreferences {
            skipped_stable_version: Some("v0.8.20".to_string()),
            ..UpdatePreferences::default()
        };
        assert!(write_update_preferences_atomic(&updates, &invalid_ver).is_err());

        // Zero temp files left behind.
        let leftovers: Vec<_> = fs::read_dir(v2_root(&updates))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn identical_package_reuse_replaces_then_removes_stale_notes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let payload = b"same signed payload";
        let mut meta = stable_meta();
        meta.size_bytes = payload.len() as u64;
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        meta.release_id = stable_release_id(&meta.sha256).unwrap();
        let path = notes_path(root, &meta.scope, &meta.target, &meta.release_id).unwrap();
        for notes in [Some("first"), Some("revised"), None] {
            let mut stage =
                StagedDownload::begin(root, &meta.scope, &meta.target, meta.clone()).unwrap();
            stage.set_notes(notes);
            stage.write_chunk(payload).unwrap();
            assert_eq!(stage.finish_with_verifier(&verify_ok).unwrap(), meta);
            assert_eq!(path.exists(), notes.is_some());
            assert_eq!(fs::read_to_string(&path).ok().as_deref(), notes);
        }
    }

    #[test]
    fn notes_md_sidecar_roundtrip_truncation_and_strict_11_field_cache_meta() {
        let temp = tempfile::tempdir().unwrap();
        let updates = updates_dir_from_data_dir(temp.path());
        let payload = b"hello-package";
        let mut meta = stable_meta();
        meta.size_bytes = payload.len() as u64;
        meta.sha256 = crate::updater::pop::body_sha256_hex(payload);
        meta.release_id = stable_release_id(&meta.sha256).unwrap();

        let mut staged =
            StagedDownload::begin(&updates, &meta.scope, &meta.target, meta.clone()).unwrap();
        staged.set_notes(Some("  ### 更新内容\n- 支持版本更新说明  \n"));
        staged.write_chunk(payload).unwrap();
        let committed = staged.finish_with_verifier(&verify_ok).unwrap();
        assert_eq!(committed, meta);

        // CacheMeta on disk MUST keep its exact 11-field schema without `notes`.
        let active_raw: serde_json::Value = serde_json::from_slice(
            &fs::read(active_path(&updates, &meta.scope, &meta.target).unwrap()).unwrap(),
        )
        .unwrap();
        assert_eq!(active_raw.as_object().unwrap().len(), 11);
        assert!(active_raw.get("notes").is_none());
        let meta_raw: serde_json::Value = serde_json::from_slice(
            &fs::read(meta_path(&updates, &meta.scope, &meta.target, &meta.release_id).unwrap())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(meta_raw.as_object().unwrap().len(), 11);
        assert!(meta_raw.get("notes").is_none());

        // notes.md sidecar exists and reads back trimmed.
        assert_eq!(
            read_release_notes(&updates, &meta.scope, &meta.target, &meta.release_id).as_deref(),
            Some("### 更新内容\n- 支持版本更新说明")
        );

        // Removing notes.md returns None without breaking verified cache loading.
        write_release_notes_atomic(&updates, &meta.scope, &meta.target, &meta.release_id, None)
            .unwrap();
        assert_eq!(
            read_release_notes(&updates, &meta.scope, &meta.target, &meta.release_id),
            None
        );
        let (loaded_meta, loaded_bytes) =
            load_verified_active(&updates, &meta.scope, &meta.target, &verify_ok)
                .unwrap()
                .unwrap();
        assert_eq!(loaded_meta, meta);
        assert_eq!(loaded_bytes, payload);

        // UTF-8 safe truncation at MAX_RELEASE_NOTES_BYTES (16 KiB).
        let big_cjk = "更新说明测试".repeat(2000);
        assert!(big_cjk.len() > MAX_RELEASE_NOTES_BYTES);
        let sanitized = sanitize_release_notes(Some(&big_cjk)).unwrap();
        assert!(sanitized.len() <= MAX_RELEASE_NOTES_BYTES);
        assert!(std::str::from_utf8(sanitized.as_bytes()).is_ok());
        assert_eq!(sanitize_release_notes(Some("   \n\t  ")), None);
        assert_eq!(sanitize_release_notes(None), None);
    }
}
