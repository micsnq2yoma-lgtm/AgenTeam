//! Session index — reads sessions.json + JSONL files, builds/queries Tantivy index.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, RwLock};

use crate::perf_trace::{elapsed_ms, emit_perf_trace, trace_start, PerfTrace, PerfTraceName};
use crate::session_transcript::{self, Transcript, TranscriptFormat};
use crate::{ulog_info, ulog_warn};
use crate::utils::bom::strip_bom;
use crate::utils::system_reminder::strip_leading_system_reminder;

use tantivy::collector::TopDocs;
use tantivy::{doc, Index, IndexReader, IndexWriter, ReloadPolicy, TantivyError, Term};

use super::schema::{self, SessionFields, SESSION_SCHEMA_VERSION as SCHEMA_VERSION};
use super::searcher::{SessionSearchHit, SessionSearchResult};
use super::tokenizer;
use super::util::{byte_to_utf16, ceil_char_boundary, floor_char_boundary};

#[path = "session_query.rs"]
mod query;

const INDEX_RECOVERY_REQUIRED: &str = "[recoverable-tantivy-corruption]";

/// Upper bound on warm fold cursors. Each cursor is a pure in-memory cache of
/// an already-committed projection; anything beyond the cap (or the byte
/// budget below) is safely rebuilt from the authoritative V2 file.
const TRANSCRIPT_CACHE_MAX_SESSIONS: usize = 32;
/// Aggregate source-log budget for warm fold cursors. Keeps multi-tab usage
/// from pinning unbounded memory while still covering the common tab spread.
const TRANSCRIPT_CACHE_BYTES: u64 = 128 * 1024 * 1024;

/// Hard per-message text cap before feeding Tantivy's `IndexWriter`.
/// Mirrors `file_indexer::MAX_FILE_SIZE` style guardrails so a single giant
/// tool output or paste cannot exhaust Tantivy's `MemoryArena` page table and
/// trigger an unrecoverable allocation `abort()` (`0xc0000409`).
pub(crate) const MAX_SESSION_MESSAGE_CONTENT_BYTES: usize = 64 * 1024;

/// Incremental mid-batch commit thresholds. Flushing the writer whenever
/// accumulated indexed text or document count reaches either bound releases
/// Tantivy's `IndexingContext` / `MemoryArena` buffers so large cold-start or
/// multi-session batches never grow unbounded in RAM.
pub(crate) const BATCH_COMMIT_MAX_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const BATCH_COMMIT_MAX_DOCS: usize = 500;

/// Truncate `text` to at most `max_bytes` UTF-8 bytes without splitting a
/// multi-byte codepoint.
pub(crate) fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let end = floor_char_boundary(text, max_bytes);
    &text[..end]
}

fn truncate_utf8_string(mut text: String, max_bytes: usize) -> String {
    if text.len() > max_bytes {
        let end = floor_char_boundary(&text, max_bytes);
        text.truncate(end);
        text.shrink_to_fit();
    }
    text
}

fn join_text_blocks_bounded(blocks: &[serde_json::Value], max_bytes: usize) -> String {
    let mut out = String::new();
    for block in blocks {
        if block.get("type").and_then(|t| t.as_str()) != Some("text") {
            continue;
        }
        let Some(text) = block.get("text").and_then(|t| t.as_str()) else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        if out.len() >= max_bytes {
            break;
        }
        if !out.is_empty() {
            if out.len() + 1 > max_bytes {
                break;
            }
            out.push(' ');
        }
        let remaining = max_bytes - out.len();
        out.push_str(truncate_utf8_bytes(text, remaining));
    }
    out
}

/// Counts documents and text bytes queued into `IndexWriter` since the last
/// commit so callers can flush periodically mid-batch.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct BatchCommitTracker {
    pending_bytes: usize,
    pending_docs: usize,
    uncommitted_changes: bool,
    total_commits: usize,
}

impl BatchCommitTracker {
    pub(crate) fn record_mutation(&mut self) {
        self.uncommitted_changes = true;
    }

    pub(crate) fn record_doc(&mut self, bytes: usize) -> bool {
        self.uncommitted_changes = true;
        self.pending_bytes = self.pending_bytes.saturating_add(bytes);
        self.pending_docs = self.pending_docs.saturating_add(1);
        self.should_commit()
    }

    pub(crate) fn should_commit(&self) -> bool {
        self.pending_bytes >= BATCH_COMMIT_MAX_BYTES
            || self.pending_docs >= BATCH_COMMIT_MAX_DOCS
    }

    pub(crate) fn has_uncommitted(&self) -> bool {
        self.uncommitted_changes
    }

    pub(crate) fn mark_committed(&mut self) {
        self.pending_bytes = 0;
        self.pending_docs = 0;
        self.uncommitted_changes = false;
        self.total_commits = self.total_commits.saturating_add(1);
    }

    pub(crate) fn total_commits(&self) -> usize {
        self.total_commits
    }
}

fn maybe_commit_batch_chunk(
    writer: &mut IndexWriter,
    tracker: &mut BatchCommitTracker,
) -> Result<(), String> {
    if tracker.should_commit() {
        writer
            .commit()
            .map_err(|e| tantivy_error("mid-batch commit session index", e))?;
        tracker.mark_committed();
    }
    Ok(())
}

/// Directories a batch needs while resolving per-session transcripts.
#[derive(Clone, Copy)]
struct ReindexTarget<'a> {
    data_dir: &'a Path,
    sessions_dir: &'a Path,
}

/// Persisted V2 index signature stored at `<index_dir>/v2_sigs/<sessionId>.json`.
/// Survives host restarts so unchanged V2 transcripts skip cold folding in O(1) IO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct V2IndexedSignature {
    schema_version: u32,
    transcript: session_transcript::TranscriptSignature,
    title_hash: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Work produced by a batch that only becomes visible after the single
/// end-of-batch commit succeeds. Staging both the fold cursors, V2 persisted
/// signatures, and the legacy byte offsets here is what makes "one commit per
/// watcher batch" safe: a failed commit drops them, so the next pass re-reads
/// from authoritative files instead of trusting state the index never accepted.
#[derive(Default)]
struct BatchStaging {
    transcripts: Vec<(String, Transcript)>,
    offsets: Vec<(String, u64)>,
    v2_signatures: Vec<(String, V2IndexedSignature)>,
}

/// Result counters for one reindex/delete batch.
#[derive(Debug, Default)]
pub struct SessionBatchOutcome {
    pub reindexed: usize,
    pub deleted: usize,
    pub committed: bool,
    pub errors: Vec<(String, String)>,
}

/// Owns the replaceable, derived session-search index.
///
/// Normal reads and writes share the read side of `state`; Tantivy's writer
/// mutex still serializes mutations while searches remain concurrent. The
/// write side is used only to replace a confirmed-corrupt derived index from
/// authoritative `sessions.json` + JSONL data.
pub struct SessionIndex {
    queries: query::QueryControl,
    state: RwLock<Option<SessionIndexState>>,
    index_dir: PathBuf,
    data_dir: PathBuf,
}

struct SessionIndexState {
    searches: StdMutex<HashMap<String, std::sync::Arc<query::SearchSnapshot>>>,
    index: Index,
    reader: IndexReader,
    writer: StdMutex<IndexWriter>,
    fields: SessionFields,
    /// Pattern 3 §3.2.4 / D.4 — directory holding the Tantivy index plus
    /// per-session `<sessionId>.offset` sidecar files used for incremental
    /// indexing (see `reindex_session_incremental`).
    index_dir: PathBuf,
    /// Disposable fold cursors, never persisted without their projection. Keep
    /// a bounded working set of recently indexed sessions (see
    /// `TRANSCRIPT_CACHE_MAX_SESSIONS`) under an aggregate estimated-memory
    /// budget `(session_id, transcript, estimated_memory_bytes)`.
    transcripts: StdMutex<VecDeque<(String, Transcript, u64)>>,
}

impl SessionIndex {
    pub fn new(index_dir: PathBuf, data_dir: PathBuf) -> Result<Self, String> {
        let state = match SessionIndexState::open(index_dir.clone()) {
            Ok(state) => state,
            Err(error) if is_recoverable_index_error(&error) => {
                ulog_warn!(
                    "[search] Session index is corrupt during open; rebuilding derived index: {}",
                    error
                );
                reset_session_index_dir(&index_dir)?;
                SessionIndexState::open(index_dir.clone())?
            }
            Err(error) => return Err(error),
        };
        Ok(Self {
            queries: query::QueryControl::default(),
            state: RwLock::new(Some(state)),
            index_dir,
            data_dir,
        })
    }

    fn with_recovery<T>(
        &self,
        operation: &str,
        action: impl Fn(&SessionIndexState) -> Result<T, String>,
    ) -> Result<T, String> {
        let first_result = {
            let state = self
                .state
                .read()
                .map_err(|e| format!("session index state lock poisoned: {}", e))?;
            match state.as_ref() {
                Some(state) => action(state),
                None => Err(INDEX_RECOVERY_REQUIRED.to_string()),
            }
        };
        match first_result {
            Ok(value) => return Ok(value),
            Err(error) if is_recoverable_index_error(&error) => {}
            Err(error) => return Err(error),
        }

        // A concurrent caller may have repaired the index while we waited for
        // exclusive ownership. Re-run once before electing this caller to rebuild.
        let mut state = self
            .state
            .write()
            .map_err(|e| format!("session index state lock poisoned: {}", e))?;
        if let Some(current) = state.as_ref() {
            match action(current) {
                Ok(value) => return Ok(value),
                Err(error) if is_recoverable_index_error(&error) => {}
                Err(error) => return Err(error),
            }
        }

        ulog_warn!(
            "[search] Session index corruption detected during {}; rebuilding derived index",
            operation
        );

        // Drop all Tantivy handles before removing the directory. This is
        // required on Windows, where mapped segment files cannot be unlinked.
        drop(state.take());
        reset_session_index_dir(&self.index_dir)?;
        let rebuilt = SessionIndexState::open(self.index_dir.clone())?;
        let rebuild_result = if self.data_dir.join("sessions.json").exists() {
            rebuilt.index_all_sessions(&self.data_dir).map(|_| ())
        } else {
            Ok(())
        };
        *state = Some(rebuilt);
        rebuild_result?;

        action(
            state
                .as_ref()
                .expect("rebuilt session index must be installed"),
        )
    }

    pub fn index_all_sessions(&self, data_dir: &Path) -> Result<usize, String> {
        self.with_recovery("initial indexing", |state| {
            state.index_all_sessions(data_dir)
        })
    }

