use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::broadcast;
use uuid::Uuid;

mod chunks;
pub use chunks::ResolvedFragment;
mod curation;
pub(crate) mod linked;
pub use linked::{LinkedFolder, LinkedSourceSnapshot};
mod wiki;
pub mod pool;
pub(crate) mod memory;
pub(crate) use wiki::MAX_WIKI_PAGE_BYTES;
pub use wiki::{LintItem, LintKind, LintReport, LintReportEntry, WikiPageEntry};
pub mod ingest;
#[cfg(test)]
use curation::CURATION_BATCH_LIMIT;

use crate::durable_fs::{rename_directory_noreplace, sync_directory};
use crate::knowledge::chunker::ChunkPosition;
use crate::utils::file_lock::{with_file_lock_blocking, FileLockOptions};
use crate::workspace_files::path_safety::{
    ensure_app_data_directory_no_follow, metadata_is_link_like, read_app_data_file_no_follow,
    write_app_data_file_no_follow,
};

use super::types::{
    create_knowledge_base_id, create_knowledge_source_id, is_knowledge_base_id,
    is_knowledge_source_id, parse_knowledge_ref, KnowledgeBaseId, KnowledgeErrorCode,
    KnowledgeMetadataField, KnowledgeMetadataOrigin, KnowledgeRef, KnowledgeSourceId,
};

use KnowledgeErrorCode::{
    KbCategoryNotAllowed, KbFieldLocked, KbInvalidInput, KbLimitExceeded, KbNotFound,
    KbStoreCorrupt, KbStoreUnavailable,
};

pub type StoreResult<T> = Result<T, KnowledgeErrorCode>;

const REGISTRY: &str = "kbs.json";
const REMOVED: &str = ".removed-";
const STAGING: &str = ".staging-";
const MAX_JSON_BYTES: u64 = 2 * 1024 * 1024;
const DEFAULT_CURATION_INTERVAL: u32 = 4320;
/// User-editable curation rules seeded into every new library. The curator
/// Skill owns the template text so the rules and the workflow that reads them
/// ship together; the Store only copies them before the library is published.
pub(crate) const LIBRARY_TEMPLATES: [(&str, &str); 2] = [
    (
        "ORGANIZE_RULES.md",
        include_str!(
            "../../../bundled-skills/agenteam-knowledge-curator/references/ORGANIZE_RULES.md"
        ),
    ),
    (
        "WIKI_SCHEMA.md",
        include_str!(
            "../../../bundled-skills/agenteam-knowledge-curator/references/WIKI_SCHEMA.md"
        ),
    ),
];

pub(crate) const LIBRARY_TEMPLATES_EN: [(&str, &str); 2] = [
    (
        "ORGANIZE_RULES.md",
        include_str!(
            "../../../bundled-skills/agenteam-knowledge-curator/references/ORGANIZE_RULES.en.md"
        ),
    ),
    (
        "WIKI_SCHEMA.md",
        include_str!(
            "../../../bundled-skills/agenteam-knowledge-curator/references/WIKI_SCHEMA.en.md"
        ),
    ),
];

pub(super) fn library_templates(
    locale: crate::i18n::SupportedLocale,
) -> &'static [(&'static str, &'static str); 2] {
    match locale {
        crate::i18n::SupportedLocale::EnUs => &LIBRARY_TEMPLATES_EN,
        crate::i18n::SupportedLocale::ZhCn => &LIBRARY_TEMPLATES,
    }
}

fn parse_template_locale(tag: &str) -> crate::i18n::SupportedLocale {
    if tag.trim().to_ascii_lowercase().starts_with("en") {
        crate::i18n::SupportedLocale::EnUs
    } else {
        crate::i18n::SupportedLocale::ZhCn
    }
}

