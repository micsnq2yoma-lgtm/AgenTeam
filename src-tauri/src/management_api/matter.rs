//! Internal-only. The activity credential and process generation must resolve
//! to the same live session. Neither caller identity nor origin comes from input.
use super::{get_sidecar_state, no_store_json, request_sidecar_generation, usage_reporter_session};
use crate::im::{
    access::{AccessMode, ChannelAccessConfig},
    config_store, platform_capabilities,
    types::{ImMessage, ImPlatform, ImSourceType},
};
use crate::matter::{Caller, WatcherGrant};
use crate::session_activity::{DelegationRootOrigin, TurnOriginKind};
use crate::sidecar::SessionProcessSource;
use axum::{
    extract::Path,
    http::{HeaderMap, StatusCode},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Mutex};

#[cfg(test)]
#[path = "matter_tests.rs"]
mod tests;

#[derive(Clone)]
struct Inbound {
    nonce: String,
    channel: String,
    platform: ImPlatform,
    sender: String,
    owner: bool,
    bound: Option<(String, String)>,
}

// Live admission nonces are intentionally short-lived. Accepted work persists
// its verified root in MatterStore, never a reusable authorization token.
static INBOUND: Mutex<VecDeque<Inbound>> = Mutex::new(VecDeque::new());

fn platform(channel: &Value) -> Option<ImPlatform> {
    serde_json::from_value(
        channel
            .get("type")
            .or_else(|| channel.get("platform"))?
            .clone(),
    )
    .ok()
}

fn private_owner(channel: &Value, sender: &str, admitted_owner: bool) -> bool {
    let Some(platform) = platform(channel) else {
        return false;
    };
    if channel["enabled"] == false {
        return false;
    }
    if !platform_capabilities::supports_access_control(&platform) {
        return true;
    }
    let Ok(access) = serde_json::from_value::<ChannelAccessConfig>(channel.clone()) else {
        return false;
    };
    admitted_owner
        && access.access_mode != Some(AccessMode::Open)
        && !sender.trim().is_empty()
        && (platform != ImPlatform::Telegram || sender.parse::<u64>().is_ok())
        && !access.blocked_user_ids.iter().any(|id| id == sender)
        && channel["allowedUsers"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == sender))
}