    /// Reindex and/or delete a whole watcher batch inside one Tantivy
    /// transaction. `sessions.json` is parsed once for the batch and the
    /// writer commits + reader reloads once at the end, instead of once per
    /// session. Per-session failures are reported in the outcome; only
    /// structural failures (unreadable metadata, lock poisoning, recoverable
    /// index corruption) return `Err`.
    pub fn apply_session_batch(
        &self,
        deleted: &[String],
        changed: &[String],
        sessions_dir: &Path,
    ) -> Result<SessionBatchOutcome, String> {
        self.with_recovery("session reindex batch", |state| {
            state.apply_session_batch(deleted, changed, sessions_dir)
        })
    }

    pub fn reindex_session(&self, session_id: &str, sessions_dir: &Path) -> Result<(), String> {
        let ids = [session_id.to_owned()];
        let outcome = self.with_recovery("session reindex", |state| {
            state.apply_session_batch(&[], &ids, sessions_dir)
        })?;
        match outcome.errors.into_iter().next() {
            Some((_, error)) => Err(error),
            None => Ok(()),
        }
    }

    pub fn delete_session(&self, session_id: &str) -> Result<(), String> {
        self.with_recovery("session delete", |state| state.delete_session(session_id))
    }

    #[cfg(test)]
    pub fn search(&self, query: &str, limit: usize) -> Result<SessionSearchResult, String> {
        self.search_with_tag(query, limit, None)
    }

    #[cfg(test)]
    pub fn search_with_tag(
        &self,
        query: &str,
        limit: usize,
        tag: Option<&str>,
    ) -> Result<SessionSearchResult, String> {
        self.with_recovery("session search", |state| {
            state.search(query, limit, &self.data_dir, tag)
        })
    }

    pub fn doc_count(&self) -> Result<u64, String> {
        let state = self
            .state
            .read()
            .map_err(|e| format!("session index state lock poisoned: {}", e))?;
        state
            .as_ref()
            .map(SessionIndexState::doc_count)
            .ok_or_else(|| "session index recovery is pending".to_string())
    }

    #[cfg(test)]
    fn read_session_offset(&self, session_id: &str) -> u64 {
        self.state
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .read_session_offset(session_id)
    }

    #[cfg(test)]
    fn write_session_offset(&self, session_id: &str, offset: u64) {
        self.state
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .write_session_offset(session_id, offset);
    }
}

impl SessionIndexState {
    /// Open or create the session index at the given directory.
    fn open(index_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&index_dir)
            .map_err(|e| format!("Failed to create session index dir: {}", e))?;

