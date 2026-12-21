//! Keeps every Record projected into the knowledge pool.
//!
//! RecordStore stays the only owner of Records. This task reads them through
//! the same read-only search projection the Record index uses and publishes a
//! normalized Markdown snapshot into the pool through
//! the memory gateway. It never writes a Record, so
//! its own work cannot produce a Record change and loop.
//!
//! Lifecycle: subscribe first, then reconcile a baseline, then follow changes.
//! A lagged subscription re-runs the baseline. Plaud imports arrive here as
//! ordinary Records.

use std::collections::BTreeMap;
use std::sync::Arc;

use tokio::sync::broadcast::error::RecvError;

use super::store::pool::MemoryIngestGateway;
use super::store::pool::{clamp_projected_markdown, ProjectedEntry, MAX_PROJECTED_CONTENT_BYTES};
use super::store::{KnowledgeStore, SourceOwner};
use super::types::KnowledgeErrorCode;
use crate::i18n::SupportedLocale;
use crate::record::{
    RecordChangeKind, RecordKind, RecordListFilter, RecordSearchDocument, RecordStore,
};
use crate::{ulog_info, ulog_warn};

pub const RECORD_OWNER_KIND: &str = "record";

struct Labels {
    notes: &'static str,
    transcript: &'static str,
    untitled: &'static str,
    truncated: &'static str,
}

const LABELS_ZH: Labels = Labels {
    notes: "记录",
    transcript: "转写",
    untitled: "未命名记录",
    truncated: "（内容过长，已截断）",
};

const LABELS_EN: Labels = Labels {
    notes: "Notes",
    transcript: "Transcript",
    untitled: "Untitled record",
    truncated: "(Content truncated)",
};

fn labels(locale: SupportedLocale) -> &'static Labels {
    match locale {
        SupportedLocale::EnUs => &LABELS_EN,
        SupportedLocale::ZhCn => &LABELS_ZH,
    }
}

fn clock(media_ms: u64) -> String {
    let seconds = media_ms / 1000;
    let (hours, minutes, seconds) = (seconds / 3600, (seconds / 60) % 60, seconds % 60);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{seconds:02}")
    } else {
        format!("{minutes:02}:{seconds:02}")
    }
}

/// The title and Markdown snapshot of one Record, or `None` when it has no
/// text yet (an audio Record before its transcript).
pub fn render_record(
    documents: &[RecordSearchDocument],
    locale: SupportedLocale,
) -> Option<(String, String)> {
    let base = documents
        .iter()
        .find(|document| document.media_ms.is_none())?;
    let labels = labels(locale);
    let title = match base.title.trim() {
        "" => labels.untitled.to_owned(),
        title => title.to_owned(),
    };
    let body = base.content.trim();
    let mut timed: Vec<&RecordSearchDocument> = documents
        .iter()
        .filter(|document| document.media_ms.is_some() && !document.content.trim().is_empty())
        .collect();
    timed.sort_by_key(|document| document.media_ms);
    if base.kind == RecordKind::Audio && timed.is_empty() {
        return None;
    }
    if body.is_empty() && timed.is_empty() {
        return None;
    }
    let mut markdown = format!("# {title}\n");
    if !base.tags.is_empty() {
        let tags: Vec<String> = base.tags.iter().map(|tag| format!("#{tag}")).collect();
        markdown.push_str(&format!("\n{}\n", tags.join(" ")));
    }
    if !body.is_empty() {
        if base.kind == RecordKind::Audio {
            markdown.push_str(&format!("\n## {}\n", labels.notes));
        }
        markdown.push_str(&format!("\n{body}\n"));
    }
    if !timed.is_empty() {
        markdown.push_str(&format!("\n## {}\n", labels.transcript));
        for document in timed {
            let at = clock(document.media_ms.unwrap_or(0));
            let mut lines = document.content.trim().splitn(2, '\n');
            let first = lines.next().unwrap_or("").trim();
            match lines.next().map(str::trim).filter(|rest| !rest.is_empty()) {
                // Transcript segments arrive as "speaker\ntext".
                Some(text) if !first.is_empty() => {
                    markdown.push_str(&format!("\n**{first}** {at}\n{text}\n"))
                }
                Some(text) => markdown.push_str(&format!("\n{at}\n{text}\n")),
                None => markdown.push_str(&format!("\n{at}\n{first}\n")),
            }
        }
    }
    Some((title, clamp_projected_markdown(&markdown, labels.truncated)))
}

pub struct RecordProjector {
    store: Arc<KnowledgeStore>,
    records: Arc<RecordStore>,
    locale: SupportedLocale,
}

impl RecordProjector {
    pub fn new(store: Arc<KnowledgeStore>, records: Arc<RecordStore>) -> Self {
        Self {
            store,
            records,
            locale: crate::i18n::current_locale(),
        }
    }

