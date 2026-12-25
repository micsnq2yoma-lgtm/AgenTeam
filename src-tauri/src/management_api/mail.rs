//! Management API surface of the mail connector: exactly the five POST routes
//! in [`ROUTES`]. There is no route that adds or removes an account, reads a
//! credential, sends, deletes, moves or flags mail; account management exists
//! only as Settings commands the Agent cannot reach.
//!
//! Every request names its Sidecar; the caller's Session and workspace come
//! from the Sidecar manager, never from the payload, and only an attended
//! desktop Session born on the desktop may call (see
//! `specs/tech_docs/mail_connector.md`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use axum::{http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::async_runtime::spawn_blocking;
use tokio::sync::Semaphore;

use super::{get_sidecar_state, no_store_json, request_sidecar_generation};
use crate::mail_service::account::MailAccessPolicy;
use crate::mail_service::commands::compute_file_sha256_hex;
use crate::mail_service::error::{MailError, MailErrorCode, MailResult};
use crate::mail_service::safe_attachment::{
    validate_safe_attachment, MAX_SAFE_ATTACHMENTS_PER_TURN,
};
use crate::mail_service::service::{AttachmentSink, DraftRequest, MailService, SearchRequest};
use crate::session_activity::{DelegationRootOrigin, TurnOriginKind};
use crate::workspace_files::path_safety::{create_workspace_file_no_follow, WORKSPACE_FILE_EXISTS};

/// The whole Agent-reachable mail surface. A test pins the router to exactly
/// these paths.
#[cfg(test)]
pub(super) const ROUTES: [&str; 5] = [
    "/api/mail/accounts",
    "/api/mail/search",
    "/api/mail/read",
    "/api/mail/attachment",
    "/api/mail/draft-reply",
];

/// A 100,000-character draft of CJK text is about 300 KB of UTF-8 and grows
/// further with JSON escaping.
pub(super) const BODY_LIMIT: usize = 512 * 1024;
/// Workspace-relative folder for saved attachments.
pub(crate) const ATTACHMENT_ROOT: &str = "agenteam_files/mail-attachments";
const MAX_CONCURRENT: usize = 2;
const QUEUE_WAIT: Duration = Duration::from_secs(30);
const MAX_TERMS: usize = 10;
const MAX_TERM_CHARS: usize = 100;
const MAX_LIMIT: usize = 100;

fn service() -> Option<&'static MailService> {
    crate::mail_service::app::global().map(|app| &app.service)
}

fn slots() -> &'static Semaphore {
    static SLOTS: OnceLock<Semaphore> = OnceLock::new();
    SLOTS.get_or_init(|| Semaphore::new(MAX_CONCURRENT))
}

// ------------------------------------------------------------------ requests

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AccountsBody {
    sidecar_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SearchBody {
    sidecar_id: String,
    account: Option<String>,
    mailbox: Option<String>,
    since_ms: Option<i64>,
    unseen_only: Option<bool>,
    terms: Option<Vec<String>>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReadBody {
    sidecar_id: String,
    account: String,
    mailbox: Option<String>,
    uid: u32,
    uid_validity: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AttachmentBody {
    sidecar_id: String,
    account: String,
    mailbox: Option<String>,
    uid: u32,
    uid_validity: Option<u32>,
    index: usize,
}

/// No sender, recipient or target-account field exists: the draft goes to the
/// original's own account and its reply address.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DraftReplyBody {
    sidecar_id: String,
    account: String,
    mailbox: Option<String>,
    uid: u32,
    uid_validity: u32,
    body: String,
    cc: Option<Vec<String>>,
}

// -------------------------------------------------------------------- caller

/// Operation tier for Plan AAB + Phase 2 Plan AAA access enforcement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MailOperation {
    /// Pure read-only routes: `accounts`, `search`, `read`.
    ReadOnly,
    /// Saving an attachment: unrestricted on desktop; safe-whitelist-only when
    /// enabled in authorized 1v1 private IM, same-team 1-hop delegation, or
    /// fingerprint-authorized scheduled Tasks.
    Attachment,
    /// Saving a reply draft: permanently restricted to direct desktop chat.
    DraftReply,
}

/// Live on-disk state of a scheduled Task resolved directly by Rust `TaskStore`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ResolvedTaskFingerprint {
    pub(super) workspace_id: String,
    pub(super) workspace_path: PathBuf,
    pub(super) current_task_md_sha256: Option<String>,
}

/// Admitted caller facts returned by [`admit_caller`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct AdmittedCaller {
    pub(super) workspace: PathBuf,
    pub(super) safe_attachment_only: bool,
    pub(super) turn_key: String,
}

/// Why a caller is refused.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum CallerRefusal {
    NoSidecar,
    NotAttendedDesktop,
    NotBornOnDesktop,
    Denied(&'static str),
    DesktopOnlyAction,
    AttachmentNotAllowed,
    TaskAuthorizationStale,
    TaskRequiresBuiltinRuntime,
}

fn hashes_match_constant_time(expected_hex: &str, actual_hex: &str) -> bool {
    expected_hex.len() == 64
        && actual_hex.len() == 64
        && crate::external_cli::constant_time_eq(expected_hex.as_bytes(), actual_hex.as_bytes())
}

fn turn_key_for(source: &crate::sidecar::SessionProcessSource) -> String {
    match source.active_turn_id.as_deref() {
        Some(tid) if !tid.is_empty() => format!("{}:{}", source.product_session_id, tid),
        _ => source.product_session_id.clone(),
    }
}

