use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{extract::Path as RoutePath, http::HeaderMap, Json};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use tauri::{async_runtime::spawn_blocking, Manager};

use super::{get_sidecar_state, no_store_json, request_sidecar_generation};
use crate::knowledge::{
    ingest::KnowledgeIngestManager,
    organize::{KnowledgeOrganizeManager, ProposePlanInput},
    read::{self, ReadRequest},
    store::{
        AgentWriteAccess, CurationMode, KnowledgeBase, KnowledgeStore, MetadataKey, MetadataPatch,
        StoreResult,
    },
    types::{
        format_knowledge_ref, is_knowledge_base_id, parse_knowledge_ref, KnowledgeErrorCode,
        KnowledgeRef,
    },
};
use crate::search::{KnowledgeSearchFilters, SearchEngine};
use crate::sidecar::SessionProcessSource;
use crate::workspace_files::path_safety::read_workspace_file_strict;
use KnowledgeErrorCode::*;

mod curation;
mod memory;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    sidecar_id: String,
    request: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    queries: Vec<String>,
    #[serde(default)]
    kb_ids: Vec<String>,
    #[serde(default)]
    filters: KnowledgeSearchFilters,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Get {
    reference: String,
    #[serde(default)]
    context: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Add {
    file: String,
    kb_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Status {
    job_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Metadata {
    reference: String,
    summary_file: Option<String>,
    tags: Option<Vec<String>>,
    category: Option<String>,
    doc_type: Option<String>,
    date: Option<String>,
    entities_file: Option<String>,
    duplicate_of: Option<String>,
}

const MAX_ORGANIZE_PLAN_INPUT_BYTES: u64 = 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizePropose {
    kb_id: String,
    plan_file: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizeShow {
    plan_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizeList {
    kb_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OrganizeFeedback {
    kb_id: String,
    limit: Option<usize>,
}

struct Scope(Vec<String>);

impl Scope {
    fn require(&self, id: &str) -> StoreResult<()> {
        if !is_knowledge_base_id(id) {
            return Err(KbInvalidInput);
        }
        if self.0.iter().any(|bound| bound == id) {
            Ok(())
        } else {
            Err(KbAccessDenied)
        }
    }

    fn select(&self, requested: Vec<String>) -> StoreResult<Vec<String>> {
        for kb in &requested {
            self.require(kb)?;
        }
        if requested.is_empty() {
            Ok(self.0.clone())
        } else {
            Ok(requested)
        }
    }

    fn reference(&self, value: &str) -> StoreResult<KnowledgeRef> {
        let reference = parse_knowledge_ref(value).ok_or(KbInvalidInput)?;
        self.require(&reference.kb_id)?;
        Ok(reference)
    }

    fn import_target(&self, requested: Option<String>) -> StoreResult<String> {
        if let Some(id) = requested {
            self.require(&id)?;
            return Ok(id);
        }
        match self.0.as_slice() {
            [id] => Ok(id.clone()),
            [] => Err(KbAccessDenied),
            _ => Err(KbInvalidInput),
        }
    }
}

fn decode<T: DeserializeOwned>(value: Value) -> StoreResult<T> {
    serde_json::from_value(value).map_err(|_| KbInvalidInput)
}

fn resolve_caller(sidecar_id: &str, generation: u64) -> StoreResult<SessionProcessSource> {
    let manager = get_sidecar_state().ok_or(KbStoreUnavailable)?;
    let caller = manager
        .lock()
        .map_err(|_| KbStoreUnavailable)?
        .resolve_session_process_source(sidecar_id, generation);
    let caller = caller.ok_or(KbAccessDenied)?;
    require_private_turn(caller.active_turn_origin)?;
    Ok(caller)
}

fn require_private_turn(origin: Option<crate::session_activity::TurnOriginKind>) -> StoreResult<()> {
    if matches!(origin, Some(crate::session_activity::TurnOriginKind::ImGroup)) {
        return Err(KbAccessDenied);
    }
    Ok(())
}

struct WriteAuthority {
    sidecar_id: String,
    generation: u64,
    caller: SessionProcessSource,
    data_dir: PathBuf,
    curator: Option<(String, String)>,
}

impl WriteAuthority {
    async fn new(
        sidecar_id: String,
        generation: u64,
        caller: SessionProcessSource,
        data_dir: PathBuf,
        kb: &str,
    ) -> Self {
        let curator = match crate::task::get_task_store() {
            Some(store) => match store.knowledge_curator_task(kb).await {
                Some(task_id) => crate::task_scheduler::get_task_scheduler()
                    .running_session_queue(&task_id, &caller.product_session_id)
                    .await
                    .map(|queue_id| (task_id, queue_id)),
                None => None,
            },
            None => None,
        };
        Self {
            sidecar_id,
            generation,
            caller,
            data_dir,
            curator,
        }
    }

    /// Pin the exact process and curator execution until the Store finishes
    /// publication. Try-locks avoid reversing a lifecycle lock order.
    fn pin(&self, kb: &KnowledgeBase) -> StoreResult<impl Sized> {
        self.pin_access(kb, false)
    }

    fn pin_access(
        &self,
        kb: &KnowledgeBase,
        require_curator: bool,
    ) -> StoreResult<(impl Sized, bool)> {
        // Session PATCH publishes under this same lock. Keep it only during
        // the short Store mutation so a removal and a write have one order.
        let session_lock = crate::utils::file_lock::acquire_file_lock_blocking(
            &self.data_dir.join("sessions.lock"),
            crate::utils::file_lock::FileLockOptions {
                timeout: std::time::Duration::ZERO,
                ..Default::default()
            },
        )
        .map_err(|_| KbStoreUnavailable)?;
        let scope = Scope(crate::session_metadata::knowledge_base_ids_for_session(
            &self.data_dir,
            &self.caller.product_session_id,
        )?);
        scope.require(&kb.id)?;
        let sidecars = get_sidecar_state()
            .ok_or(KbStoreUnavailable)?
            .try_lock()
            .map_err(|_| KbStoreUnavailable)?;
        let current = sidecars
            .resolve_session_process_source(&self.sidecar_id, self.generation)
            .filter(|current| {
                current.product_session_id == self.caller.product_session_id
                    && current.workspace_path == self.caller.workspace_path
            })
            .ok_or(KbAccessDenied)?;
        if current.active_turn_origin != self.caller.active_turn_origin || crate::session_metadata::is_group_chat_session(&self.data_dir, &current.product_session_id)? {
            return Err(KbAccessDenied);
        }
        let curator = (|| {
            if kb.curation_mode == CurationMode::Off {
                return Err(KbAccessDenied);
            }
            let (task_id, queue_id) = self.curator.as_ref().ok_or(KbAccessDenied)?;
            let project = kb
                .curator_agent_id
                .as_deref()
                .and_then(crate::im::project_id_for_agent)
                .ok_or(KbAccessDenied)?;
            let task = crate::task::get_task_store()
                .ok_or(KbAccessDenied)?
                .pin_knowledge_curator(&kb.id, task_id, &project)
                .map_err(|_| KbStoreUnavailable)?
                .ok_or(KbAccessDenied)?;
            let run = crate::task_scheduler::get_task_scheduler()
                .pin_running_session(task_id, queue_id, &current.product_session_id)
                .map_err(|_| KbStoreUnavailable)?
                .ok_or(KbAccessDenied)?;
            Ok((task, run))
        })();
        let curator = match curator {
            Ok(guards) => Some(guards),
            Err(KbAccessDenied)
                if !require_curator && kb.agent_write_access == AgentWriteAccess::BoundSessions =>
            {
                None
            }
            Err(error) => return Err(error),
        };
        let is_curator = curator.is_some();
        Ok(((session_lock, sidecars, curator), is_curator))
    }
}

async fn blocking(
    operation: impl FnOnce() -> StoreResult<Value> + Send + 'static,
) -> StoreResult<Value> {
    spawn_blocking(operation)
        .await
        .map_err(|_| KbStoreUnavailable)?
}

pub(super) async fn handle(
    RoutePath(action): RoutePath<String>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> (HeaderMap, Json<Value>) {
    match dispatch(&action, &headers, request).await {
        Ok(data) => no_store_json(crate::privacy::OutboundMemoryGate::json(data)),
        Err(code) => no_store_json(error_response(
            code,
            matches!(action.as_str(), "add" | "meta-set" | "organize-propose")
                || curation::is_write(action.as_str()),
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BindingValidation {
    ids: Vec<String>,
}

fn check_binding_ids(store: &KnowledgeStore, ids: &[String]) -> StoreResult<()> {
    if ids.iter().any(|id| !is_knowledge_base_id(id)) {
        return Err(KbInvalidInput);
    }
    let libraries = store.list()?;
    if ids
        .iter()
        .any(|id| !libraries.iter().any(|kb| &kb.id == id))
    {
        return Err(KbNotFound);
    }
    Ok(())
}

/// Config writers can check submitted IDs; this operation returns no library data.
pub(super) async fn validate_bindings(Json(value): Json<Value>) -> (HeaderMap, Json<Value>) {
    let result = async {
        let BindingValidation { ids } = decode(value)?;
        let app = crate::logger::get_app_handle().ok_or(KbStoreUnavailable)?;
        let store = app
            .try_state::<Arc<KnowledgeStore>>()
            .ok_or(KbStoreUnavailable)?;
        let store = Arc::clone(store.inner());
        blocking(move || {
            check_binding_ids(&store, &ids)?;
            Ok(json!({"ok": true}))
        })
        .await
    }
    .await;
    no_store_json(result.unwrap_or_else(|code| error_response(code, false)))
}

async fn dispatch(action: &str, headers: &HeaderMap, request: Value) -> StoreResult<Value> {
    let Request {
        sidecar_id,
        request,
    } = decode(request)?;
    let generation = request_sidecar_generation(headers).map_err(|_| KbAccessDenied)?;
    let caller = resolve_caller(&sidecar_id, generation)?;
    let app = crate::logger::get_app_handle().ok_or(KbStoreUnavailable)?;
    let store = app
        .try_state::<Arc<KnowledgeStore>>()
        .ok_or(KbStoreUnavailable)?;
    let store = Arc::clone(store.inner());
    let data_dir = crate::app_dirs::agenteam_data_dir().ok_or(KbStoreUnavailable)?;
    let session = caller.product_session_id.clone();
    let session_dir = data_dir.clone();
    let project_prompt = action == "prompt";
    let scope = spawn_blocking(move || {
        // No group audience grant exists in legacy library bindings.
        if crate::session_metadata::is_group_chat_session(&session_dir, &session)? {
            return Err(KbAccessDenied);
        }
        if project_prompt {
            crate::session_metadata::knowledge_base_ids_for_prompt(&session_dir, &session).map(Scope)
        } else {
            crate::session_metadata::knowledge_base_ids_for_session(&session_dir, &session).map(Scope)
        }
    })
    .await
    .map_err(|_| KbStoreUnavailable)??;
    if let Some(verb) = action.strip_prefix("memory-") {
        let mut result = memory::dispatch(
            verb.to_owned(), request, store, sidecar_id, generation, caller, data_dir, scope,
        ).await?;
        result.as_object_mut().ok_or(KbStoreCorrupt)?.insert("ok".into(), json!(true));
        return Ok(result);
    }
    match action {
        "prompt" => {
            if request.as_object().is_none_or(|value| !value.is_empty()) {
                return Err(KbInvalidInput);
            }
            blocking(move || prompt_libraries(&store, &scope)).await
        }
        "list" => {
            if request.as_object().is_none_or(|value| !value.is_empty()) {
                return Err(KbInvalidInput);
            }
            blocking(move || list(&store, &scope)).await
        }
        "search" => {
            let query: Search = decode(request)?;
            if query.queries.is_empty()
                || query.queries.len() > 16
                || query
                    .queries
                    .iter()
                    .any(|text| text.trim().is_empty() || text.len() > 4096)
                || query.limit.is_some_and(|limit| !(1..=20).contains(&limit))
            {
                return Err(KbInvalidInput);
            }
            let mut kb_ids = scope.select(query.kb_ids)?;
            if !kb_ids.is_empty() {
                let registry = Arc::clone(&store);
                kb_ids = spawn_blocking(move || existing_bindings(&registry, kb_ids))
                    .await
                    .map_err(|_| KbStoreUnavailable)??;
            }
            if kb_ids.is_empty() {
                return Ok(json!({"ok": true, "mode": "bm25", "hits": []}));
            }
            let engine = app
                .try_state::<Arc<SearchEngine>>()
                .ok_or(KbStoreUnavailable)?;
            let result = engine
                .search_knowledge(store, kb_ids.clone(), query.queries, query.filters, query.limit)
                .await?;
            let latest = resolve_caller(&sidecar_id, generation)?;
            if latest.product_session_id != caller.product_session_id
                || latest.active_turn_origin != caller.active_turn_origin {
                return Err(KbAccessDenied);
            }
            spawn_blocking(move || {
                let ids = crate::session_metadata::knowledge_base_ids_for_session(
                    &data_dir, &latest.product_session_id)?;
                Scope(ids).select(kb_ids)
            }).await.map_err(|_| KbStoreUnavailable)??;
            Ok(json!({"ok": true, "mode": result.mode, "hits": result.hits}))
        }
        "get" => {
            let input: Get = decode(request)?;
            let reference = scope.reference(&input.reference)?;
            blocking(move || get_chunks(&store, reference, input.context)).await
        }
        "read" => {
            let input: ReadRequest = decode(request)?;
            scope.reference(&input.reference)?;
            blocking(move || {
                let page =
                    read::read_page(&store, (&caller.product_session_id, generation), input)?;
                let mut data = serde_json::to_value(page).map_err(|_| KbStoreUnavailable)?;
                data["ok"] = json!(true);
                Ok(data)
            })
            .await
        }
        "add" => {
            let input: Add = decode(request)?;
            let kb = scope.import_target(input.kb_id)?;
            let authority =
                WriteAuthority::new(sidecar_id, generation, caller, data_dir, &kb).await;
            let ingest = app
                .try_state::<Arc<KnowledgeIngestManager>>()
                .ok_or(KbStoreUnavailable)?;
            let ingest = Arc::clone(ingest.inner());
            blocking(move || {
                let receipt = ingest.import_workspace_file(
                    &kb,
                    &authority.caller.workspace_path,
                    Path::new(&input.file),
                    |kb| authority.pin(kb),
                )?;
                Ok(json!({"ok": true, "receipt": receipt}))
            })
            .await
        }
        "meta-set" => {
            let input: Metadata = decode(request)?;
            let reference = scope.reference(&input.reference)?;
            if reference.chunk_id.is_some() {
                return Err(KbInvalidInput);
            }
            let authority =
                WriteAuthority::new(sidecar_id, generation, caller, data_dir, &reference.kb_id)
                    .await;
            blocking(move || {
                store.check_agent_write(&reference.kb_id, |kb| authority.pin(kb))?;
                let fields = metadata_patch(
                    &store,
                    input,
                    &scope,
                    &reference,
                    &authority.caller.workspace_path,
                )?;
                let outcomes = store.set_agent_metadata(
                    &reference.kb_id,
                    &reference.source_id,
                    fields,
                    |kb| authority.pin_access(kb, false),
                )?;
                let proposal_needed = outcomes.values().any(|outcome| {
                    matches!(
                        outcome,
                        crate::knowledge::store::MetadataOutcome::Rejected {
                            code: KbCategoryNotAllowed
                        }
                    )
                });
                let mut response = json!({"ok": true, "outcomes": outcomes});
                if proposal_needed {
                    response["suggestion"] = json!("Use agenteam kb taxonomy propose.");
                }
                Ok(response)
            })
            .await
        }
        "status" => {
            let input: Status = decode(request)?;
            let engine = app
                .try_state::<Arc<SearchEngine>>()
                .ok_or(KbStoreUnavailable)?;
            let engine = Arc::clone(engine.inner());
            blocking(move || {
                let job = store.ingest_job(&input.job_id)?;
                scope.require(&job.kb_id)?;
                let status = engine.knowledge_search_status(&job.kb_id, &job.source_id)?;
                Ok(json!({"ok": true, "job": job, "searchStatus": status}))
            })
            .await
        }
        "organize-propose" => {
            let input: OrganizePropose = decode(request)?;
            scope.require(&input.kb_id)?;
            let check_dir = data_dir.clone();
            let check_session = caller.product_session_id.clone();
            let is_group = spawn_blocking(move || {
                crate::session_metadata::is_group_chat_session(&check_dir, &check_session)
            })
            .await
            .map_err(|_| KbStoreUnavailable)??;
            if is_group {
                return Err(KbAccessDenied);
            }
            let authority =
                WriteAuthority::new(sidecar_id, generation, caller, data_dir, &input.kb_id).await;
            let organize = app
                .try_state::<Arc<KnowledgeOrganizeManager>>()
                .ok_or(KbStoreUnavailable)?;
            let organize = Arc::clone(organize.inner());
            let app_for_notify = app.clone();
            blocking(move || {
                store.check_agent_write(&input.kb_id, |kb| authority.pin(kb))?;
                let bytes = read_workspace_file_strict(
                    &authority.caller.workspace_path,
                    &input.plan_file,
                    MAX_ORGANIZE_PLAN_INPUT_BYTES,
                )
                .map_err(|_| KbInvalidInput)?;
                let plan_input: ProposePlanInput =
                    serde_json::from_slice(&bytes).map_err(|_| KbInvalidInput)?;
                let plan = organize.propose_plan(&input.kb_id, plan_input)?;
                let body = format!(
                    "有一份包含 {} 项操作的整理方案（{}）待审阅",
                    plan.items.len(),
                    plan.id
                );
                crate::notification::show_with_navigation_target(
                    &app_for_notify,
                    "知识库整理方案待审阅",
                    &body,
                    None,
                );
                Ok(json!({"ok": true, "plan": plan}))
            })
            .await
        }
        "organize-show" => {
            let input: OrganizeShow = decode(request)?;
            let organize = app
                .try_state::<Arc<KnowledgeOrganizeManager>>()
                .ok_or(KbStoreUnavailable)?;
            let organize = Arc::clone(organize.inner());
            blocking(move || {
                let plan = organize.find_plan(&input.plan_id, &scope.0)?;
                Ok(json!({"ok": true, "plan": plan}))
            })
            .await
        }
        "organize-list" => {
            let input: OrganizeList = decode(request)?;
            let kb_ids = match input.kb_id {
                Some(id) => {
                    scope.require(&id)?;
                    vec![id]
                }
                None => scope.0.clone(),
            };
            let organize = app
                .try_state::<Arc<KnowledgeOrganizeManager>>()
                .ok_or(KbStoreUnavailable)?;
            let organize = Arc::clone(organize.inner());
            blocking(move || {
                let mut plans = Vec::new();
                for kb_id in kb_ids {
                    if let Ok(mut kb_plans) = organize.list_plans(&kb_id) {
                        plans.append(&mut kb_plans);
                    }
                }
                plans.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| a.id.cmp(&b.id)));
                Ok(json!({"ok": true, "plans": plans}))
            })
            .await
        }
        "organize-feedback" => {
            let input: OrganizeFeedback = decode(request)?;
            scope.require(&input.kb_id)?;
            let organize = app
                .try_state::<Arc<KnowledgeOrganizeManager>>()
                .ok_or(KbStoreUnavailable)?;
            let organize = Arc::clone(organize.inner());
            blocking(move || {
                let entries = organize.read_feedback(&input.kb_id, input.limit)?;
                Ok(json!({"ok": true, "kbId": input.kb_id, "entries": entries}))
            })
            .await
        }
        _ => {
            let command = curation::Command::decode(action, request)?;
            scope.require(command.kb())?;
            let authority =
                WriteAuthority::new(sidecar_id, generation, caller, data_dir, command.kb()).await;
            blocking(move || command.run(&store, &authority)).await
        }
    }
}

fn existing_bindings(store: &KnowledgeStore, mut ids: Vec<String>) -> StoreResult<Vec<String>> {
    let libraries = store.list()?;
    ids.retain(|id| libraries.iter().any(|kb| &kb.id == id));
    Ok(ids)
}

fn prompt_libraries(store: &KnowledgeStore, scope: &Scope) -> StoreResult<Value> {
    let libraries: Vec<_> = store
        .list()?
        .into_iter()
        .filter(|kb| scope.require(&kb.id).is_ok())
        .map(|kb| json!({"id": kb.id, "name": kb.name, "description": kb.description}))
        .collect();
    Ok(json!({"ok": true, "libraries": libraries}))
}

fn list(store: &KnowledgeStore, scope: &Scope) -> StoreResult<Value> {
    let mut libraries = Vec::new();
    // The current Library registry can remove bindings still present in an
    // older Session snapshot. Return only live rows the snapshot authorizes.
    for kb in store
        .list()?
        .into_iter()
        .filter(|kb| scope.require(&kb.id).is_ok())
    {
        let source_count = match store.list_sources(&kb.id) {
            Ok(sources) => sources.len(),
            Err(KbNotFound) => continue,
            Err(error) => return Err(error),
        };
        libraries.push(json!({
            "id": kb.id, "name": kb.name, "description": kb.description, "sourceCount": source_count,
        }));
    }
    Ok(json!({"ok": true, "mode": "bm25", "libraries": libraries}))
}

fn get_chunks(
    store: &KnowledgeStore,
    reference: KnowledgeRef,
    context: usize,
) -> StoreResult<Value> {
    let chunk_id = reference.chunk_id.as_deref().ok_or(KbInvalidInput)?;
    if context > 3 {
        return Err(KbInvalidInput);
    }
    let source_ref = format_knowledge_ref(&KnowledgeRef {
        chunk_id: None,
        ..reference.clone()
    })
    .ok_or(KbInvalidInput)?;
    // A scope can reach a pool item; read it where it lives, keep the bound
    // knowledge base in every returned reference.
    let home = store.locate_source(&reference.kb_id, &reference.source_id)?;
    let projection = store.search_document(&home, &reference.source_id)?;
    let Some(index) = projection
        .as_ref()
        .and_then(|(_, chunks)| chunks.iter().position(|chunk| chunk.chunk_id == chunk_id))
    else {
        return Ok(
            json!({"ok": true, "fragmentStatus": "unavailable", "sourceReference": source_ref}),
        );
    };
    let (_, chunks) = projection.ok_or(KbStoreUnavailable)?;
    let mut result = Vec::new();
    for chunk in &chunks[index.saturating_sub(context)..(index + context + 1).min(chunks.len())] {
        let reference = format_knowledge_ref(&KnowledgeRef {
            chunk_id: Some(chunk.chunk_id.clone()),
            page: chunk.page,
            ..reference.clone()
        })
        .ok_or(KbStoreCorrupt)?;
        let end = chunk
            .text
            .char_indices()
            .nth(300)
            .map_or(chunk.text.len(), |(offset, _)| offset);
        result.push(json!({
            "reference": reference, "snippet": &chunk.text[..end], "page": chunk.page,
            "prefix": chunk.prefix, "ordinal": chunk.ordinal, "byteRange": chunk.byte_range,
            "text": chunk.text, "utf16Range": chunk.utf16_range, "headingPath": chunk.heading_path,
        }));
    }
    if store.locate_source(&reference.kb_id, &reference.source_id)? != home
        || store.memory_denials()?.contains(&(home, reference.source_id.clone())) {
        return Err(KbAccessDenied);
    }
    Ok(
        json!({"ok": true, "fragmentStatus": "available", "sourceReference": source_ref, "chunks": result}),
    )
}

fn metadata_patch(
    store: &KnowledgeStore,
    input: Metadata,
    scope: &Scope,
    source: &KnowledgeRef,
    workspace: &Path,
) -> StoreResult<MetadataPatch> {
    let mut fields = BTreeMap::new();
    for (key, value) in [
        (MetadataKey::Category, input.category),
        (MetadataKey::DocType, input.doc_type),
    ] {
        if let Some(value) = value {
            if value.trim().is_empty() {
                return Err(KbInvalidInput);
            }
            fields.insert(key, json!(value));
        }
    }
    if let Some(tags) = input.tags {
        if tags.iter().any(|tag| tag.trim().is_empty()) {
            return Err(KbInvalidInput);
        }
        fields.insert(MetadataKey::Tags, json!(tags));
    }
    if let Some(date) = input.date {
        let parsed =
            chrono::NaiveDate::parse_from_str(&date, "%Y-%m-%d").map_err(|_| KbInvalidInput)?;
        if date.len() != 10
            || date.starts_with("0000")
            || parsed.format("%Y-%m-%d").to_string() != date
        {
            return Err(KbInvalidInput);
        }
        fields.insert(MetadataKey::Date, json!(date));
    }
    if let Some(path) = input.summary_file {
        let bytes =
            read_workspace_file_strict(workspace, &path, 64 * 1024).map_err(|_| KbInvalidInput)?;
        let text = String::from_utf8(bytes).map_err(|_| KbInvalidInput)?;
        if text.contains('\0') {
            return Err(KbInvalidInput);
        }
        fields.insert(MetadataKey::Summary, json!(text));
    }
    if let Some(path) = input.entities_file {
        let bytes =
            read_workspace_file_strict(workspace, &path, 64 * 1024).map_err(|_| KbInvalidInput)?;
        let entities: Vec<String> = serde_json::from_slice(&bytes).map_err(|_| KbInvalidInput)?;
        fields.insert(MetadataKey::Entities, json!(entities));
    }
    if let Some(duplicate) = input.duplicate_of {
        let reference = scope.reference(&duplicate)?;
        if reference.page.is_some()
            || reference.chunk_id.is_some()
            || (reference.kb_id == source.kb_id && reference.source_id == source.source_id)
        {
            return Err(KbInvalidInput);
        }
        store.get_source(&reference.kb_id, &reference.source_id)?;
        fields.insert(MetadataKey::DuplicateOf, json!(duplicate));
    }
    if fields.is_empty() {
        return Err(KbInvalidInput);
    }
    Ok(fields)
}

fn error_response(code: KnowledgeErrorCode, write: bool) -> Value {
    let (error, suggestion) = match code {
        KbJobConflict => ("Revision conflict.", "Refresh the proposal revision and retry."),
        KbAccessDenied if write => (
            "Knowledge write access denied.",
            "Check the library's Agent write access in Knowledge settings.",
        ),
        KbAccessDenied => (
            "Knowledge access denied.",
            "Use a live Session and a knowledge library bound to it.",
        ),
        KbNotFound => (
            "The requested knowledge item is unavailable.",
            "Refresh the list of sources or jobs.",
        ),
        KbIndexing => (
            "The knowledge index is being built.",
            "Retry after indexing finishes.",
        ),
        KbInvalidInput => (
            "Invalid knowledge command input.",
            "Check the command options and Workspace paths.",
        ),
        KbSourceInUse => ("The source file is in use.", "Close the file and retry."),
        KbSourceUnsupported => (
            "The source format is unsupported.",
            "Choose a supported document.",
        ),
        _ => (
            "The knowledge operation could not finish.",
            "Check the source or job status before retrying.",
        ),
    };
    json!({
        "ok": false,
        "code": code,
        "error": error,
        "suggestion": suggestion,
        "recoveryHint": {"message": suggestion}
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::store::{AgentWriteAccess, KnowledgeBasePatch};

    #[test]
    fn knowledge_api_rejects_unbound_ids_and_client_reported_authority() {
        let a = "kb_0123456789ab";
        let b = "kb_ffffffffffff";
        let scope = Scope(vec![a.into()]);
        assert_eq!(scope.select(Vec::new()).unwrap(), vec![a.to_string()]);
        assert_eq!(scope.select(vec![a.into(), b.into()]), Err(KbAccessDenied));
        assert!(matches!(
            scope.reference(&format!("kb://{b}/src_0123456789abcdef")),
            Err(KbAccessDenied)
        ));
        assert!(decode::<Request>(json!({
            "sidecarId": "internal-sidecar", "request": {}, "sessionId": "client-session"
        }))
        .is_err());
        assert!(decode::<Add>(json!({
            "file": "note.txt", "workspacePath": "forged workspace"
        }))
        .is_err());
    }

    #[test]
    fn knowledge_api_scope_reads_only_the_exact_published_session_snapshot() {
        let tmp = tempfile::tempdir().unwrap();
        let kb = "kb_0123456789ab";
        let other_kb = "kb_ffffffffffff";
        let path = tmp.path().join("sessions.json");
        std::fs::write(&path, json!([
            {"id": "legacy"},
            {"id": "bound", "knowledgeBaseIds": [kb, kb]},
            {"id": "other", "knowledgeBaseIds": [other_kb]},
            {"id": "prepared", "materializationState": "prepared", "knowledgeBaseIds": [other_kb]}
        ]).to_string()).unwrap();
        let read =
            |session| crate::session_metadata::knowledge_base_ids_for_session(tmp.path(), session);
        assert_eq!(read("bound").unwrap(), vec![kb]);
        assert!(read("legacy").unwrap().is_empty());
        assert!(read("prepared").unwrap().is_empty());
        assert_eq!(
            crate::session_metadata::knowledge_base_ids_for_prompt(tmp.path(), "prepared").unwrap(),
            [other_kb]
        );
        assert!(read("unknown").unwrap().is_empty());
        std::fs::write(
            &path,
            json!([
                {"id": "bound", "knowledgeBaseIds": [kb]},
                {"id": "bound", "knowledgeBaseIds": [other_kb]}
            ])
            .to_string(),
        )
        .unwrap();
        assert_eq!(read("bound"), Err(KbStoreCorrupt));
    }

    #[test]
    fn knowledge_api_import_denies_relative_absolute_and_link_escapes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let workspace = root.join("workspace");
        let outside = root.join("outside");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::create_dir(&outside).unwrap();
        let inside = workspace.join("inside");
        std::fs::create_dir(&inside).unwrap();
        let inside_file = inside.join("legitimate.txt");
        std::fs::write(&inside_file, "legitimate").unwrap();
        let file = outside.join("note.txt");
        std::fs::write(&file, "unchanged").unwrap();
        let link = workspace.join("linked");
        let in_scope_link = workspace.join("inside-link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            std::os::unix::fs::symlink(&inside, &in_scope_link).unwrap();
        }
        #[cfg(windows)]
        {
            junction::create(&outside, &link).unwrap();
            junction::create(&inside, &in_scope_link).unwrap();
        }

        let store = Arc::new(KnowledgeStore::new(root.join("app")));
        let kb = store
            .create(KnowledgeBasePatch {
                name: Some("Imported files".into()),
                agent_write_access: Some(AgentWriteAccess::BoundSessions),
                ..Default::default()
            })
            .unwrap();
        let ingest = Arc::new(KnowledgeIngestManager::new(Arc::clone(&store), None));
        for escaped in [
            Path::new("../outside/note.txt"),
            &file,
            Path::new("linked/note.txt"),
            Path::new("inside-link/legitimate.txt"),
        ] {
            assert!(ingest
                .import_workspace_file(&kb.id, &workspace, escaped, |_| Ok(()))
                .is_err());
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "unchanged");
        assert!(store.list_sources(&kb.id).unwrap().is_empty());
        assert_eq!(
            read_workspace_file_strict(&workspace, inside_file.to_str().unwrap(), 64).unwrap(),
            b"legitimate"
        );
        let checks = std::cell::Cell::new(0);
        assert!(matches!(
            ingest.import_workspace_file(&kb.id, &workspace, &inside_file, |_| {
                if checks.replace(checks.get() + 1) == 0 {
                    Ok(())
                } else {
                    Err(KbAccessDenied)
                }
            }),
            Err(KbAccessDenied)
        ));
        assert_eq!(checks.get(), 2);
        assert!(store.list_sources(&kb.id).unwrap().is_empty());
        let receipt = ingest
            .import_workspace_file(&kb.id, &workspace, &inside_file, |_| Ok(()))
            .unwrap();
        assert!(store.get_source(&kb.id, &receipt.source_id).is_ok());
        assert_eq!(std::fs::read(&inside_file).unwrap(), b"legitimate");
        ingest.shutdown().unwrap();
        #[cfg(windows)]
        {
            junction::delete(&link).unwrap();
            junction::delete(&in_scope_link).unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn knowledge_api_import_refuses_a_shared_windows_writer() {
        use std::fs::{self, OpenOptions};
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let file = workspace.join("note.txt");
        fs::write(&file, "an original snapshot").unwrap();
        let writer = || {
            OpenOptions::new()
                .write(true)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .open(&file)
        };
        let open_writer = writer().unwrap();
        let store = Arc::new(KnowledgeStore::new(temp.path().join("app")));
        let kb = store
            .create(KnowledgeBasePatch {
                name: Some("Snapshots".into()),
                ..Default::default()
            })
            .unwrap();
        let ingest = Arc::new(KnowledgeIngestManager::new(Arc::clone(&store), None));
        assert!(matches!(
            ingest.import_workspace_file(&kb.id, &workspace, Path::new("note.txt"), |_| Ok(())),
            Err(KbSourceInUse)
        ));
        assert!(store.list_sources(&kb.id).unwrap().is_empty());
        drop(open_writer);
        assert!(ingest
            .import_workspace_file(&kb.id, &workspace, Path::new("note.txt"), |_| Ok(()))
            .is_ok());
        ingest.shutdown().unwrap();
        assert_eq!(fs::read_to_string(file).unwrap(), "an original snapshot");
    }
}
    #[test]
    fn knowledge_binding_validation_and_queries_omit_deleted_libraries() {
        let temp = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::new(temp.path().into());
        let live = store
            .create(crate::knowledge::store::KnowledgeBasePatch {
                name: Some("Live".into()), ..Default::default()
            })
            .unwrap();
        let stale = store
            .create(crate::knowledge::store::KnowledgeBasePatch {
                name: Some("Deleted".into()), ..Default::default()
            })
            .unwrap();
        let ids = vec![live.id.clone(), stale.id.clone()];
        assert!(check_binding_ids(&store, &ids).is_ok());
        store.delete(&stale.id).unwrap();
        assert!(matches!(check_binding_ids(&store, &ids), Err(KbNotFound)));
        assert_eq!(existing_bindings(&store, ids.clone()).unwrap(), vec![live.id]);
        assert_eq!(list(&store, &Scope(ids)).unwrap()["libraries"].as_array().unwrap().len(), 1);
        // The knowledge pool is internal: it can never become an Agent binding.
        let pool = store.ensure_pool().unwrap();
        assert!(matches!(check_binding_ids(&store, std::slice::from_ref(&pool)), Err(KbNotFound)));
        assert!(existing_bindings(&store, vec![pool]).unwrap().is_empty());
    }

#[test]
fn active_group_turn_cannot_reuse_desktop_knowledge_grants() {
    use crate::session_activity::TurnOriginKind;
    assert!(require_private_turn(Some(TurnOriginKind::Desktop)).is_ok());
    assert!(matches!(require_private_turn(Some(TurnOriginKind::ImGroup)), Err(KbAccessDenied)));
}