/// Resolve the template locale from explicit `config.json` `uiLanguage` when present,
/// defaulting to `ZhCn` when unconfigured so headless stores are independent of OS locale.
pub(super) fn explicit_config_locale(config_path: &Path) -> crate::i18n::SupportedLocale {
    let Ok(raw) = fs::read_to_string(config_path) else {
        return crate::i18n::SupportedLocale::ZhCn;
    };
    let Ok(value) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else {
        return crate::i18n::SupportedLocale::ZhCn;
    };
    match value.get("uiLanguage").and_then(Value::as_str) {
        Some(tag) if tag.eq_ignore_ascii_case("en-US") => crate::i18n::SupportedLocale::EnUs,
        _ => crate::i18n::SupportedLocale::ZhCn,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CurationMode {
    Auto,
    Manual,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentWriteAccess {
    CuratorOnly,
    BoundSessions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBase {
    pub id: KnowledgeBaseId,
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curator_agent_id: Option<String>,
    pub curation_mode: CurationMode,
    pub curation_interval_minutes: u32,
    pub agent_write_access: AgentWriteAccess,
    pub wiki_enabled: bool,
    pub pending_categories: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub pending_category_reasons: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub linked_folders: Vec<LinkedFolder>,
    /// `pool` marks the one system knowledge base that homes every captured
    /// item (the Library pool). It is never listed, bound or edited by users.
    #[serde(default, skip_serializing_if = "KbRole::is_user")]
    pub role: KbRole,
    /// Pool items this knowledge base includes besides its own sources.
    #[serde(default, skip_serializing_if = "KnowledgeScope::is_empty")]
    pub scope: KnowledgeScope,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KbRole {
    #[default]
    User,
    Pool,
}

impl KbRole {
    fn is_user(&self) -> bool {
        *self == KbRole::User
    }
}

/// Which pool items a user knowledge base includes: every item of the listed
/// feeds, every item carrying one of the tags, and the pinned items.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeScope {
    #[serde(default)]
    pub feeds: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub pinned: Vec<KnowledgeSourceId>,
}

impl KnowledgeScope {
    pub fn is_empty(&self) -> bool {
        self.feeds.is_empty() && self.tags.is_empty() && self.pinned.is_empty()
    }

    /// Whether this scope includes a pool item. Pending items are never included.
    pub fn includes(&self, source: &KnowledgeSource) -> bool {
        let Some(provenance) = &source.provenance else {
            return self.pinned.iter().any(|id| id == &source.id);
        };
        if provenance.admission != Admission::Admitted {
            return false;
        }
        if self.pinned.iter().any(|id| id == &source.id)
            || self.feeds.iter().any(|feed| feed == &provenance.feed)
        {
            return true;
        }
        !self.tags.is_empty()
            && source
                .metadata
                .get(&MetadataKey::Tags)
                .and_then(|field| field.value.as_array())
                .is_some_and(|tags| {
                    tags.iter()
                        .filter_map(Value::as_str)
                        .any(|tag| self.tags.iter().any(|wanted| wanted == tag))
                })
    }
}

/// Missing fields retain their values. An explicit null clears the curator.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeBasePatch {
    pub name: Option<String>,
    pub description: Option<String>,
    #[serde(default, deserialize_with = "deserialize_curator")]
    pub curator_agent_id: Option<Option<String>>,
    pub curation_mode: Option<CurationMode>,
    pub curation_interval_minutes: Option<u32>,
    pub agent_write_access: Option<AgentWriteAccess>,
    pub wiki_enabled: Option<bool>,
    pub pending_categories: Option<Vec<String>>,
    /// Optional locale hint used only when seeding initial rule templates on `create`.
    pub locale: Option<String>,
}

fn deserialize_curator<'de, D>(value: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(value).map(Some)
}

impl KnowledgeBase {
    fn from_patch(id: KnowledgeBaseId, patch: KnowledgeBasePatch) -> StoreResult<Self> {
        let default_mode = if patch.curator_agent_id.as_ref().is_some_and(Option::is_some) {
            CurationMode::Auto
        } else {
            CurationMode::Manual
        };
        let mut kb = Self {
            id,
            name: String::new(),
            description: String::new(),
            curator_agent_id: None,
            curation_mode: default_mode,
            curation_interval_minutes: DEFAULT_CURATION_INTERVAL,
            agent_write_access: AgentWriteAccess::CuratorOnly,
            wiki_enabled: true,
            pending_categories: Vec::new(),
            pending_category_reasons: BTreeMap::new(),
            linked_folders: Vec::new(),
            role: KbRole::User,
            scope: KnowledgeScope::default(),
        };
        kb.apply_patch(patch)?;
        Ok(kb)
    }

    pub(crate) fn apply_patch(&mut self, patch: KnowledgeBasePatch) -> StoreResult<()> {
        if let Some(name) = patch.name {
            self.name = name;
        }
        if let Some(description) = patch.description {
            self.description = description;
        }
        if let Some(curator_agent_id) = patch.curator_agent_id {
            self.curator_agent_id = curator_agent_id;
        }
        if let Some(mode) = patch.curation_mode {
            self.curation_mode = mode;
        }
        if let Some(interval) = patch.curation_interval_minutes {
            self.curation_interval_minutes = interval;
        }
        if let Some(access) = patch.agent_write_access {
            self.agent_write_access = access;
        }
        if let Some(enabled) = patch.wiki_enabled {
            self.wiki_enabled = enabled;
        }
        if let Some(categories) = patch.pending_categories {
            self.pending_category_reasons
                .retain(|path, _| categories.contains(path));
            self.pending_categories = categories;
        }
        self.validate()
    }

    fn validate(&self) -> StoreResult<()> {
        if self.name.trim().is_empty()
            || self.curation_interval_minutes == 0
            || self
                .curator_agent_id
                .as_ref()
                .is_some_and(|id| id.trim().is_empty())
            || (self.curation_mode == CurationMode::Auto && self.curator_agent_id.is_none())
        {
            Err(KbInvalidInput)
        } else {
            Ok(())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceKind {
    File,
    Note,
    Wiki,
    LinkedFile,
    /// A projection of an AgenTeam Record, homed in the pool.
    Record,
}

/// Whether a captured item is part of the knowledge library yet. Only
/// admitted items are indexed or reachable through any scope.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Admission {
    #[default]
    Admitted,
    Pending,
}

impl Admission {
    fn is_admitted(&self) -> bool {
        *self == Admission::Admitted
    }
}

/// The product state an item projects. Only its projector writes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceOwner {
    pub kind: String,
    pub id: String,
    pub revision: u64,
}

/// Where a captured item came from and when. Items imported before feeds
/// existed carry none.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceProvenance {
    pub feed: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<SourceOwner>,
    pub occurred_at_ms: i64,
    pub captured_at_ms: i64,
    #[serde(default, skip_serializing_if = "Admission::is_admitted")]
    pub admission: Admission,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceStatus {
    Queued,
    Converting,
    Chunking,
    Ready,
    Failed,
    Cancelled,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFingerprint {
    pub size: u64,
    pub mtime_ms: i64,
}

/// Facts owned by ingestion. Paths are descriptive and never used for Store I/O.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceFacts {
    pub kind: SourceKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_fingerprint: Option<SourceFingerprint>,
    pub status: SourceStatus,
}

impl SourceFacts {
    fn validate(&self) -> StoreResult<()> {
        if self.content_hash.as_ref().is_some_and(|hash| {
            hash.len() != 64
                || !hash
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            return Err(KbInvalidInput);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MetadataKey {
    Summary,
    Tags,
    Category,
    DocType,
    Date,
    Entities,
    Language,
    DuplicateOf,
}

pub type MetadataPatch = BTreeMap<MetadataKey, Value>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeSource {
    pub id: KnowledgeSourceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(flatten)]
    pub facts: SourceFacts,
    pub metadata: BTreeMap<MetadataKey, KnowledgeMetadataField<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<SourceProvenance>,
}

impl KnowledgeSource {
    pub(crate) fn display_title(&self) -> &str {
        self.facts
            .current_path
            .as_deref()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .or(self.display_name.as_deref())
            .unwrap_or(&self.id)
    }
}

// Ingestion metadata shares source.json's commit with the public source facts.
// Tauri returns only the public projection.
#[derive(Serialize, Deserialize)]
struct SourceRecord {
    #[serde(flatten)]
    source: KnowledgeSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ingest: Option<ingest::ImportRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    linked: Option<linked::LinkedSourceMeta>,
    /// Ready content that still waits for a curation round. Set when a content
    /// version becomes ready and cleared when the curator writes its metadata,
    /// so a failed round leaves the source queued for the next one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    curation_pending: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum MetadataOutcome {
    Updated,
    Rejected { code: KnowledgeErrorCode },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPreview {
    pub path: String,
    pub name: String,
    pub is_content_fallback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub utf16_range: Option<[usize; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_number: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedKnowledgeRef {
    pub reference: KnowledgeRef,
    pub source: KnowledgeSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fragment: Option<ResolvedFragment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<ResolvedPreview>,
}

/// An internal index notification. Only identities and content hashes cross this channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KnowledgeChange {
    SourceUpserted {
        kb_id: KnowledgeBaseId,
        source_id: KnowledgeSourceId,
        content_hash: Option<String>,
    },
    SourceRemoved {
        kb_id: KnowledgeBaseId,
        source_id: KnowledgeSourceId,
    },
    KbRemoved {
        kb_id: KnowledgeBaseId,
    },
    MetadataChanged {
        kb_id: KnowledgeBaseId,
        source_id: KnowledgeSourceId,
    },
}

/// Bounded UI invalidation payload emitted over Tauri events. Contains only
/// identities and event kind — never library content or paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeUiEvent {
    pub kind: &'static str,
    pub kb_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuleDocKind {
    OrganizeRules,
    WikiSchema,
}

impl RuleDocKind {
    fn filename(self) -> &'static str {
        match self {
            RuleDocKind::OrganizeRules => curation::RULES_FILE,
            RuleDocKind::WikiSchema => curation::SCHEMA_FILE,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBaseStats {
    pub kb_id: KnowledgeBaseId,
    pub source_count: usize,
    pub storage_bytes: u64,
    pub search_mode: &'static str,
    pub pending_curation_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeSourceDetail {
    #[serde(flatten)]
    pub source: KnowledgeSource,
    pub curation_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ingest_error: Option<KnowledgeErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ingest_suggestion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ingest_position: Option<ChunkPosition>,
}

pub struct KnowledgeStore {
    app_data_dir: PathBuf,
    changes: broadcast::Sender<KnowledgeChange>,
    ui_events: broadcast::Sender<KnowledgeUiEvent>,
    pub(crate) search_engine: std::sync::OnceLock<std::sync::Weak<crate::search::SearchEngine>>,
    pub(super) curator_control: tokio::sync::Mutex<()>,
}

impl KnowledgeStore {
    /// Construction registers the owner without touching the disk on the UI thread.
    pub fn new(app_data_dir: PathBuf) -> Self {
        let (changes, _) = broadcast::channel(256);
        let (ui_events, _) = broadcast::channel(256);
        Self {
            app_data_dir,
            changes,
            ui_events,
            search_engine: Default::default(),
            curator_control: tokio::sync::Mutex::new(()),
        }
    }

    pub fn subscribe_changes(&self) -> broadcast::Receiver<KnowledgeChange> {
        self.changes.subscribe()
    }

    pub fn subscribe_ui_events(&self) -> broadcast::Receiver<KnowledgeUiEvent> {
        self.ui_events.subscribe()
    }

    pub(super) fn emit_ui(&self, kind: &'static str, kb_id: &str, source_id: Option<&str>) {
        let _ = self.ui_events.send(KnowledgeUiEvent {
            kind,
            kb_id: kb_id.to_string(),
            source_id: source_id.map(str::to_string),
        });
    }

    /// All reads and writes take the same on-disk lock. Commands call this on
    /// the blocking pool, and the index can re-read from disk after lagging.
    fn locked<T>(
        &self,
        action: impl FnOnce(&StoreFiles, &mut BTreeSet<KnowledgeBaseId>) -> StoreResult<T>,
    ) -> StoreResult<T> {
        fs::create_dir_all(&self.app_data_dir).map_err(|_| KbStoreUnavailable)?;
        let app = fs::canonicalize(&self.app_data_dir).map_err(|_| KbStoreUnavailable)?;
        let meta = fs::symlink_metadata(&self.app_data_dir).map_err(|_| KbStoreUnavailable)?;
        if metadata_is_link_like(&meta) {
            return Err(KbStoreUnavailable);
        }
        #[cfg(windows)]
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
            let local = crate::commands::normalize_security_path(app.clone());
            let Some(std::path::Component::Prefix(prefix)) = local.components().next() else {
                return Err(KbStoreUnavailable);
            };
            if !matches!(prefix.kind(), std::path::Prefix::Disk(_)) {
                return Err(KbStoreUnavailable);
            }
            let volume: Vec<u16> = prefix.as_os_str().encode_wide().chain([92, 0]).collect();
            // SAFETY: NUL-terminated drive root, valid for the duration of the call.
            if unsafe { GetDriveTypeW(volume.as_ptr()) } != 3 { // DRIVE_FIXED
                return Err(KbStoreUnavailable);
            }
        }
        let (root, _handle) = ensure_app_data_directory_no_follow(&app, "knowledge")
            .map_err(|_| KbStoreUnavailable)?;
        let files = StoreFiles { app, root, purge: Default::default() };
        let outcome = with_file_lock_blocking(
            &files.root.join(".store.lock"),
            FileLockOptions::default(),
            || {
                Ok(files.read_registry().and_then(|mut registry| {
                    files.recover_removed_kbs(&registry)?;
                    files.replay_memory()?;
                    action(&files, &mut registry)
                }))
            },
        )
        .map_err(|_| KbStoreUnavailable)?;
        // Index refresh reads the store. Never take the index writer under .store.lock.
        for (kb, id) in files.purge.into_inner() {
            if let Some(engine) = self.search_engine.get().and_then(std::sync::Weak::upgrade) {
                engine.purge_knowledge_projection(self, &kb, &id)?;
            }
            let _ = self.changes.send(KnowledgeChange::SourceRemoved { kb_id: kb, source_id: id });
        }
        outcome
    }

    fn locked_kb<T>(
        &self,
        kb_id: &str,
        source_id: Option<&str>,
        action: impl FnOnce(&StoreFiles, &mut BTreeSet<KnowledgeBaseId>) -> StoreResult<T>,
    ) -> StoreResult<T> {
        if !is_knowledge_base_id(kb_id) || source_id.is_some_and(|id| !is_knowledge_source_id(id)) {
            return Err(KbInvalidInput);
        }
        self.locked(|files, registry| {
            if !registry.contains(kb_id) {
                return Err(KbNotFound);
            }
            action(files, registry)
        })
    }

    /// User knowledge bases. The pool is internal and never listed.
    pub fn list(&self) -> StoreResult<Vec<KnowledgeBase>> {
        Ok(self
            .list_all()?
            .into_iter()
            .filter(|kb| kb.role == KbRole::User)
            .collect())
    }

    /// Every registered knowledge base including the pool, for derived
    /// consumers (index, embeddings) that must cover pool items too.
    pub fn list_all(&self) -> StoreResult<Vec<KnowledgeBase>> {
        self.locked(|files, registry| registry.iter().map(|id| files.read_kb(id)).collect())
    }

    pub(crate) fn get(&self, kb_id: &str) -> StoreResult<KnowledgeBase> {
        self.locked_kb(kb_id, None, |files, _| files.read_kb(kb_id))
    }

    pub fn create(&self, patch: KnowledgeBasePatch) -> StoreResult<KnowledgeBase> {
        self.locked(|files, registry| {
            let id = allocate_id(
                &files.root,
                |id| registry.contains(id),
                |entropy| create_knowledge_base_id(entropy[..6].try_into().expect("six bytes")),
            )?;
            let template_locale = patch
                .locale
                .as_deref()
                .map(parse_template_locale)
                .unwrap_or_else(|| explicit_config_locale(&files.app.join("config.json")));
            let kb = KnowledgeBase::from_patch(id, patch)?;
            // Publication of kbs.json is the visibility boundary. A staged
            // directory has no readers until its settings and default rules
            // are fully synced, so a library never appears without them.
            for (name, template) in library_templates(template_locale) {
                files.write_text(&format!("{}/{name}", kb.id), template)?;
            }
            files.write_json(&format!("{}/kb.json", kb.id), &kb)?;
            sync_directory(&files.root).map_err(|_| KbStoreUnavailable)?;
            registry.insert(kb.id.clone());
            files.write_json(REGISTRY, registry)?;
            self.emit_ui("kb-upserted", &kb.id, None);
            Ok(kb)
        })
    }

    pub fn update(&self, kb_id: &str, patch: KnowledgeBasePatch) -> StoreResult<KnowledgeBase> {
        self.locked_kb(kb_id, None, |files, _| {
            let mut kb = Self::require_user_kb(files, kb_id)?;
            kb.apply_patch(patch)?;
            files.write_json(&format!("{kb_id}/kb.json"), &kb)?;
            self.emit_ui("kb-upserted", kb_id, None);
            Ok(kb)
        })
    }

    pub fn delete(&self, kb_id: &str) -> StoreResult<()> {
        self.locked_kb(kb_id, None, |files, registry| {
            Self::require_user_kb(files, kb_id)?;
            // kbs.json decides recovery if interrupted before or after publication.
            let tombstone = files.detach(&files.root, kb_id)?;
            registry.remove(kb_id);
            files.write_json(REGISTRY, registry)?;
            let _ = self.changes.send(KnowledgeChange::KbRemoved {
                kb_id: kb_id.into(),
            });
            self.emit_ui("kb-removed", kb_id, None);
            files.cleanup(&tombstone);
            Ok(())
        })
    }

    pub fn stats(&self, kb_id: &str) -> StoreResult<KnowledgeBaseStats> {
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            let mut source_count = 0usize;
            let mut pending_curation_count = 0usize;
            if let Some(parent) = files.source_parent(kb_id)? {
                files.recover_source_publications(&parent)?;
                files.cleanup_sources(&parent)?;
                for entry in fs::read_dir(parent).map_err(|_| KbStoreUnavailable)? {
                    let entry = entry.map_err(|_| KbStoreUnavailable)?;
                    let name = entry.file_name();
                    let Some(id) = name.to_str() else { continue };
                    if is_knowledge_source_id(id) {
                        let record = files.require_record(kb_id, id)?;
                        source_count += 1;
                        if record.curation_pending
                            && record.source.facts.status == SourceStatus::Ready
                        {
                            pending_curation_count += 1;
                        }
                    }
                }
            }
            let storage_bytes = directory_size_no_follow(&files.root.join(kb_id))?;
            Ok(KnowledgeBaseStats {
                kb_id: kb_id.into(),
                source_count,
                storage_bytes,
                search_mode: "bm25",
                pending_curation_count,
            })
        })
    }

    pub fn list_source_details(&self, kb_id: &str) -> StoreResult<Vec<KnowledgeSourceDetail>> {
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            let Some(parent) = files.source_parent(kb_id)? else {
                return Ok(Vec::new());
            };
            files.recover_source_publications(&parent)?;
            files.cleanup_sources(&parent)?;
            let mut details = Vec::new();
            for entry in fs::read_dir(parent).map_err(|_| KbStoreUnavailable)? {
                let entry = entry.map_err(|_| KbStoreUnavailable)?;
                let name = entry.file_name();
                let Some(id) = name.to_str() else { continue };
                if is_knowledge_source_id(id) {
                    let record = files.require_record(kb_id, id)?;
                    let (job_id, ingest_error, ingest_suggestion, ingest_position) =
                        match record.ingest {
                            Some(import) => (
                                Some(import.id),
                                import.error,
                                import.suggestion,
                                import.position,
                            ),
                            None => (None, None, None, None),
                        };
                    details.push(KnowledgeSourceDetail {
                        source: record.source,
                        curation_pending: record.curation_pending,
                        job_id,
                        ingest_error,
                        ingest_suggestion,
                        ingest_position,
                    });
                }
            }
            details.sort_by(|a, b| a.source.id.cmp(&b.source.id));
            Ok(details)
        })
    }

    pub fn list_categories(&self, kb_id: &str) -> StoreResult<Vec<String>> {
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            files.approved_categories(kb_id)
        })
    }

    pub fn read_rule_doc(&self, kb_id: &str, doc: RuleDocKind) -> StoreResult<Option<String>> {
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            files.read_text(
                &format!("{kb_id}/{}", doc.filename()),
                curation::MAX_CONTEXT_TEXT_BYTES,
            )
        })
    }

    pub fn write_rule_doc(&self, kb_id: &str, doc: RuleDocKind, content: &str) -> StoreResult<()> {
        if content.len() as u64 > curation::MAX_CONTEXT_TEXT_BYTES {
            return Err(KbLimitExceeded);
        }
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            files.write_text(&format!("{kb_id}/{}", doc.filename()), content)?;
            self.emit_ui("kb-upserted", kb_id, None);
            Ok(())
        })
    }

    pub fn list_sources(&self, kb_id: &str) -> StoreResult<Vec<KnowledgeSource>> {
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            let Some(parent) = files.source_parent(kb_id)? else {
                return Ok(Vec::new());
            };
            files.recover_source_publications(&parent)?;
            files.cleanup_sources(&parent)?;
            let mut sources = Vec::new();
            for entry in fs::read_dir(parent).map_err(|_| KbStoreUnavailable)? {
                let entry = entry.map_err(|_| KbStoreUnavailable)?;
                let name = entry.file_name();
                let Some(id) = name.to_str() else { continue };
                if is_knowledge_source_id(id) {
                    sources.push(files.read_source(kb_id, id)?.ok_or(KbStoreCorrupt)?);
                }
            }
            sources.sort_by(|a, b| a.id.cmp(&b.id));
            Ok(sources)
        })
    }

    pub fn get_source(&self, kb_id: &str, source_id: &str) -> StoreResult<KnowledgeSource> {
        self.locked_kb(kb_id, Some(source_id), |files, _| {
            files.require_source(kb_id, source_id)
        })
    }

    pub fn create_source(&self, kb_id: &str, facts: SourceFacts) -> StoreResult<KnowledgeSource> {
        facts.validate()?;
        self.locked_kb(kb_id, None, |files, _| {
            files.read_kb(kb_id)?;
            if let Some(parent) = files.source_parent(kb_id)? {
                files.recover_source_publications(&parent)?;
            }
            let parent = files.root.join(kb_id).join("sources");
            ingest::check_source_limit(&parent)?;
            let id = allocate_id(&parent, |_| false, create_knowledge_source_id)?;
            let source = KnowledgeSource {
                id,
                display_name: None,
                facts,
                metadata: BTreeMap::new(),
                provenance: None,
            };
            let staged_id = format!("{STAGING}{}", source.id);
            let staged = parent.join(&staged_id);
            files.write_json(&source_path(kb_id, &staged_id), &source)?;
            rename_directory_noreplace(&staged, &parent.join(&source.id))
                .map_err(|_| KbStoreUnavailable)?;
            sync_directory(&parent).map_err(|_| KbStoreUnavailable)?;
            sync_directory(&files.root.join(kb_id)).map_err(|_| KbStoreUnavailable)?;
            self.source_upserted(kb_id, &source);
            Ok(source)
        })
    }

    pub fn update_source(
        &self,
        kb_id: &str,
        source_id: &str,
        facts: SourceFacts,
    ) -> StoreResult<KnowledgeSource> {
        facts.validate()?;
        self.locked_kb(kb_id, Some(source_id), |files, _| {
            let mut record = files.require_record(kb_id, source_id)?;
            if record.ingest.is_some() {
                return Err(KbInvalidInput);
            }
            record.source.facts = facts;
            files.write_json(&source_path(kb_id, source_id), &record)?;
            self.source_upserted(kb_id, &record.source);
            Ok(record.source)
        })
    }

    pub fn remove_source(&self, kb_id: &str, source_id: &str) -> StoreResult<()> {
        self.locked_kb(kb_id, Some(source_id), |files, _| {
            files.require_source(kb_id, source_id)?;
            let parent = files.root.join(kb_id).join("sources");
            let mut catalog = files.snapshot()?;
            let tombstone = if catalog.has_entry(kb_id, source_id) {
                catalog.forget(source_id, &[]);
                files.commit_memory(&catalog, memory::Projection {
                    kb: kb_id.into(), id: source_id.into(), value: None,
                })?;
                None
            } else {
                Some(files.detach(&parent, source_id)?)
            };
            let _ = self.changes.send(KnowledgeChange::SourceRemoved {
                kb_id: kb_id.into(),
                source_id: source_id.into(),
            });
            self.emit_ui("source-removed", kb_id, Some(source_id));
            if let Some(path) = tombstone { files.cleanup(&path); }
            Ok(())
        })
    }

    /// Release a user lock on a metadata field while keeping its current value,
    /// allowing future curator runs to update it. User-only Tauri command.
    pub fn unlock_metadata_field(
        &self,
        kb_id: &str,
        source_id: &str,
        key: MetadataKey,
    ) -> StoreResult<KnowledgeSource> {
        self.locked_kb(kb_id, Some(source_id), |files, _| {
            let mut record = files.require_record(kb_id, source_id)?;
            if let Some(field) = record.source.metadata.get_mut(&key) {
                if field.origin == KnowledgeMetadataOrigin::User {
                    field.origin = KnowledgeMetadataOrigin::Agent;
                    field.updated_at = Utc::now().to_rfc3339();
                    files.write_json(&source_path(kb_id, source_id), &record)?;
                    let _ = self.changes.send(KnowledgeChange::MetadataChanged {
                        kb_id: kb_id.into(),
                        source_id: source_id.into(),
                    });
                    self.emit_ui("metadata-changed", kb_id, Some(source_id));
                }
            }
            Ok(record.source)
        })
    }

    pub fn set_metadata(
        &self,
        kb_id: &str,
        source_id: &str,
        actor: KnowledgeMetadataOrigin,
        fields: MetadataPatch,
    ) -> StoreResult<BTreeMap<MetadataKey, MetadataOutcome>> {
        self.write_metadata(kb_id, source_id, actor, fields, |_| Ok(((), false)))
    }

    pub(crate) fn set_agent_metadata<G>(
        &self,
        kb_id: &str,
        source_id: &str,
        fields: MetadataPatch,
        authorize: impl FnOnce(&KnowledgeBase) -> StoreResult<(G, bool)>,
    ) -> StoreResult<BTreeMap<MetadataKey, MetadataOutcome>> {
        self.write_metadata(
            kb_id,
            source_id,
            KnowledgeMetadataOrigin::Agent,
            fields,
            authorize,
        )
    }

    pub(crate) fn check_agent_write<G>(
        &self,
        kb_id: &str,
        authorize: impl FnOnce(&KnowledgeBase) -> StoreResult<G>,
    ) -> StoreResult<()> {
        self.locked_kb(kb_id, None, |files, _| {
            authorize(&files.read_kb(kb_id)?).map(drop)
        })
    }

    fn write_metadata<G>(
        &self,
        kb_id: &str,
        source_id: &str,
        actor: KnowledgeMetadataOrigin,
        fields: MetadataPatch,
        authorize: impl FnOnce(&KnowledgeBase) -> StoreResult<(G, bool)>,
    ) -> StoreResult<BTreeMap<MetadataKey, MetadataOutcome>> {
        self.locked_kb(kb_id, Some(source_id), |files, _| {
            let (_permit, is_curator) = authorize(&files.read_kb(kb_id)?)?;
            let mut record = files.require_record(kb_id, source_id)?;
            // Only the user grows the category list; an agent proposes instead.
            let approved = (actor == KnowledgeMetadataOrigin::Agent
                && fields.contains_key(&MetadataKey::Category))
            .then(|| files.approved_categories(kb_id))
            .transpose()?;
            let source = &mut record.source;
            let updated_at = Utc::now().to_rfc3339();
            let mut outcomes = BTreeMap::new();
            for (key, value) in fields {
                if actor == KnowledgeMetadataOrigin::Agent
                    && source
                        .metadata
                        .get(&key)
                        .is_some_and(|field| field.origin == KnowledgeMetadataOrigin::User)
                {
                    outcomes.insert(
                        key,
                        MetadataOutcome::Rejected {
                            code: KbFieldLocked,
                        },
                    );
                    continue;
                }
                if key == MetadataKey::Category {
                    if let Some(approved) = &approved {
                        if !value
                            .as_str()
                            .is_some_and(|path| approved.iter().any(|known| known == path))
                        {
                            outcomes.insert(
                                key,
                                MetadataOutcome::Rejected {
                                    code: KbCategoryNotAllowed,
                                },
                            );
                            continue;
                        }
                    }
                }
                source.metadata.insert(
                    key,
                    KnowledgeMetadataField {
                        value,
                        origin: actor,
                        updated_at: updated_at.clone(),
                    },
                );
                outcomes.insert(key, MetadataOutcome::Updated);
            }
            if outcomes
                .values()
                .any(|outcome| *outcome == MetadataOutcome::Updated)
            {
                // A partial failure can keep the accepted fields, but it
                // leaves the source queued for a later round. A user lock
                // already satisfies the corresponding metadata field.
                if is_curator
                    && outcomes.values().all(|outcome| {
                        matches!(
                            outcome,
                            MetadataOutcome::Updated
                                | MetadataOutcome::Rejected {
                                    code: KbFieldLocked
                                }
                        )
                    })
                {
                    record.curation_pending = false;
                }
                files.write_json(&source_path(kb_id, source_id), &record)?;
                let _ = self.changes.send(KnowledgeChange::MetadataChanged {
                    kb_id: kb_id.into(),
                    source_id: source_id.into(),
                });
                self.emit_ui("metadata-changed", kb_id, Some(source_id));
            }
            Ok(outcomes)
        })
    }

    pub fn resolve_ref(&self, input: &str) -> StoreResult<ResolvedKnowledgeRef> {
        let reference = parse_knowledge_ref(input).ok_or(KbInvalidInput)?;
        let (record, source_dir, home) = self.locked(|files, registry| {
            let bound = reference.kb_id.as_str();
            let source_id = reference.source_id.as_str();
            if !registry.contains(bound) {
                return Err(KbNotFound);
            }
            // A user knowledge base reaches pool items through its scope.
            let home = match files.read_record(bound, source_id)? {
                Some(_) => bound.to_owned(),
                None => {
                    let kb = files.read_kb(bound)?;
                    let pool = files.pool_in(registry)?.ok_or(KbNotFound)?;
                    match files.read_record(&pool.id, source_id)? {
                        Some(record)
                            if kb.role == KbRole::User && kb.scope.includes(&record.source) =>
                        {
                            pool.id
                        }
                        _ => return Err(KbNotFound),
                    }
                }
            };
            if self.memory_denials()?.contains(&(home.clone(),source_id.into())) { return Err(KbNotFound); }
            let kb_id = home.as_str();
            let record: SourceRecord = files
                .read_json(&source_path(kb_id, source_id))?
                .ok_or(KbNotFound)?;
            if record.source.id != source_id {
                return Err(KbStoreCorrupt);
            }
            let dir = files.root.join(kb_id).join("sources").join(source_id);
            if !StoreFiles::is_plain_directory(&dir)? {
                return Err(KbStoreCorrupt);
            }
            Ok((record, dir, home))
        })?;
        let source = record.source;
        let extension = record
            .ingest
            .as_ref()
            .map(|item| item.extension.as_str())
            .or_else(|| record.linked.as_ref().map(|item| item.extension.as_str()));
        let linked_root = record
            .linked
            .as_ref()
            .map(|item| item.folder_root.as_path());
        let physical = KnowledgeRef {
            kb_id: home,
            ..reference.clone()
        };
        let (fragment, excerpt, preview) = self.resolve_citation_details(
            &physical,
            &source,
            extension,
            linked_root,
            &source_dir,
        )?;
        Ok(ResolvedKnowledgeRef {
            reference,
            source,
            fragment,
            excerpt,
            preview,
        })
    }

    fn source_upserted(&self, kb_id: &str, source: &KnowledgeSource) {
        let _ = self.changes.send(KnowledgeChange::SourceUpserted {
            kb_id: kb_id.into(),
            source_id: source.id.clone(),
            content_hash: source.facts.content_hash.clone(),
        });
        self.emit_ui("source-upserted", kb_id, Some(&source.id));
    }
}

