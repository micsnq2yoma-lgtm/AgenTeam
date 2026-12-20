//! Team Skills from AgenTeam Hub: install required Skills, offer the rest, and
//! keep Hub-installed Skills on the current version (including roll-back after
//! an admin yanks a version).
//!
//! Contract: AgenTeam-Protocol `hub-api/skills.openapi.yaml`.
//!
//! Trust: a bundle is installed only if its size and SHA-256 match the catalog
//! and its Ed25519 signature verifies against a key pinned in this app
//! (`src/shared/hub-skill-keys.json`). Hub is never trusted to vouch for a
//! bundle on its own. Writing the Skill folder stays with the existing Node
//! installer (same bounded zip extraction, staging and atomic publish as every
//! other Skill source); this module only hands it a verified local zip.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use super::manager::HubAccountManager;
use super::types::{AccountState, HubAccountError, HubAccountStatus, HubTeamView};

mod reconcile;

/// Matches Hub's compressed bundle cap.
const MAX_BUNDLE_BYTES: usize = 10 * 1024 * 1024;
const MAX_ICON_URL_BYTES: usize = 96 * 1024;
const SIGNED_TAG: &str = "agenteam-skill-bundle-v1";
const RECORD_SCHEMA_VERSION: u32 = 1;

pub mod skill_codes {
    pub const NO_TRUSTED_KEYS: &str = "no_trusted_keys";
    pub const UNTRUSTED_KEY: &str = "untrusted_key";
    pub const INVALID_SIGNATURE: &str = "invalid_signature";
    pub const BUNDLE_MISMATCH: &str = "bundle_mismatch";
    pub const CONFLICT: &str = "skill_conflict";
    pub const INSTALL_FAILED: &str = "install_failed";
    pub const NOT_IN_CATALOG: &str = "not_in_catalog";
}

// ---------------------------------------------------------------- wire types

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct WireSkillVersion {
    pub version: String,
    pub sha256: String,
    pub size: u64,
    pub signature: String,
    pub key_id: String,
}

/// Owning team of a `visibility: "team"` Skill. Absent for public Skills.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct WireSkillTeam {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct WireCatalogEntry {
    pub name: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub description: String,
    #[serde(default, alias = "icon_data_url")]
    pub icon_url: Option<String>,
    pub policy: String,
    /// `public` or `team`; absent on legacy Hub catalogs.
    #[serde(default)]
    pub visibility: Option<String>,
    #[serde(default)]
    pub team: Option<WireSkillTeam>,
    pub current: WireSkillVersion,
}

#[derive(Debug, Clone, Deserialize)]
struct WireCatalog {
    skills: Vec<WireCatalogEntry>,
}