        let (schema, fields) = schema::session_schema();
        let version_file = index_dir.join(".schema_version");
        let stored_version = fs::read_to_string(&version_file)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok());

        // If the stored schema version mismatches, wipe and recreate.
        if stored_version != Some(SCHEMA_VERSION) && index_dir.join("meta.json").exists() {
            ulog_warn!(
                "[search] Session index schema version mismatch (stored={:?}, current={}), rebuilding",
                stored_version,
                SCHEMA_VERSION
            );
            // Remove contents but keep directory.
            if let Ok(entries) = fs::read_dir(&index_dir) {
                for entry in entries.flatten() {
                    let _ =
                        fs::remove_file(entry.path()).or_else(|_| fs::remove_dir_all(entry.path()));
                }
            }
        }

        // Open or create index
        let index = if index_dir.join("meta.json").exists() {
            Index::open_in_dir(&index_dir)
                .map_err(|e| tantivy_error("Failed to open session index", e))?
        } else {
            Index::create_in_dir(&index_dir, schema)
                .map_err(|e| tantivy_error("Failed to create session index", e))?
        };

        // Persist current schema version marker.
        let _ = fs::write(&version_file, SCHEMA_VERSION.to_string());

        // Register Chinese tokenizer. MUST happen before creating the writer
        // so docs are tokenized with jieba at index time (tantivy snapshots
        // the tokenizer manager when the writer is created).
        index.tokenizers().register(
            tokenizer::TOKENIZER_NAME,
            tokenizer::build_chinese_tokenizer(),
        );

        // 50MB writer heap — sufficient for desktop usage. Tantivy/OS owns the
        // lock lifetime; pathname existence alone does not prove a stale lock.
        let writer = index
            .writer(50_000_000)
            .map_err(|e| tantivy_error("Failed to create index writer", e))?;

        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::OnCommitWithDelay)
            .try_into()
            .map_err(|e| tantivy_error("Failed to create index reader", e))?;

        Ok(Self {
            searches: StdMutex::new(HashMap::new()),
            index,
            reader,
            writer: StdMutex::new(writer),
            fields,
            index_dir,
            transcripts: StdMutex::new(VecDeque::new()),
        })
    }

    /// Pattern 3 §3.2.4 / D.4 — read the byte offset stored in
    /// `<index_dir>/offsets/<sessionId>.offset`. `0` means "never indexed
    /// before" (or sidecar missing).
    fn read_session_offset(&self, session_id: &str) -> u64 {
        let path = self
            .index_dir
            .join("offsets")
            .join(format!("{}.offset", session_id));
        match fs::read_to_string(&path) {
            Ok(s) => s.trim().parse::<u64>().unwrap_or(0),
            Err(_) => 0,
        }
    }

    /// Persist the byte offset reached during the last incremental index pass.
    fn write_session_offset(&self, session_id: &str, offset: u64) {
        let dir = self.index_dir.join("offsets");
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let path = dir.join(format!("{}.offset", session_id));
        let _ = fs::write(&path, offset.to_string());
    }

    /// Drop the per-session offset sidecar. Used when a full rebuild is
    /// performed (delete + reindex) so future appends start fresh.
    fn drop_session_offset(&self, session_id: &str) {
        let path = self
            .index_dir
            .join("offsets")
            .join(format!("{}.offset", session_id));
        let _ = fs::remove_file(&path);
    }

    fn v2_signature_path(&self, session_id: &str) -> PathBuf {
        self.index_dir
            .join("v2_sigs")
            .join(format!("{}.json", session_id))
    }

    fn read_v2_signature(&self, session_id: &str) -> Option<V2IndexedSignature> {
        let path = self.v2_signature_path(session_id);
        let text = fs::read_to_string(&path).ok()?;
        serde_json::from_str(&text).ok()
    }

    fn write_v2_signature(&self, session_id: &str, signature: &V2IndexedSignature) {
        let dir = self.index_dir.join("v2_sigs");
        if fs::create_dir_all(&dir).is_err() {
            return;
        }
        let path = dir.join(format!("{}.json", session_id));
        if let Ok(bytes) = serde_json::to_vec(signature) {
            let _ = fs::write(&path, bytes);
        }
    }

    fn drop_v2_signature(&self, session_id: &str) {
        let _ = fs::remove_file(self.v2_signature_path(session_id));
    }

    /// Index all sessions from disk. Returns the number of sessions indexed.
    pub fn index_all_sessions(&self, data_dir: &Path) -> Result<usize, String> {
        let sessions_file = data_dir.join("sessions.json");
        let sessions_dir = data_dir.join("sessions");

        let content = fs::read_to_string(&sessions_file)
            .map_err(|e| format!("Failed to read sessions.json: {}", e))?;

        let sessions: Vec<serde_json::Value> = serde_json::from_str(strip_bom(&content))
            .map_err(|e| format!("Failed to parse sessions.json: {}", e))?;

        // Get set of already-indexed session IDs
        let indexed_ids = self.get_indexed_session_ids();

        // Hold the writer lock for the whole batch. Search uses a separate
        // Tantivy reader, so normal indexing does not block user queries.
        let mut writer = self
            .writer
            .lock()
            .map_err(|e| format!("writer mutex poisoned: {}", e))?;

        let mut count = 0;
        let mut tracker = BatchCommitTracker::default();
        let mut versioned = Vec::new();
        for session in &sessions {
            let session_id = match session.get("id").and_then(|v| v.as_str()) {
                Some(id) => id,
                None => continue,
            };

            if !session_transcript::is_valid_session_id(session_id) {
                continue;
            }
            // Reconcile V2 even if a title document already exists: the app
            // may have missed appends or a replacement while it was closed.
            if session_transcript::session_format(data_dir, session_id, Some(session))?
                != TranscriptFormat::Legacy
            {
                versioned.push(session_id.to_owned());
                continue;
            }

            if !crate::session_visibility::is_history_visible_session(session, &sessions_dir)
                || crate::session_visibility::is_meeting_session(session)
            {
                writer.delete_term(Term::from_field_text(self.fields.session_id, session_id));
                self.drop_session_offset(session_id);
                tracker.record_mutation();
                continue;
            }

            // Skip already indexed sessions
            if indexed_ids.contains(session_id) {
                continue;
            }

            // Index this session
            if let Err(e) = index_single_session(
                &mut writer,
                &self.fields,
                session,
                &sessions_dir,
                &mut tracker,
            ) {
                ulog_warn!("[search] Failed to index session {}: {}", session_id, e);
                continue;
            }
            count += 1;
            tracker.record_mutation();
            // Pattern 3 §D.4 — record the byte offset reached so subsequent
            // watcher-triggered reindex calls can take the incremental path.
            let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
            if let Ok(meta) = jsonl_path.metadata() {
                self.write_session_offset(session_id, meta.len());
            }
        }

        if tracker.has_uncommitted() {
            writer
                .commit()
                .map_err(|e| tantivy_error("Failed to commit session index", e))?;
            tracker.mark_committed();
        }
        if tracker.total_commits() > 0 {
            self.reader
                .reload()
                .map_err(|e| tantivy_error("Failed to reload reader", e))?;
        }
        drop(writer);
        if !versioned.is_empty() {
            // One transaction for every V2 transcript instead of a commit per
            // session during cold start.
            match self.apply_session_batch(&[], &versioned, &sessions_dir) {
                Ok(outcome) => {
                    count += outcome.reindexed;
                    for (session_id, error) in outcome.errors {
                        ulog_warn!(
                            "[search] Cannot index product transcript {}: {}",
                            session_id,
                            error
                        );
                    }
                }
                Err(error) => ulog_warn!(
                    "[search] Cannot index product transcripts during startup: {}",
                    error
                ),
            }
        }

        Ok(count)
    }

    /// Apply one watcher batch: deletes first, then reindexes, inside a single
    /// writer transaction.
    ///
    /// `sessions.json` is parsed once per batch and the writer commits + the
    /// reader reloads once at the end, instead of once per session. Fold
    /// cursors and legacy offset sidecars are staged until that commit
    /// succeeds so neither can claim bytes the index never accepted.
    fn apply_session_batch(
        &self,
        deleted: &[String],
        changed: &[String],
        sessions_dir: &Path,
    ) -> Result<SessionBatchOutcome, String> {
        let mut outcome = SessionBatchOutcome::default();
        if deleted.is_empty() && changed.is_empty() {
            return Ok(outcome);
        }

        let batch_started = trace_start();
        let data_dir = sessions_dir.parent().unwrap_or(Path::new("."));
        let target = ReindexTarget {
            data_dir,
            sessions_dir,
        };
        let estimated_bytes: u64 = changed
            .iter()
            .map(|session_id| {
                let v2_path = data_dir
                    .join("sessions-v2")
                    .join(format!("{session_id}.jsonl"));
                let legacy_path = sessions_dir.join(format!("{session_id}.jsonl"));
                fs::metadata(&v2_path)
                    .or_else(|_| fs::metadata(&legacy_path))
                    .map(|m| m.len())
                    .unwrap_or(0)
            })
            .sum();
        ulog_info!(
            "[search] Reindex batch begin: deleted={}, changed={}, estimated_bytes={}",
            deleted.len(),
            changed.len(),
            estimated_bytes
        );
        emit_perf_trace(
            PerfTrace::new(PerfTraceName::BackgroundJob, "search_reindex_batch_begin")
                .count((deleted.len() + changed.len()) as u64)
                .size_bytes(estimated_bytes)
                .status("started")
                .detail("deleted", deleted.len())
                .detail("changed", changed.len()),
        );

        // One parse per batch. Delete-only batches never need metadata.
        let metadata_started = trace_start();
        let metadata: Vec<serde_json::Value> = if changed.is_empty() {
            Vec::new()
        } else {
            let metadata_text = fs::read_to_string(data_dir.join("sessions.json"))
                .map_err(|e| format!("Read session index metadata: {e}"))?;
            serde_json::from_str(strip_bom(&metadata_text))
                .map_err(|e| format!("Parse session index metadata: {e}"))?
        };
        let by_id: HashMap<&str, &serde_json::Value> = metadata
            .iter()
            .filter_map(|session| {
                session
                    .get("id")
                    .and_then(|id| id.as_str())
                    .map(|id| (id, session))
            })
            .collect();
        let metadata_ms = elapsed_ms(metadata_started);

        let lock_started = trace_start();
        let mut writer = self
            .writer
            .lock()
            .map_err(|e| format!("writer mutex poisoned: {}", e))?;
        let lock_wait_ms = elapsed_ms(lock_started);
        let mut cursors = self.transcripts.lock().map_err(|e| e.to_string())?;
        let work_started = trace_start();
        let mut staging = BatchStaging::default();
        let mut tracker = BatchCommitTracker::default();

        for session_id in deleted {
            match self.delete_into(&mut writer, &mut cursors, session_id) {
                Ok(changed_docs) => {
                    if changed_docs {
                        tracker.record_mutation();
                    }
                    outcome.deleted += 1;
                }
                // Recoverable corruption must unwind so `with_recovery` can
                // rebuild the derived index instead of committing into it.
                Err(error) if is_recoverable_index_error(&error) => return Err(error),
                Err(error) => {
                    // The delete term is already queued; commit it so the
                    // stale session cannot survive in the index.
                    tracker.record_mutation();
                    outcome.errors.push((session_id.clone(), error));
                }
            }
        }

        for session_id in changed {
            match self.reindex_into(
                &mut writer,
                &mut cursors,
                &mut staging,
                &mut tracker,
                session_id,
                target,
                by_id.get(session_id.as_str()).copied(),
            ) {
                Ok(changed_docs) => {
                    if changed_docs {
                        tracker.record_mutation();
                    }
                    outcome.reindexed += 1;
                }
                Err(error) if is_recoverable_index_error(&error) => return Err(error),
                Err(error) => {
                    // A failed V2 fold may already have queued the delete that
                    // revokes a different/invalid generation's docs. Commit it,
                    // matching the single-session contract.
                    tracker.record_mutation();
                    outcome.errors.push((session_id.clone(), error));
                }
            }
        }
        let work_ms = elapsed_ms(work_started);

        let commit_started = trace_start();
        let mut commit_ms = 0.0;
        if tracker.has_uncommitted() {
            writer
                .commit()
                .map_err(|e| tantivy_error("commit session index batch", e))?;
            tracker.mark_committed();
        }
        drop(writer);
        if tracker.total_commits() > 0 {
            self.reader
                .reload()
                .map_err(|e| tantivy_error("reload session index batch", e))?;
            commit_ms = elapsed_ms(commit_started);
            // Only a committed index owns the staged offsets, V2 signatures, and cursors.
            for (session_id, offset) in staging.offsets.drain(..) {
                self.write_session_offset(&session_id, offset);
            }
            for (session_id, signature) in staging.v2_signatures.drain(..) {
                self.write_v2_signature(&session_id, &signature);
            }
            outcome.committed = true;
        }
        for (session_id, transcript) in staging.transcripts.drain(..) {
            cache_transcript(&mut cursors, &session_id, transcript);
        }

        emit_perf_trace(
            PerfTrace::new(PerfTraceName::BackgroundJob, "search_reindex_batch")
                .duration_ms(elapsed_ms(batch_started))
                .count((deleted.len() + changed.len()) as u64)
                .status(if outcome.errors.is_empty() {
                    "ok"
                } else {
                    "error"
                })
                .detail("metadataMs", metadata_ms)
                .detail("lockWaitMs", lock_wait_ms)
                .detail("workMs", work_ms)
                .detail("commitMs", commit_ms)
                .detail("commits", tracker.total_commits())
                .detail("deleted", outcome.deleted)
                .detail("reindexed", outcome.reindexed)
                .detail("committed", outcome.committed)
                .detail("errors", outcome.errors.len()),
        );
        Ok(outcome)
    }

    /// Route one session to its incremental path without committing. Returns
    /// whether any document was added or removed (i.e. whether the batch needs
    /// a commit at all).
    fn reindex_into(
        &self,
        writer: &mut IndexWriter,
        cursors: &mut VecDeque<(String, Transcript, u64)>,
        staging: &mut BatchStaging,
        tracker: &mut BatchCommitTracker,
        session_id: &str,
        target: ReindexTarget<'_>,
        meta: Option<&serde_json::Value>,
    ) -> Result<bool, String> {
        let format = session_transcript::session_format(target.data_dir, session_id, meta)?;
        if !meta.is_some_and(|m| {
            crate::session_visibility::is_history_visible_session(m, target.sessions_dir)
                && !crate::session_visibility::is_meeting_session(m)
        }) {
            return self.delete_into(writer, cursors, session_id);
        }
        match format {
            TranscriptFormat::V2 => self.reindex_v2_into(
                writer,
                cursors,
                staging,
                tracker,
                session_id,
                target,
                meta.ok_or("Missing metadata")?,
            ),
            TranscriptFormat::Legacy => self.reindex_legacy_into(
                writer,
                tracker,
                session_id,
                target,
                meta.ok_or("Missing metadata")?,
                staging,
            ),
            _ => {
                self.delete_into(writer, cursors, session_id)?;
                Err(format!("Product transcript format is {format:?}"))
            }
        }
    }

    /// Legacy (append-only JSONL) reindex.
    ///
    /// **Pattern 3 §3.2.4 / D.4** — a saved byte offset means each tick reads
    /// only `offset..end`; a rewind, missing offset, or first index falls back
    /// to a full rebuild. The resulting offset is staged, not written, until
    /// the batch commit succeeds.
    fn reindex_legacy_into(
        &self,
        writer: &mut IndexWriter,
        tracker: &mut BatchCommitTracker,
        session_id: &str,
        target: ReindexTarget<'_>,
        meta: &serde_json::Value,
        staging: &mut BatchStaging,
    ) -> Result<bool, String> {
        let jsonl_path = target.sessions_dir.join(format!("{}.jsonl", session_id));
        let saved_offset = self.read_session_offset(session_id);
        let current_size = jsonl_path.metadata().map(|m| m.len()).unwrap_or(0);

        // Fast path: incremental tail-read. Only safe when:
        //   - we have a saved offset, AND
        //   - the file has only grown, AND
        //   - we are not at byte 0 (offset 0 + grown = first index → full path)
        if saved_offset > 0 && current_size >= saved_offset {
            if current_size == saved_offset {
                // No new bytes — title-only update (sessions.json edit).
                return self.update_session_title_only_into(writer, session_id, meta);
            }
            let offset = self.append_session_messages_into(
                writer,
                tracker,
                session_id,
                target,
                meta,
                saved_offset,
                current_size,
            )?;
            if let Some(offset) = offset {
                staging.offsets.push((session_id.to_owned(), offset));
            }
            // The append path always upserts the title doc, so the writer was
            // touched even when a partial trailing line blocked new messages.
            return Ok(true);
        }

        // Fall back to full rebuild (corrupt offset, rewind, first index).
        self.drop_session_offset(session_id);
        self.full_reindex_session_into(
            writer,
            tracker,
            session_id,
            target,
            meta,
            "cold_or_rewind",
        )?;
        if current_size > 0 {
            staging.offsets.push((session_id.to_owned(), current_size));
        }
        Ok(true)
    }

    /// Delete a session's docs inside the batch transaction without
    /// committing. Dropping the offset sidecar immediately is safe: a failed
    /// commit only leaves stale docs, and the missing offset forces a full
    /// rebuild on the next pass.
    fn delete_into(
        &self,
        writer: &mut IndexWriter,
        cursors: &mut VecDeque<(String, Transcript, u64)>,
        session_id: &str,
    ) -> Result<bool, String> {
        cursors.retain(|(id, _, _)| id != session_id);
        writer.delete_term(Term::from_field_text(self.fields.session_id, session_id));
        self.drop_session_offset(session_id);
        self.drop_v2_signature(session_id);
        Ok(true)
    }

    /// V2 projection fold inside the batch transaction.
    ///
    /// Uses two safe fast paths before cold-folding the transcript:
    /// 1. Warm in-memory dual-anchor cursor (`extend_file`) for live appends.
    /// 2. Persisted multi-anchor signature (`header_hash + last_line_hash +
    ///    valid_bytes + title_hash`) so clean host restarts skip unchanged
    ///    sessions in O(1) IO without trusting filesystem `mtime`.
    fn reindex_v2_into(
        &self,
        writer: &mut IndexWriter,
        cursors: &mut VecDeque<(String, Transcript, u64)>,
        staging: &mut BatchStaging,
        tracker: &mut BatchCommitTracker,
        session_id: &str,
        target: ReindexTarget<'_>,
        meta: &serde_json::Value,
    ) -> Result<bool, String> {
        let started = trace_start();
        let title = meta["title"].as_str().unwrap_or("New Chat");
        let title_hash = sha256_hex(title.as_bytes());
        let cached = take_cached_transcript(cursors, session_id);
        let path = target
            .data_dir
            .join("sessions-v2")
            .join(format!("{session_id}.jsonl"));

        let mut cold_reason: Option<&'static str> = None;
        let read = (|| -> Result<Option<(Transcript, Option<HashSet<String>>)>, String> {
            let mut file = File::open(&path).map_err(|e| format!("Open V2 transcript: {e}"))?;
            if let Some((_, mut transcript)) = cached {
                if let Some(touched) = transcript.extend_file(&mut file)? {
                    return Ok(Some((transcript, Some(touched))));
                }
                cold_reason = Some("replacement");
            } else if let Some(persisted) = self
                .read_v2_signature(session_id)
                .filter(|sig| sig.schema_version == SCHEMA_VERSION)
            {
                let indexed_title_matches =
                    self.indexed_title_for_session(session_id).as_deref() == Some(title);
                if persisted.title_hash == title_hash
                    && indexed_title_matches
                    && session_transcript::verify_file_signature(&mut file, &persisted.transcript)
                        .unwrap_or(false)
                {
                    emit_perf_trace(
                        PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_v2")
                            .duration_ms(elapsed_ms(started))
                            .session_id(Some(session_id))
                            .size_bytes(persisted.transcript.valid_bytes)
                            .status("skipped")
                            .detail("reason", "persisted_signature_match")
                            .detail("revision", persisted.transcript.revision),
                    );
                    return Ok(None);
                }
                cold_reason = Some(if persisted.title_hash != title_hash {
                    "title_change"
                } else {
                    "signature_mismatch"
                });
            } else {
                cold_reason = Some("startup_or_cold");
            }
            file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
            session_transcript::read_transcript(file, session_id)
                .map(|transcript| Some((transcript, None)))
        })();
        let (transcript, mut changed) = match read {
            Ok(Some(value)) => value,
            Ok(None) => return Ok(false),
            Err(error) => {
                // A different/invalid current file has no authority to retain
                // the previous generation's search results. Never repair it;
                // the queued delete is committed by the batch boundary.
                writer.delete_term(Term::from_field_text(self.fields.session_id, session_id));
                self.drop_v2_signature(session_id);
                emit_perf_trace(
                    PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_v2")
                        .duration_ms(elapsed_ms(started))
                        .session_id(Some(session_id))
                        .status("error")
                        .detail("reason", "invalid_generation"),
                );
                return Err(error);
            }
        };
        let title_changed = self.indexed_title_for_session(session_id).as_deref() != Some(title);
        if title_changed {
            // Title is an indexed field on message documents too (boost 3.0 +
            // AND query semantics). Reuse the existing projection for this
            // metadata change and rewrite all session docs so old titles never
            // ghost-match and title+body queries keep working.
            changed = None;
            cold_reason = Some("title_change");
        }
        // No appended/updated messages and no title drift: skip the title
        // upsert and, critically, the expensive `commit()` + `reload()`.
        if !title_changed && changed.as_ref().is_some_and(|touched| touched.is_empty()) {
            staging
                .transcripts
                .push((session_id.to_owned(), transcript));
            emit_perf_trace(
                PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_v2")
                    .duration_ms(elapsed_ms(started))
                    .session_id(Some(session_id))
                    .status("skipped")
                    .detail("reason", "no_changes"),
            );
            return Ok(false);
        }
        let full = changed.is_none();
        let full_reason = if full {
            cold_reason.unwrap_or("startup_or_cold")
        } else {
            "none"
        };
        if full {
            writer.delete_term(Term::from_field_text(self.fields.session_id, session_id));
            tracker.record_mutation();
        }
        let touched =
            changed.unwrap_or_else(|| transcript.projection.messages.keys().cloned().collect());
        let title_id = format!("{session_id}_title");
        delete_message(writer, &self.fields, session_id, &title_id)?;
        tracker.record_mutation();
        index_v2_message(writer, &self.fields, meta, None, tracker)?;
        for id in &touched {
            if !full {
                delete_message(writer, &self.fields, session_id, id)?;
                tracker.record_mutation();
            }
            if let Some(message) = transcript.projection.messages.get(id) {
                index_v2_message(writer, &self.fields, meta, Some(message), tracker)?;
            }
        }
        let bytes = transcript.valid_bytes;
        let revision = transcript.revision;
        let tail = format!("{:?}", transcript.tail);
        let signature = V2IndexedSignature {
            schema_version: SCHEMA_VERSION,
            transcript: transcript.signature(),
            title_hash,
        };
        // Staged, not installed: only a committed index owns the new cursor & signature.
        staging
            .v2_signatures
            .push((session_id.to_owned(), signature));
        staging
            .transcripts
            .push((session_id.to_owned(), transcript));
        emit_perf_trace(
            PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_v2")
                .duration_ms(elapsed_ms(started))
                .session_id(Some(session_id))
                .count(touched.len() as u64)
                .size_bytes(bytes)
                .status("ok")
                .detail("full", full)
                .detail("full_reason", full_reason)
                .detail("revision", revision)
                .detail("tail", tail),
        );
        Ok(true)
    }

    /// Full delete-and-rebuild path. Reserved for first index, rewind, and
    /// recovery from a corrupted offset sidecar.
    ///
    /// Metadata is supplied by the batch (parsed once), so this no longer
    /// re-reads `sessions.json` per session.
    fn full_reindex_session_into(
        &self,
        writer: &mut IndexWriter,
        tracker: &mut BatchCommitTracker,
        session_id: &str,
        target: ReindexTarget<'_>,
        meta: &serde_json::Value,
        reason: &'static str,
    ) -> Result<(), String> {
        let trace_started = trace_start();
        // Delete existing docs for this session, then rebuild from disk.
        writer.delete_term(Term::from_field_text(self.fields.session_id, session_id));
        tracker.record_mutation();
        index_single_session(writer, &self.fields, meta, target.sessions_dir, tracker)?;
        emit_perf_trace(
            PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_full")
                .duration_ms(elapsed_ms(trace_started))
                .session_id(Some(session_id))
                .status("ok")
                .detail("reason", reason),
        );
        Ok(())
    }

    /// Append-only path: read JSONL bytes in `[from, to)` and add a doc per
    /// new message line. Assumes line boundaries are aligned with `from`
    /// (true because `saveSessionMessages` is append-only of complete lines
    /// terminated by `\n` — our writer flushes a full batch at a time).
    /// Title doc is left untouched; if `sessions.json` changed independently
    /// the watcher classifies that as `SessionsJson` and triggers
    /// `update_session_title_only` separately.
    ///
    /// Returns the byte offset that becomes durable once the batch commits.
    fn append_session_messages_into(
        &self,
        writer: &mut IndexWriter,
        tracker: &mut BatchCommitTracker,
        session_id: &str,
        target: ReindexTarget<'_>,
        meta: &serde_json::Value,
        from: u64,
        to: u64,
    ) -> Result<Option<u64>, String> {
        let trace_started = trace_start();
        let jsonl_path = target.sessions_dir.join(format!("{}.jsonl", session_id));
        let to = to.min(jsonl_path.metadata().map(|m| m.len()).unwrap_or(to));
        if from >= to {
            return Ok(None);
        }
        let bytes = read_jsonl_range(&jsonl_path, from, to)?;
        let chunk = match std::str::from_utf8(&bytes) {
            Ok(s) => s,
            Err(_) => {
                // Multi-byte split right at `from` — fall back to full rebuild.
                self.drop_session_offset(session_id);
                self.full_reindex_session_into(
                    writer,
                    tracker,
                    session_id,
                    target,
                    meta,
                    "utf8_boundary_fallback",
                )?;
                emit_perf_trace(
                    PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_incremental")
                        .duration_ms(elapsed_ms(trace_started))
                        .session_id(Some(session_id))
                        .size_bytes(to.saturating_sub(from))
                        .status("ok")
                        .detail("reason", "utf8_boundary_fallback_full_reindex"),
                );
                return Ok(Some(to));
            }
        };

        let title = meta
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("(无标题)");
        let agent_dir = meta.get("agentDir").and_then(|v| v.as_str()).unwrap_or("");
        let last_active_at = meta
            .get("lastActiveAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let source = meta
            .get("source")
            .and_then(|v| v.as_str())
            .unwrap_or("desktop");
        let message_count = meta
            .get("stats")
            .and_then(|s| s.get("messageCount"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        if self
            .indexed_title_for_session(session_id)
            .as_deref()
            .is_some_and(|indexed_title| indexed_title != title)
        {
            self.drop_session_offset(session_id);
            self.full_reindex_session_into(
                writer,
                tracker,
                session_id,
                target,
                meta,
                "title_changed",
            )?;
            emit_perf_trace(
                PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_incremental")
                    .duration_ms(elapsed_ms(trace_started))
                    .session_id(Some(session_id))
                    .size_bytes(to.saturating_sub(from))
                    .status("ok")
                    .detail("reason", "title_changed_full_reindex"),
            );
            return Ok(Some(to));
        }

        let f = &self.fields;
        writer.delete_term(Term::from_field_text(
            f.message_id,
            &format!("{}_title", session_id),
        ));
        let _ = writer.add_document(doc!(
            f.session_id => session_id,
            f.message_id => format!("{}_title", session_id),
            f.agent_dir => agent_dir,
            f.role => "title",
            f.title => title,
            f.content => title,
            f.timestamp => last_active_at,
            f.last_active_at => last_active_at,
            f.source => source,
            f.message_count => message_count,
        ));

        let mut indexed_count = 0u64;
        let mut next_offset = from;
        let mut cursor = 0u64;
        let mut blocked_reason: Option<&'static str> = None;
        for segment in chunk.split_inclusive('\n') {
            let segment_len = segment.len() as u64;
            if !segment.ends_with('\n') {
                blocked_reason = Some("partial_line");
                break;
            }
            let line_end_offset = from + cursor + segment_len;
            cursor += segment_len;

            let line = segment.trim();
            if line.is_empty() {
                next_offset = line_end_offset;
                continue;
            }
            let msg: serde_json::Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(e) => {
                    blocked_reason = Some("json_parse_error");
                    ulog_warn!(
                        "[search] incremental parse failed for session {} at offset {}: {}",
                        session_id,
                        from + cursor.saturating_sub(segment_len),
                        e
                    );
                    break;
                }
            };
            let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
            let msg_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let timestamp = msg.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
            let text = extract_text_content(&msg);
            if text.is_empty() {
                next_offset = line_end_offset;
                continue;
            }
            let text_len = text.len();
            let _ = writer.add_document(doc!(
                f.session_id => session_id,
                f.message_id => msg_id,
                f.agent_dir => agent_dir,
                f.role => role,
                f.title => title,
                f.content => text.as_str(),
                f.timestamp => timestamp,
                f.last_active_at => last_active_at,
                f.source => source,
                f.message_count => message_count,
            ));
            tracker.record_doc(text_len);
            maybe_commit_batch_chunk(writer, tracker)?;
            indexed_count += 1;
            next_offset = line_end_offset;
        }

        emit_perf_trace(
            PerfTrace::new(PerfTraceName::StorageIo, "search_reindex_incremental")
                .duration_ms(elapsed_ms(trace_started))
                .session_id(Some(session_id))
                .size_bytes(next_offset.saturating_sub(from))
                .count(indexed_count)
                .status(if blocked_reason.is_some() {
                    "skipped"
                } else {
                    "ok"
                })
                .detail("blocked_reason", blocked_reason.unwrap_or("none")),
        );
        Ok((next_offset > from).then_some(next_offset))
    }

    /// Title / metadata-only refresh: delete the `<sessionId>_title` doc and
    /// re-add it from `sessions.json`. Used when sessions.json metadata
    /// changes without any JSONL append (e.g. user edited the title).
    fn update_session_title_only_into(
        &self,
        writer: &mut IndexWriter,
        session_id: &str,
        meta: &serde_json::Value,
    ) -> Result<bool, String> {
        let f = &self.fields;
        let title = meta
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("(无标题)");
        let agent_dir = meta.get("agentDir").and_then(|v| v.as_str()).unwrap_or("");
        let last_active_at = meta
            .get("lastActiveAt")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let source = meta
            .get("source")
            .and_then(|v| v.as_str())
            .unwrap_or("desktop");
        let message_count = meta
            .get("stats")
            .and_then(|s| s.get("messageCount"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        // Delete existing title doc only (message docs untouched).
        writer.delete_term(Term::from_field_text(
            f.message_id,
            &format!("{}_title", session_id),
        ));
        let _ = writer.add_document(doc!(
            f.session_id => session_id,
            f.message_id => format!("{}_title", session_id),
            f.agent_dir => agent_dir,
            f.role => "title",
            f.title => title,
            f.content => title,
            f.timestamp => last_active_at,
            f.last_active_at => last_active_at,
            f.source => source,
            f.message_count => message_count,
        ));
        Ok(true)
    }

    /// Delete all documents for a session.
    pub fn delete_session(&self, session_id: &str) -> Result<(), String> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|e| format!("writer mutex poisoned: {}", e))?;
        let term = Term::from_field_text(self.fields.session_id, session_id);
        self.transcripts
            .lock()
            .map_err(|e| e.to_string())?
            .retain(|(id, _, _)| id != session_id);
        writer.delete_term(term);
        writer
            .commit()
            .map_err(|e| tantivy_error("commit failed", e))?;
        drop(writer);
        self.reader
            .reload()
            .map_err(|e| tantivy_error("reload failed", e))?;
        // Pattern 3 §D.4 — drop the offset & V2 signature sidecars so a
        // re-created session with the same id starts indexing from byte 0.
        self.drop_session_offset(session_id);
        self.drop_v2_signature(session_id);
        Ok(())
    }

    /// Get the total number of documents in the index.
    pub fn doc_count(&self) -> u64 {
        let searcher = self.reader.searcher();
        searcher.num_docs()
    }

    /// Get set of session IDs already in the index.
    fn get_indexed_session_ids(&self) -> HashSet<String> {
        let searcher = self.reader.searcher();
        let mut ids = HashSet::new();

        // Use a term query to find all "title" role docs (one per session)
        let role_term = Term::from_field_text(self.fields.role, "title");
        let query =
            tantivy::query::TermQuery::new(role_term, tantivy::schema::IndexRecordOption::Basic);

        if let Ok(docs) = searcher.search(&query, &TopDocs::with_limit(100_000)) {
            for (_score, addr) in docs {
                if let Ok(doc) = searcher.doc::<tantivy::TantivyDocument>(addr) {
                    let id = get_text_field(&doc, self.fields.session_id);
                    if !id.is_empty() {
                        ids.insert(id);
                    }
                }
            }
        }

        ids
    }

    fn indexed_title_for_session(&self, session_id: &str) -> Option<String> {
        let searcher = self.reader.searcher();
        let title_doc_id = format!("{}_title", session_id);
        let term = Term::from_field_text(self.fields.message_id, &title_doc_id);
        let query = tantivy::query::TermQuery::new(term, tantivy::schema::IndexRecordOption::Basic);
        let docs = searcher.search(&query, &TopDocs::with_limit(1)).ok()?;
        let (_score, addr) = docs.first().copied()?;
        let doc = searcher.doc::<tantivy::TantivyDocument>(addr).ok()?;
        Some(get_text_field(&doc, self.fields.title))
    }
}

/// Move a session's warm fold cursor out of the cache so the caller owns it
/// for the duration of one reindex pass.
fn take_cached_transcript(
    cursors: &mut VecDeque<(String, Transcript, u64)>,
    session_id: &str,
) -> Option<(String, Transcript)> {
    cursors
        .iter()
        .position(|(id, _, _)| id == session_id)
        .and_then(|index| cursors.remove(index))
        .map(|(id, transcript, _)| (id, transcript))
}

/// Install a cursor that the batch just committed. Uses the folded projection's
/// estimated memory footprint (not raw JSONL `valid_bytes`) so large streaming
/// sessions do not thrash the 128 MiB cache, and always retains at least the
/// hottest active session even if it exceeds the aggregate budget on its own.
fn cache_transcript(
    cursors: &mut VecDeque<(String, Transcript, u64)>,
    session_id: &str,
    transcript: Transcript,
) {
    let mem_bytes = transcript.estimated_memory_bytes();
    while !cursors.is_empty()
        && (cursors.len() >= TRANSCRIPT_CACHE_MAX_SESSIONS
            || cursors.iter().map(|(_, _, b)| *b).sum::<u64>().saturating_add(mem_bytes)
                > TRANSCRIPT_CACHE_BYTES)
    {
        cursors.pop_front();
    }
    cursors.push_back((session_id.to_owned(), transcript, mem_bytes));
}

fn delete_message(
    writer: &mut IndexWriter,
    fields: &SessionFields,
    session_id: &str,
    message_id: &str,
) -> Result<(), String> {
    use tantivy::query::{BooleanQuery, Occur, TermQuery};
    use tantivy::schema::IndexRecordOption;
    // Builtin message IDs are session-local numbers. Never delete a term by
    // message ID alone, or updating one session erases another's document.
    let query = BooleanQuery::new(vec![
        (
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.session_id, session_id),
                IndexRecordOption::Basic,
            )),
        ),
        (
            Occur::Must,
            Box::new(TermQuery::new(
                Term::from_field_text(fields.message_id, message_id),
                IndexRecordOption::Basic,
            )),
        ),
    ]);
    writer
        .delete_query(Box::new(query))
        .map_err(|e| tantivy_error("delete product message", e))?;
    Ok(())
}

