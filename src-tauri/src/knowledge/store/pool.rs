//! The Library pool, scopes and the knowledge stream.
//!
//! Every captured item (a projected Record today; browser captures and
//! Agent notes later) is homed in one system knowledge base whose role is
//! `pool`. User knowledge bases keep their own imported sources and add pool
//! items through their [`KnowledgeScope`]. The pool is registered in
//! `kbs.json` like any other knowledge base so the existing ingest, index and
//! vector paths work unchanged, but it is hidden from [`KnowledgeStore::list`]
//! and therefore can never be bound to an Agent directly.
//!
//! Projections never own their content: the projector publishes a normalized
//! snapshot plus a [`SourceOwner`] reference and follows the owner's changes.
//! A user who removes a projection leaves a tombstone so the projector does
//! not bring it back.

use super::*;
mod gateway;
pub(crate) use gateway::MemoryIngestGateway;
use crate::knowledge::chunker::{chunk_markdown, ChunkError};
use sha2::{Digest, Sha256};

const TOMBSTONES: &str = "tombstones.json";
/// Projected snapshots stay well inside the Store's single-file write limit.
pub const MAX_PROJECTED_CONTENT_BYTES: usize = 1024 * 1024;
const MAX_STREAM_PAGE: usize = 50;
const MAX_SCOPE_ENTRIES: usize = 1000;
/// Feed id of sources imported before feeds existed (files, notes, linked files).
pub const IMPORTED_FEED: &str = "imported";
pub const RECORD_FEED: &str = "record";

/// A feed users can include in a knowledge base scope.
pub const SCOPE_FEEDS: [&str; 2] = [RECORD_FEED, "plaud"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStreamItem {
    pub home_kb_id: KnowledgeBaseId,
    pub source_id: KnowledgeSourceId,
    pub feed: String,
    pub title: String,
    pub occurred_at_ms: i64,
    pub admission: Admission,
    pub in_kbs: Vec<KnowledgeBaseId>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<SourceOwner>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeStreamPage {
    pub items: Vec<KnowledgeStreamItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnowledgeStreamQuery {
    pub cursor: Option<String>,
    pub feed: Option<String>,
    pub kb_id: Option<String>,
    pub limit: Option<usize>,
}

const FEEDS: &str = "feeds.json";

/// A capture channel and whether it currently captures. Turning a feed off
/// stops new captures; items already in the pool stay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeFeed {
    pub id: String,
    pub enabled: bool,
    #[serde(default)]
    generation: u64,
}

fn default_feeds() -> StoreResult<Vec<KnowledgeFeed>> {
    Ok(gateway::registry()?.into_iter().map(|f| KnowledgeFeed {
        id: f.id, enabled: true, generation: 0,
    }).collect())
}

/// One bound knowledge base, resolved for retrieval: its own sources plus the
/// pool items its scope includes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedScope {
    pub kb_id: KnowledgeBaseId,
    pub scope: KnowledgeScope,
}

/// A projection currently in the pool, keyed by its owner id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectedEntry {
    pub source_id: KnowledgeSourceId,
    pub revision: u64,
    pub content_hash: Option<String>,
}

fn owner_key(kind: &str, id: &str) -> String {
    format!("{kind}:{id}")
}

