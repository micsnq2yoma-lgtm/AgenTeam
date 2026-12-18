//! Management API surface of the mail connector: exactly the five POST routes
//! in [`ROUTES`]. There is no route that adds or removes an account, reads a
//! credential, sends, deletes, moves or flags mail; account management exists
//! only as Settings commands the Agent cannot reach.
//!
//! Every request names its Sidecar; the caller's Session and workspace come
//! from the Sidecar manager, never from the payload, and only an attended
//! desktop Session born on the desktop may call (see
//! `specs/tech_docs/mail_connector.md`).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use axum::{http::HeaderMap, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::async_runtime::spawn_blocking;
use tokio::sync::Semaphore;

use super::{get_sidecar_state, no_store_json, request_sidecar_generation};
use crate::mail_service::account::MailAccessPolicy;
use crate::mail_service::error::{MailError, MailErrorCode, MailResult};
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

/// Operation tier for Plan AAB access enforcement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MailOperation {
    /// Pure read-only routes: `accounts`, `search`, `read`.
    ReadOnly,
    /// Desktop-only routes: `attachment`, `draft-reply`.
    DesktopOnly,
}

/// Why a caller is refused.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum CallerRefusal {
    NoSidecar,
    NotAttendedDesktop,
    NotBornOnDesktop,
    NonDesktopTurn,
    DesktopOnlyAction,
}

/// The authoritative mail admission policy (Plan AAB), separated from lookups
/// so it can be unit-tested exhaustively without touching OS keychains or IMAP.
///
/// - `Desktop` interactive turn: admits all 5 routes (even on IM-bound sessions).
/// - `ImPrivate` turn: requires `policy.allow_private_im` and admits ONLY `ReadOnly`.
/// - `SessionInbox` turn: requires a Rust-minted 1-hop `active_delegation`
///   (`hop == 1`), `policy.allow_same_team_delegation`, same-team match against
///   authoritative workspace team resolution, interlock `policy.allow_private_im`
///   when `root_origin == ImPrivate`, and admits ONLY `ReadOnly`.
/// - `ImGroup`, `Automation`, `Unknown`: permanently refused (fail-closed).
/// - `None` (idle / legacy fallback): fail-closed to `attended_desktop && born_on_desktop`.
pub(super) fn admit_caller(
    source: Option<&crate::sidecar::SessionProcessSource>,
    operation: MailOperation,
    policy: MailAccessPolicy,
    born_on_desktop: impl FnOnce(&str) -> bool,
    resolve_team_agent_id: impl FnOnce(&Path) -> Option<String>,
) -> Result<PathBuf, CallerRefusal> {
    let source = source.ok_or(CallerRefusal::NoSidecar)?;
    if let Some(turn_origin) = source.active_turn_origin {
        match turn_origin {
            TurnOriginKind::Desktop => {
                if !source.interactive {
                    return Err(CallerRefusal::NotAttendedDesktop);
                }
                return Ok(source.workspace_path.clone());
            }
            TurnOriginKind::ImPrivate => {
                if !policy.allow_private_im {
                    return Err(CallerRefusal::NonDesktopTurn);
                }
                if operation == MailOperation::DesktopOnly {
                    return Err(CallerRefusal::DesktopOnlyAction);
                }
                return Ok(source.workspace_path.clone());
            }
            TurnOriginKind::SessionInbox => {
                let Some(delegation) = source.active_delegation.as_ref() else {
                    return Err(CallerRefusal::NonDesktopTurn);
                };
                if delegation.hop != 1 || !policy.allow_same_team_delegation {
                    return Err(CallerRefusal::NonDesktopTurn);
                }
                if delegation.root_origin == DelegationRootOrigin::ImPrivate
                    && !policy.allow_private_im
                {
                    return Err(CallerRefusal::NonDesktopTurn);
                }
                let Some(target_team) = resolve_team_agent_id(&source.workspace_path) else {
                    return Err(CallerRefusal::NonDesktopTurn);
                };
                if target_team != delegation.origin_team_agent_id {
                    return Err(CallerRefusal::NonDesktopTurn);
                }
                if operation == MailOperation::DesktopOnly {
                    return Err(CallerRefusal::DesktopOnlyAction);
                }
                return Ok(source.workspace_path.clone());
            }
            TurnOriginKind::ImGroup | TurnOriginKind::Automation | TurnOriginKind::Unknown => {
                return Err(CallerRefusal::NonDesktopTurn);
            }
        }
    }
    if !source.attended_desktop {
        return Err(CallerRefusal::NotAttendedDesktop);
    }
    if !born_on_desktop(&source.product_session_id) {
        return Err(CallerRefusal::NotBornOnDesktop);
    }
    Ok(source.workspace_path.clone())
}