// ---------------------------------------------------------------- views

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HubSkillStatus {
    Installed,
    UpdateAvailable,
    NotInstalled,
    /// A Skill with this folder name exists but was not installed from Hub; it is
    /// never overwritten automatically.
    Conflict,
    /// Installed from Hub but no longer offered (removed, or every version yanked).
    NotInCatalog,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSkillTeamView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSkillView {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    pub policy: String,
    /// `public` / `team` so the Plugin Center can separate public official
    /// Skills from organization-exclusive ones. Absent on legacy catalogs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<String>,
    /// Owning team, only when the catalog names one. Absent means the catalog
    /// did not say (legacy), so consumers must fall back to `visibility`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team: Option<HubSkillTeamView>,
    pub current_version: Option<String>,
    pub installed_version: Option<String>,
    pub status: HubSkillStatus,
    /// Last install error code for this Skill, if any.
    pub error: Option<String>,
}

fn sanitize_display_name(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Only the two visibility values the Hub contract defines reach the Renderer;
/// anything else is treated as "catalog did not say".
fn sanitize_visibility(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some("public") => Some("public".to_string()),
        Some("team") => Some("team".to_string()),
        _ => None,
    }
}

fn sanitize_icon_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    if trimmed.len() > MAX_ICON_URL_BYTES {
        return None;
    }
    const ALLOWED_PREFIXES: &[&str] = &[
        "https://",
        "data:image/png;base64,",
        "data:image/svg+xml;base64,",
        "data:image/webp;base64,",
        "data:image/jpeg;base64,",
    ];
    if ALLOWED_PREFIXES
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
    {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubSkillsState {
    pub trusted_keys: bool,
    pub checked_at: Option<i64>,
    pub skills: Vec<HubSkillView>,
    pub last_error: Option<HubAccountError>,
}

// ----------------------------------------------------------- trusted keys

#[derive(Clone, Default)]
pub struct TrustedKeys(BTreeMap<String, VerifyingKey>);

#[derive(Deserialize)]
struct KeyFile {
    keys: BTreeMap<String, String>,
}

impl TrustedKeys {
    /// Keys pinned in the app build.
    pub fn pinned() -> Self {
        Self::from_json(include_str!("../../../src/shared/hub-skill-keys.json")).unwrap_or_else(
            |error| {
                crate::ulog_warn!("[hub-skills] pinned key file is invalid: {}", error);
                Self::default()
            },
        )
    }

    pub fn from_json(json: &str) -> Result<Self, String> {
        let file: KeyFile = serde_json::from_str(json).map_err(|e| e.to_string())?;
        let mut keys = BTreeMap::new();
        for (id, b64) in file.keys {
            let raw = STANDARD
                .decode(b64.trim())
                .map_err(|_| format!("key {id} is not base64"))?;
            let arr: [u8; 32] = raw
                .try_into()
                .map_err(|_| format!("key {id} must be 32 bytes"))?;
            let key = VerifyingKey::from_bytes(&arr)
                .map_err(|_| format!("key {id} is not a valid Ed25519 key"))?;
            keys.insert(id, key);
        }
        Ok(TrustedKeys(keys))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

fn lower_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
            let _ = write!(out, "{b:02x}");
            out
        })
}

pub fn signed_message(name: &str, version: &str, sha256: &str) -> String {
    format!("{SIGNED_TAG}\n{name}\n{version}\n{sha256}\n")
}

/// Every check that must pass before a bundle reaches the installer.
pub fn verify_bundle(
    keys: &TrustedKeys,
    name: &str,
    v: &WireSkillVersion,
    bytes: &[u8],
) -> Result<(), &'static str> {
    if keys.is_empty() {
        return Err(skill_codes::NO_TRUSTED_KEYS);
    }
    let sha = lower_hex(&Sha256::digest(bytes));
    if bytes.len() as u64 != v.size || sha != v.sha256 {
        return Err(skill_codes::BUNDLE_MISMATCH);
    }
    let key = keys.0.get(&v.key_id).ok_or(skill_codes::UNTRUSTED_KEY)?;
    let sig = STANDARD
        .decode(&v.signature)
        .ok()
        .and_then(|raw| Signature::from_slice(&raw).ok())
        .ok_or(skill_codes::INVALID_SIGNATURE)?;
    key.verify_strict(signed_message(name, &v.version, &sha).as_bytes(), &sig)
        .map_err(|_| skill_codes::INVALID_SIGNATURE)
}

// ------------------------------------------------------------- installer

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallOutcome {
    Installed,
    /// The folder exists and was not ours to overwrite.
    Conflict,
}

pub type InstallFuture<'a> =
    Pin<Box<dyn Future<Output = Result<InstallOutcome, String>> + Send + 'a>>;

/// Writes a verified bundle into the user Skills directory.
pub trait SkillInstaller: Send + Sync {
    fn install_zip<'a>(
        &'a self,
        zip_path: &'a Path,
        folder: &'a str,
        overwrite: bool,
    ) -> InstallFuture<'a>;
}

/// Production installer: the Global Sidecar's existing Skill install route,
/// which accepts a local `.zip` and applies the shared package limits.
pub struct SidecarSkillInstaller;

impl SkillInstaller for SidecarSkillInstaller {
    fn install_zip<'a>(
        &'a self,
        zip_path: &'a Path,
        folder: &'a str,
        overwrite: bool,
    ) -> InstallFuture<'a> {
        Box::pin(sidecar_install_zip(zip_path, folder, overwrite))
    }
}