fn valid_owner_part(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Cut `markdown` to at most `MAX_PROJECTED_CONTENT_BYTES` on a char boundary.
pub fn clamp_projected_markdown(markdown: &str, truncated_note: &str) -> String {
    if markdown.len() <= MAX_PROJECTED_CONTENT_BYTES {
        return markdown.to_owned();
    }
    let budget = MAX_PROJECTED_CONTENT_BYTES.saturating_sub(truncated_note.len() + 2);
    let mut end = budget;
    while !markdown.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n\n{truncated_note}", &markdown[..end])
}

impl StoreFiles {
    pub(super) fn pool_in(
        &self,
        registry: &BTreeSet<KnowledgeBaseId>,
    ) -> StoreResult<Option<KnowledgeBase>> {
        let mut found = None;
        for id in registry {
            let kb = self.read_kb(id)?;
            if kb.role == KbRole::Pool {
                if found.is_some() {
                    return Err(KbStoreCorrupt);
                }
                found = Some(kb);
            }
        }
        Ok(found)
    }

    fn tombstones(&self, pool: &str) -> StoreResult<BTreeSet<String>> {
        Ok(self
            .read_json::<Vec<String>>(&format!("{pool}/{TOMBSTONES}"))?
            .unwrap_or_default()
            .into_iter()
            .collect())
    }

    fn source_ids(&self, kb: &str) -> StoreResult<Vec<KnowledgeSourceId>> {
        let Some(parent) = self.source_parent(kb)? else {
            return Ok(Vec::new());
        };
        self.recover_source_publications(&parent)?;
        let mut ids = Vec::new();
        for entry in fs::read_dir(parent).map_err(|_| KbStoreUnavailable)? {
            let entry = entry.map_err(|_| KbStoreUnavailable)?;
            if let Some(id) = entry
                .file_name()
                .to_str()
                .filter(|id| is_knowledge_source_id(id))
            {
                ids.push(id.to_owned());
            }
        }
        ids.sort();
        Ok(ids)
    }

    fn source_mtime_ms(&self, kb: &str, source_id: &str) -> i64 {
        fs::metadata(storage_join(&self.root, &source_path(kb, source_id)))
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |elapsed| elapsed.as_millis() as i64)
    }
}

impl KnowledgeStore {
    /// The pool's id, creating the pool on first use. Exactly one may exist.
    pub fn ensure_pool(&self) -> StoreResult<KnowledgeBaseId> {
        self.locked(|files, registry| {
            if let Some(pool) = files.pool_in(registry)? {
                return Ok(pool.id);
            }
            let id = allocate_id(
                &files.root,
                |id| registry.contains(id),
                |entropy| create_knowledge_base_id(entropy[..6].try_into().expect("six bytes")),
            )?;
            let locale = explicit_config_locale(&files.app.join("config.json"));
            let name = match locale {
                crate::i18n::SupportedLocale::EnUs => "Library",
                crate::i18n::SupportedLocale::ZhCn => "资料池",
            };
            let mut kb = KnowledgeBase::from_patch(
                id,
                KnowledgeBasePatch {
                    name: Some(name.into()),
                    wiki_enabled: Some(false),
                    ..KnowledgeBasePatch::default()
                },
            )?;
            kb.role = KbRole::Pool;
            files.write_json(&format!("{}/kb.json", kb.id), &kb)?;
            sync_directory(&files.root).map_err(|_| KbStoreUnavailable)?;
            registry.insert(kb.id.clone());
            files.write_json(REGISTRY, registry)?;
            Ok(kb.id)
        })
    }

    /// Registered feeds. Unknown stored feeds are dropped; missing ones take
    /// their default.
    pub fn list_feeds(&self) -> StoreResult<Vec<KnowledgeFeed>> {
        self.locked(|files, _| {
            let stored: Vec<KnowledgeFeed> = files.read_json(FEEDS)?.unwrap_or_default();
            Ok(default_feeds()?
                .into_iter()
                .map(|feed| {
                    stored
                        .iter()
                        .find(|saved| saved.id == feed.id)
                        .cloned()
                        .unwrap_or(feed)
                })
                .collect())
        })
    }

    #[cfg(test)]
    pub fn feed_enabled(&self, feed: &str) -> bool {
        self.list_feeds().is_ok_and(|feeds| {
            feeds
                .iter()
                .any(|candidate| candidate.id == feed && candidate.enabled)
        })
    }

    pub fn set_feed_enabled(&self, feed: &str, enabled: bool) -> StoreResult<Vec<KnowledgeFeed>> {
        let feeds = self.locked(|files, _| {
            let saved: Vec<KnowledgeFeed> = files.read_json(FEEDS)?.unwrap_or_default();
            let mut feeds = default_feeds()?;
            if !feeds.iter().any(|f| f.id == feed) { return Err(KbInvalidInput); }
            for f in &mut feeds {
                if let Some(old) = saved.iter().find(|old| old.id == f.id) { *f = old.clone(); }
                if f.id == feed && f.enabled != enabled {
                    f.enabled = enabled;
                    f.generation = f.generation.checked_add(1).ok_or(KbLimitExceeded)?;
                }
            }
            files.write_json(FEEDS, &feeds)?;
            Ok(feeds)
        })?;
        self.emit_ui("feeds", "", None);
        Ok(feeds)
    }