fn index_v2_message(
    writer: &mut IndexWriter,
    f: &SessionFields,
    meta: &serde_json::Value,
    message: Option<&serde_json::Value>,
    tracker: &mut BatchCommitTracker,
) -> Result<(), String> {
    let session_id = meta["id"].as_str().ok_or("Missing session ID")?;
    let title = meta["title"].as_str().unwrap_or("New Chat");
    let text = message
        .map(extract_text_content)
        .unwrap_or_else(|| truncate_utf8_bytes(title, MAX_SESSION_MESSAGE_CONTENT_BYTES).to_owned());
    if text.is_empty() {
        return Ok(());
    }
    let text_len = text.len();
    let title_id = format!("{session_id}_title");
    let active = meta["lastActiveAt"].as_str().unwrap_or("");
    writer
        .add_document(doc!(
            f.session_id => session_id,
            f.message_id => message.and_then(|m| m["id"].as_str()).unwrap_or(&title_id),
            f.agent_dir => meta["agentDir"].as_str().unwrap_or(""),
            f.role => message.and_then(|m| m["role"].as_str()).unwrap_or("title"),
            f.title => title,
            f.content => text,
            f.timestamp => message.and_then(|m| m["timestamp"].as_str()).unwrap_or(active),
            f.last_active_at => active,
            f.source => meta["source"].as_str().unwrap_or("desktop"),
            f.message_count => meta["stats"]["messageCount"].as_u64().unwrap_or(0),
        ))
        .map_err(|e| tantivy_error("index product message", e))?;
    tracker.record_doc(text_len);
    maybe_commit_batch_chunk(writer, tracker)?;
    Ok(())
}