async fn sidecar_install_zip(
    zip_path: &Path,
    folder: &str,
    overwrite: bool,
) -> Result<InstallOutcome, String> {
    use tauri::Manager;
    let app = crate::logger::get_app_handle().ok_or("app not ready")?;
    let sidecars = app.state::<crate::sidecar::ManagedSidecarManager>();
    let manager = sidecars.inner().clone();
    let dispatch = crate::sse_proxy::acquire_global_dispatch_with_wait(&manager)
        .await
        .map_err(|_| "Skill installer is not available".to_string())?;
    let url = dispatch
        .url_for_path("/api/skill/install-from-url")
        .map_err(|_| "Skill installer is not available".to_string())?;
    let mut selection = serde_json::json!({ "folderNames": [folder] });
    if overwrite {
        selection["overwrite"] = serde_json::json!([folder]);
    }
    let result = async {
        let resp = crate::local_http::json_client(std::time::Duration::from_secs(120))
            .post(url)
            .json(&serde_json::json!({
                "url": zip_path.to_string_lossy(),
                "scope": "user",
                "confirmedSelection": selection,
            }))
            .send()
            .await
            .map_err(|_| "Skill installer did not answer".to_string())?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.unwrap_or_default();
        if status == reqwest::StatusCode::CONFLICT || body["conflict"] == true {
            return Ok(InstallOutcome::Conflict);
        }
        if body["success"] == true {
            Ok(InstallOutcome::Installed)
        } else {
            Err(body["error"]
                .as_str()
                .unwrap_or("Skill install failed")
                .to_string())
        }
    }
    .await;
    drop(dispatch);
    result
}

// ----------------------------------------------------------------- record

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledRecord {
    #[serde(default)]
    visibility: Option<String>,
    #[serde(default)]
    team_id: Option<String>,
    #[serde(default)]
    team_slug: Option<String>,
    version: String,
    sha256: String,
}

/// What this client installed from Hub. Only these folders may be updated or
/// rolled back automatically; anything else in the Skills directory is the
/// user's and is left alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordFile {
    schema_version: u32,
    #[serde(default)]
    installed: BTreeMap<String, InstalledRecord>,
    #[serde(default)]
    conflicts: BTreeSet<String>,
}

impl Default for RecordFile {
    fn default() -> Self {
        RecordFile {
            schema_version: RECORD_SCHEMA_VERSION,
            installed: BTreeMap::new(),
            conflicts: BTreeSet::new(),
        }
    }
}

fn load_record(path: &Path) -> RecordFile {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_record(path: &Path, record: &RecordFile) -> std::io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("record path has no parent"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".skills.json.{}.tmp", std::process::id()));
    std::fs::write(
        &tmp,
        serde_json::to_vec_pretty(record).map_err(std::io::Error::other)?,
    )?;
    std::fs::rename(&tmp, path)?;
    crate::durable_fs::sync_directory(dir)
}

pub fn default_record_path() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|d| d.join("hub").join("skills.json"))
}

// ------------------------------------------------------------------ sync

struct State {
    record: RecordFile,
    catalog: Option<Vec<WireCatalogEntry>>,
    checked_at: Option<i64>,
    errors: BTreeMap<String, String>,
    last_error: Option<HubAccountError>,
}

pub struct HubSkills {
    account: Arc<HubAccountManager>,
    installer: Arc<dyn SkillInstaller>,
    keys: TrustedKeys,
    record_path: PathBuf,
    staging_dir: PathBuf,
    clock: super::manager::Clock,
    /// Serializes sync and installs; also guards the cached state.
    state: Mutex<State>,
    on_change: Option<Arc<dyn Fn(HubSkillsState) + Send + Sync>>,
}

impl HubSkills {
    pub fn new(
        account: Arc<HubAccountManager>,
        installer: Arc<dyn SkillInstaller>,
        keys: TrustedKeys,
        record_path: PathBuf,
        clock: super::manager::Clock,
        on_change: Option<Arc<dyn Fn(HubSkillsState) + Send + Sync>>,
    ) -> Self {
        let staging_dir = record_path
            .parent()
            .map(|d| d.join("staging"))
            .unwrap_or_else(|| PathBuf::from("staging"));
        HubSkills {
            account,
            installer,
            keys,
            state: Mutex::new(State {
                record: load_record(&record_path),
                catalog: None,
                checked_at: None,
                errors: BTreeMap::new(),
                last_error: None,
            }),
            record_path,
            staging_dir,
            clock,
            on_change,
        }
    }