fn session_required() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_SESSION_REQUIRED",
        "error": "Mail is available only to a desktop chat Session, or (when explicitly enabled in Plugins > Mail Connector) a 1v1 private IM chat or same-team 1-hop delegation.",
        "suggestion": "Run from a desktop chat Session, or enable the read-only access toggles in Plugins > Mail Connector for 1v1 private IM / same-team delegation. Group chats, Tasks, Goals, cross-team and multi-hop calls are always blocked.",
    })
}

fn desktop_only_action() -> Value {
    json!({
        "ok": false,
        "code": "MAIL_DESKTOP_ONLY_ACTION",
        "error": "Saving attachments and reply drafts is restricted to direct desktop chat Sessions.",
        "suggestion": "1v1 private IM and same-team delegated turns only allow read-only mail commands (accounts, search, read). Run attachment or draft-reply directly from desktop chat.",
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

/// Resolve the caller's workspace, or the refusal response.
fn resolve_caller(
    headers: &HeaderMap,
    sidecar_id: &str,
    operation: MailOperation,
) -> Result<PathBuf, Value> {
    let sidecar_id = sidecar_id.trim();
    if sidecar_id.is_empty() {
        return Err(session_required());
    }
    let generation = request_sidecar_generation(headers).map_err(|Json(value)| value)?;
    let sidecars = get_sidecar_state().ok_or_else(unavailable)?;
    let source = sidecars
        .lock()
        .map_err(|_| unavailable())?
        .resolve_session_process_source(sidecar_id, generation);
    let policy = crate::mail_service::app::global()
        .and_then(|app| app.store.access_policy().ok())
        .unwrap_or_default();
    admit_caller(
        source.as_ref(),
        operation,
        policy,
        crate::session_visibility::session_born_on_desktop,
        |ws| {
            crate::im::config_store::project_agent_for_workspace(ws)
                .ok()
                .flatten()
        },
    )
    .map_err(|reason| match reason {
        CallerRefusal::DesktopOnlyAction => desktop_only_action(),
        _ => session_required(),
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
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly) {
        return no_store_json(value);
    }
    no_store_json(run(|service| service.accounts()).await)
}

pub(super) async fn search(
    headers: HeaderMap,
    Json(body): Json<SearchBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly) {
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
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::ReadOnly) {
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
/// cannot redirect the write outside the workspace.
pub(crate) struct WorkspaceAttachmentSink {
    pub(crate) workspace: PathBuf,
}

impl AttachmentSink for WorkspaceAttachmentSink {
    fn create_new(&self, relative: &Path, contents: &[u8]) -> MailResult<Option<PathBuf>> {
        let relative = Path::new(ATTACHMENT_ROOT).join(relative);
        let relative = relative.to_str().ok_or(MailError::new(
            MailErrorCode::InvalidRequest,
            "the attachment name cannot be stored",
        ))?;
        match create_workspace_file_no_follow(&self.workspace, relative, contents) {
            Ok(path) => Ok(Some(path)),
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
    let workspace = match resolve_caller(&headers, &body.sidecar_id, MailOperation::DesktopOnly) {
        Ok(workspace) => workspace,
        Err(value) => return no_store_json(value),
    };
    no_store_json(
        run(move |service| {
            service.save_attachment(
                &body.account,
                body.mailbox.as_deref(),
                body.uid,
                body.uid_validity,
                body.index,
                &WorkspaceAttachmentSink { workspace },
            )
        })
        .await,
    )
}

pub(super) async fn draft_reply(
    headers: HeaderMap,
    Json(body): Json<DraftReplyBody>,
) -> (HeaderMap, Json<Value>) {
    if let Err(value) = resolve_caller(&headers, &body.sidecar_id, MailOperation::DesktopOnly) {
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

    fn source(attended: bool) -> SessionProcessSource {
        SessionProcessSource {
            product_session_id: "s-1".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: true,
            attended_desktop: attended,
            active_turn_origin: None,
            active_delegation: None,
        }
    }

    fn policy(allow_private_im: bool, allow_same_team_delegation: bool) -> MailAccessPolicy {
        MailAccessPolicy {
            allow_private_im,
            allow_same_team_delegation,
        }
    }

    fn same_team(_: &Path) -> Option<String> {
        Some("team-butler".into())
    }

    #[test]
    fn only_an_attended_desktop_born_session_is_admitted() {
        let off = MailAccessPolicy::default();
        assert_eq!(
            admit_caller(Some(&source(true)), MailOperation::ReadOnly, off, |_| true, same_team),
            Ok(PathBuf::from("/ws"))
        );
        assert_eq!(
            admit_caller(None, MailOperation::ReadOnly, off, |_| true, same_team),
            Err(CallerRefusal::NoSidecar)
        );
        assert_eq!(
            admit_caller(Some(&source(false)), MailOperation::ReadOnly, off, |_| true, same_team),
            Err(CallerRefusal::NotAttendedDesktop)
        );
        assert_eq!(
            admit_caller(
                Some(&source(true)),
                MailOperation::ReadOnly,
                off,
                |id| {
                    assert_eq!(id, "s-1");
                    false
                },
                same_team
            ),
            Err(CallerRefusal::NotBornOnDesktop),
            "an IM or automation Session opened in a Tab is still refused when no desktop turn is active"
        );
    }

    #[test]
    fn turn_origin_admits_desktop_turn_on_channel_bound_session_and_blocks_non_desktop_when_policy_off() {
        let off = MailAccessPolicy::default();

        // Channel-bound main agent (attended_desktop = false, born on IM) with
        // an active interactive desktop turn -> ADMITTED for both read-only and desktop-only actions.
        let channel_bound_desktop_turn = SessionProcessSource {
            product_session_id: "s-main-agent".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: true,
            attended_desktop: false,
            active_turn_origin: Some(TurnOriginKind::Desktop),
            active_delegation: None,
        };
        for op in [MailOperation::ReadOnly, MailOperation::DesktopOnly] {
            assert_eq!(
                admit_caller(Some(&channel_bound_desktop_turn), op, off, |_| false, same_team),
                Ok(PathBuf::from("/ws")),
                "desktop interactive turn on a channel-bound main agent must be admitted for {op:?}"
            );
        }

        // Headless non-interactive process even if claiming Desktop -> REFUSED.
        let headless_desktop = SessionProcessSource {
            interactive: false,
            ..channel_bound_desktop_turn.clone()
        };
        assert_eq!(
            admit_caller(Some(&headless_desktop), MailOperation::ReadOnly, off, |_| true, same_team),
            Err(CallerRefusal::NotAttendedDesktop)
        );

        // Default policy (both toggles false): every non-desktop turn is strictly refused.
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
                active_turn_origin: Some(blocked_origin),
                active_delegation: None,
            };
            assert_eq!(
                admit_caller(Some(&non_desktop_turn), MailOperation::ReadOnly, off, |_| true, same_team),
                Err(CallerRefusal::NonDesktopTurn),
                "non-desktop turn {:?} must be refused when toggles are off",
                blocked_origin
            );
        }
    }

    #[test]
    fn private_im_allows_readonly_only_when_enabled_and_group_im_is_always_blocked() {
        let im_only = policy(true, false);
        let private_turn = SessionProcessSource {
            product_session_id: "s-wechat-dm".into(),
            workspace_path: PathBuf::from("/ws"),
            interactive: false,
            attended_desktop: false,
            active_turn_origin: Some(TurnOriginKind::ImPrivate),
            active_delegation: None,
        };
        assert_eq!(
            admit_caller(Some(&private_turn), MailOperation::ReadOnly, im_only, |_| false, same_team),
            Ok(PathBuf::from("/ws"))
        );
        assert_eq!(
            admit_caller(Some(&private_turn), MailOperation::DesktopOnly, im_only, |_| false, same_team),
            Err(CallerRefusal::DesktopOnlyAction),
            "attachment and draft-reply must stay desktop-only even with allowPrivateIm=true"
        );

        let group_turn = SessionProcessSource {
            active_turn_origin: Some(TurnOriginKind::ImGroup),
            ..private_turn
        };
        let both_on = policy(true, true);
        for op in [MailOperation::ReadOnly, MailOperation::DesktopOnly] {
            assert_eq!(
                admit_caller(Some(&group_turn), op, both_on, |_| true, same_team),
                Err(CallerRefusal::NonDesktopTurn),
                "group IM must stay hard-blocked even when both toggles are enabled"
            );
        }
    }

    #[test]
    fn same_team_one_hop_delegation_enforces_interlock_team_match_hop_and_readonly_tier() {
        use crate::session_activity::DelegationProvenance;

        let desktop_delegated = SessionProcessSource {
            product_session_id: "s-mail-helper".into(),
            workspace_path: PathBuf::from("/ws-butler"),
            interactive: false,
            attended_desktop: false,
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(DelegationProvenance {
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
        };

        // allowSameTeamDelegation=true -> desktop-rooted 1-hop read-only admitted, desktop-only refused.
        let del_only = policy(false, true);
        assert_eq!(
            admit_caller(Some(&desktop_delegated), MailOperation::ReadOnly, del_only, |_| false, same_team),
            Ok(PathBuf::from("/ws-butler"))
        );
        assert_eq!(
            admit_caller(Some(&desktop_delegated), MailOperation::DesktopOnly, del_only, |_| false, same_team),
            Err(CallerRefusal::DesktopOnlyAction)
        );

        // Cross-team target -> refused even with both toggles on.
        let both_on = policy(true, true);
        assert_eq!(
            admit_caller(
                Some(&desktop_delegated),
                MailOperation::ReadOnly,
                both_on,
                |_| false,
                |_| Some("team-other".into())
            ),
            Err(CallerRefusal::NonDesktopTurn)
        );

        // Multi-hop (hop >= 2) -> refused.
        let two_hop = SessionProcessSource {
            active_delegation: Some(DelegationProvenance {
                root_origin: DelegationRootOrigin::Desktop,
                origin_team_agent_id: "team-butler".into(),
                hop: 2,
            }),
            ..desktop_delegated.clone()
        };
        assert_eq!(
            admit_caller(Some(&two_hop), MailOperation::ReadOnly, both_on, |_| false, same_team),
            Err(CallerRefusal::NonDesktopTurn)
        );

        // Private IM-rooted delegation requires BOTH allowPrivateIm AND allowSameTeamDelegation (interlock).
        let im_delegated = SessionProcessSource {
            active_delegation: Some(DelegationProvenance {
                root_origin: DelegationRootOrigin::ImPrivate,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            }),
            ..desktop_delegated
        };
        assert_eq!(
            admit_caller(Some(&im_delegated), MailOperation::ReadOnly, del_only, |_| false, same_team),
            Err(CallerRefusal::NonDesktopTurn),
            "closing allowPrivateIm must interlock-block IM-rooted 1-hop delegation"
        );
        assert_eq!(
            admit_caller(Some(&im_delegated), MailOperation::ReadOnly, both_on, |_| false, same_team),
            Ok(PathBuf::from("/ws-butler"))
        );
        assert_eq!(
            admit_caller(Some(&im_delegated), MailOperation::DesktopOnly, both_on, |_| false, same_team),
            Err(CallerRefusal::DesktopOnlyAction)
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
            attended_desktop: false,
            active_turn_origin: Some(TurnOriginKind::Desktop),
            active_delegation: None,
        };
        // Desktop -> hop 1 minted.
        assert_eq!(
            mint_delegation_provenance_for_caller(&req, Some(&desktop_caller), |_| false, same_team),
            Some(DelegationProvenance {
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
                root_origin: DelegationRootOrigin::ImPrivate,
                origin_team_agent_id: "team-butler".into(),
                hop: 1,
            })
        );
        // Already delegated caller (hop 1) -> refuses 2nd hop!
        let hop1_caller = SessionProcessSource {
            active_turn_origin: Some(TurnOriginKind::SessionInbox),
            active_delegation: Some(DelegationProvenance {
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