    async fn blocking<T: Send + 'static>(
        &self,
        work: impl FnOnce(&KnowledgeStore) -> Result<T, KnowledgeErrorCode> + Send + 'static,
    ) -> Result<T, KnowledgeErrorCode> {
        let store = Arc::clone(&self.store);
        tokio::task::spawn_blocking(move || work(&store))
            .await
            .map_err(|_| KnowledgeErrorCode::KbStoreUnavailable)?
    }

    /// Project one Record now. `known` is its current projection, if any.
    async fn project(
        &self,
        id: &str,
        mut known: Option<ProjectedEntry>,
    ) -> Result<(), KnowledgeErrorCode> {
        let gateway = self.blocking(MemoryIngestGateway::capture).await?;
        let snapshot = self.records.memory_snapshot(id).await;
        let (record, documents, stamp, lease) = match snapshot {
            Ok(snapshot) => snapshot,
            Err(_) => {
                if let Some(entry) = known.take() {
                    self.blocking(move |store| store.remove_projected_source(&entry.source_id))
                        .await?;
                }
                if self.records.get(id).await.is_none() {
                    return Ok(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                self.records
                    .memory_snapshot(id)
                    .await
                    .map_err(|_| KnowledgeErrorCode::KbStoreUnavailable)?
            }
        };
        let Some((title, markdown)) = render_record(&documents, self.locale) else {
            if let Some(entry) = self.known(id).await? {
                self.blocking(move |store| store.remove_projected_source(&entry.source_id))
                    .await?;
            }
            return Ok(());
        };
        debug_assert!(markdown.len() <= MAX_PROJECTED_CONTENT_BYTES);
        let owner = SourceOwner {
            kind: RECORD_OWNER_KIND.to_owned(),
            id: record.id.clone(),
            revision: record.revision,
        };
        let occurred_at_ms = record.created_at;
        self.blocking(move |store| {
            let _lease = lease;
            gateway
                .submit(
                    store,
                    stamp,
                    known.as_ref().map(|entry| entry.source_id.as_str()),
                    owner,
                    &title,
                    &markdown,
                    occurred_at_ms,
                )
                .map(drop)
        })
        .await
    }

    async fn known(&self, id: &str) -> Result<Option<ProjectedEntry>, KnowledgeErrorCode> {
        let entries = self
            .blocking(|store| store.projected_entries(RECORD_OWNER_KIND))
            .await?;
        Ok(entries.get(id).cloned())
    }

    /// Always reconcile withdrawals, including during a pause.
    pub async fn reconcile(&self) -> Result<(), KnowledgeErrorCode> {
        let entries: BTreeMap<String, ProjectedEntry> = self
            .blocking(|store| store.projected_entries(RECORD_OWNER_KIND))
            .await?;
        let summaries = self
            .records
            .list(RecordListFilter {
                kind: None,
                tag: None,
                query: None,
                limit: None,
                archived: Some(crate::record::RecordArchiveFilter::All),
            })
            .await;
        let mut seen = std::collections::BTreeSet::new();
        for summary in summaries {
            seen.insert(summary.id.clone());
            let known = entries.get(&summary.id).cloned();
            if let Err(code) = self.project(&summary.id, known).await {
                ulog_warn!(
                    "[knowledge-projector] project record failed code={:?}",
                    code
                );
            }
        }
        for (owner_id, entry) in entries {
            if !seen.contains(&owner_id) {
                let source_id = entry.source_id;
                self.blocking(move |store| store.remove_projected_source(&source_id))
                    .await?;
            }
        }
        Ok(())
    }

    async fn on_change(&self, id: &str, kind: RecordChangeKind) -> Result<(), KnowledgeErrorCode> {
        let known = self.known(id).await?;
        match kind {
            RecordChangeKind::Delete => {
                if let Some(entry) = known {
                    self.blocking(move |store| store.remove_projected_source(&entry.source_id))
                        .await?;
                }
                Ok(())
            }
            RecordChangeKind::Upsert | RecordChangeKind::Transcript => {
                self.project(id, known).await
            }
        }
    }

    /// Run forever: subscribe, reconcile, then follow Record changes.
    pub async fn run(self) {
        let mut changes = self.records.subscribe_changes();
        if let Err(code) = self.blocking(|store| store.ensure_pool().map(drop)).await {
            ulog_warn!("[knowledge-projector] pool unavailable code={:?}", code);
            return;
        }
        if let Err(code) = self.reconcile().await {
            ulog_warn!("[knowledge-projector] baseline failed code={:?}", code);
        } else {
            ulog_info!("[knowledge-projector] baseline reconciled");
        }
        loop {
            match changes.recv().await {
                Ok(change) => {
                    if let Err(code) = self.on_change(&change.id, change.kind).await {
                        ulog_warn!("[knowledge-projector] change failed code={:?}", code);
                    }
                }
                Err(RecvError::Lagged(_)) => {
                    if let Err(code) = self.reconcile().await {
                        ulog_warn!("[knowledge-projector] resync failed code={:?}", code);
                    }
                }
                Err(RecvError::Closed) => break,
            }
        }
    }
}

#[cfg(test)]
use super::store::pool::RECORD_FEED;
#[cfg(test)]
mod tests;