    fn view(&self, s: &State) -> HubSkillsState {
        let mut skills = Vec::new();
        let catalog = s.catalog.as_deref().unwrap_or(&[]);
        for entry in catalog {
            let installed = s.record.installed.get(&entry.name);
            let status = match installed {
                Some(r) if r.version == entry.current.version => HubSkillStatus::Installed,
                Some(_) => HubSkillStatus::UpdateAvailable,
                None if s.record.conflicts.contains(&entry.name) => HubSkillStatus::Conflict,
                None => HubSkillStatus::NotInstalled,
            };
            skills.push(HubSkillView {
                name: entry.name.clone(),
                display_name: sanitize_display_name(entry.display_name.as_deref()),
                description: entry.description.clone(),
                icon_url: sanitize_icon_url(entry.icon_url.as_deref()),
                policy: entry.policy.clone(),
                visibility: sanitize_visibility(entry.visibility.as_deref()),
                team: entry.team.as_ref().map(|team| HubSkillTeamView {
                    id: sanitize_display_name(team.id.as_deref()),
                    slug: sanitize_display_name(team.slug.as_deref()),
                    name: sanitize_display_name(team.name.as_deref()),
                }),
                current_version: Some(entry.current.version.clone()),
                installed_version: installed.map(|r| r.version.clone()),
                status,
                error: s.errors.get(&entry.name).cloned(),
            });
        }
        HubSkillsState {
            trusted_keys: !self.keys.is_empty(),
            checked_at: s.checked_at,
            skills,
            last_error: s.last_error.clone(),
        }
    }

    pub async fn state(&self) -> HubSkillsState {
        self.view(&*self.state.lock().await)
    }

    fn publish(&self, s: &State) -> HubSkillsState {
        let view = self.view(s);
        if let Some(cb) = &self.on_change {
            cb(view.clone());
        }
        view
    }

    fn persist(&self, s: &State) {
        if let Err(error) = save_record(&self.record_path, &s.record) {
            crate::ulog_warn!("[hub-skills] cannot save install record: {}", error);
        }
    }

    fn reconcile_locked(&self, s: &mut State, status: &HubAccountStatus, fresh: bool) {
        let signed_in = status.state == AccountState::SignedIn;
        let teams: &[HubTeamView] = if signed_in { &status.teams } else { &[] };
        if let Some(entries) = &mut s.catalog {
            entries.retain(|e| signed_in && reconcile::allowed(e, teams));
        }
        let before = s.record.clone();
        if let Some(root) = self.record_path.parent()
            .filter(|dir| dir.ends_with("hub"))
            .and_then(Path::parent)
        {
            reconcile::prune(root, &mut s.record, teams,
                if fresh { s.catalog.as_deref() } else { None }, signed_in);
        }
        if s.record != before {
            self.persist(s);
        }
    }

    pub(super) async fn reconcile_membership(&self) {
        let mut s = self.state.lock().await;
        self.reconcile_locked(&mut s, &self.account.status().await, false);
        self.publish(&s);
    }

    async fn fetch_catalog(&self) -> Result<Vec<WireCatalogEntry>, HubAccountError> {
        let catalog: WireCatalog = self
            .account
            .authorized(reqwest::Method::GET, "/v1/skills", None)
            .await?;
        let status = self.account.status().await;
        Ok(catalog.skills.into_iter().filter(|entry| {
            status.state == AccountState::SignedIn && reconcile::allowed(entry, &status.teams)
        }).collect())
    }