    /// The pool's id, or `None` before [`Self::ensure_pool`] has run.
    pub fn pool_id(&self) -> StoreResult<Option<KnowledgeBaseId>> {
        self.locked(|files, registry| Ok(files.pool_in(registry)?.map(|kb| kb.id)))
    }

    fn require_pool(&self) -> StoreResult<KnowledgeBaseId> {
        self.pool_id()?.ok_or(KbNotFound)
    }

    /// Every projection of one owner kind, keyed by owner id.
    pub fn projected_entries(
        &self,
        owner_kind: &str,
    ) -> StoreResult<BTreeMap<String, ProjectedEntry>> {
        let pool = self.require_pool()?;
        self.locked_kb(&pool, None, |files, _| {
            let mut entries = BTreeMap::new();
            for id in files.source_ids(&pool)? {
                let Some(record) = files.read_record(&pool, &id)? else {
                    continue;
                };
                let Some(owner) = record
                    .source
                    .provenance
                    .as_ref()
                    .and_then(|provenance| provenance.owner.as_ref())
                    .filter(|owner| owner.kind == owner_kind)
                else {
                    continue;
                };
                entries.insert(
                    owner.id.clone(),
                    ProjectedEntry {
                        source_id: id,
                        revision: owner.revision,
                        content_hash: record.source.facts.content_hash.clone(),
                    },
                );
            }
            Ok(entries)
        })
    }

    /// Owner keys (`<kind>:<id>`) the user removed from the pool.
    pub fn pool_tombstones(&self) -> StoreResult<BTreeSet<String>> {
        let pool = self.require_pool()?;
        self.locked_kb(&pool, None, |files, _| files.tombstones(&pool))
    }

    /// Publish or update the snapshot of an owner-backed item in the pool.
    /// Returns `None` when the user removed this owner's projection before.
    #[allow(clippy::too_many_arguments)]
    #[cfg(test)]
    pub fn publish_projected_source(&self, existing: Option<&str>, feed: &str, owner: SourceOwner,
        title: &str, body: &str, occurred: i64) -> StoreResult<Option<KnowledgeSource>> {
        if feed != RECORD_FEED { return Err(KbInvalidInput); }
        MemoryIngestGateway::capture(self)?.submit(self, String::new(), existing, owner, title, body, occurred)
    }