fn directory_size_no_follow(root: &Path) -> StoreResult<u64> {
    let mut total = 0u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(_) => return Err(KbStoreUnavailable),
        };
        for entry in entries {
            let entry = entry.map_err(|_| KbStoreUnavailable)?;
            let meta = match fs::symlink_metadata(entry.path()) {
                Ok(meta) => meta,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(_) => return Err(KbStoreUnavailable),
            };
            if metadata_is_link_like(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    Ok(total)
}

fn allocate_id(
    parent: &Path,
    reserved: impl Fn(&str) -> bool,
    format: impl Fn([u8; 8]) -> String,
) -> StoreResult<String> {
    for _ in 0..16 {
        let uuid = Uuid::new_v4();
        let mut entropy = [0; 8];
        // Avoid the bytes containing UUID version and variant bits.
        entropy[..6].copy_from_slice(&uuid.as_bytes()[..6]);
        entropy[6..].copy_from_slice(&uuid.as_bytes()[9..11]);
        let id = format(entropy);
        if reserved(&id) {
            continue;
        }
        let mut free = true;
        for name in [&id, &format!("{STAGING}{id}"), &format!("{REMOVED}{id}")] {
            match fs::symlink_metadata(parent.join(name)) {
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Ok(_) => free = false,
                Err(_) => return Err(KbStoreUnavailable),
            }
        }
        if free {
            return Ok(id);
        }
    }
    Err(KbStoreUnavailable)
}

fn source_path(kb_id: &str, source_id: &str) -> String {
    format!("{kb_id}/sources/{source_id}/source.json")
}

struct StoreFiles {
    purge: std::cell::RefCell<BTreeSet<(String,String)>>,
    app: PathBuf,
    root: PathBuf,
}

impl StoreFiles {
    fn read_json<T: DeserializeOwned>(&self, relative: &str) -> StoreResult<Option<T>> {
        let path = storage_join(&self.root, relative);
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(KbStoreUnavailable),
            Ok(_) => {}
        }
        let (_, bytes) = read_app_data_file_no_follow(
            &self.app,
            &format!("knowledge/{relative}"),
            MAX_JSON_BYTES,
        )
        .map_err(|_| KbStoreUnavailable)?;
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| KbStoreCorrupt)
    }

    fn write_json<T: Serialize>(&self, relative: &str, value: &T) -> StoreResult<()> {
        let bytes = serde_json::to_vec_pretty(value).map_err(|_| KbStoreUnavailable)?;
        if bytes.len() as u64 > MAX_JSON_BYTES {
            return Err(KbLimitExceeded);
        }
        let target =
            write_app_data_file_no_follow(&self.app, &format!("knowledge/{relative}"), &bytes)
                .map_err(|_| KbStoreUnavailable)?;
        sync_directory(target.parent().expect("Store file has parent"))
            .map_err(|_| KbStoreUnavailable)
    }

    fn write_text(&self, relative: &str, text: &str) -> StoreResult<()> {
        if text.len() as u64 > MAX_JSON_BYTES {
            return Err(KbLimitExceeded);
        }
        let target = write_app_data_file_no_follow(
            &self.app,
            &format!("knowledge/{relative}"),
            text.as_bytes(),
        )
        .map_err(|_| KbStoreUnavailable)?;
        sync_directory(target.parent().expect("Store file has parent"))
            .map_err(|_| KbStoreUnavailable)
    }

    fn read_registry(&self) -> StoreResult<BTreeSet<KnowledgeBaseId>> {
        let ids: Vec<KnowledgeBaseId> = match self.read_json(REGISTRY)? {
            Some(ids) => ids,
            None => {
                // An absent registry is a new Store only when it has no
                // live or detached libraries. Initialize it before staging
                // the first library, so later loss cannot publish an empty view.
                for entry in fs::read_dir(&self.root).map_err(|_| KbStoreUnavailable)? {
                    let entry = entry.map_err(|_| KbStoreUnavailable)?;
                    if entry.file_name().to_str().is_some_and(|name| {
                        is_knowledge_base_id(name)
                            || name.strip_prefix(REMOVED).is_some_and(is_knowledge_base_id)
                    }) {
                        return Err(KbStoreCorrupt);
                    }
                }
                let registry = BTreeSet::new();
                self.write_json(REGISTRY, &registry)?;
                return Ok(registry);
            }
        };
        let mut registry = BTreeSet::new();
        for id in ids {
            if !is_knowledge_base_id(&id) || !registry.insert(id) {
                return Err(KbStoreCorrupt);
            }
        }
        Ok(registry)
    }

    fn read_kb(&self, id: &str) -> StoreResult<KnowledgeBase> {
        let kb: KnowledgeBase = self
            .read_json(&format!("{id}/kb.json"))?
            .ok_or(KbStoreCorrupt)?;
        if kb.id != id || kb.validate().is_err() {
            return Err(KbStoreCorrupt);
        }
        Ok(kb)
    }

    fn require_source(&self, kb_id: &str, source_id: &str) -> StoreResult<KnowledgeSource> {
        self.require_record(kb_id, source_id)
            .map(|record| record.source)
    }

    fn require_record(&self, kb_id: &str, source_id: &str) -> StoreResult<SourceRecord> {
        self.read_kb(kb_id)?;
        self.source_parent(kb_id)?;
        self.read_record(kb_id, source_id)?.ok_or(KbNotFound)
    }

    fn read_source(&self, kb_id: &str, id: &str) -> StoreResult<Option<KnowledgeSource>> {
        Ok(self.read_record(kb_id, id)?.map(|record| record.source))
    }

    fn read_record(&self, kb_id: &str, id: &str) -> StoreResult<Option<SourceRecord>> {
        let path = source_path(kb_id, id);
        let parent = self.root.join(kb_id).join("sources");
        self.recover_source_publication(&parent, id)?;
        let record: Option<SourceRecord> = self.read_json(&path)?;
        if let Some(record) = &record {
            let source = &record.source;
            if source.id != id || source.facts.validate().is_err() {
                return Err(KbStoreCorrupt);
            }
            if let Some(import) = &record.ingest {
                import.validate(source)?;
            }
        } else {
            let target = storage_join(&self.root, &path);
            match fs::symlink_metadata(target.parent().expect("source file has a parent")) {
                Ok(_) => return Err(KbStoreCorrupt),
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(KbStoreUnavailable),
            }
        }
        Ok(record)
    }

    fn source_parent(&self, kb_id: &str) -> StoreResult<Option<PathBuf>> {
        let parent = self.root.join(kb_id).join("sources");
        if !Self::is_plain_directory(&parent)? {
            return Ok(None);
        }
        Ok(Some(parent))
    }

    fn cleanup_sources(&self, parent: &Path) -> StoreResult<()> {
        for path in Self::reserved_directories(parent, REMOVED, is_knowledge_source_id)?
            .into_iter()
            .chain(Self::reserved_directories(
                parent,
                STAGING,
                is_knowledge_source_id,
            )?)
        {
            self.cleanup(&path);
        }
        Ok(())
    }

    fn is_plain_directory(path: &Path) -> StoreResult<bool> {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
            Err(_) => return Err(KbStoreUnavailable),
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(KbStoreCorrupt);
        }
        // The exact canonical path also rejects ancestor redirects and junctions.
        if fs::canonicalize(path).map_err(|_| KbStoreUnavailable)? != path {
            return Err(KbStoreCorrupt);
        }
        Ok(true)
    }

    fn reserved_directories(
        parent: &Path,
        prefix: &str,
        valid_id: fn(&str) -> bool,
    ) -> StoreResult<Vec<PathBuf>> {
        let mut paths = Vec::new();
        for entry in fs::read_dir(parent).map_err(|_| KbStoreUnavailable)? {
            let entry = entry.map_err(|_| KbStoreUnavailable)?;
            if entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(prefix))
                .is_some_and(valid_id)
            {
                paths.push(entry.path());
            }
        }
        Ok(paths)
    }

    fn detach(&self, parent: &Path, id: &str) -> StoreResult<PathBuf> {
        let live = parent.join(id);
        if !Self::is_plain_directory(&live)? {
            return Err(KbStoreCorrupt);
        }
        let tombstone = parent.join(format!("{REMOVED}{id}"));
        rename_directory_noreplace(&live, &tombstone).map_err(|_| KbStoreUnavailable)?;
        sync_directory(parent).map_err(|_| KbStoreUnavailable)?;
        Ok(tombstone)
    }

    fn recover_removed_kbs(&self, registry: &BTreeSet<KnowledgeBaseId>) -> StoreResult<()> {
        for tombstone in Self::reserved_directories(&self.root, REMOVED, is_knowledge_base_id)? {
            let id = tombstone
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(REMOVED))
                .expect("validated removed name");
            if registry.contains(id) {
                if !Self::is_plain_directory(&tombstone)? {
                    return Err(KbStoreCorrupt);
                }
                rename_directory_noreplace(&tombstone, &self.root.join(id))
                    .map_err(|_| KbStoreUnavailable)?;
                sync_directory(&self.root).map_err(|_| KbStoreUnavailable)?;
            } else {
                self.cleanup(&tombstone);
            }
        }
        Ok(())
    }

    fn cleanup(&self, tombstone: &Path) {
        let Some(parent) = tombstone.parent() else {
            return;
        };
        // First make the namespace change durable. Deleting the detached tree
        // is safe even if a linked source points at an external original.
        if matches!(Self::is_plain_directory(tombstone), Ok(true))
            && sync_directory(parent).is_ok()
            && fs::remove_dir_all(tombstone).is_ok()
        {
            let _ = sync_directory(parent);
        }
    }
}