    /// Refresh the catalog and, when `auto_required`, install / update / roll back
    /// every `required` Skill. Per-Skill failures are recorded, not fatal.
    pub async fn sync(&self, auto_required: bool) -> Result<HubSkillsState, HubAccountError> {
        let mut s = self.state.lock().await;
        let catalog = match self.fetch_catalog().await {
            Ok(c) => c,
            Err(e) => {
                s.last_error = Some(e.clone());
                self.publish(&s);
                return Err(e);
            }
        };
        s.last_error = None;
        s.checked_at = Some((self.clock)());
        s.catalog = Some(catalog.clone());
        self.reconcile_locked(&mut s, &self.account.status().await, true);
        let mut changed = false;
        if auto_required {
            for entry in catalog.iter().filter(|e| e.policy == "required") {
                let installed = s.record.installed.get(&entry.name);
                if installed.is_some_and(|r| r.version == entry.current.version) {
                    continue;
                }
                if installed.is_none() && s.record.conflicts.contains(&entry.name) {
                    continue; // the user's own Skill keeps the name; shown as conflict
                }
                changed |= self.install_locked(&mut s, entry).await;
            }
        }
        if changed {
            self.report(&s).await;
        }
        self.reconcile_locked(&mut s, &self.account.status().await, false);
        Ok(self.publish(&s))
    }

    /// Install or update one catalog Skill on request (any policy).
    pub async fn install(&self, name: &str) -> Result<HubSkillsState, HubAccountError> {
        let mut s = self.state.lock().await;
        let catalog = self.fetch_catalog().await?;
        s.checked_at = Some((self.clock)());
        s.catalog = Some(catalog.clone());
        self.reconcile_locked(&mut s, &self.account.status().await, true);
        let Some(entry) = catalog.iter().find(|e| e.name == name) else {
            return Err(HubAccountError::new(
                skill_codes::NOT_IN_CATALOG,
                "组织目录中没有这个技能",
            ));
        };
        // An explicit request may retry a previous conflict check.
        s.record.conflicts.remove(name);
        if self.install_locked(&mut s, entry).await {
            self.report(&s).await;
        }
        self.reconcile_locked(&mut s, &self.account.status().await, false);
        let view = self.publish(&s);
        match s.errors.get(name) {
            Some(code) => Err(HubAccountError::new(code, "技能安装失败")),
            None => Ok(view),
        }
    }

    /// Download, verify and install one entry. Returns whether the record changed.
    async fn install_locked(&self, s: &mut State, entry: &WireCatalogEntry) -> bool {
        let name = entry.name.clone();
        let fail = |s: &mut State, code: &str| {
            crate::ulog_warn!("[hub-skills] install skipped skill={} code={}", name, code);
            s.errors.insert(name.clone(), code.to_string());
            false
        };
        if self.keys.is_empty() {
            return fail(s, skill_codes::NO_TRUSTED_KEYS);
        }
        let v = &entry.current;
        let path = format!("/v1/skills/{}/versions/{}/bundle", entry.name, v.version);
        let bytes = match self
            .account
            .authorized_raw(reqwest::Method::GET, &path, None, MAX_BUNDLE_BYTES)
            .await
        {
            Ok(b) => b,
            Err(e) => return fail(s, &e.code),
        };
        if let Err(code) = verify_bundle(&self.keys, &entry.name, v, &bytes) {
            return fail(s, code);
        }
        let status = self.account.status().await;
        if status.state != AccountState::SignedIn || !reconcile::allowed(entry, &status.teams) {
            return fail(s, skill_codes::NOT_IN_CATALOG);
        }
        let zip_path = self
            .staging_dir
            .join(format!("{}-{}.zip", entry.name, &v.sha256[..12]));
        if std::fs::create_dir_all(&self.staging_dir)
            .and_then(|_| std::fs::write(&zip_path, &bytes))
            .is_err()
        {
            return fail(s, skill_codes::INSTALL_FAILED);
        }
        let overwrite = s.record.installed.contains_key(&entry.name);
        let outcome = self
            .installer
            .install_zip(&zip_path, &entry.name, overwrite)
            .await;
        let _ = std::fs::remove_file(&zip_path);
        match outcome {
            Ok(InstallOutcome::Installed) => {
                s.errors.remove(&entry.name);
                s.record.conflicts.remove(&entry.name);
                s.record.installed.insert(
                    entry.name.clone(),
                    InstalledRecord {
                        visibility: entry.visibility.clone(),
                        team_id: entry.team.as_ref().and_then(|t| t.id.clone()),
                        team_slug: entry.team.as_ref().and_then(|t| t.slug.clone()),
                        version: v.version.clone(),
                        sha256: v.sha256.clone(),
                    },
                );
                self.persist(s);
                crate::ulog_info!(
                    "[hub-skills] installed skill={} version={}",
                    entry.name,
                    v.version
                );
                true
            }
            Ok(InstallOutcome::Conflict) => {
                s.record.conflicts.insert(entry.name.clone());
                self.persist(s);
                fail(s, skill_codes::CONFLICT)
            }
            Err(error) => {
                crate::ulog_warn!(
                    "[hub-skills] installer error skill={}: {}",
                    entry.name,
                    error
                );
                fail(s, skill_codes::INSTALL_FAILED)
            }
        }
    }