    #[allow(clippy::too_many_arguments)]
    fn persist_projection(
        &self,
        checked: gateway::Checked<'_>,
        existing_source_id: Option<&str>,
        owner: SourceOwner,
        title: &str,
        markdown: &str,
        occurred_at_ms: i64,
    ) -> StoreResult<Option<KnowledgeSource>> {
        let raw = markdown;
        let markdown = crate::privacy::project(raw);
        let markdown = markdown.as_str();
        let title = crate::privacy::project(title);
        let title = title.as_str();
        if markdown.trim().is_empty()
            || markdown.len() > MAX_PROJECTED_CONTENT_BYTES
            || title.trim().is_empty()
            || !valid_owner_part(&owner.kind)
            || !valid_owner_part(&owner.id)
        {
            return Err(KbInvalidInput);
        }
        let pool = self.require_pool()?;
        let content_hash = format!("{:x}", Sha256::digest(markdown.as_bytes()));
        // Fail fast outside the lock on input the chunker cannot index.
        let locale = crate::i18n::locale_from_config(&self.app_data_dir.join("config.json"));
        let check_id = existing_source_id.unwrap_or("src_0000000000000000");
        chunk_markdown(&pool, check_id, title, markdown, locale).map_err(|err| match err {
            ChunkError::GraphemeExceedsBudget(_) => KnowledgeErrorCode::KbChunkUnsplittable,
            ChunkError::InvalidReference => KbStoreCorrupt,
            ChunkError::InsufficientContextSpace => KbLimitExceeded,
        })?;
        let key = owner_key(&owner.kind, &owner.id);
        self.locked_kb(&pool, existing_source_id, |files, _| {
            if files.read_kb(&pool)?.role != KbRole::Pool {
                return Err(KbInvalidInput);
            }
            if files.tombstones(&pool)?.contains(&key) {
                return Ok(None);
            }
            if let Some(parent) = files.source_parent(&pool)? {
                files.recover_source_publications(&parent)?;
            }
            let parent = files.root.join(&pool).join("sources");
            let aliases = files.aliases(&pool, RECORD_FEED, &owner)?;
            let feed = if checked.note_scope().is_some() { "note" } else if aliases.len() > 2 { "plaud" } else { RECORD_FEED };
            let Some(policy) = checked.authorize(files, feed, &owner.id)? else { return Ok(None); };
            if markdown.len() > policy.max_bytes { return Err(KbLimitExceeded); }
            let admission = if policy.default_admission == "auto" { Admission::Admitted } else { Admission::Pending };
            let provenance = |captured_at_ms, admission| SourceProvenance {
                feed: feed.to_owned(),
                owner: Some(owner.clone()),
                occurred_at_ms,
                captured_at_ms,
                admission,
            };
            let mut catalog = files.snapshot()?;
            if aliases.iter().any(|a| catalog.denied.contains(a)) {
                return Ok(None);
            }
            // Region-only aliases remain suppression keys. They must never merge two verified accounts.
            let identities = aliases.iter().enumerate()
                .filter(|(i, _)| aliases.len() != 4 || *i != 2).map(|(_, a)| a);
            let mut found = identities.clone().find_map(|a| catalog.owners.get(a).cloned());
            if let Some(id) = &found {
                if files.read_record(&pool, id)?.is_none() { found = None; }
            }
            if found.is_none() && existing_source_id.is_none() {
                // Legacy P0 sources have no uniqueness index.
                for id in files.source_ids(&pool)? {
                    if catalog.entries.contains_key(&id) { continue; }
                    let source = files.require_source(&pool, &id)?;
                    if source.provenance.as_ref().and_then(|p| p.owner.as_ref())
                        .is_some_and(|o| owner_key(&o.kind, &o.id) == key) {
                        found = Some(id);
                        break;
                    }
                }
            }
            if let (Some(a), Some(b)) = (existing_source_id, found.as_deref()) {
                if a != b { return Err(KbInvalidInput); }
            }
            let selected = existing_source_id.or(found.as_deref());
            let policies: BTreeMap<String, Vec<String>> = files.read_json("memory/redaction.json")?.unwrap_or_default();
            let watermark = format!("{feed}:{}:{:?}", checked.stamp(), policies.get(feed));
            let previous = selected.and_then(|id| catalog.entries.get(id)).and_then(|e| e.watermark.clone());
            if selected.is_none() && catalog.entries.len() >= policy.max_items { return Err(KbLimitExceeded); }
            let mut save = |record: SourceRecord| -> StoreResult<Option<KnowledgeSource>> {
                let source = record.source.clone();
                files.save_raw(&pool, &source.id, &content_hash, raw,feed)?;
                for alias in identities.clone() { catalog.owners.insert(alias.clone(), source.id.clone()); }
                catalog.upsert_projection(&source.id, &pool, &aliases);
                let entry = catalog.entries.get_mut(&source.id).ok_or(KbStoreCorrupt)?;
                entry.watermark = Some(watermark.clone());
                entry.pending = source.provenance.as_ref().is_some_and(|p| p.admission == Admission::Pending);
                if let Some(scope) = checked.note_scope() { entry.set_note(scope); }
                else if selected.is_none() {
                    let rules: BTreeMap<String,i64> = files.read_json("memory/feed-retention.json")?.unwrap_or_default();
                    entry.set_feed_expiry(rules.get(feed).copied().unwrap_or_default());
                }
                files.commit_memory(&catalog, memory::Projection {
                    kb: pool.clone(), id: source.id.clone(), value: Some((record, markdown.into())),
                })?;
                self.source_upserted(&pool, &source);
                Ok(Some(source))
            };
            if let Some(source_id) = existing_source_id.or(found.as_deref()) {
                let mut record = files.require_record(&pool, source_id)?;
                let current = record
                    .source
                    .provenance
                    .as_ref()
                    .and_then(|provenance| provenance.owner.as_ref());
                if current.map(|owner| owner_key(&owner.kind, &owner.id)) != Some(key.clone()) {
                    return Err(KbInvalidInput);
                }
                let captured_at_ms = record
                    .source
                    .provenance
                    .as_ref()
                    .map_or_else(now_ms, |provenance| provenance.captured_at_ms);
                if current.is_some_and(|o| o.revision > owner.revision) {
                    return Ok(Some(record.source));
                }
                if current.is_some_and(|o| o.revision == owner.revision)
                    && previous.as_deref() == Some(watermark.as_str()) {
                    if record.source.facts.content_hash.as_ref() != Some(&content_hash)
                        || record.source.display_name.as_deref() != Some(title)
                        || record.source.provenance.as_ref().is_none_or(|p| p.occurred_at_ms != occurred_at_ms)
                    { return Err(KbInvalidInput); }
                    return Ok(Some(record.source));
                }
                record.source.facts.content_hash = Some(content_hash.clone());
                record.source.display_name = Some(title.to_owned());
                record.source.facts.status = SourceStatus::Ready;
                let keep = record.source.provenance.as_ref().is_some_and(|p| p.feed == feed && p.admission == Admission::Admitted);
                record.source.provenance = Some(provenance(captured_at_ms, if keep {Admission::Admitted} else {admission}));
                return save(record);
            }

            ingest::check_source_limit(&parent)?;
            let source_id = allocate_id(&parent, |_| false, create_knowledge_source_id)?;
            let record = SourceRecord {
                source: KnowledgeSource {
                    id: source_id.clone(),
                    display_name: Some(title.to_owned()),
                    facts: SourceFacts {
                        kind: if checked.note_scope().is_some() {SourceKind::Note} else {SourceKind::Record},
                        current_path: None,
                        content_hash: Some(content_hash.clone()),
                        file_fingerprint: None,
                        status: SourceStatus::Ready,
                    },
                    metadata: BTreeMap::new(),
                    provenance: Some(provenance(now_ms(), admission)),
                },
                ingest: None,
                linked: None,
                curation_pending: false,
            };
            save(record)
        })
    }