fn is_recoverable_index_error(error: &str) -> bool {
    error.starts_with(INDEX_RECOVERY_REQUIRED)
}

fn tantivy_error(context: &str, error: TantivyError) -> String {
    let detail = error.to_string();
    if matches!(error, TantivyError::DataCorruption(_)) || detail.contains("FileDoesNotExist") {
        format!("{} {}: {}", INDEX_RECOVERY_REQUIRED, context, detail)
    } else {
        format!("{}: {}", context, detail)
    }
}

fn reset_session_index_dir(index_dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(index_dir) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            fs::remove_dir_all(index_dir)
                .map_err(|e| format!("Failed to remove corrupt session index: {}", e))?;
        }
        Ok(_) => fs::remove_file(index_dir)
            .map_err(|e| format!("Failed to remove corrupt session index path: {}", e))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Failed to inspect corrupt session index: {}",
                error
            ));
        }
    }
    Ok(())
}

/// Read exactly the JSONL byte range needed for an incremental index pass.
/// This keeps append-only reindexing O(delta) instead of reading the full
/// session transcript on every watcher tick.
fn read_jsonl_range(path: &Path, from: u64, to: u64) -> Result<Vec<u8>, String> {
    if from >= to {
        return Ok(Vec::new());
    }

    let mut file = File::open(path).map_err(|e| format!("open jsonl failed: {}", e))?;
    file.seek(SeekFrom::Start(from))
        .map_err(|e| format!("seek jsonl failed: {}", e))?;

    let mut bytes = Vec::with_capacity((to - from).min(1024 * 1024) as usize);
    file.take(to - from)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("read jsonl range failed: {}", e))?;
    Ok(bytes)
}