impl Inbound {
    fn authorized(&self) -> bool {
        let Some(root) = crate::app_dirs::agenteam_data_dir() else {
            return false;
        };
        let Ok(cfg) = crate::config_io::read_config_json(&root.join("config.json")) else {
            return false;
        };
        let legacy = cfg["imBotConfigs"].as_array().into_iter().flatten();
        let agents = cfg["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|a| a["channels"].as_array().into_iter().flatten());
        let mut matches = legacy.chain(agents).filter(|c| c["id"] == self.channel);
        let Some(channel) = matches.next() else {
            return false;
        };
        matches.next().is_none()
            && channel["enabled"] == true
            && platform(channel).as_ref() == Some(&self.platform)
            && private_owner(channel, &self.sender, self.owner)
    }
}

pub(crate) fn admit_inbound(msg: &ImMessage, bot_id: Option<&str>) -> Option<String> {
    if msg.source_type != ImSourceType::Private {
        return None;
    }
    let proof = Inbound {
        nonce: uuid::Uuid::new_v4().to_string(),
        channel: bot_id?.to_owned(),
        platform: msg.platform.clone(),
        sender: msg.sender_id.clone(),
        owner: msg
            .access_admission
            .as_ref()
            .is_some_and(|a| a.sender_is_owner),
        bound: None,
    };
    if !proof.authorized() {
        return None;
    }
    let mut proofs = INBOUND.lock().ok()?;
    if proofs.len() >= 1024 {
        proofs.pop_front();
    }
    let nonce = proof.nonce.clone();
    proofs.push_back(proof);
    Some(nonce)
}

// Called only from the authenticated activity report for an ImPrivate turn.
// A nonce cannot migrate to a second session or queue ID.
pub(super) fn bind_private(session: &str, turn: &str, nonce: Option<&str>) {
    let Ok(mut proofs) = INBOUND.lock() else {
        return;
    };
    let key = (session.to_owned(), turn.to_owned());
    proofs.retain(|p| p.bound.as_ref() != Some(&key) || Some(p.nonce.as_str()) == nonce);
    if let Some(proof) = proofs
        .iter_mut()
        .find(|p| Some(p.nonce.as_str()) == nonce && p.bound.is_none())
    {
        proof.bound = Some(key);
    }
}

fn is_owner(session: &str, turn: &str) -> bool {
    let proof = INBOUND.lock().ok().and_then(|proofs| {
        proofs
            .iter()
            .find(|p| {
                p.bound
                    .as_ref()
                    .is_some_and(|(s, t)| s == session && t == turn)
            })
            .cloned()
    });
    proof.is_some_and(|p| p.authorized())
}

pub(super) fn root_for_delegation(source: &SessionProcessSource) -> Option<(String, String)> {
    let turn = source
        .active_turn_id
        .as_deref()
        .filter(|id| !id.is_empty())?;
    let session = &source.product_session_id;
    match source.active_turn_origin? {
        TurnOriginKind::Desktop if source.is_desktop_turn_attended() => {}
        TurnOriginKind::ImPrivate if is_owner(session, turn) => {}
        _ => return None,
    }
    Some((session.clone(), turn.into()))
}

fn check_origin(
    action: &str,
    origin: TurnOriginKind,
    attended: bool,
    owner: bool,
    delegated: bool,
) -> Result<(), StatusCode> {
    let permitted = match origin {
        TurnOriginKind::Desktop => attended,
        TurnOriginKind::ImPrivate => owner,
        TurnOriginKind::SessionInbox => delegated,
        TurnOriginKind::ImGroup | TurnOriginKind::Automation | TurnOriginKind::Unknown => false,
    };
    if permitted
        && matches!(
            action,
            "list"
                | "get"
                | "create"
                | "update"
                | "ask-decision"
                | "add-deliverable"
                | "wait-set"
                | "wait-clear"
                | "deliver"
                | "undo"
        )
    {
        Ok(())
    } else {
        Err(StatusCode::FORBIDDEN)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Request {
    sidecar_id: String,
    turn_id: String,
    origin: TurnOriginKind,
    input: Value,
}

fn bound_action(action: &str, origin: TurnOriginKind) -> bool {
    matches!(
        origin,
        TurnOriginKind::Automation | TurnOriginKind::SessionInbox
    ) && matches!(
        action,
        "list"
            | "get"
            | "update"
            | "wait-set"
            | "wait-clear"
            | "ask-decision"
            | "add-deliverable"
            | "deliver"
    )
}

// Knowledge treats every channel as a group. Matter also admits proven
// private-owner turns, but never an explicit group or an ambiguous channel.
// A freshly provisioned review/delegation target can lack a transcript.
// A source must already exist in the session directory.
pub(crate) fn non_group(data: &std::path::Path, id: &str) -> Option<bool> {
    check_session(data, id, true)
}

fn known_source(data: &std::path::Path, id: &str) -> Option<bool> {
    check_session(data, id, false)
}

fn check_session(data: &std::path::Path, id: &str, allow_missing: bool) -> Option<bool> {
    let raw = match std::fs::read_to_string(data.join("sessions.json")) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(allow_missing),
        Err(_) => return None,
    };
    let rows: Vec<Value> = serde_json::from_str(crate::utils::bom::strip_bom(&raw)).ok()?;
    let mut matches = rows.iter().filter(|r| r["id"] == id);
    let Some(row) = matches.next() else {
        return Some(allow_missing);
    };
    if matches.next().is_some()
        || row["origin"]["imGroup"] == true
        || crate::session_visibility::is_system_maintenance_session(row)
        || crate::session_visibility::is_meeting_session(row)
        || !row["cronTaskId"].is_null()
    {
        return Some(false);
    }
    let source = row["source"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if source.ends_with("_group")
        || matches!(
            source.as_str(),
            "group" | "team_ai" | "cron" | "heartbeat" | "task_run" | "internal_watcher"
        )
    {
        return Some(false);
    }
    Some(
        !crate::session_metadata::is_group_chat_session_record(row)
            || source.ends_with("_private")
            || row["origin"]["imGroup"] == false,
    )
}

fn receipt_matches(msg: &crate::inbox::PendingInboxMessage, actor: &str, non_group: bool) -> bool {
    use crate::inbox::{InboxMessageKind, InboxSourceKind};
    let Some(event) = msg.session_event.as_ref() else {
        return false;
    };
    non_group
        && msg.source_kind == InboxSourceKind::InternalSession
        && !msg.reply_back
        && msg.network_return.is_none()
        && msg.from_session_id.as_deref() == Some(actor)
        && event["sourceSessionId"] == actor
        && event["targetSessionId"] == msg.to_session_id
        && event["eventId"] == msg.message_id
        && matches!(
            (msg.kind, event["type"].as_str()),
            (InboxMessageKind::Reply, Some("send.result"))
                | (
                    InboxMessageKind::Event,
                    Some("watch.completed" | "watch.error")
                )
        )
}

pub(super) fn receipt_authority(
    headers: &HeaderMap,
    msg: &crate::inbox::PendingInboxMessage,
    source: &SessionProcessSource,
) -> Option<crate::session_activity::InboxAuthority> {
    let actor = &source.product_session_id;
    if usage_reporter_session(headers)?.as_str() != actor
        || matches!(
            source.active_turn_origin,
            Some(TurnOriginKind::ImGroup | TurnOriginKind::Unknown)
        )
    {
        return None;
    }
    if !receipt_matches(
        msg,
        actor,
        non_group(&crate::app_dirs::agenteam_data_dir()?, actor)?,
    ) {
        return None;
    }
    let team = config_store::project_agent_for_workspace(&source.workspace_path).ok()??;
    Some(crate::session_activity::InboxAuthority::Receipt { team })
}

fn check_inbox_turn(
    origin: TurnOriginKind,
    delegated: bool,
    receipt_team: Option<&str>,
    team: &str,
) -> Result<(), StatusCode> {
    if origin == TurnOriginKind::SessionInbox && !delegated && receipt_team != Some(team) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

async fn resolve(headers: &HeaderMap, action: &str, request: &mut Request) -> Option<Caller> {
    let generation = request_sidecar_generation(headers).ok()?;
    let session_id = usage_reporter_session(headers)?;
    let (source, receipt_team) = {
        let state = get_sidecar_state()?.lock().ok()?;
        (
            state.resolve_session_process_source(&request.sidecar_id, generation)?,
            state
                .active_receipt_team(&session_id, generation)
                .map(str::to_owned),
        )
    };
    let origin = source.active_turn_origin?;
    let turn_id = source.active_turn_id.as_deref()?;
    if source.product_session_id != session_id
        || request.origin != origin
        || turn_id != request.turn_id
        || turn_id.trim().is_empty()
        || origin == TurnOriginKind::ImGroup
    {
        return None;
    }
    let team_id = config_store::project_agent_for_workspace(&source.workspace_path).ok()??;
    let data = crate::app_dirs::agenteam_data_dir()?;
    if !known_source(&data, &session_id)? {
        return None;
    }
    if source.active_task_id.is_some() && !bound_action(action, origin) {
        return None;
    }
    let mut root = (session_id, turn_id.to_owned());
    let mut private = origin == TurnOriginKind::ImPrivate;
    let mut delegated = false;
    if let Some(grant) = source
        .active_delegation
        .as_ref()
        .filter(|_| origin == TurnOriginKind::SessionInbox)
    {
        if grant.hop != 1 || grant.origin_team_agent_id != team_id {
            return None;
        }
        if let Some(anchor) = grant.matter_root.clone() {
            root = anchor;
            private = grant.root_origin == DelegationRootOrigin::ImPrivate;
            delegated = !private || is_owner(&root.0, &root.1);
            if !delegated || !known_source(&data, &root.0)? {
                return None;
            }
        } else if grant.root_origin == DelegationRootOrigin::ImPrivate {
            return None;
        }
    }
    check_inbox_turn(origin, delegated, receipt_team.as_deref(), &team_id).ok()?;
    let bound_only = bound_action(action, origin);
    let mut watcher = None;
    let mut employee_ids = vec![];
    if bound_only {
        if let Some(task_id) = source.active_task_id.as_deref() {
            let task = crate::task::get_task_store()?
                .get_task_snapshot(task_id)
                .await?;
            if task.deleted
                || task.audience != Some(crate::task::TaskAudience::InternalWatcher)
                || !matches!(
                    task.status,
                    crate::task::TaskStatus::Running | crate::task::TaskStatus::Verifying
                )
            {
                return None;
            }
            let lease = task.lease_policy?;
            watcher = Some(WatcherGrant {
                task_id: task.id,
                workspace: task.workspace_id,
                generation: lease.generation,
                parents: lease.parent_ids,
            });
        } else {
            if origin == TurnOriginKind::Automation {
                use crate::sidecar::SidecarOwner;
                let (owners, _) = get_sidecar_state()?
                    .lock()
                    .ok()?
                    .session_owners_and_workspace(&source.product_session_id)?;
                if !owners.iter().any(|o| matches!(o, SidecarOwner::Goal(_)))
                    || owners.iter().any(|o| matches!(o, SidecarOwner::Task(_)))
                {
                    return None;
                }
            }
            employee_ids = crate::employee_store::read_employees_snapshot_in_dir(&data)
                .into_iter()
                .filter(|e| {
                    e.team_agent_id == team_id && e.active_session_id == source.product_session_id
                })
                .map(|e| e.id)
                .collect();
        }
    } else {
        check_origin(
            action,
            origin,
            source.is_desktop_turn_attended(),
            private && is_owner(&root.0, &root.1),
            delegated,
        )
        .ok()?;
    }
    if request.input.get("sourceKind").is_some()
        || request.input["sourceAnchor"]
            .get("sourceKind")
            .is_some_and(|v| v != "chat")
    {
        return None;
    }
    if action == "create" {
        let input = &mut request.input;
        if input["sourceAnchor"]
            .get("sourceKind")
            .is_some_and(|k| k != "chat")
            || input["sourceAnchor"].get("goalId").is_some()
            || input["sourceAnchor"].get("legacyId").is_some()
        {
            return None;
        }
        fill_identity(input, &team_id, &root.0)?;
        if input["sourceAnchor"]
            .get("channelKind")
            .is_some_and(|s| s != if private { "im_private" } else { "desktop" })
        {
            return None;
        }
        if input["sourceAnchor"]
            .get("sessionId")
            .is_some_and(|s| s != &root.0)
            || input["sourceAnchor"]
                .get("turnId")
                .is_some_and(|s| s != &root.1)
        {
            return None;
        }
    }
    let caller = Caller {
        delegated,
        bound_only,
        employee_ids,
        watcher,
        actor_session_id: source.product_session_id,
        actor_turn_id: turn_id.to_owned(),
        session_id: root.0,
        turn_id: root.1,
        team_id,
        generation,
        channel_kind: if private { "im_private" } else { "desktop" }.into(),
    };
    if action == "create" {
        crate::matter::lifecycle::bind_create(&data, &caller, &mut request.input).ok()?;
    }
    Some(caller)
}

pub(super) async fn handle(
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(mut request): Json<Request>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let (status, body) = match resolve(&headers, &action, &mut request).await {
        None => (
            StatusCode::FORBIDDEN,
            json!({"ok":false,"code":"MATTER_FORBIDDEN","error":"Matter access denied"}),
        ),
        Some(caller) => {
            match crate::matter::ipc::dispatch(action, request.input, Some(caller)).await {
                Ok(data) => (StatusCode::OK, json!({"ok":true,"data":data})),
                Err(error) if error == "Matter not found" => (
                    StatusCode::FORBIDDEN,
                    json!({"ok":false,"code":"MATTER_FORBIDDEN","error":"Matter access denied"}),
                ),
                Err(error) => (
                    StatusCode::OK,
                    json!({"ok":false,"code":"MATTER_REJECTED","error":error}),
                ),
            }
        }
    };
    let (headers, json) = no_store_json(body);
    (status, headers, json)
}

pub(crate) async fn watch_index() -> Vec<Value> {
    let Some(manager) = get_sidecar_state() else {
        return vec![];
    };
    let dispatches = {
        let Ok(mut state) = manager.lock() else {
            return vec![];
        };
        state
            .live_sidecar_set()
            .into_iter()
            .filter_map(|(id, generation)| {
                let dispatch = state.acquire_session_dispatch(&id).ok()??;
                (dispatch.generation() == generation).then_some((id, generation, dispatch))
            })
            .collect::<Vec<_>>()
    };
    let client = crate::local_http::json_client(std::time::Duration::from_millis(800));
    let replies =
        futures_util::future::join_all(dispatches.into_iter().map(|(id, generation, dispatch)| {
            let client = client.clone();
            async move {
                let url = dispatch.url_for_path("/api/session-watch/index").ok()?;
                let rows = client
                    .post(url)
                    .header(
                        crate::external_cli::INTERNAL_TOKEN_HEADER,
                        crate::external_cli::internal_token(),
                    )
                    .send()
                    .await
                    .ok()?
                    .error_for_status()
                    .ok()?
                    .json::<Vec<Value>>()
                    .await
                    .ok()?;
                Some((id, generation, rows))
            }
        }))
        .await;
    let Ok(state) = manager.lock() else {
        return vec![];
    };
    replies
        .into_iter()
        .flatten()
        .filter(|(id, g, _)| state.is_live(id, *g))
        .flat_map(|(id, _, rows)| rows.into_iter().filter(move |r| r["targetSessionId"] == id))
        .collect()
}

fn identities(team: &str) -> Option<(String, Vec<crate::employee_store::EmployeeRecord>)> {
    let project = config_store::project_id_for_agent(team)?;
    if config_store::agent_id_for_project(&project)? != team {
        return None;
    }
    let employees = crate::employee_store::read_employees_snapshot_in_dir(
        &crate::app_dirs::agenteam_data_dir()?,
    );
    Some((project, employees))
}

fn fill_identity(input: &mut Value, team: &str, session: &str) -> Option<()> {
    let (project, employees) = identities(team)?;
    let mut owners = employees.iter().filter(|e| e.active_session_id == session);
    let owner = owners.next()?;
    if owner.team_agent_id != team || owners.next().is_some() {
        return None;
    }
    let obj = input.as_object_mut()?;
    for (k, v) in [
        ("workspaceId", json!(project)),
        ("teamId", json!(team)),
        ("ownerEmployeeId", json!(owner.id)),
        ("expectedRevision", json!(0)),
    ] {
        if obj.entry(k).or_insert_with(|| v.clone()) != &v {
            return None;
        }
    }
    if let Some(ids) = input.get("participantEmployeeIds") {
        for id in ids.as_array()? {
            if !employees
                .iter()
                .any(|e| e.team_agent_id == team && id == &e.id)
            {
                return None;
            }
        }
    }
    Some(())
}

pub(crate) async fn verify_desktop(input: &Value) -> Option<()> {
    let team = input["teamId"].as_str()?;
    let (project, employees) = identities(team)?;
    if input["workspaceId"] != project {
        return None;
    }
    let owner = employees
        .iter()
        .find(|e| e.team_agent_id == team && input["ownerEmployeeId"] == e.id)?;
    if let Some(ids) = input.get("participantEmployeeIds") {
        for id in ids.as_array()? {
            if !employees
                .iter()
                .any(|e| e.team_agent_id == team && id == &e.id)
            {
                return None;
            }
        }
    }
    let a = &input["sourceAnchor"];
    let kind = a["sourceKind"].as_str().unwrap_or("chat");
    let session = a["sessionId"].as_str().unwrap_or_default();
    if !session.is_empty() && !known_source(&crate::app_dirs::agenteam_data_dir()?, session)? {
        return None;
    }
    if kind == "chat" {
        if session.is_empty()
            || !employees.iter().any(|e| {
                e.team_agent_id == team
                    && (e.active_session_id == session
                        || e.archived_session_ids.iter().any(|s| s == session))
            })
        {
            return None;
        }
    }
    if kind == "goal" {
        let goal = crate::session_goal::get_session_goal_manager()
            .get(a["goalId"].as_str()?)
            .await
            .ok()??;
        if goal.session_id != session
            || owner.active_session_id != session
            || config_store::project_agent_for_workspace(std::path::Path::new(&goal.workspace_path))
                .ok()??
                != team
        {
            return None;
        }
    } else if kind != "chat" && !session.is_empty() && owner.active_session_id != session {
        return None;
    }
    Some(())
}

// Only host-admitted roots enter the journal. No inbound nonce, sender or model-supplied
// participant is copied into the durable proof.
fn candidate_input(
    team: &str,
    session: &str,
    turn: &str,
    private: bool,
    goal: Option<&str>,
) -> Option<Value> {
    let data = crate::app_dirs::agenteam_data_dir()?;
    if !known_source(&data, session)? || (private && !is_owner(session, turn)) {
        return None;
    }
    let caller = Caller {
        session_id: session.into(),
        actor_session_id: session.into(),
        turn_id: turn.into(),
        actor_turn_id: turn.into(),
        team_id: team.into(),
        channel_kind: if private { "im_private" } else { "desktop" }.into(),
        generation: 0,
        delegated: false,
        bound_only: false,
        watcher: None,
        employee_ids: vec![],
    };
    let mut input = json!({});
    fill_identity(&mut input, team, session)?;
    crate::matter::lifecycle::prepare(&data, &caller, &mut input, goal).ok()?;
    Some(input)
}

pub(super) fn delegation_input(
    grant: &crate::session_activity::DelegationProvenance,
    msg: &crate::inbox::PendingInboxMessage,
) -> Option<Value> {
    let (session, turn) = grant.matter_root.as_ref()?;
    if !msg.reply_back
        || grant.hop != 1
        || msg.network_return.is_some()
        || msg.to_session_id == *session
    {
        return None;
    }
    let team = &grant.origin_team_agent_id;
    let data = crate::app_dirs::agenteam_data_dir()?;
    if !non_group(&data, &msg.to_session_id)? {
        return None;
    }
    let employees = crate::employee_store::read_employees_snapshot_in_dir(&data);
    let mut target = employees
        .iter()
        .filter(|e| e.active_session_id == msg.to_session_id);
    if target.next()?.team_agent_id != *team || target.next().is_some() {
        return None;
    }
    candidate_input(
        team,
        session,
        turn,
        grant.root_origin == DelegationRootOrigin::ImPrivate,
        None,
    )
}

pub(super) fn goal_started(goal: &crate::session_goal::SessionGoal) -> Option<()> {
    use crate::session_goal::{GoalStatus, GoalTurnKind};
    use crate::sidecar::SidecarOwner;
    let turn = goal.current_turn.as_ref()?;
    if goal.status != GoalStatus::Active || turn.kind != GoalTurnKind::UserQuery {
        return None;
    }
    let session = &goal.session_id;
    let (source, owners) = {
        let state = get_sidecar_state()?.lock().ok()?;
        (
            state.matter_session_source(session, turn.sidecar_generation)?,
            state.session_owners_and_workspace(session)?.0,
        )
    };
    if source.active_turn_id.as_deref() != Some(&turn.queue_id)
        || source.active_task_id.is_some()
        || owners.iter().any(|o| matches!(o, SidecarOwner::Task(_)))
    {
        return None;
    }
    let private = match source.active_turn_origin? {
        TurnOriginKind::Desktop
            if owners
                .iter()
                .any(|o| matches!(o, SidecarOwner::Tab(_) | SidecarOwner::Companion(_))) =>
        {
            false
        }
        TurnOriginKind::ImPrivate => true,
        _ => return None,
    };
    let team = config_store::project_agent_for_workspace(&source.workspace_path).ok()??;
    if config_store::project_agent_for_workspace(std::path::Path::new(&goal.workspace_path))
        .ok()??
        != team
    {
        return None;
    }
    let input = candidate_input(&team, session, &turn.queue_id, private, Some(&goal.id))?;
    crate::matter::lifecycle::start(input, &format!("goal:{}", goal.id), session);
    Some(())
}

// Read-only desktop projection. A tab's plan is never proof of turn origin.
pub(crate) fn desktop_plan_source(session: &str) -> Option<Value> {
    let source = {
        let state = get_sidecar_state()?.lock().ok()?;
        let generation = state.generation_for(session)?;
        if !state.is_live(session, generation) {
            return None;
        }
        state.matter_session_source(session, generation)?
    };
    if source.active_turn_origin != Some(TurnOriginKind::Desktop)
        || !source.is_desktop_turn_attended()
        || source.active_task_id.is_some()
        || !known_source(&crate::app_dirs::agenteam_data_dir()?, session)?
    {
        return None;
    }
    let team = config_store::project_agent_for_workspace(&source.workspace_path).ok()??;
    let mut input = json!({});
    fill_identity(&mut input, &team, session)?;
    input["turnId"] = json!(source.active_turn_id?);
    Some(input)
}