    /// Remove a projection because its owner is gone. No tombstone: there is
    /// nothing left to project.
    pub fn remove_projected_source(&self, source_id: &str) -> StoreResult<()> {
        let pool = self.require_pool()?;
        self.locked_kb(&pool, Some(source_id), |files, _| {
            files.require_source(&pool, source_id)?;
            let mut catalog = files.snapshot()?;
            catalog.remove(source_id);
            files.commit_memory(&catalog, memory::Projection {
                kb: pool.clone(), id: source_id.into(), value: None,
            })?;
            let _ = self.changes.send(KnowledgeChange::SourceRemoved {
                kb_id: pool.clone(), source_id: source_id.into(),
            });
            self.emit_ui("source-removed", &pool, Some(source_id));
            Ok(())
        })?;
        self.unpin_everywhere(source_id)
    }

    /// The user removes a pool item. Its owner stays untouched and is never
    /// projected again.
    pub fn dismiss_pool_source(&self, source_id: &str) -> StoreResult<()> {
        let pool = self.require_pool()?;
        self.locked_kb(&pool, Some(source_id), |files, _| {
            let source = files.require_source(&pool, source_id)?;
            let provenance = source.provenance.ok_or(KbInvalidInput)?;
            let owner = provenance.owner.ok_or(KbInvalidInput)?;
            let aliases = files.aliases(&pool, &provenance.feed, &owner)?;
            let mut catalog = files.snapshot()?;
            catalog.entries.entry(source_id.into()).or_insert_with(|| memory::Entry::legacy(&pool, vec![]));
            catalog.forget(source_id, &aliases);
            files.commit_memory(&catalog, memory::Projection {
                kb: pool.clone(), id: source_id.into(), value: None,
            })?;
            let _ = self.changes.send(KnowledgeChange::SourceRemoved {
                kb_id: pool.clone(), source_id: source_id.into(),
            });
            self.emit_ui("source-removed", &pool, Some(source_id));
            Ok(())
        })?;
        self.unpin_everywhere(source_id)
    }