    /// Best effort: tell Hub which team Skill versions this device runs.
    async fn report(&self, s: &State) {
        let installed: Vec<_> = s
            .record
            .installed
            .iter()
            .map(|(name, r)| serde_json::json!({ "name": name, "version": r.version }))
            .collect();
        if let Err(e) = self
            .account
            .authorized::<serde_json::Value>(
                reqwest::Method::PUT,
                "/v1/devices/current/skills",
                Some(serde_json::json!({ "installed": installed })),
            )
            .await
        {
            crate::ulog_info!("[hub-skills] install report failed code={}", e.code);
        }
    }
}

#[cfg(test)]
mod metadata_tests {
    use super::*;

    #[test]
    fn wire_catalog_entry_deserializes_display_name_and_icon_url_and_alias() {
        let with_icon_url: WireCatalogEntry = serde_json::from_value(serde_json::json!({
            "name": "eentmzk-pbs",
            "display_name": "麻醉科排班系统",
            "description": "排班查询",
            "icon_url": "https://api.agenteamhub.com/assets/pbs.png",
            "policy": "optional",
            "current": {
                "version": "1.0.0",
                "sha256": "abc",
                "size": 123,
                "signature": "sig",
                "key_id": "k1"
            }
        }))
        .expect("deserialize with icon_url");
        assert_eq!(with_icon_url.display_name.as_deref(), Some("麻醉科排班系统"));
        assert_eq!(
            with_icon_url.icon_url.as_deref(),
            Some("https://api.agenteamhub.com/assets/pbs.png")
        );

        let with_alias: WireCatalogEntry = serde_json::from_value(serde_json::json!({
            "name": "eentmzk-pbs",
            "description": "排班查询",
            "icon_data_url": "data:image/png;base64,AAAA",
            "policy": "optional",
            "current": {
                "version": "1.0.0",
                "sha256": "abc",
                "size": 123,
                "signature": "sig",
                "key_id": "k1"
            }
        }))
        .expect("deserialize with icon_data_url alias");
        assert_eq!(with_alias.display_name, None);
        assert_eq!(
            with_alias.icon_url.as_deref(),
            Some("data:image/png;base64,AAAA")
        );

        let legacy: WireCatalogEntry = serde_json::from_value(serde_json::json!({
            "name": "legacy-skill",
            "description": "legacy",
            "policy": "optional",
            "current": {
                "version": "1.0.0",
                "sha256": "abc",
                "size": 123,
                "signature": "sig",
                "key_id": "k1"
            }
        }))
        .expect("deserialize legacy without optional fields");
        assert_eq!(legacy.display_name, None);
        assert_eq!(legacy.icon_url, None);
        assert_eq!(legacy.visibility, None);
        assert_eq!(legacy.team, None);
    }