/// The authoritative mail admission policy (Plan AAB + Phase 2 Plan AAA),
/// separated from lookups so it can be unit-tested exhaustively without
/// touching OS keychains or IMAP.
pub(super) fn admit_caller(
    source: Option<&crate::sidecar::SessionProcessSource>,
    operation: MailOperation,
    policy: &MailAccessPolicy,
    born_on_desktop: impl FnOnce(&str) -> bool,
    resolve_team_agent_id: impl FnOnce(&Path) -> Option<String>,
    resolve_task: impl FnOnce(&str) -> Option<ResolvedTaskFingerprint>,
) -> Result<AdmittedCaller, CallerRefusal> {
    let source = source.ok_or(CallerRefusal::NoSidecar)?;
    let turn_key = turn_key_for(source);
    if let Some(turn_origin) = source.active_turn_origin {
        match turn_origin {
            TurnOriginKind::Desktop => {
                if !source.is_desktop_turn_attended() {
                    return Err(CallerRefusal::NotAttendedDesktop);
                }
                return Ok(AdmittedCaller {
                    workspace: source.workspace_path.clone(),
                    safe_attachment_only: false,
                    turn_key,
                });
            }
            TurnOriginKind::ImPrivate => {
                if !policy.allow_private_im {
                    return Err(CallerRefusal::Denied("private_im_disabled"));
                }
                return match operation {
                    MailOperation::ReadOnly => Ok(AdmittedCaller {
                        workspace: source.workspace_path.clone(),
                        safe_attachment_only: true,
                        turn_key,
                    }),
                    MailOperation::Attachment => {
                        if !policy.allow_safe_attachments_in_authorized_contexts {
                            return Err(CallerRefusal::AttachmentNotAllowed);
                        }
                        Ok(AdmittedCaller {
                            workspace: source.workspace_path.clone(),
                            safe_attachment_only: true,
                            turn_key,
                        })
                    }
                    MailOperation::DraftReply => Err(CallerRefusal::DesktopOnlyAction),
                };
            }
            TurnOriginKind::SessionInbox => {
                let Some(delegation) = source.active_delegation.as_ref() else {
                    return Err(CallerRefusal::Denied(super::missing_delegation_reason(source.active_turn_id.as_deref())));
                };
                if delegation.hop != 1 {
                    return Err(CallerRefusal::Denied("delegation_hop_limit"));
                }
                if delegation.root_origin == DelegationRootOrigin::ImPrivate
                    && !policy.allow_private_im
                {
                    return Err(CallerRefusal::Denied("private_im_disabled"));
                }
                let Some(target_team) = resolve_team_agent_id(&source.workspace_path) else {
                    return Err(CallerRefusal::Denied("workspace_identity_unresolved"));
                };
                if target_team != delegation.origin_team_agent_id {
                    return Err(CallerRefusal::Denied("caller_not_in_same_team"));
                }
                return match operation {
                    MailOperation::ReadOnly => Ok(AdmittedCaller {
                        workspace: source.workspace_path.clone(),
                        safe_attachment_only: true,
                        turn_key,
                    }),
                    MailOperation::Attachment => {
                        if !policy.allow_safe_attachments_in_authorized_contexts {
                            return Err(CallerRefusal::AttachmentNotAllowed);
                        }
                        Ok(AdmittedCaller {
                            workspace: source.workspace_path.clone(),
                            safe_attachment_only: true,
                            turn_key,
                        })
                    }
                    MailOperation::DraftReply => Err(CallerRefusal::DesktopOnlyAction),
                };
            }
            TurnOriginKind::Automation => {
                let Some(task_id) = source.active_task_id.as_deref() else {
                    return Err(CallerRefusal::Denied("cron_task_not_authorized"));
                };
                let Some(auth) = policy
                    .authorized_tasks
                    .iter()
                    .find(|entry| entry.task_id == task_id)
                else {
                    return Err(CallerRefusal::Denied("cron_task_not_authorized"));
                };
                if !source.is_builtin_runtime {
                    return Err(CallerRefusal::TaskRequiresBuiltinRuntime);
                }
                let Some(live_task) = resolve_task(task_id) else {
                    return Err(CallerRefusal::TaskAuthorizationStale);
                };
                if live_task.workspace_id != auth.workspace_id {
                    return Err(CallerRefusal::Denied("task_workspace_mismatch"));
                }
                let expected_ws = crate::workspace_path::workspace_path_identity_for_access(
                    &live_task.workspace_path.to_string_lossy(),
                );
                let actual_ws = crate::workspace_path::workspace_path_identity_for_access(
                    &source.workspace_path.to_string_lossy(),
                );
                if expected_ws.is_empty() || expected_ws != actual_ws {
                    return Err(CallerRefusal::Denied("task_workspace_mismatch"));
                }
                let Some(current_hash) = live_task.current_task_md_sha256.as_deref() else {
                    return Err(CallerRefusal::TaskAuthorizationStale);
                };
                if !hashes_match_constant_time(&auth.task_md_sha256, current_hash) {
                    return Err(CallerRefusal::TaskAuthorizationStale);
                }
                return match operation {
                    MailOperation::ReadOnly => Ok(AdmittedCaller {
                        workspace: source.workspace_path.clone(),
                        safe_attachment_only: true,
                        turn_key,
                    }),
                    MailOperation::Attachment => {
                        if !auth.allow_safe_attachments {
                            return Err(CallerRefusal::AttachmentNotAllowed);
                        }
                        Ok(AdmittedCaller {
                            workspace: source.workspace_path.clone(),
                            safe_attachment_only: true,
                            turn_key,
                        })
                    }
                    MailOperation::DraftReply => Err(CallerRefusal::DesktopOnlyAction),
                };
            }
            TurnOriginKind::Unknown => return Err(CallerRefusal::Denied("turn_origin_unknown")),
            TurnOriginKind::PeerReview => return Err(CallerRefusal::Denied("peer_review_blocked")),
            TurnOriginKind::ImGroup => {
                return Err(CallerRefusal::Denied("group_chat_blocked"));
            }
        }
    }
    if !source.attended_desktop {
        return Err(CallerRefusal::NotAttendedDesktop);
    }
    if !born_on_desktop(&source.product_session_id) {
        return Err(CallerRefusal::NotBornOnDesktop);
    }
    Ok(AdmittedCaller {
        workspace: source.workspace_path.clone(),
        safe_attachment_only: false,
        turn_key,
    })
}

fn diagnostic(mut value: Value, stage: &str, reason: &str, retryable: bool) -> Value {
    let trace = uuid::Uuid::new_v4().to_string();
    crate::ulog_warn!("[mail] denied trace={} stage={} reason={}", trace, stage, reason);
    value["reason"] = json!(reason);
    value["stage"] = json!(stage);
    value["traceId"] = json!(trace);
    value["retryable"] = json!(retryable);
    value
}

fn read_policy(store: &crate::mail_service::account::MailAccountStore) -> Result<MailAccessPolicy, Value> {
    store.access_policy().map_err(|_| diagnostic(session_required(), "policy", "policy_unreadable", true))
}

fn session_required() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_SESSION_REQUIRED",
        "error": "Mail is available only to a desktop chat Session, or (when explicitly authorized in Plugins > Mail Connector) a 1v1 private IM chat, same-team 1-hop delegation, or fingerprint-authorized scheduled Task.",
        "suggestion": "Run from a desktop chat Session, or authorize access in Plugins > Mail Connector. Group chats, unauthorized Tasks, Goals, cross-team and multi-hop calls are always blocked.",
    })
}

fn desktop_only_action() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_DESKTOP_ONLY_ACTION",
        "error": "This mail action is restricted to direct desktop chat Sessions (or requires enabling safe-whitelist attachments).",
        "suggestion": "Reply drafts are always desktop-only. To save safe attachments (.pdf/.ofd/.png/.jpg/.jpeg) from authorized 1v1 IM / delegation / Tasks, enable safe attachments in Plugins > Mail Connector.",
    })
}

fn task_authorization_stale() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_TASK_AUTHORIZATION_STALE",
        "error": "The scheduled Task's task.md changed since mail authorization was granted, so mail access was automatically revoked.",
        "suggestion": "Review the updated task.md and re-authorize this Task in Plugins > Mail Connector.",
    })
}

fn task_requires_builtin_runtime() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_TASK_BUILTIN_REQUIRED",
        "error": "Scheduled Tasks authorized for mail access must run on the Builtin runtime so unattended tool narrowing can be enforced.",
        "suggestion": "Switch this scheduled Task's runtime to Builtin before using mail.",
    })
}

fn unavailable() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_UNAVAILABLE",
        "error": "The mail connector is unavailable.",
        "suggestion": "Restart AgenTeam and retry.",
    })
}

async fn resolve_live_task_fingerprint(task_id: &str) -> Option<ResolvedTaskFingerprint> {
    let store = crate::task::get_task_store()?;
    let task = store.get_task_snapshot(task_id).await?;
    spawn_blocking(move || {
        crate::mail_service::commands::eligible_runtime(&task)
            .then(|| task_fingerprint(store, &task))
    }).await.ok().flatten()
}

fn task_fingerprint(store: &crate::task::TaskStore, task: &crate::task::Task) -> ResolvedTaskFingerprint {
    ResolvedTaskFingerprint {
        workspace_id: task.workspace_id.clone(),
        workspace_path: PathBuf::from(&task.workspace_path),
        current_task_md_sha256: compute_file_sha256_hex(&store.task_md_file_path(&task.id)),
    }
}

