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
use super::types::HubAccountError;

/// Matches Hub's compressed bundle cap.
const MAX_BUNDLE_BYTES: usize = 10 * 1024 * 1024;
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

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct WireCatalogEntry {
    pub name: String,
    pub description: String,
    pub policy: String,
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
pub struct HubSkillView {
    pub name: String,
    pub description: String,
    pub policy: String,
    pub current_version: Option<String>,
    pub installed_version: Option<String>,
    pub status: HubSkillStatus,
    /// Last install error code for this Skill, if any.
    pub error: Option<String>,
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
                description: entry.description.clone(),
                policy: entry.policy.clone(),
                current_version: Some(entry.current.version.clone()),
                installed_version: installed.map(|r| r.version.clone()),
                status,
                error: s.errors.get(&entry.name).cloned(),
            });
        }
        if s.catalog.is_some() {
            for (name, r) in &s.record.installed {
                if !catalog.iter().any(|e| &e.name == name) {
                    skills.push(HubSkillView {
                        name: name.clone(),
                        description: String::new(),
                        policy: String::new(),
                        current_version: None,
                        installed_version: Some(r.version.clone()),
                        status: HubSkillStatus::NotInCatalog,
                        error: None,
                    });
                }
            }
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

    async fn fetch_catalog(&self) -> Result<Vec<WireCatalogEntry>, HubAccountError> {
        let catalog: WireCatalog = self
            .account
            .authorized(reqwest::Method::GET, "/v1/skills", None)
            .await?;
        Ok(catalog.skills)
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
        Ok(self.publish(&s))
    }

    /// Install or update one catalog Skill on request (any policy).
    pub async fn install(&self, name: &str) -> Result<HubSkillsState, HubAccountError> {
        let mut s = self.state.lock().await;
        let catalog = self.fetch_catalog().await?;
        s.checked_at = Some((self.clock)());
        s.catalog = Some(catalog.clone());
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