/// Index a single session into the provided writer: its title (as a "title"
/// doc) + every text-bearing message from its JSONL file.
///
/// Extracted as a free function so callers can hold the writer lock across
/// an entire batch without re-entering `SessionIndex` methods.
fn index_single_session(
    writer: &mut IndexWriter,
    f: &SessionFields,
    session_meta: &serde_json::Value,
    sessions_dir: &Path,
    tracker: &mut BatchCommitTracker,
) -> Result<(), String> {
    let session_id = session_meta
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or("Missing session id")?;
    if !crate::session_visibility::is_history_visible_session(session_meta, sessions_dir)
        || crate::session_visibility::is_meeting_session(session_meta)
    {
        writer.delete_term(Term::from_field_text(f.session_id, session_id));
        tracker.record_mutation();
        return Ok(());
    }
    let title = session_meta
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("New Chat");
    let agent_dir = session_meta
        .get("agentDir")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let last_active_at = session_meta
        .get("lastActiveAt")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let source = session_meta
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("desktop");
    let message_count = session_meta
        .get("stats")
        .and_then(|s| s.get("messageCount"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);

    // Add title document
    let bounded_title = truncate_utf8_bytes(title, MAX_SESSION_MESSAGE_CONTENT_BYTES);
    writer
        .add_document(doc!(
            f.session_id => session_id,
            f.message_id => format!("{}_title", session_id),
            f.agent_dir => agent_dir,
            f.role => "title",
            f.title => title,
            f.content => bounded_title,
            f.timestamp => last_active_at,
            f.last_active_at => last_active_at,
            f.source => source,
            f.message_count => message_count,
        ))
        .map_err(|e| format!("Failed to add title doc: {}", e))?;
    tracker.record_doc(bounded_title.len());
    maybe_commit_batch_chunk(writer, tracker)?;

    // Read and index JSONL messages
    let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
    if jsonl_path.exists() {
        if let Ok(content) = fs::read_to_string(&jsonl_path) {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if let Ok(msg) = serde_json::from_str::<serde_json::Value>(line) {
                    let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
                    let msg_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    let timestamp = msg.get("timestamp").and_then(|v| v.as_str()).unwrap_or("");
                    let text = extract_text_content(&msg);

                    if text.is_empty() {
                        continue;
                    }

                    let text_len = text.len();
                    let _ = writer.add_document(doc!(
                        f.session_id => session_id,
                        f.message_id => msg_id,
                        f.agent_dir => agent_dir,
                        f.role => role,
                        f.title => title,
                        f.content => text.as_str(),
                        f.timestamp => timestamp,
                        f.last_active_at => last_active_at,
                        f.source => source,
                        f.message_count => message_count,
                    ));
                    tracker.record_doc(text_len);
                    maybe_commit_batch_chunk(writer, tracker)?;
                }
            }
        }
    }

    Ok(())
}

/// Extract text content from a session message JSON.
///
/// AgenTeam persists messages in one of three shapes:
/// - user messages: `content` is a plain string
/// - assistant messages: `content` is a string that is itself a JSON-encoded
///   `ContentBlock[]` array (e.g., `"[{\"type\":\"text\",\"text\":\"...\"}]"`)
/// - legacy assistant messages: `content` is a raw JSON array
///
/// We must extract just the `text` blocks, skipping `tool_use` / `tool_result`
/// / `thinking` blocks so only user-facing text is searchable.
fn extract_text_content(msg: &serde_json::Value) -> String {
    let content = match msg.get("content") {
        Some(c) => c,
        None => return String::new(),
    };

    if let Some(s) = content.as_str() {
        // Try to parse as a stringified JSON array first (assistant path).
        if let Ok(blocks) = serde_json::from_str::<Vec<serde_json::Value>>(s) {
            return join_text_blocks_bounded(&blocks, MAX_SESSION_MESSAGE_CONTENT_BYTES);
        }
        // Plain user message string. Hidden system-reminder payload is model
        // context, not user-visible/searchable history.
        return truncate_utf8_string(
            strip_leading_system_reminder(s),
            MAX_SESSION_MESSAGE_CONTENT_BYTES,
        );
    }

    // Legacy / raw array content.
    if let Some(arr) = content.as_array() {
        return join_text_blocks_bounded(arr, MAX_SESSION_MESSAGE_CONTENT_BYTES);
    }

    String::new()
}

#[cfg(test)]
#[path = "session_transcript_tests.rs"]
mod transcript_tests;

/// Get a text field value from a Tantivy document.
fn get_text_field(doc: &tantivy::TantivyDocument, field: tantivy::schema::Field) -> String {
    doc.get_first(field)
        .and_then(|v| match v {
            tantivy::schema::OwnedValue::Str(s) => Some(s.to_string()),
            _ => None,
        })
        .unwrap_or_default()
}

/// Find highlight positions for query terms in text.
///
/// Returns `[start, end]` offsets in **UTF-16 code units** (the unit JavaScript
/// strings are indexed by). The frontend slices highlights with `text.slice`,
/// which operates on UTF-16 units, so byte offsets would be wildly wrong for
/// Chinese content (3 UTF-8 bytes vs 1 UTF-16 unit per CJK char).
fn find_highlights(text: &str, query_lower: &str) -> Vec<[usize; 2]> {
    let text_lower = text.to_lowercase();
    // text.len() and text_lower.len() may differ for exotic locales (e.g.,
    // German ß, Turkish İ). Since JS slices the ORIGINAL text on the frontend,
    // we must map positions back to `text`. For ASCII/CJK/Latin the two are
    // 1:1 so `min` clamp keeps us safe without introducing drift in practice.
    let mut byte_highlights: Vec<[usize; 2]> = Vec::new();

    for word in query_lower.split_whitespace() {
        if word.is_empty() {
            continue;
        }
        let mut search_from = 0;
        while let Some(pos) = text_lower[search_from..].find(word) {
            let abs_byte = search_from + pos;
            byte_highlights.push([abs_byte, abs_byte + word.len()]);
            search_from = abs_byte + word.len();
        }
    }
    byte_highlights.sort_by_key(|h| h[0]);

    // Convert byte offsets (in text_lower) to UTF-16 offsets on `text`.
    // text_lower and text usually have identical byte layout for our
    // target scripts, so we clamp to char boundaries of `text` to be safe.
    byte_highlights
        .into_iter()
        .map(|[s, e]| {
            let s = floor_char_boundary(text, s.min(text.len()));
            let e = ceil_char_boundary(text, e.min(text.len()));
            [byte_to_utf16(text, s), byte_to_utf16(text, e)]
        })
        .collect()
}

/// Build a snippet around the first match, with highlight positions returned
/// in UTF-16 code units relative to the returned snippet string.
///
/// All byte slicing is clamped to UTF-8 char boundaries so Chinese / emoji
/// content cannot panic.
fn build_snippet(
    text: &str,
    query_lower: &str,
    max_len: usize,
) -> (Option<String>, Vec<[usize; 2]>) {
    let text_lower = text.to_lowercase();
    if text_lower.len() != text.len() {
        // Exotic locale — fall back to lowercase-only snippet to stay safe.
        return build_snippet_from_lowercased(&text_lower, query_lower, max_len);
    }

    // Find first query word match in the lowercased text.
    let first_word = query_lower.split_whitespace().next().unwrap_or(query_lower);
    if first_word.is_empty() {
        return (None, vec![]);
    }
    let match_pos = match text_lower.find(first_word) {
        Some(pos) => pos,
        None => return (None, vec![]),
    };

    // Window in UTF-8 bytes — clamp all indices to char boundaries.
    let half = max_len / 2;
    let raw_start = match_pos.saturating_sub(half);
    let raw_end = std::cmp::min(text.len(), match_pos + first_word.len() + half);
    let start = floor_char_boundary(text, raw_start);
    let end = ceil_char_boundary(text, raw_end);

    // Prefer breaking at whitespace / Chinese punctuation to avoid cutting
    // mid-word. We must use `char_indices` (not `find`/`rfind` which return
    // byte offsets) and advance by `char.len_utf8()` — `p + 1` lands inside
    // the next codepoint for multi-byte punctuation like `，` / `。`, which
    // then panics when the returned `end` is used to slice `text`.
    let start = text[start..match_pos]
        .char_indices()
        .find(|(_, c)| c.is_whitespace() || *c == '，' || *c == '。')
        .map(|(p, c)| start + p + c.len_utf8())
        .unwrap_or(start);
    let end_min = std::cmp::min(text.len(), match_pos + first_word.len());
    let end = text[end_min..end]
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_whitespace() || *c == '，' || *c == '。')
        .map(|(p, c)| end_min + p + c.len_utf8())
        .unwrap_or(end);
    let end = std::cmp::max(end, end_min);

    let slice = &text[start..end];
    let trimmed = slice.trim();
    let mut result = String::new();
    if start > 0 {
        result.push_str("...");
    }
    result.push_str(trimmed);
    if end < text.len() {
        result.push_str("...");
    }

    // Find highlights inside the produced snippet, then convert to UTF-16.
    let highlights = find_highlights_in_str(&result, query_lower);
    (Some(result), highlights)
}

/// Build a snippet directly from already-lowercased text. Used as a
/// degraded-but-safe fallback for locales where `text.to_lowercase()` changes
/// byte length (so we can no longer map offsets back to the original text).
fn build_snippet_from_lowercased(
    text_lower: &str,
    query_lower: &str,
    max_len: usize,
) -> (Option<String>, Vec<[usize; 2]>) {
    let first_word = query_lower.split_whitespace().next().unwrap_or(query_lower);
    if first_word.is_empty() {
        return (None, vec![]);
    }
    let match_pos = match text_lower.find(first_word) {
        Some(pos) => pos,
        None => return (None, vec![]),
    };
    let half = max_len / 2;
    let start = floor_char_boundary(text_lower, match_pos.saturating_sub(half));
    let end = ceil_char_boundary(
        text_lower,
        std::cmp::min(text_lower.len(), match_pos + first_word.len() + half),
    );
    let slice = &text_lower[start..end];
    let mut result = String::new();
    if start > 0 {
        result.push_str("...");
    }
    result.push_str(slice.trim());
    if end < text_lower.len() {
        result.push_str("...");
    }
    let highlights = find_highlights_in_str(&result, query_lower);
    (Some(result), highlights)
}