/// Resolve the caller's admitted workspace and attachment mode, or the refusal response.
async fn resolve_caller(
    headers: &HeaderMap,
    sidecar_id: &str,
    operation: MailOperation,
) -> Result<AdmittedCaller, Value> {
    let sidecar_id = sidecar_id.trim();
    if sidecar_id.is_empty() {
        return Err(diagnostic(session_required(), "caller", "caller_sidecar_unresolved", false));
    }
    let generation = request_sidecar_generation(headers)
        .map_err(|Json(value)| diagnostic(value, "caller", "generation_unresolved", false))?;
    let sidecars = get_sidecar_state()
        .ok_or_else(|| diagnostic(unavailable(), "caller", "sidecar_unavailable", true))?;
    let source = sidecars
        .lock()
        .map_err(|_| diagnostic(unavailable(), "caller", "sidecar_unavailable", true))?
        .resolve_session_process_source(sidecar_id, generation);
    let app = crate::mail_service::app::global().ok_or_else(|| {
        diagnostic(session_required(), "policy", "policy_unreadable", true)
    })?;
    let policy = read_policy(&app.store)?;
    let live_task_fingerprint = match source.as_ref().and_then(|s| s.active_task_id.as_deref()) {
        Some(task_id) => resolve_live_task_fingerprint(task_id).await,
        None => None,
    };
    admit_caller(
        source.as_ref(),
        operation,
        &policy,
        crate::session_visibility::session_born_on_desktop,
        |ws| {
            crate::im::config_store::project_agent_for_workspace(ws)
                .ok()
                .flatten()
        },
        |_| live_task_fingerprint.clone(),
    )
    .map_err(|refusal| {
        let (value, stage, reason) = match refusal {
            CallerRefusal::AttachmentNotAllowed => (desktop_only_action(), "operation", "attachment_not_allowed"),
            CallerRefusal::DesktopOnlyAction => (desktop_only_action(), "operation", "desktop_only_action"),
            CallerRefusal::TaskAuthorizationStale => (task_authorization_stale(), "task", "task_content_changed"),
            CallerRefusal::TaskRequiresBuiltinRuntime => (task_requires_builtin_runtime(), "task", "task_builtin_required"),
            CallerRefusal::NoSidecar => (session_required(), "caller", "caller_sidecar_unresolved"),
            CallerRefusal::NotAttendedDesktop => (session_required(), "caller", "desktop_unattended"),
            CallerRefusal::NotBornOnDesktop => (session_required(), "caller", "session_origin_blocked"),
            CallerRefusal::Denied(reason) => {
                let stage = if reason == "delegation_dropped_on_delivery" {
                    "delivery"
                } else if source.as_ref().is_some_and(|s| {
                    s.active_turn_origin == Some(TurnOriginKind::SessionInbox) && s.active_delegation.is_none()
                }) {
                    "mint"
                } else {
                    "admission"
                };
                (session_required(), stage, reason)
            }
        };
        let mut error = diagnostic(value, stage, reason, false);
        if matches!(reason, "cron_task_not_authorized" | "task_content_changed") {
            if let Some(id) = source.as_ref().and_then(|s| s.active_task_id.as_deref()) {
                error["taskId"] = json!(id);
            }
        }
        error
    })
}

type TurnCounts = HashMap<String, (usize, std::time::Instant)>;

fn safe_attachment_turn_counts() -> &'static Mutex<TurnCounts> {
    static COUNTS: OnceLock<Mutex<TurnCounts>> = OnceLock::new();
    COUNTS.get_or_init(Default::default)
}

struct TurnAttachmentReservation {
    turn_key: String,
    committed: bool,
}

impl TurnAttachmentReservation {
    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for TurnAttachmentReservation {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let mut guard = safe_attachment_turn_counts()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((count, _)) = guard.get_mut(&self.turn_key) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                guard.remove(&self.turn_key);
            }
        }
    }
}

fn reserve_turn_attachment_slot(turn_key: &str) -> MailResult<TurnAttachmentReservation> {
    let mut guard = safe_attachment_turn_counts()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.len() >= 256 && !guard.contains_key(turn_key) {
        if let Some(oldest) = guard.iter().min_by_key(|(_, (_, at))| *at).map(|(key, _)| key.clone()) {
            guard.remove(&oldest);
        }
    }
    let now = std::time::Instant::now();
    let (count, last_used) = guard.entry(turn_key.to_string()).or_insert((0, now));
    *last_used = now;
    if *count >= MAX_SAFE_ATTACHMENTS_PER_TURN {
        return Err(MailError::new(
            MailErrorCode::InvalidRequest,
            "per-turn safe attachment limit reached",
        ));
    }
    *count += 1;
    Ok(TurnAttachmentReservation {
        turn_key: turn_key.to_string(),
        committed: false,
    })
}

// ------------------------------------------------------------------ handling

fn mail_error(error: &MailError) -> Value {
    json!({
        "ok": false,
        "code": error.code.as_str(),
        "error": error.detail,
        "suggestion": suggestion(error.code),
    })
}

fn suggestion(code: MailErrorCode) -> &'static str {
    match code {
        MailErrorCode::AuthFailed | MailErrorCode::CredentialInvalid => {
            "Ask the user to re-authorize the account in Plugins > Mail Connector."
        }
        MailErrorCode::ImapDisabled => {
            "Ask the user to enable IMAP in the mailbox's web settings, then retry."
        }
        MailErrorCode::EgressBlocked => {
            "Restricted mode refused this device's exit; ask the user to check the proxy."
        }
        MailErrorCode::KeychainUnavailable => "Ask the user to unlock the system keychain.",
        MailErrorCode::AccountNotFound => "Run `agenteam mail accounts` for the account names.",
        MailErrorCode::MessageNotFound => {
            "Search again: the message is gone or the mailbox was renumbered."
        }
        MailErrorCode::DraftsMailboxNotFound => {
            "The account has no drafts folder; ask the user to check it in their mail client."
        }
        MailErrorCode::Timeout | MailErrorCode::NetworkUnreachable | MailErrorCode::RateLimited => {
            "Retry later."
        }
        _ => "Check the request and retry.",
    }
}

/// Wait for a slot (at most two mail operations at once), then run `work` on a
/// blocking thread: the kernel is synchronous and its egress check may block.
async fn run<T: serde::Serialize + Send + 'static>(
    work: impl FnOnce(&'static MailService) -> MailResult<T> + Send + 'static,
) -> Value {
    let Some(service) = service() else {
        return unavailable();
    };
    let Ok(Ok(_slot)) = tokio::time::timeout(QUEUE_WAIT, slots().acquire()).await else {
        return mail_error(&MailError::new(
            MailErrorCode::Timeout,
            "too many mail operations are already running",
        ));
    };
    match spawn_blocking(move || work(service)).await {
        Ok(Ok(value)) => json!({ "ok": true, "data": value }),
        Ok(Err(error)) => mail_error(&error),
        Err(_) => unavailable(),
    }
}

fn invalid(detail: &'static str) -> Value {
    mail_error(&MailError::new(MailErrorCode::InvalidRequest, detail))
}

pub(super) fn validate_terms(terms: &[String]) -> Result<(), Value> {
    if terms.len() > MAX_TERMS {
        return Err(invalid("at most 10 search terms"));
    }
    if terms.iter().any(|t| {
        t.trim().is_empty() || t.chars().count() > MAX_TERM_CHARS || t.chars().any(char::is_control)
    }) {
        return Err(invalid("search terms must be 1-100 printable characters"));
    }
    Ok(())
}

pub(super) async fn accounts(
    headers: HeaderMap,
    Json(body): Json<AccountsBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly).await {
        return no_store_json(value);
    }
    no_store_json(run(|service| service.accounts()).await)
}

pub(super) async fn search(
    headers: HeaderMap,
    Json(body): Json<SearchBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly).await {
        return no_store_json(value);
    }
    let terms = body.terms.unwrap_or_default();
    if let Err(value) = validate_terms(&terms) {
        return no_store_json(value);
    }
    if body
        .limit
        .is_some_and(|limit| !(1..=MAX_LIMIT).contains(&limit))
    {
        return no_store_json(invalid("limit must be from 1 to 100"));
    }
    let request = SearchRequest {
        account: body.account,
        mailbox: body.mailbox,
        since_ms: body.since_ms,
        unseen_only: body.unseen_only.unwrap_or(false),
        terms,
        limit: body.limit,
    };
    no_store_json(run(move |service| service.search(&request)).await)
}