    pub(super) fn require_user_kb(files: &StoreFiles, kb_id: &str) -> StoreResult<KnowledgeBase> {
        let kb = files.read_kb(kb_id)?;
        if kb.role != KbRole::User {
            return Err(KbInvalidInput);
        }
        Ok(kb)
    }

    fn write_scope(
        &self,
        kb_id: &str,
        change: impl FnOnce(&mut KnowledgeScope, &KnowledgeBaseId) -> StoreResult<()>,
    ) -> StoreResult<KnowledgeBase> {
        self.locked_kb(kb_id, None, |files, registry| {
            let mut kb = Self::require_user_kb(files, kb_id)?;
            let pool = files.pool_in(registry)?.ok_or(KbNotFound)?.id;
            change(&mut kb.scope, &pool)?;
            if kb.scope.pinned.len() + kb.scope.tags.len() > MAX_SCOPE_ENTRIES {
                return Err(KbLimitExceeded);
            }
            files.write_json(&format!("{kb_id}/kb.json"), &kb)?;
            self.emit_ui("kb-upserted", kb_id, None);
            self.emit_ui("stream", kb_id, None);
            Ok(kb)
        })
    }

    /// Replace the feed and tag rules of a user knowledge base.
    pub fn set_scope_rules(
        &self,
        kb_id: &str,
        feeds: Vec<String>,
        tags: Vec<String>,
    ) -> StoreResult<KnowledgeBase> {
        if feeds
            .iter()
            .any(|feed| !SCOPE_FEEDS.contains(&feed.as_str()))
            || tags
                .iter()
                .any(|tag| tag.trim().is_empty() || tag.len() > 128)
        {
            return Err(KbInvalidInput);
        }
        let feeds: Vec<String> = feeds
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let tags: Vec<String> = tags
            .into_iter()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        self.write_scope(kb_id, move |scope, _| {
            scope.feeds = feeds;
            scope.tags = tags;
            Ok(())
        })
    }

    /// Add one pool item to a user knowledge base.
    pub fn pin_pool_source(&self, kb_id: &str, source_id: &str) -> StoreResult<KnowledgeBase> {
        if !is_knowledge_source_id(source_id) {
            return Err(KbInvalidInput);
        }
        let pool = self.require_pool()?;
        let source = self.get_source(&pool, source_id)?;
        if source
            .provenance
            .as_ref()
            .is_some_and(|provenance| provenance.admission != Admission::Admitted)
        {
            return Err(KbInvalidInput);
        }
        self.write_scope(kb_id, |scope, _| {
            if !scope.pinned.iter().any(|id| id == source_id) {
                scope.pinned.push(source_id.to_owned());
            }
            Ok(())
        })
    }

    pub fn unpin_pool_source(&self, kb_id: &str, source_id: &str) -> StoreResult<KnowledgeBase> {
        if !is_knowledge_source_id(source_id) {
            return Err(KbInvalidInput);
        }
        self.write_scope(kb_id, |scope, _| {
            scope.pinned.retain(|id| id != source_id);
            Ok(())
        })
    }

    pub(super) fn unpin_everywhere(&self, source_id: &str) -> StoreResult<()> {
        self.locked(|files, registry| {
            for id in registry.iter() {
                let mut kb = files.read_kb(id)?;
                let before = kb.scope.pinned.len();
                kb.scope.pinned.retain(|pinned| pinned != source_id);
                if kb.scope.pinned.len() != before {
                    files.write_json(&format!("{id}/kb.json"), &kb)?;
                }
            }
            Ok(())
        })
    }

    /// Resolve bound knowledge base ids for retrieval. Unknown ids are
    /// dropped; the pool itself is never a valid binding.
    pub fn resolve_scopes(
        &self,
        kb_ids: &[String],
    ) -> StoreResult<(Vec<ResolvedScope>, Option<KnowledgeBaseId>)> {
        self.locked(|files, registry| {
            let pool = files.pool_in(registry)?.map(|kb| kb.id);
            let mut scopes = Vec::new();
            for id in kb_ids {
                if !registry.contains(id) {
                    continue;
                }
                let kb = files.read_kb(id)?;
                if kb.role != KbRole::User {
                    continue;
                }
                scopes.push(ResolvedScope {
                    kb_id: kb.id,
                    scope: kb.scope,
                });
            }
            Ok((scopes, pool))
        })
    }