/// Find `[start, end]` UTF-16 highlight ranges for every occurrence of any
/// whitespace-separated query word inside `haystack` (case-insensitive).
fn find_highlights_in_str(haystack: &str, query_lower: &str) -> Vec<[usize; 2]> {
    let haystack_lower = haystack.to_lowercase();
    let mut byte_ranges: Vec<[usize; 2]> = Vec::new();

    for word in query_lower.split_whitespace() {
        if word.is_empty() {
            continue;
        }
        let mut search_from = 0;
        while let Some(pos) = haystack_lower[search_from..].find(word) {
            let abs = search_from + pos;
            byte_ranges.push([abs, abs + word.len()]);
            search_from = abs + word.len();
        }
    }
    byte_ranges.sort_by_key(|h| h[0]);

    byte_ranges
        .into_iter()
        .map(|[s, e]| {
            let s = floor_char_boundary(haystack, s.min(haystack.len()));
            let e = ceil_char_boundary(haystack, e.min(haystack.len()));
            [byte_to_utf16(haystack, s), byte_to_utf16(haystack, e)]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;

    fn write_session_metadata_with_title(data_dir: &Path, session_id: &str, title: &str) {
        let sessions = json!([
            {
                "id": session_id,
                "title": title,
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "stats": { "messageCount": 2 }
            }
        ]);
        fs::write(data_dir.join("sessions.json"), sessions.to_string()).unwrap();
    }

    fn write_session_metadata_value(data_dir: &Path, session: serde_json::Value) {
        fs::write(data_dir.join("sessions.json"), json!([session]).to_string()).unwrap();
    }

    fn write_session_metadata(data_dir: &Path, session_id: &str) {
        write_session_metadata_with_title(data_dir, session_id, "Search Tail Read Contract");
    }

    fn message_line(id: &str, content: &str) -> String {
        format!(
            "{}\n",
            json!({
                "id": id,
                "role": "user",
                "timestamp": "2026-06-06T00:00:00.000Z",
                "content": content
            })
        )
    }

    #[test]
    fn long_session_does_not_hide_other_matching_sessions_or_total() {
        let temp = tempfile::tempdir().unwrap();
        let sessions_dir = temp.path().join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let metadata: Vec<_> = (0..3)
            .map(|i| {
                let id = format!("session-{i}");
                let messages = if i == 0 { 200 } else { 1 };
                let body: String = (0..messages)
                    .map(|m| message_line(&format!("m-{m}"), "needle"))
                    .collect();
                fs::write(sessions_dir.join(format!("{id}.jsonl")), body).unwrap();
                json!({"id": id, "title": if i == 0 { "needle" } else { "Other" },
                "agentDir": "/workspace", "lastActiveAt": format!("2026-09-0{}T00:00:00Z", i + 1)})
            })
            .collect();
        fs::write(
            temp.path().join("sessions.json"),
            serde_json::to_vec(&metadata).unwrap(),
        )
        .unwrap();
        let index =
            SessionIndex::new(temp.path().join("index"), temp.path().to_path_buf()).unwrap();
        index.index_all_sessions(temp.path()).unwrap();
        let result = index.search("needle", 50).unwrap();
        assert_eq!(result.total_count, 3);
        assert_eq!(result.hits.len(), 3);
        assert_eq!(result.hits[0].session_id, "session-2");
    }

    #[test]
    fn extract_text_indexes_only_visible_system_reminder_tail() {
        let content = [
            "<system-reminder>",
            "<agenteam-space-issue>",
            "<issue-instruction>hidden issue action</issue-instruction>",
            "<issue>secret facts</issue>",
            "</agenteam-space-issue>",
            "</system-reminder>",
            "Space issue delivered",
        ]
        .join("\n");
        let msg = json!({
            "role": "user",
            "content": content
        });

        assert_eq!(extract_text_content(&msg), "Space issue delivered");
    }

    #[test]
    fn extract_text_drops_pure_system_reminder_payload() {
        let content = [
            "<system-reminder>",
            "<HEARTBEAT>",
            "<task-result>hidden cron output</task-result>",
            "</HEARTBEAT>",
            "</system-reminder>",
        ]
        .join("\n");
        let msg = json!({
            "role": "user",
            "content": content
        });

        assert_eq!(extract_text_content(&msg), "");
    }

    #[test]
    fn extract_text_keeps_plain_user_message() {
        let msg = json!({
            "role": "user",
            "content": "Find the release notes"
        });

        assert_eq!(extract_text_content(&msg), "Find the release notes");
    }

    #[test]
    fn read_jsonl_range_returns_requested_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        fs::write(&path, b"alpha\nbeta\ngamma\n").unwrap();

        let from = b"alpha\n".len() as u64;
        let to = from + b"beta\n".len() as u64;
        let bytes = read_jsonl_range(&path, from, to).unwrap();

        assert_eq!(bytes, b"beta\n");
    }

    #[test]
    fn read_jsonl_range_empty_when_from_reaches_to() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        fs::write(&path, b"alpha\n").unwrap();

        assert!(read_jsonl_range(&path, 6, 6).unwrap().is_empty());
        assert!(read_jsonl_range(&path, 7, 6).unwrap().is_empty());
    }

    #[test]
    fn incremental_reindex_tail_reads_and_indexes_appended_message() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "tail-read-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        fs::write(
            &jsonl_path,
            message_line("m1", "firstunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();
        let initial_offset = index.read_session_offset(session_id);
        assert!(initial_offset > 0);

        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(message_line("m2", "secondunique appended text").as_bytes())
            .unwrap();

        index.reindex_session(session_id, &sessions_dir).unwrap();

        let updated_offset = index.read_session_offset(session_id);
        assert!(updated_offset > initial_offset);
        let result = index.search("secondunique", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn incremental_reindex_does_not_advance_offset_past_partial_line() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "partial-line-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        let first = message_line("m1", "stable indexed text");
        fs::write(&jsonl_path, &first).unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();
        let stable_offset = index.read_session_offset(session_id);

        let partial = json!({
            "id": "m2",
            "role": "user",
            "timestamp": "2026-06-06T00:00:00.000Z",
            "content": "latercompleted searchable text"
        })
        .to_string();
        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(partial.as_bytes()).unwrap();
        drop(file);

        index.reindex_session(session_id, &sessions_dir).unwrap();
        assert_eq!(index.read_session_offset(session_id), stable_offset);
        assert_eq!(index.search("latercompleted", 10).unwrap().total_count, 0);

        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(b"\n").unwrap();
        drop(file);

        index.reindex_session(session_id, &sessions_dir).unwrap();
        assert!(index.read_session_offset(session_id) > stable_offset);
        let result = index.search("latercompleted", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn incremental_reindex_refreshes_title_when_metadata_changes_with_append() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "title-refresh-session";
        write_session_metadata_with_title(&data_dir, session_id, "oldtitleunique");

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        fs::write(&jsonl_path, message_line("m1", "first body text")).unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();

        write_session_metadata_with_title(&data_dir, session_id, "newtitleunique");
        let mut file = OpenOptions::new().append(true).open(&jsonl_path).unwrap();
        file.write_all(message_line("m2", "appended title refresh body").as_bytes())
            .unwrap();

        index.reindex_session(session_id, &sessions_dir).unwrap();

        assert_eq!(index.search("newtitleunique", 10).unwrap().total_count, 1);
        assert_eq!(index.search("oldtitleunique", 10).unwrap().total_count, 0);
    }

    #[test]
    fn incremental_reindex_utf8_split_falls_back_to_full_rebuild() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "utf8-fallback-session";
        write_session_metadata(&data_dir, session_id);

        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        let content = format!(
            "{}{}",
            message_line("m1", "prefix 多字节内容"),
            message_line("m2", "boundaryunique recovered text")
        );
        fs::write(&jsonl_path, &content).unwrap();

        let bytes = fs::read(&jsonl_path).unwrap();
        let split_offset = bytes
            .windows("多".len())
            .position(|window| window == "多".as_bytes())
            .map(|pos| pos as u64 + 1)
            .unwrap();

        let index = SessionIndex::new(temp.path().join("index"), data_dir.clone()).unwrap();
        index.write_session_offset(session_id, split_offset);
        index.reindex_session(session_id, &sessions_dir).unwrap();

        assert_eq!(index.read_session_offset(session_id), bytes.len() as u64);
        let result = index.search("boundaryunique", 10).unwrap();
        assert_eq!(result.total_count, 1);
        assert_eq!(result.hits[0].session_id, session_id);
    }

    #[test]
    fn prepared_session_is_hidden_until_committed() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "prepared-search-session";

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "preparedunique",
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "materializationState": "prepared",
                "stats": { "messageCount": 1 }
            }),
        );
        fs::write(
            sessions_dir.join(format!("{}.jsonl", session_id)),
            message_line("m1", "preparedbodyunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();

        assert_eq!(index.search("preparedunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index.search("preparedbodyunique", 10).unwrap().total_count,
            0
        );
        assert_eq!(index.read_session_offset(session_id), 0);

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "committedunique",
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "stats": { "messageCount": 1 }
            }),
        );
        index.reindex_session(session_id, &sessions_dir).unwrap();

        assert_eq!(index.search("committedunique", 10).unwrap().total_count, 1);
        assert_eq!(
            index.search("preparedbodyunique", 10).unwrap().total_count,
            1
        );
    }

    #[test]
    fn search_filters_stale_hidden_docs_before_cleanup_runs() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "stale-hidden-query-session";

        write_session_metadata_with_title(&data_dir, session_id, "stalequeryunique");
        fs::write(
            sessions_dir.join(format!("{}.jsonl", session_id)),
            message_line("m1", "stalequerybodyunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();
        assert_eq!(index.search("stalequeryunique", 10).unwrap().total_count, 1);

        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "stalequeryunique",
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "materializationState": "prepared",
                "stats": { "messageCount": 1 }
            }),
        );

        assert_eq!(index.search("stalequeryunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index
                .search("stalequerybodyunique", 10)
                .unwrap()
                .total_count,
            0
        );
    }

    #[test]
    fn tag_filter_is_applied_before_top_k_and_reads_fresh_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();

        let sessions: Vec<_> = (0..8)
            .map(|index| {
                let session_id = format!("tag-filter-{index}");
                fs::write(
                    sessions_dir.join(format!("{session_id}.jsonl")),
                    message_line(&format!("m-{index}"), "sharedquery searchable text"),
                )
                .unwrap();
                json!({
                    "id": session_id,
                    "title": "sharedquery",
                    "agentDir": format!("/tmp/agenteam-workspace-{index}"),
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "userTags": if index == 7 { json!(["跨工作区"]) } else { json!([]) },
                    "stats": { "messageCount": 1 }
                })
            })
            .collect();
        fs::write(
            data_dir.join("sessions.json"),
            serde_json::to_vec(&sessions).unwrap(),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.index_all_sessions(&data_dir).unwrap();

        let filtered = index
            .search_with_tag("sharedquery", 1, Some(" 跨工作区 "))
            .unwrap();
        assert_eq!(filtered.total_count, 1);
        assert_eq!(filtered.hits[0].session_id, "tag-filter-7");

        let mut updated = sessions;
        updated[7].as_object_mut().unwrap().remove("userTags");
        updated[0]["userTags"] = json!(["跨工作区"]);
        fs::write(
            data_dir.join("sessions.json"),
            serde_json::to_vec(&updated).unwrap(),
        )
        .unwrap();

        let refreshed = index
            .search_with_tag("sharedquery", 1, Some("跨工作区"))
            .unwrap();
        assert_eq!(refreshed.total_count, 1);
        assert_eq!(refreshed.hits[0].session_id, "tag-filter-0");
    }

    #[test]
    fn tag_filter_sanitizes_legacy_arrays_and_surfaces_authority_failures() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "tag-filter-legacy";
        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "legacytagquery",
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "userTags": [42, " Cafe\u{301} ", "café", "", "Beta"],
                "stats": { "messageCount": 1 }
            }),
        );
        fs::write(
            sessions_dir.join(format!("{session_id}.jsonl")),
            message_line("m1", "legacytagquery searchable text"),
        )
        .unwrap();
        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.index_all_sessions(&data_dir).unwrap();

        assert_eq!(
            index
                .search_with_tag("legacytagquery", 10, Some("CAFÉ"))
                .unwrap()
                .total_count,
            1
        );

        fs::write(data_dir.join("sessions.json"), "not-json").unwrap();
        let error = index
            .search_with_tag("legacytagquery", 10, Some("café"))
            .unwrap_err();
        assert!(error.contains("Failed to parse sessions.json for search"));
    }

    #[test]
    fn legacy_managed_codex_empty_draft_deletes_stale_index_docs() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "legacy-managed-codex-draft";

        write_session_metadata_with_title(&data_dir, session_id, "staledraftunique");
        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        fs::write(
            &jsonl_path,
            message_line("m1", "stalecontentunique searchable text"),
        )
        .unwrap();

        let index = SessionIndex::new(
            data_dir.join("search_index").join("sessions"),
            data_dir.clone(),
        )
        .unwrap();
        index.reindex_session(session_id, &sessions_dir).unwrap();
        assert_eq!(index.search("staledraftunique", 10).unwrap().total_count, 1);
        assert_eq!(
            index.search("stalecontentunique", 10).unwrap().total_count,
            1
        );

        fs::remove_file(&jsonl_path).unwrap();
        write_session_metadata_value(
            &data_dir,
            json!({
                "id": session_id,
                "title": "New Chat",
                "agentDir": "/tmp/agenteam-test-agent",
                "lastActiveAt": "2026-06-06T00:00:00.000Z",
                "source": "desktop",
                "runtime": "codex",
                "runtimeSource": "managed-provider",
                "providerId": "codex-sub",
                "origin": { "kind": "desktop", "surface": "agent_card" },
                "stats": { "messageCount": 0 }
            }),
        );

        index.index_all_sessions(&data_dir).unwrap();

        assert_eq!(index.search("staledraftunique", 10).unwrap().total_count, 0);
        assert_eq!(
            index.search("stalecontentunique", 10).unwrap().total_count,
            0
        );
    }

    #[test]
    fn missing_delete_segment_rebuilds_derived_index_without_touching_session_data() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().join("data");
        let sessions_dir = data_dir.join("sessions");
        let index_dir = data_dir.join("search_index").join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let session_id = "missing-delete-segment";
        let keeper_id = "missing-delete-segment-keeper";
        fs::write(
            data_dir.join("sessions.json"),
            json!([
                {
                    "id": session_id,
                    "title": "recoverableunique",
                    "agentDir": "/tmp/agenteam-test-agent",
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "stats": { "messageCount": 1 }
                },
                {
                    "id": keeper_id,
                    "title": "keeperunique",
                    "agentDir": "/tmp/agenteam-test-agent",
                    "lastActiveAt": "2026-06-06T00:00:00.000Z",
                    "source": "desktop",
                    "stats": { "messageCount": 1 }
                }
            ])
            .to_string(),
        )
        .unwrap();
        let jsonl_path = sessions_dir.join(format!("{}.jsonl", session_id));
        fs::write(
            &jsonl_path,
            message_line("m1", "recoverablebodyunique searchable text"),
        )
        .unwrap();
        fs::write(
            sessions_dir.join(format!("{}.jsonl", keeper_id)),
            message_line("m2", "keeperbodyunique searchable text"),
        )
        .unwrap();
        let transcript_before = fs::read(&jsonl_path).unwrap();

        let index = SessionIndex::new(index_dir.clone(), data_dir.clone()).unwrap();
        index.index_all_sessions(&data_dir).unwrap();
        assert_eq!(
            index.search("recoverableunique", 10).unwrap().total_count,
            1
        );
        assert_eq!(index.search("keeperunique", 10).unwrap().total_count, 1);

        let metadata_path = data_dir.join("sessions.json");
        let updated_metadata = fs::read_to_string(&metadata_path)
            .unwrap()
            .replace("keeperunique", "recoveredkeeperunique");
        fs::write(&metadata_path, updated_metadata).unwrap();
        let metadata_before = fs::read(&metadata_path).unwrap();

        drop(index);

        // Construct the corrupt state directly. Tantivy may optimize a real
        // delete into a segment rewrite, so relying on it to emit a `.del`
        // file makes this recovery test platform-dependent.
        let index_meta_path = index_dir.join("meta.json");
        let mut index_meta: serde_json::Value =
            serde_json::from_slice(&fs::read(&index_meta_path).unwrap()).unwrap();
        let opstamp = index_meta["opstamp"].as_u64().unwrap();
        let segment = index_meta["segments"]
            .as_array_mut()
            .and_then(|segments| segments.first_mut())
            .unwrap();
        segment["deletes"] = json!({
            "num_deleted_docs": 1,
            "opstamp": opstamp,
        });
        fs::write(
            &index_meta_path,
            serde_json::to_vec_pretty(&index_meta).unwrap(),
        )
        .unwrap();

        let index = SessionIndex::new(index_dir, data_dir.clone()).unwrap();
        index.index_all_sessions(&data_dir).unwrap();

        assert_eq!(
            index.search("recoverableunique", 10).unwrap().total_count,
            1
        );
        assert_eq!(
            index
                .search("recoveredkeeperunique", 10)
                .unwrap()
                .total_count,
            1
        );
        assert_eq!(
            fs::read(data_dir.join("sessions.json")).unwrap(),
            metadata_before
        );
        assert_eq!(fs::read(jsonl_path).unwrap(), transcript_before);
    }

    #[test]
    fn active_writer_lock_is_never_deleted_as_stale() {
        let temp = tempfile::tempdir().unwrap();
        let index_dir = temp.path().join("index");
        let data_dir = temp.path().join("data");
        let first = SessionIndex::new(index_dir.clone(), data_dir.clone()).unwrap();
        let lock_path = index_dir.join(".tantivy-writer.lock");

        assert!(SessionIndex::new(index_dir.clone(), data_dir.clone()).is_err());
        assert!(lock_path.exists());

        drop(first);
        SessionIndex::new(index_dir, data_dir).unwrap();
    }

    #[test]
    fn user_query_cannot_impersonate_index_corruption() {
        let temp = tempfile::tempdir().unwrap();
        let index_dir = temp.path().join("index");
        let data_dir = temp.path().join("data");
        let marker = index_dir.join("must-remain");
        let index = SessionIndex::new(index_dir.clone(), data_dir).unwrap();
        fs::write(&marker, "derived-state-marker").unwrap();

        let error = index.search("FileDoesNotExist:anything", 10).unwrap_err();

        assert!(error.contains("Field does not exist"));
        assert!(marker.exists(), "query errors must not reset the index");
    }

    #[test]
    fn truncate_utf8_bytes_respects_multibyte_boundaries() {
        // ASCII exact and over-limit
        let ascii = "a".repeat(MAX_SESSION_MESSAGE_CONTENT_BYTES + 128);
        let truncated_ascii = truncate_utf8_bytes(&ascii, MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert_eq!(truncated_ascii.len(), MAX_SESSION_MESSAGE_CONTENT_BYTES);

        // 3-byte Chinese characters straddling the 64 KB boundary
        // 65536 % 3 == 1, so max valid boundary is 65535 (21845 chars * 3 bytes).
        let cjk = "汉".repeat(25_000);
        let truncated_cjk = truncate_utf8_bytes(&cjk, MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert!(truncated_cjk.len() <= MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert_eq!(truncated_cjk.len(), 65_535);
        assert!(truncated_cjk.is_char_boundary(truncated_cjk.len()));

        // 4-byte emoji with 1-byte ASCII prefix straddling 64 KB boundary
        // 1 + 16383 * 4 = 65533 <= 65536, 1 + 16384 * 4 = 65537 > 65536.
        let mut emoji = String::from("x");
        emoji.push_str(&"🚀".repeat(17_000));
        let truncated_emoji = truncate_utf8_bytes(&emoji, MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert!(truncated_emoji.len() <= MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert_eq!(truncated_emoji.len(), 65_533);
        assert!(truncated_emoji.ends_with('🚀'));
    }

    #[test]
    fn extract_text_content_caps_plain_and_block_messages_at_64kb() {
        let huge_plain = json!({
            "role": "user",
            "content": "中".repeat(30_000),
        });
        let plain_out = extract_text_content(&huge_plain);
        assert!(plain_out.len() <= MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert_eq!(plain_out.len(), 65_535);

        let blocks = json!([
            { "type": "text", "text": "A".repeat(40_000) },
            { "type": "tool_use", "text": "ignored" },
            { "type": "text", "text": "🚀".repeat(10_000) }
        ]);
        let huge_assistant_stringified = json!({
            "role": "assistant",
            "content": blocks.to_string(),
        });
        let assistant_out = extract_text_content(&huge_assistant_stringified);
        assert!(assistant_out.len() <= MAX_SESSION_MESSAGE_CONTENT_BYTES);
        assert!(assistant_out.starts_with(&"A".repeat(100)));
        assert!(assistant_out.contains('🚀'));

        let huge_legacy_array = json!({
            "role": "assistant",
            "content": blocks,
        });
        let legacy_out = extract_text_content(&huge_legacy_array);
        assert_eq!(legacy_out, assistant_out);
    }

    #[test]
    fn batch_commit_tracker_triggers_on_bytes_and_doc_count_and_resets() {
        let mut tracker = BatchCommitTracker::default();
        assert!(!tracker.has_uncommitted());
        assert!(!tracker.should_commit());
        assert_eq!(tracker.total_commits(), 0);

        // Delete-only mutation marks uncommitted without triggering mid-batch threshold
        tracker.record_mutation();
        assert!(tracker.has_uncommitted());
        assert!(!tracker.should_commit());
        tracker.mark_committed();
        assert!(!tracker.has_uncommitted());
        assert_eq!(tracker.total_commits(), 1);

        // Doc-count threshold (500 docs)
        for i in 0..BATCH_COMMIT_MAX_DOCS {
            let hit = tracker.record_doc(16);
            assert_eq!(hit, i + 1 == BATCH_COMMIT_MAX_DOCS);
        }
        assert!(tracker.should_commit());
        tracker.mark_committed();
        assert!(!tracker.has_uncommitted());
        assert!(!tracker.should_commit());
        assert_eq!(tracker.total_commits(), 2);

        // Byte-size threshold (8 MB)
        let chunk = BATCH_COMMIT_MAX_BYTES / 2;
        assert!(!tracker.record_doc(chunk - 1));
        assert!(tracker.record_doc(chunk + 1));
        assert!(tracker.should_commit());
        tracker.mark_committed();
        assert!(!tracker.has_uncommitted());
        assert_eq!(tracker.total_commits(), 3);
    }
}