pub(super) async fn read(
    headers: HeaderMap,
    Json(body): Json<ReadBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly).await {
        return no_store_json(value);
    }
    no_store_json(
        run(move |service| {
            service.read(
                &body.account,
                body.mailbox.as_deref(),
                body.uid,
                body.uid_validity,
            )
        })
        .await,
    )
}

/// Writes beneath `<workspace>/agenteam_files/mail-attachments` with the
/// workspace no-follow writer: a symlink planted anywhere under the folder
/// cannot redirect the write outside the workspace. When `safe_only_turn_key`
/// is `Some(...)`, enforces Plan AAA safe attachment whitelist + magic byte +
/// bounded `.ofd` validation + per-turn cap BEFORE writing a single byte.
pub(crate) struct WorkspaceAttachmentSink {
    pub(crate) workspace: PathBuf,
    pub(crate) safe_only_turn_key: Option<String>,
}

impl AttachmentSink for WorkspaceAttachmentSink {
    fn create_new(&self, relative: &Path, contents: &[u8]) -> MailResult<Option<PathBuf>> {
        let reservation = if let Some(turn_key) = self.safe_only_turn_key.as_deref() {
            validate_safe_attachment(relative, contents)?;
            Some(reserve_turn_attachment_slot(turn_key)?)
        } else {
            None
        };
        let relative = Path::new(ATTACHMENT_ROOT).join(relative);
        let relative = relative.to_str().ok_or(MailError::new(
            MailErrorCode::InvalidRequest,
            "the attachment name cannot be stored",
        ))?;
        match create_workspace_file_no_follow(&self.workspace, relative, contents) {
            Ok(path) => {
                if let Some(reservation) = reservation {
                    reservation.commit();
                }
                Ok(Some(path))
            }
            Err(error) if error == WORKSPACE_FILE_EXISTS => Ok(None),
            Err(_) => Err(MailError::new(
                MailErrorCode::Internal,
                "the attachment could not be written inside the workspace",
            )),
        }
    }
}

pub(super) async fn attachment(
    headers: HeaderMap,
    Json(body): Json<AttachmentBody>,
) -> (HeaderMap, Json<Value>) {
    let admitted = match resolve_caller(&headers, &body.sidecar_id, MailOperation::Attachment).await {
        Ok(admitted) => admitted,
        Err(value) => return no_store_json(value),
    };
    let sink = WorkspaceAttachmentSink {
        workspace: admitted.workspace,
        safe_only_turn_key: admitted.safe_attachment_only.then_some(admitted.turn_key),
    };
    no_store_json(
        run(move |service| {
            service.save_attachment(
                &body.account,
                body.mailbox.as_deref(),
                body.uid,
                body.uid_validity,
                body.index,
                &sink,
            )
        })
        .await,
    )
}