    /// Where a source a user knowledge base can reach physically lives: its
    /// own directory, or the pool when its scope includes the item.
    pub fn locate_source(&self, kb_id: &str, source_id: &str) -> StoreResult<KnowledgeBaseId> {
        if !is_knowledge_base_id(kb_id) || !is_knowledge_source_id(source_id) {
            return Err(KbInvalidInput);
        }
        self.locked(|files, registry| {
            if !registry.contains(kb_id) {
                return Err(KbNotFound);
            }
            let kb = files.read_kb(kb_id)?;
            if files.read_record(kb_id, source_id)?.is_some() {
                return Ok(kb.id);
            }
            if kb.role != KbRole::User {
                return Err(KbNotFound);
            }
            let Some(pool) = files.pool_in(registry)? else {
                return Err(KbNotFound);
            };
            match files.read_record(&pool.id, source_id)? {
                Some(record) if kb.scope.includes(&record.source) => Ok(pool.id),
                _ => Err(KbNotFound),
            }
        })
    }

    /// Whether a pool item is inside a scope, read from its committed record.
    pub fn pool_source_in_scope(
        &self,
        pool_id: &str,
        source_id: &str,
        scope: &KnowledgeScope,
    ) -> bool {
        self.get_source(pool_id, source_id)
            .is_ok_and(|source| scope.includes(&source))
    }

    /// Every item across the pool and user knowledge bases, newest first.
    pub fn stream(&self, query: KnowledgeStreamQuery) -> StoreResult<KnowledgeStreamPage> {
        let limit = query.limit.unwrap_or(30);
        if !(1..=MAX_STREAM_PAGE).contains(&limit)
            || query
                .kb_id
                .as_deref()
                .is_some_and(|id| !is_knowledge_base_id(id))
        {
            return Err(KbInvalidInput);
        }
        let mut items = self.locked(|files, registry| {
            let mut user_kbs = Vec::new();
            let mut pool = None;
            for id in registry.iter() {
                let kb = files.read_kb(id)?;
                match kb.role {
                    KbRole::Pool => pool = Some(kb),
                    KbRole::User => user_kbs.push(kb),
                }
            }
            let mut items = Vec::new();
            let homes = pool.iter().chain(user_kbs.iter());
            for home in homes {
                for source_id in files.source_ids(&home.id)? {
                    let Some(record) = files.read_record(&home.id, &source_id)? else {
                        continue;
                    };
                    let source = record.source;
                    if source.facts.kind == SourceKind::Wiki {
                        continue;
                    }
                    let in_kbs = if home.role == KbRole::Pool {
                        user_kbs
                            .iter()
                            .filter(|kb| kb.scope.includes(&source))
                            .map(|kb| kb.id.clone())
                            .collect()
                    } else {
                        vec![home.id.clone()]
                    };
                    let (feed, occurred_at_ms, admission, owner) = match &source.provenance {
                        Some(provenance) => (
                            provenance.feed.clone(),
                            provenance.occurred_at_ms,
                            provenance.admission,
                            provenance.owner.clone(),
                        ),
                        None => (
                            IMPORTED_FEED.to_owned(),
                            files.source_mtime_ms(&home.id, &source.id),
                            Admission::Admitted,
                            None,
                        ),
                    };
                    if query.feed.as_deref().is_some_and(|wanted| wanted != feed)
                        || query
                            .kb_id
                            .as_deref()
                            .is_some_and(|wanted| !in_kbs.iter().any(|id| id == wanted))
                    {
                        continue;
                    }
                    items.push(KnowledgeStreamItem {
                        home_kb_id: home.id.clone(),
                        title: source.display_title().to_owned(),
                        source_id: source.id,
                        feed,
                        occurred_at_ms,
                        admission,
                        in_kbs,
                        owner,
                    });
                }
            }
            Ok(items)
        })?;
        let denied = self.projection_denials(true)?;
        items.retain(|item| !denied.contains(&(item.home_kb_id.clone(), item.source_id.clone())));
        items.sort_by(|a, b| {
            b.occurred_at_ms
                .cmp(&a.occurred_at_ms)
                .then_with(|| b.source_id.cmp(&a.source_id))
        });
        let context = ("stream", &query.feed, &query.kb_id, limit,
            format!("{:x}", Sha256::digest(serde_json::to_vec(&items).map_err(|_| KbStoreCorrupt)?)));
        if let Some(token) = query.cursor.as_deref() {
            let pos = memory::open(token, &context)?;
            let index = items.iter().position(|item| item.source_id == pos).ok_or(KbInvalidInput)?;
            items.drain(..=index);
        }
        let next_cursor = if items.len() > limit {
            Some(memory::seal(&items[limit - 1].source_id, &context)?)
        } else { None };
        items.truncate(limit);
        if denied != self.projection_denials(true)? { return Err(KnowledgeErrorCode::KbAccessDenied); }
        Ok(KnowledgeStreamPage { items, next_cursor })
    }
}