    #[test]
    fn wire_catalog_entry_deserializes_public_and_team_ownership() {
        let public: WireCatalogEntry = serde_json::from_value(serde_json::json!({
            "name": "literature",
            "description": "学术文献",
            "policy": "optional",
            "visibility": "public",
            "team": null,
            "current": {
                "version": "1.0.0",
                "sha256": "abc",
                "size": 123,
                "signature": "sig",
                "key_id": "k1"
            }
        }))
        .expect("deserialize public entry");
        assert_eq!(public.visibility.as_deref(), Some("public"));
        assert_eq!(public.team, None);

        let team: WireCatalogEntry = serde_json::from_value(serde_json::json!({
            "name": "eentmzk-pbs",
            "description": "排班查询",
            "policy": "required",
            "visibility": "team",
            "team": { "id": "team-eent", "slug": "eentmzk", "name": "EENT 麻醉科" },
            "current": {
                "version": "1.2.0",
                "sha256": "abc",
                "size": 123,
                "signature": "sig",
                "key_id": "k1"
            }
        }))
        .expect("deserialize team entry");
        assert_eq!(team.visibility.as_deref(), Some("team"));
        assert_eq!(
            team.team.as_ref().and_then(|t| t.slug.as_deref()),
            Some("eentmzk")
        );
    }

    #[test]
    fn sanitize_icon_url_allows_safe_schemes_and_rejects_unsafe_or_oversized() {
        assert_eq!(
            sanitize_icon_url(Some("  https://cdn.example.com/logo.png  ")).as_deref(),
            Some("https://cdn.example.com/logo.png")
        );
        assert!(sanitize_icon_url(Some("data:image/png;base64,AAAA")).is_some());
        assert!(sanitize_icon_url(Some("data:image/svg+xml;base64,PHN2Zz4=")).is_some());
        assert!(sanitize_icon_url(Some("data:image/webp;base64,AAAA")).is_some());
        assert!(sanitize_icon_url(Some("data:image/jpeg;base64,AAAA")).is_some());

        assert_eq!(sanitize_icon_url(Some("javascript:alert(1)")), None);
        assert_eq!(sanitize_icon_url(Some("http://insecure.example.com/a.png")), None);
        assert_eq!(sanitize_icon_url(Some("data:text/html;base64,PGgxPg==")), None);
        assert_eq!(sanitize_icon_url(Some("data:image/svg+xml,<svg/>")), None);
        assert_eq!(sanitize_icon_url(Some("   ")), None);

        let oversized = format!("data:image/png;base64,{}", "A".repeat(MAX_ICON_URL_BYTES));
        assert_eq!(sanitize_icon_url(Some(&oversized)), None);
    }

    #[test]
    fn hub_skill_view_serializes_camel_case_and_omits_none_fields() {
        let full = HubSkillView {
            name: "eentmzk-pbs".to_string(),
            display_name: Some("麻醉科排班系统".to_string()),
            description: "desc".to_string(),
            icon_url: Some("https://cdn.example.com/logo.png".to_string()),
            policy: "optional".to_string(),
            visibility: Some("team".to_string()),
            team: Some(HubSkillTeamView {
                id: Some("team-eent".to_string()),
                slug: Some("eentmzk".to_string()),
                name: Some("EENT 麻醉科".to_string()),
            }),
            current_version: Some("1.0.0".to_string()),
            installed_version: None,
            status: HubSkillStatus::NotInstalled,
            error: None,
        };
        let full_json = serde_json::to_value(&full).expect("serialize full view");
        assert_eq!(full_json["displayName"], "麻醉科排班系统");
        assert_eq!(full_json["iconUrl"], "https://cdn.example.com/logo.png");
        assert_eq!(full_json["visibility"], "team");
        assert_eq!(full_json["team"]["slug"], "eentmzk");

        let minimal = HubSkillView {
            display_name: None,
            icon_url: None,
            visibility: None,
            team: None,
            ..full
        };
        let minimal_json = serde_json::to_value(&minimal).expect("serialize minimal view");
        assert!(minimal_json.get("displayName").is_none());
        assert!(minimal_json.get("iconUrl").is_none());
        assert!(minimal_json.get("visibility").is_none());
        assert!(minimal_json.get("team").is_none());
    }

    #[test]
    fn public_visibility_survives_but_unknown_values_are_dropped() {
        assert_eq!(sanitize_visibility(Some("public")).as_deref(), Some("public"));
        assert_eq!(sanitize_visibility(Some("team")).as_deref(), Some("team"));
        assert_eq!(sanitize_visibility(Some("internal")), None);
        assert_eq!(sanitize_visibility(None), None);
    }
}