pub(super) async fn draft_reply(
    headers: HeaderMap,
    Json(body): Json<DraftReplyBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::DraftReply).await {
        return no_store_json(value);
    }
    let request = DraftRequest {
        account: body.account,
        mailbox: body.mailbox,
        uid: body.uid,
        uid_validity: Some(body.uid_validity),
        body: body.body,
        cc: body.cc.unwrap_or_default(),
    };
    no_store_json(run(move |service| service.draft_reply(&request)).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sidecar::SessionProcessSource;

    #[test]
    fn attachment_pressure_preserves_recent_turn_limit() {
        for i in 0..256 {
            reserve_turn_attachment_slot(&format!("old-{i}")).unwrap().commit();
        }
        for (_, at) in safe_attachment_turn_counts().lock().unwrap().values_mut() {
            *at -= Duration::from_secs(1);
        }
        for _ in 0..MAX_SAFE_ATTACHMENTS_PER_TURN {
            reserve_turn_attachment_slot("active-mail").unwrap().commit();
        }
        reserve_turn_attachment_slot("new-mail").unwrap().commit();
        assert!(reserve_turn_attachment_slot("active-mail").is_err());
        assert!(safe_attachment_turn_counts().lock().unwrap().len() <= 256);
    }

    #[tokio::test]
    async fn canonical_workspace_mail_delegation_round_trip() {
        use crate::im::config_store::project_agent_from_file;
        use crate::inbox::PendingInboxMessage;
        use crate::mail_service::account::{MailAccountStore, MailAuthorizedTask};
        use crate::mail_service::vault::MemoryVault;
        use crate::management_api::mint_delegation_provenance_for_caller as mint;
        use crate::session_activity::ActivityReport::{Complete, Running};
        use crate::sidecar::{SidecarManager, SidecarOwner};
        use crate::task::TaskStore;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("团队");
        let other = dir.path().join("other");
        std::fs::create_dir(&ws).unwrap();
        std::fs::create_dir(&other).unwrap();
        let projects = dir.path().join("projects.json");
        let ws = std::fs::canonicalize(ws).unwrap();
        let other = std::fs::canonicalize(other).unwrap();
        let plain = crate::workspace_path::normalize_workspace_path_identity(&ws.to_string_lossy());
        std::fs::write(&projects, json!([
            {"id":"p1", "agentId":"a1", "path":plain},
            {"id":"p2", "agentId":"a2", "path":other}
        ]).to_string()).unwrap();
        let lookup = |path: &Path| project_agent_from_file(&projects, path);
        let sessions = json!([
            {"id":"root", "origin":{"kind":"desktop"}, "cronTaskId":"old"},
            {"id":"helper", "origin":{"kind":"desktop"}, "cronTaskId":"old"}
        ]).to_string();
        let born = |id: &str| crate::session_visibility::session_born_on_desktop_from_json(id, &sessions);
        assert!(born("root") && born("helper"));
        let config = dir.path().join("config.json");
        let store = MailAccountStore::new(config.clone(), std::sync::Arc::new(MemoryVault::default()));
        std::fs::write(&config, "{").unwrap();
        assert_eq!(read_policy(&store).unwrap_err()["reason"], "policy_unreadable");
        std::fs::write(&config, r#"{"mailAccessPolicy":{"allowPrivateIm":true,"allowSameTeamDelegation":true}}"#).unwrap();
        let mut allowed = read_policy(&store).unwrap();

        let tasks = TaskStore::with_test_docs_root(dir.path().into());
        let row = tasks.create_direct(serde_json::from_value(json!({
            "name":"mail", "workspaceId":"p1", "workspacePath":plain,
            "taskMdContent":"check", "executionMode":"once", "executor":"agent"
        })).unwrap()).await.unwrap();
        let fp = task_fingerprint(&tasks, &tasks.get_task_snapshot(&row.id).await.unwrap());
        allowed.authorized_tasks.push(MailAuthorizedTask {
            task_id: row.id.clone(), workspace_id: "p1".into(),
            task_md_sha256: fp.current_task_md_sha256.clone().unwrap(),
            authorized_at_ms: 1, allow_safe_attachments: false,
        });
        let mut manager = SidecarManager::new();
        let tab = SidecarOwner::Tab("tab".into());
        manager.insert_test_ready_frontend_sidecar("root", 32111, tab.clone());
        manager.get_session_sidecar_mut("root").unwrap().workspace_path = ws.clone();
        let root = manager.test_activity_token("root");
        let generation = manager.generation_for("root").unwrap();
        let request = || PendingInboxMessage::new_request(
            "root".into(), "Root".into(), "helper".into(), "read".into(), false,
        );
        for (index, origin) in [TurnOriginKind::Desktop, TurnOriginKind::Desktop, TurnOriginKind::ImPrivate]
            .into_iter().enumerate()
        {
            if index == 1 {
                manager.get_session_sidecar_mut("root").unwrap().owners =
                    [SidecarOwner::BackgroundCompletion("bg".into())].into_iter().collect();
            }
            assert!(manager.report_session_activity_with_context(&root, Running, Some(origin), Some("root-turn")));
            let caller = manager.resolve_session_process_source("root", generation).unwrap();
            let msg = request();
            let grant = mint(&msg, Some(&caller), born, lookup).unwrap();
            assert_eq!(crate::management_api::missing_delegation_reason(Some(&msg.message_id)),
                "delegation_dropped_on_delivery");
            if index == 0 {
                manager.insert_test_ready_frontend_sidecar("helper", 32112, tab.clone());
                manager.get_session_sidecar_mut("helper").unwrap().workspace_path = ws.clone();
            }
            let helper = manager.test_activity_token("helper");
            let gen_id = manager.generation_for("helper").unwrap();
            let inbox = Some(TurnOriginKind::SessionInbox);
            if index == 2 {
                assert!(manager.report_session_activity_with_context(&helper, Running, inbox, Some("busy")));
            }
            assert!(manager.register_session_delegation("helper", gen_id, msg.message_id.clone(), grant));
            if index == 2 {
                let busy = manager.resolve_session_process_source("helper", gen_id).unwrap();
                assert!(admit_caller(Some(&busy), MailOperation::ReadOnly, &allowed, born, lookup, no_task).is_err());
                assert!(manager.report_session_activity_with_context(&helper, Complete, None, Some("busy")));
            }
            let turn = Some(msg.message_id.as_str());
            assert!(manager.report_session_activity_with_context(&helper, Running, inbox, turn));
            let target = manager.resolve_session_process_source("helper", gen_id).unwrap();
            let admitted = admit_caller(Some(&target), MailOperation::ReadOnly, &allowed, born, lookup, no_task).unwrap();
            assert_eq!(admitted.workspace, std::fs::canonicalize(&ws).unwrap());
            let mut second = request();
            second.from_session_id = Some("helper".into());
            assert!(mint(&second, Some(&target), born, lookup).is_none());
            manager.get_session_sidecar_mut("helper").unwrap().workspace_path = other.clone();
            let cross = manager.resolve_session_process_source("helper", gen_id).unwrap();
            assert_eq!(admit_caller(Some(&cross), MailOperation::ReadOnly, &allowed, born, lookup, no_task),
                Err(CallerRefusal::Denied("caller_not_in_same_team")));
            manager.get_session_sidecar_mut("helper").unwrap().workspace_path = ws.clone();
            assert!(manager.report_session_activity_with_context(&helper, Complete, None, turn));
        }
        manager.get_session_sidecar_mut("root").unwrap().owners =
            [tab, SidecarOwner::Task(row.id.clone())].into_iter().collect();
        for origin in [TurnOriginKind::Desktop, TurnOriginKind::ImGroup, TurnOriginKind::Automation] {
            assert!(manager.report_session_activity_with_context(&root, Running, Some(origin), Some("shared")));
            let shared = manager.resolve_session_process_source("root", generation).unwrap();
            let denied = request();
            assert!(mint(&denied, Some(&shared), born, lookup).is_none());
            if origin == TurnOriginKind::ImGroup {
                assert_eq!(crate::management_api::missing_delegation_reason(Some(&denied.message_id)),
                    "group_chat_blocked");
            }
            let result = admit_caller(Some(&shared), MailOperation::ReadOnly, &allowed, born, lookup,
                |id| { assert_eq!(id, row.id); Some(fp.clone()) });
            assert_eq!(result.is_ok(), origin == TurnOriginKind::Automation);
        }
    }

    fn source(attended: bool) -> SessionProcessSource {
        SessionProcessSource {
            product_session_id: "s-1".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: true,
            attended_desktop: attended,
            background_desktop_completion: false,
            active_turn_origin: None,
            active_delegation: None,
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: None,
        }
    }

    fn policy(
        allow_private_im: bool,
        allow_same_team_delegation: bool,
        allow_safe_attachments: bool,
    ) -> MailAccessPolicy {
        MailAccessPolicy {
            allow_private_im,
            allow_same_team_delegation,
            allow_safe_attachments_in_authorized_contexts: allow_safe_attachments,
            authorized_tasks: vec![],
        }
    }

    fn same_team(_: &Path) -> Option<String> {
        Some("team-butler".into())
    }

    fn no_task(_: &str) -> Option<ResolvedTaskFingerprint> {
        None
    }

    #[test]
    fn only_an_attended_desktop_born_session_is_admitted() {
        let off = MailAccessPolicy::default();
        assert_eq!(
            admit_caller(Some(&source(true)), MailOperation::ReadOnly, &off, |_| true, same_team, no_task)
                .map(|a| (a.workspace, a.safe_attachment_only)),
            Ok((PathBuf::from("/ws"), false))
        );
        assert_eq!(
            admit_caller(None, MailOperation::ReadOnly, &off, |_| true, same_team, no_task),
            Err(CallerRefusal::NoSidecar)
        );
        assert_eq!(
            admit_caller(Some(&source(false)), MailOperation::ReadOnly, &off, |_| true, same_team, no_task),
            Err(CallerRefusal::NotAttendedDesktop)
        );
        assert_eq!(
            admit_caller(
                Some(&source(true)),
                MailOperation::ReadOnly,
                &off,
                |id| {
                    assert_eq!(id, "s-1");
                    false
                },
                same_team,
                no_task
            ),
            Err(CallerRefusal::NotBornOnDesktop),
            "an IM or automation Session opened in a Tab is still refused when no desktop turn is active"
        );
    }

    #[test]
    fn turn_origin_admits_desktop_turn_on_channel_bound_session_and_blocks_non_desktop_when_policy_off() {
        let off = MailAccessPolicy::default();

        // A channel-born session with only a desktop owner and
        // an active interactive desktop turn -> ADMITTED for all 3 operation tiers.
        let channel_bound_desktop_turn = SessionProcessSource {
            product_session_id: "s-main-agent".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: true,
            attended_desktop: true,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::Desktop),
            active_delegation: None,
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: Some("t-desktop".into()),
        };
        for op in [MailOperation::ReadOnly, MailOperation::Attachment, MailOperation::DraftReply] {
            let admitted = admit_caller(
                Some(&channel_bound_desktop_turn),
                op,
                &off,
                |_| false,
                same_team,
                no_task,
            )
            .expect("desktop interactive turn on IM-bound session must be admitted");
            assert_eq!(admitted.workspace, PathBuf::from("/ws"));
            assert!(!admitted.safe_attachment_only);
        }

        // Headless non-interactive process even if claiming Desktop -> REFUSED.
        let headless_desktop = SessionProcessSource {
            interactive: false,
            attended_desktop: false,
            ..channel_bound_desktop_turn.clone()
        };
        assert_eq!(
            admit_caller(Some(&headless_desktop), MailOperation::ReadOnly, &off, |_| true, same_team, no_task),
            Err(CallerRefusal::NotAttendedDesktop)
        );

        // Without provenance or an authorization, non-desktop turns are refused.
        for blocked_origin in [
            TurnOriginKind::ImGroup,
            TurnOriginKind::ImPrivate,
            TurnOriginKind::Automation,
            TurnOriginKind::SessionInbox,
            TurnOriginKind::Unknown,
        ] {
            let non_desktop_turn = SessionProcessSource {
                product_session_id: "s-desktop".into(),
                workspace_path: PathBuf::from("/ws"),
                interactive: true,
                attended_desktop: true,
            background_desktop_completion: false,
                active_turn_origin: Some(blocked_origin),
                active_delegation: None,
                is_builtin_runtime: true,
                active_task_id: None,
                active_turn_id: None,
            };
            assert_eq!(
                admit_caller(Some(&non_desktop_turn), MailOperation::ReadOnly, &off, |_| true, same_team, no_task),
                Err(CallerRefusal::Denied(match blocked_origin {
                    TurnOriginKind::ImGroup => "group_chat_blocked",
                    TurnOriginKind::ImPrivate => "private_im_disabled",
                    TurnOriginKind::Automation => "cron_task_not_authorized",
                    TurnOriginKind::SessionInbox => "delegation_not_minted_origin_unknown",
                    _ => "turn_origin_unknown",
                })),
                "non-desktop turn {:?} must be refused when toggles are off",
                blocked_origin
            );
        }
    }

    #[test]
    fn private_im_and_delegation_respect_safe_attachment_toggle_and_block_draft_and_group() {
        let im_readonly = policy(true, false, false);
        let im_with_safe_att = policy(true, false, true);
        let private_turn = SessionProcessSource {
            product_session_id: "s-wechat-dm".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::ImPrivate),
            active_delegation: None,
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: Some("t-im-1".into()),
        };
        assert!(admit_caller(Some(&private_turn), MailOperation::ReadOnly, &im_readonly, |_| false, same_team, no_task).is_ok());
        assert_eq!(
            admit_caller(Some(&private_turn), MailOperation::Attachment, &im_readonly, |_| false, same_team, no_task),
            Err(CallerRefusal::AttachmentNotAllowed),
            "attachment must be refused when safe attachment toggle is off"
        );
        let att_admitted = admit_caller(
            Some(&private_turn),
            MailOperation::Attachment,
            &im_with_safe_att,
            |_| false,
            same_team,
            no_task,
        )
        .expect("safe attachment allowed when toggle is on");
        assert!(att_admitted.safe_attachment_only);
        assert_eq!(
            admit_caller(Some(&private_turn), MailOperation::DraftReply, &im_with_safe_att, |_| false, same_team, no_task),
            Err(CallerRefusal::DesktopOnlyAction),
            "draft-reply must always remain desktop-only"
        );

        let group_turn = SessionProcessSource {
            active_turn_origin: Some(TurnOriginKind::ImGroup),
            ..private_turn
        };
        let all_on = policy(true, true, true);
        for op in [MailOperation::ReadOnly, MailOperation::Attachment, MailOperation::DraftReply] {
            assert_eq!(
                admit_caller(Some(&group_turn), op, &all_on, |_| true, same_team, no_task),
                Err(CallerRefusal::Denied("group_chat_blocked")),
                "group IM must stay hard-blocked even when all toggles are enabled"
            );
        }
    }

    #[test]
    fn same_team_one_hop_delegation_enforces_interlock_team_match_hop_and_safe_attachments() {
        use crate::session_activity::DelegationProvenance;

        let desktop_delegated = SessionProcessSource {
            product_session_id: "s-mail-helper".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: Some("msg-del-1".into()),
        };

        let del_only = policy(false, true, false);
        assert!(admit_caller(Some(&desktop_delegated), MailOperation::ReadOnly,
            &MailAccessPolicy::default(), |_| false, same_team, no_task).is_ok());
        assert!(admit_caller(Some(&desktop_delegated), MailOperation::ReadOnly, &del_only, |_| false, same_team, no_task).is_ok());
        assert_eq!(
            admit_caller(Some(&desktop_delegated), MailOperation::Attachment, &del_only, |_| false, same_team, no_task),
            Err(CallerRefusal::AttachmentNotAllowed)
        );
        let del_with_att = policy(false, true, true);
        assert!(
            admit_caller(Some(&desktop_delegated), MailOperation::Attachment, &del_with_att, |_| false, same_team, no_task)
                .unwrap()
                .safe_attachment_only
        );
        assert_eq!(
            admit_caller(Some(&desktop_delegated), MailOperation::DraftReply, &del_with_att, |_| false, same_team, no_task),
            Err(CallerRefusal::DesktopOnlyAction)
        );

        // Cross-team target -> refused even with all toggles on.
        let all_on = policy(true, true, true);
        assert_eq!(
            admit_caller(
                Some(&desktop_delegated),
                MailOperation::ReadOnly,
                &all_on,
                |_| false,
                |_| Some("team-other".into()),
                no_task
            ),
            Err(CallerRefusal::Denied("caller_not_in_same_team"))
        );

        // Multi-hop (hop >= 2) -> refused.
        let two_hop = SessionProcessSource {
            active_delegation: Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 2,
            }),
            ..desktop_delegated.clone()
        };
        assert_eq!(
            admit_caller(Some(&two_hop), MailOperation::ReadOnly, &all_on, |_| false, same_team, no_task),
            Err(CallerRefusal::Denied("delegation_hop_limit"))
        );

        // Private IM-rooted delegation requires allowPrivateIm even when the legacy flag is set.
        let im_delegated = SessionProcessSource {
            active_delegation: Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::ImPrivate,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
            ..desktop_delegated
        };
        assert_eq!(
            admit_caller(Some(&im_delegated), MailOperation::ReadOnly, &del_only, |_| false, same_team, no_task),
            Err(CallerRefusal::Denied("private_im_disabled")),
            "closing allowPrivateIm must interlock-block IM-rooted 1-hop delegation"
        );
        assert!(admit_caller(Some(&im_delegated), MailOperation::ReadOnly,
            &policy(true, false, false), |_| false, same_team, no_task).is_ok());
        assert!(admit_caller(Some(&im_delegated), MailOperation::ReadOnly, &all_on, |_| false, same_team, no_task).is_ok());
        assert!(
            admit_caller(Some(&im_delegated), MailOperation::Attachment, &all_on, |_| false, same_team, no_task)
                .unwrap()
                .safe_attachment_only
        );
        assert_eq!(
            admit_caller(Some(&im_delegated), MailOperation::DraftReply, &all_on, |_| false, same_team, no_task),
            Err(CallerRefusal::DesktopOnlyAction)
        );
    }

    #[test]
    fn scheduled_task_fingerprint_authorization_enforces_hash_workspace_builtin_and_draft_block() {
        use crate::mail_service::account::MailAuthorizedTask;

        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path().join("team-ws");
        std::fs::create_dir_all(&ws).unwrap();
        let task_md = dir.path().join("task.md");
        std::fs::write(&task_md, "Check invoices and save PDF/OFD attachments.").unwrap();
        let initial_hash = compute_file_sha256_hex(&task_md).unwrap();

        let policy_with_task = MailAccessPolicy {
            allow_private_im: false,
            allow_same_team_delegation: false,
            allow_safe_attachments_in_authorized_contexts: false,
            authorized_tasks: vec![MailAuthorizedTask {
                task_id: "task-invoice".into(),
                workspace_id: "ws-invoice".into(),
                task_md_sha256: initial_hash.clone(),
                allow_safe_attachments: true,
                authorized_at_ms: 1000,
            }],
        };

        let task_source = SessionProcessSource {
            product_session_id: "s-task".into(),
            workspace_path: ws.clone(),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::Automation),
            active_delegation: None,
            is_builtin_runtime: true,
            active_task_id: Some("task-invoice".into()),
            active_turn_id: Some("turn-task-1".into()),
        };

        let resolve_ok = |id: &str| {
            assert_eq!(id, "task-invoice");
            Some(ResolvedTaskFingerprint {
                workspace_id: "ws-invoice".into(),
                workspace_path: ws.clone(),
                current_task_md_sha256: compute_file_sha256_hex(&task_md),
            })
        };

        // 1. Authorized Builtin Task -> ReadOnly & safe Attachment admitted, DraftReply refused.
        let mut text_only = policy_with_task.clone();
        text_only.authorized_tasks[0].allow_safe_attachments = false;
        assert_eq!(
            admit_caller(Some(&task_source), MailOperation::Attachment, &text_only, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::AttachmentNotAllowed)
        );
        assert!(admit_caller(Some(&task_source), MailOperation::ReadOnly, &policy_with_task, |_| false, same_team, resolve_ok).is_ok());
        assert!(
            admit_caller(Some(&task_source), MailOperation::Attachment, &policy_with_task, |_| false, same_team, resolve_ok)
                .unwrap()
                .safe_attachment_only
        );
        assert_eq!(
            admit_caller(Some(&task_source), MailOperation::DraftReply, &policy_with_task, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::DesktopOnlyAction)
        );

        // 2. External runtime scheduled Task -> fail-closed TaskRequiresBuiltinRuntime.
        let external_task = SessionProcessSource {
            is_builtin_runtime: false,
            ..task_source.clone()
        };
        assert_eq!(
            admit_caller(Some(&external_task), MailOperation::ReadOnly, &policy_with_task, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::TaskRequiresBuiltinRuntime)
        );

        // 3. Cross-task / cross-workspace cannot borrow authorization.
        let other_task = SessionProcessSource {
            active_task_id: Some("task-other".into()),
            ..task_source.clone()
        };
        assert_eq!(
            admit_caller(Some(&other_task), MailOperation::ReadOnly, &policy_with_task, |_| false, same_team, no_task),
            Err(CallerRefusal::Denied("cron_task_not_authorized"))
        );
        let cross_ws = SessionProcessSource {
            workspace_path: dir.path().join("other-ws"),
            ..task_source.clone()
        };
        assert_eq!(
            admit_caller(Some(&cross_ws), MailOperation::ReadOnly, &policy_with_task, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::Denied("task_workspace_mismatch"))
        );

        // 4. Modify task.md by 1 byte -> immediately returns TaskAuthorizationStale!
        std::fs::write(&task_md, "Check invoices and save PDF/OFD attachments!").unwrap();
        assert_eq!(
            admit_caller(Some(&task_source), MailOperation::ReadOnly, &policy_with_task, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::TaskAuthorizationStale)
        );

        // 5. Revoked task (empty authorized_tasks) -> immediately refused.
        let revoked_policy = MailAccessPolicy::default();
        assert_eq!(
            admit_caller(Some(&task_source), MailOperation::ReadOnly, &revoked_policy, |_| false, same_team, resolve_ok),
            Err(CallerRefusal::Denied("cron_task_not_authorized"))
        );
    }

    #[test]
    fn mint_delegation_blocks_two_hop_group_automation_and_external_cli() {
        use crate::inbox::{InboxSourceKind, PendingInboxMessage};
        use crate::management_api::mint_delegation_provenance_for_caller;
        use crate::session_activity::DelegationProvenance;

        let req = PendingInboxMessage::new_request(
            "s-boss".into(),
            "Boss".into(),
            "s-helper".into(),
            "check mail".into(),
            true,
        );
        let desktop_caller = SessionProcessSource {
            product_session_id: "s-boss".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: true,
            attended_desktop: true,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::Desktop),
            active_delegation: None,
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: None,
        };
        // Desktop -> hop 1 minted.
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&desktop_caller), |_| false, same_team),
            Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            })
        );
        // 1v1 Private IM -> hop 1 minted with ImPrivate root.
        let private_caller = SessionProcessSource {
            interactive: false,
            active_turn_origin: Some(TurnOriginKind::ImPrivate),
            ..desktop_caller.clone()
        };
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&private_caller), |_| false, same_team),
            Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::ImPrivate,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            })
        );
        // Already delegated caller (hop 1) -> refuses 2nd hop!
        let hop1_caller = SessionProcessSource {
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
            ..desktop_caller.clone()
        };
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&hop1_caller), |_| false, same_team),
            None
        );
        // Group IM, Automation, Unknown -> never mints delegation.
        for blocked in [
            TurnOriginKind::ImGroup,
            TurnOriginKind::Automation,
            TurnOriginKind::Unknown,
        ] {
            let blocked_caller = SessionProcessSource {
                active_turn_origin: Some(blocked),
                ..desktop_caller.clone()
            };
            assert_eq!(
                mint_delegation_provenance_for_caller(&req, Some(&blocked_caller), |_| true, same_team),
                None,
                "{blocked:?} caller must never mint mail delegation"
            );
        }
        // External CLI or forged from_session_id -> never mints delegation.
        let mut ext_req = req.clone();
        ext_req.source_kind = InboxSourceKind::ExternalCli;
        assert_eq!(
            mint_delegation_provenance_for_caller(&ext_req, Some(&desktop_caller), |_| true, same_team),
            None
        );
        let mut forged = req;
        forged.from_session_id = Some("s-other".into());
        assert_eq!(
            mint_delegation_provenance_for_caller(&forged, Some(&desktop_caller), |_| true, same_team),
            None
        );
    }

    #[test]
    fn background_completion_desktop_turn_mints_same_team_delegation_and_admits_target_and_direct_mail()
    {
        use crate::inbox::{InboxSourceKind, PendingInboxMessage};
        use crate::management_api::mint_delegation_provenance_for_caller;
        use crate::session_activity::DelegationProvenance;

        let req = PendingInboxMessage::new_request(
            "s-coordinator".into(),
            "Coordinator".into(),
            "s-mail-helper".into(),
            "check inbox".into(),
            true,
        );

        // Upstream desktop turn detached from Tab and finishing headlessly via
        // BackgroundCompletion (zero Task/Goal/Agent owners):
        let bg_desktop_caller = SessionProcessSource {
            product_session_id: "s-coordinator".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: true,
            active_turn_origin: Some(TurnOriginKind::Desktop),
            active_delegation: None,
            is_builtin_runtime: false, // e.g. Antigravity / Codex / Claude Code external runtime
            active_task_id: None,
            active_turn_id: Some("turn-bg-1".into()),
        };

        // 1. Mints Desktop hop-1 delegation even when session was NOT born on desktop
        //    (e.g. IM-bound coordinator answering a desktop message).
        let minted = mint_delegation_provenance_for_caller(
            &req,
            Some(&bg_desktop_caller),
            |_| false,
            same_team,
        )
        .expect("background desktop completion turn must mint Desktop hop-1 delegation");
        assert_eq!(
            minted,
            DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }
        );

        // 2. Target SessionInbox turn registered with this delegation is admitted for
        //    ReadOnly when allow_same_team_delegation=true (regardless of allow_private_im),
        //    also admitted with the legacy flag off, and never allowed DraftReply.
        let target_inbox_turn = SessionProcessSource {
            product_session_id: "s-mail-helper".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(minted.clone()),
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: Some(req.message_id.clone()),
        };
        for allow_private_im in [false, true] {
            let pol = policy(allow_private_im, true, false);
            assert!(
                admit_caller(
                    Some(&target_inbox_turn),
                    MailOperation::ReadOnly,
                    &pol,
                    |_| false,
                    same_team,
                    no_task,
                )
                .is_ok(),
                "Desktop-rooted 1-hop delegation must not depend on allow_private_im={allow_private_im}"
            );
            assert_eq!(
                admit_caller(
                    Some(&target_inbox_turn),
                    MailOperation::DraftReply,
                    &pol,
                    |_| false,
                    same_team,
                    no_task,
                ),
                Err(CallerRefusal::DesktopOnlyAction)
            );
        }
        assert!(
            admit_caller(
                Some(&target_inbox_turn),
                MailOperation::ReadOnly,
                &policy(true, false, false),
                |_| false,
                same_team,
                no_task,
            ).is_ok()
        );

        // 3. Direct mail access on the BackgroundCompletion desktop turn itself is also
        //    admitted (same unified predicate, no P0 blind spot).
        let off = MailAccessPolicy::default();
        for op in [
            MailOperation::ReadOnly,
            MailOperation::Attachment,
            MailOperation::DraftReply,
        ] {
            assert!(admit_caller(
                Some(&bg_desktop_caller),
                op,
                &off,
                |_| false,
                same_team,
                no_task,
            )
            .is_ok());
        }

        // 4. Negative: 2-hop, external CLI, forged sender still refused.
        let hop2_caller = SessionProcessSource {
            active_delegation: Some(minted),
            ..bg_desktop_caller.clone()
        };
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&hop2_caller), |_| true, same_team),
            None
        );
        let mut ext_req = req.clone();
        ext_req.source_kind = InboxSourceKind::ExternalCli;
        assert_eq!(
            mint_delegation_provenance_for_caller(
                &ext_req,
                Some(&bg_desktop_caller),
                |_| true,
                same_team
            ),
            None
        );
        let mut forged = req.clone();
        forged.from_session_id = Some("s-impostor".into());
        assert_eq!(
            mint_delegation_provenance_for_caller(
                &forged,
                Some(&bg_desktop_caller),
                |_| true,
                same_team
            ),
            None
        );

        // 5. Negative: non-Desktop origins (ImGroup, Automation, Unknown, None) are never
        //    treated as Desktop even when background_desktop_completion=true.
        for blocked in [
            Some(TurnOriginKind::ImGroup),
            Some(TurnOriginKind::Automation),
            Some(TurnOriginKind::Unknown),
            None,
        ] {
            let non_desktop = SessionProcessSource {
                active_turn_origin: blocked,
                ..bg_desktop_caller.clone()
            };
            assert_eq!(
                mint_delegation_provenance_for_caller(
                    &req,
                    Some(&non_desktop),
                    |_| true,
                    same_team
                ),
                None,
                "origin {blocked:?} must never mint Desktop delegation via background completion"
            );
        }

        // 6. Negative: ImPrivate retains ImPrivate root (never promoted to Desktop).
        let im_private_bg = SessionProcessSource {
            active_turn_origin: Some(TurnOriginKind::ImPrivate),
            ..bg_desktop_caller.clone()
        };
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&im_private_bg), |_| true, same_team),
            Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::ImPrivate,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            })
        );

        // 7. Negative: shared unattended process (Task/Goal/Agent -> background_desktop_completion=false,
        //    interactive=false) is refused for both mint and direct mail access.
        let shared_unattended = SessionProcessSource {
            background_desktop_completion: false,
            ..bg_desktop_caller
        };
        assert_eq!(
            mint_delegation_provenance_for_caller(
                &req,
                Some(&shared_unattended),
                |_| true,
                same_team
            ),
            None
        );
        assert_eq!(
            admit_caller(
                Some(&shared_unattended),
                MailOperation::ReadOnly,
                &off,
                |_| true,
                same_team,
                no_task,
            ),
            Err(CallerRefusal::NotAttendedDesktop)
        );
    }

    #[test]
    fn access_policy_hot_reloads_from_disk_without_process_restart() {
        use std::sync::Arc;
        use crate::mail_service::account::MailAccountStore;
        use crate::mail_service::vault::MemoryVault;
        use crate::session_activity::DelegationProvenance;

        let dir = tempfile::tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        std::fs::write(
            &config_path,
            r#"{"mailAccessPolicy":{"allowPrivateIm":false,"allowSameTeamDelegation":false}}"#,
        )
        .unwrap();

        let store = MailAccountStore::new(config_path.clone(), Arc::new(MemoryVault::default()));
        let delegated_turn = SessionProcessSource {
            product_session_id: "s-helper".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: false,
            attended_desktop: false,
            background_desktop_completion: false,
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(DelegationProvenance {
                matter_root: None,
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
            is_builtin_runtime: true,
            active_task_id: None,
            active_turn_id: Some("msg-hot-1".into()),
        };

        let policy_before = store.access_policy().unwrap();
        assert!(
            admit_caller(
                Some(&delegated_turn),
                MailOperation::ReadOnly,
                &policy_before,
                |_| false,
                same_team,
                no_task,
            ).is_ok()
        );

        // Mutate config.json on disk in-place without recreating store or restarting process.
        std::fs::write(
            &config_path,
            r#"{"mailAccessPolicy":{"allowPrivateIm":false,"allowSameTeamDelegation":true}}"#,
        )
        .unwrap();
        let policy_after = store.access_policy().unwrap();
        assert!(admit_caller(
            Some(&delegated_turn),
            MailOperation::ReadOnly,
            &policy_after,
            |_| false,
            same_team,
            no_task,
        )
        .is_ok());
    }

    #[test]
    fn request_bodies_refuse_unknown_fields_and_drafts_have_no_sender_or_recipient() {
        let base = json!({
            "sidecarId": "x", "account": "a", "uid": 1, "uidValidity": 2, "body": "hi"
        });
        assert!(serde_json::from_value::<DraftReplyBody>(base.clone()).is_ok());
        for extra in ["from", "to", "sender", "targetAccount", "send"] {
            let mut body = base.clone();
            body[extra] = json!("someone@example.invalid");
            assert!(
                serde_json::from_value::<DraftReplyBody>(body).is_err(),
                "{extra} must be rejected"
            );
        }
        let mut missing = base;
        missing.as_object_mut().unwrap().remove("uidValidity");
        assert!(
            serde_json::from_value::<DraftReplyBody>(missing).is_err(),
            "a draft must name the numbering of the message it replies to"
        );
        assert!(serde_json::from_value::<ReadBody>(
            json!({"sidecarId": "x", "account": "a", "uid": 1, "path": "/etc"})
        )
        .is_err());
        assert!(
            serde_json::from_value::<AttachmentBody>(
                json!({"sidecarId": "x", "account": "a", "uid": 1, "index": 0, "root": "/tmp"})
            )
            .is_err(),
            "the attachment folder is never taken from the request"
        );
    }

    #[test]
    fn search_terms_are_bounded() {
        assert!(validate_terms(&["invoice".into()]).is_ok());
        assert!(validate_terms(&vec!["a".into(); 11]).is_err());
        assert!(validate_terms(&["x".repeat(101)]).is_err());
        assert!(validate_terms(&["  ".into()]).is_err());
        assert!(validate_terms(&["a\nb".into()]).is_err());
    }

    #[test]
    fn attachments_stay_inside_the_workspace_even_through_a_planted_symlink() {
        let workspace = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let sink = WorkspaceAttachmentSink {
            workspace: workspace.path().to_path_buf(),
            safe_only_turn_key: None,
        };
        let first = sink
            .create_new(Path::new("gmail-work/20261204/a.pdf"), b"one")
            .unwrap()
            .unwrap();
        assert!(first.starts_with(std::fs::canonicalize(workspace.path()).unwrap()));
        assert!(first.ends_with("agenteam_files/mail-attachments/gmail-work/20261204/a.pdf"));
        assert_eq!(
            sink.create_new(Path::new("gmail-work/20261204/a.pdf"), b"two")
                .unwrap(),
            None,
            "an existing file is never replaced"
        );
        assert_eq!(std::fs::read(&first).unwrap(), b"one");

        // Safe-only sink rejects spoofed PDF / executable with ZERO bytes written to disk.
        let safe_sink = WorkspaceAttachmentSink {
            workspace: workspace.path().to_path_buf(),
            safe_only_turn_key: Some("test-turn-safe-sink".into()),
        };
        assert!(safe_sink
            .create_new(Path::new("gmail-work/20261204/spoof.pdf"), b"not-a-pdf")
            .is_err());
        assert!(!workspace
            .path()
            .join("agenteam_files/mail-attachments/gmail-work/20261204/spoof.pdf")
            .exists());
        assert!(safe_sink
            .create_new(Path::new("gmail-work/20261204/real.pdf"), b"%PDF-1.7\nok")
            .unwrap()
            .is_some());

        #[cfg(unix)]
        {
            let planted = workspace
                .path()
                .join("agenteam_files/mail-attachments/qq-home");
            std::os::unix::fs::symlink(outside.path(), &planted).unwrap();
            assert!(sink
                .create_new(Path::new("qq-home/20261204/b.pdf"), b"x")
                .is_err());
            assert_eq!(
                std::fs::read_dir(outside.path()).unwrap().count(),
                0,
                "nothing may be written through the symlink"
            );
        }
    }
}