#[cfg(test)]
mod tests;

impl StoreFiles {
    fn save_raw(&self, kb: &str, id: &str, rev: &str, text: &str, feed: &str) -> StoreResult<()> {
        let policies = self.read_json::<BTreeMap<String,Vec<String>>>("memory/redaction.json")?.unwrap_or_default();
        let fields = policies.get(feed).map(Vec::as_slice).unwrap_or_default();
        let path = format!("knowledge/vault/{kb}/{id}/{rev}/content.raw.enc");
        let existing_slot = storage_join(&self.app, &path).exists();
        let bytes = match crate::privacy::encrypted(text, &format!("{kb}/{id}"), rev, fields, existing_slot) {
            Err(crate::privacy::VaultUnavailable) => return Ok(()),
            Ok(Some(bytes)) => bytes,
            Ok(None) if existing_slot => Vec::new(),
            Ok(None) => return Ok(()),
        };
        write_app_data_file_no_follow(&self.app, &path, &bytes)
            .map_err(|_| KbStoreUnavailable)?;
        Ok(())
    }
}
impl KnowledgeStore {
    pub(crate) fn set_placeholder_fields(&self, feed: String, fields: Vec<String>) -> StoreResult<()> {
        if !matches!(feed.as_str(),"record"|"plaud"|"url"|"wiki"|"linked"|"file") ||
            fields.len()>4 || fields.iter().any(|f| !matches!(f.as_str(),"phone"|"email"|"address"|"name")) {
            return Err(KbInvalidInput);
        }
        self.locked(|files,_| {
            let mut rules = files.read_json::<BTreeMap<String,Vec<String>>>("memory/redaction.json")?.unwrap_or_default();
            rules.insert(feed,fields);
            files.write_json("memory/redaction.json",&rules)
        })
    }

    pub(crate) fn raw_bytes(&self, kb: &str, id: &str, rev: &str) -> Option<Vec<u8>> {
        if rev.len()!=64 || !rev.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
        self.locked_kb(kb,Some(id),|files,_| {
            let source = files.require_source(kb,id)?;
            if source.facts.content_hash.as_deref()!=Some(rev) { return Err(KbNotFound); }
            read_app_data_file_no_follow(&files.app,
                &format!("knowledge/vault/{kb}/{id}/{rev}/content.raw.enc"), 64*1024*1024)
                .map(|(_,data)|data).map_err(|_| KbNotFound)
        }).ok()
    }
}

// Registry keys use '/' even when the canonical Windows root is verbatim.
fn storage_join(root: &Path, key: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    for part in key.split('/') {
        path.push(part);
    }
    path
}