#[test]
fn concurrent_discovery_does_not_create_duplicate_projections() {
    let data = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(data.path().into());
    let pool = store.ensure_pool().unwrap();
    let publish = || store.publish_projected_source(None, RECORD_FEED,
        SourceOwner { kind: "record".into(), id: "abc".into(), revision: 1 },
        "title", "body", 42).unwrap().unwrap();
    let first = publish();
    assert_eq!(first.id, publish().id);
    assert_eq!(store.list_sources(&pool).unwrap().len(), 1);
    store.dismiss_pool_source(&first.id).unwrap();
    assert!(store.get_source(&pool, &first.id).is_err());
}

#[test]
fn gateway_conflict_stale_and_pause() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    store.ensure_pool().unwrap();
    let submit = |revision, body: &str| store.publish_projected_source(None, RECORD_FEED,
        SourceOwner { kind: "record".into(), id: "abc".into(), revision },
        "title", body, 42);
    let first = submit(2, "current").unwrap().unwrap();
    let generation = store.memory_generation().unwrap();
    assert_eq!(first.id, submit(2, "current").unwrap().unwrap().id);
    assert_eq!(generation, store.memory_generation().unwrap());
    assert!(store.feed_enabled(RECORD_FEED));
    assert!(submit(2, "different").is_err());
    assert_eq!(submit(1, "old").unwrap().unwrap().facts.content_hash, first.facts.content_hash);
    let stale = MemoryIngestGateway::capture(&store).unwrap();
    store.set_feed_enabled(RECORD_FEED, false).unwrap();
    assert!(submit(3, "new").unwrap().is_none());
    store.set_feed_enabled(RECORD_FEED, true).unwrap();
    assert!(stale.submit(&store, String::new(), None,
        SourceOwner { kind: "record".into(), id: "abc".into(), revision: 3 },
        "title", "new", 42).unwrap().is_none());
    store.set_feed_enabled(RECORD_FEED, false).unwrap();
    store.remove_projected_source(&first.id).unwrap();
    assert!(store.projected_entries("record").unwrap().is_empty());
}

#[cfg(all(test, windows))]
#[test]
fn verbatim_store_keys_preserve_source_wiki_and_profile_identity() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().canonicalize().unwrap();
    let store = KnowledgeStore::new(app.clone());
    let kb = store
        .create(KnowledgeBasePatch {
            name: Some("Verbatim".into()),
            ..Default::default()
        })
        .unwrap();
    let write = |text: &str| {
        store
            .write_wiki_page(&kb.id, "topics/test.md", text, |_| Ok(()))
            .unwrap()
    };
    let source = write("first");
    assert_eq!(write("updated").id, source.id);
    store
        .locked(|files, _| {
            assert!(files.source_mtime_ms(&kb.id, &source.id) > 0);
            Ok(())
        })
        .unwrap();

    store.review_profiles(Default::default()).unwrap();
    let profiles = app.join("knowledge").join("memory").join("profiles");
    let path = fs::read_dir(profiles)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let stamp = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    store.review_profiles(Default::default()).unwrap();
    assert_eq!(fs::metadata(path).unwrap().modified().unwrap(), stamp);
}
