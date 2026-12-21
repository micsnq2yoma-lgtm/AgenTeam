//! Internal-only. The activity credential and process generation must resolve
//! to the same live session. Neither caller identity nor origin comes from input.
use super::{get_sidecar_state, no_store_json, request_sidecar_generation, usage_reporter_session};
use crate::im::{
    access::{AccessMode, ChannelAccessConfig},
    config_store, platform_capabilities,
    types::{ImMessage, ImPlatform, ImSourceType},
};
use crate::matter::Caller;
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

// Bounded in-memory only. Missing or evicted evidence always denies.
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

fn resolve(headers: &HeaderMap, action: &str, request: &Request) -> Option<Caller> {
    let generation = request_sidecar_generation(headers).ok()?;
    let session_id = usage_reporter_session(headers)?;
    let source = get_sidecar_state()?
        .lock()
        .ok()?
        .resolve_session_process_source(&request.sidecar_id, generation)?;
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
    let mut root = (session_id, turn_id.to_owned());
    let mut private = origin == TurnOriginKind::ImPrivate;
    let mut delegated = false;
    if origin == TurnOriginKind::SessionInbox {
        let grant = source.active_delegation.as_ref()?;
        if grant.hop != 1 || grant.origin_team_agent_id != team_id {
            return None;
        }
        root = grant.matter_root.clone()?;
        private = grant.root_origin == DelegationRootOrigin::ImPrivate;
        delegated = !private || is_owner(&root.0, &root.1);
    }
    check_origin(
        action,
        origin,
        source.is_desktop_turn_attended(),
        private && is_owner(&root.0, &root.1),
        delegated,
    )
    .ok()?;
    if action == "create" {
        let workspace = request.input["workspaceId"].as_str()?;
        if config_store::agent_id_for_project(workspace)? != team_id {
            return None;
        }
    }
    Some(Caller {
        actor_session_id: source.product_session_id,
        actor_turn_id: turn_id.to_owned(),
        session_id: root.0,
        turn_id: root.1,
        team_id,
        generation,
        channel_kind: if private { "im_private" } else { "desktop" }.into(),
    })
}

pub(super) async fn handle(
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let (status, body) = match resolve(&headers, &action, &request) {
        None => (
            StatusCode::FORBIDDEN,
            json!({"ok":false,"code":"MATTER_FORBIDDEN","error":"Matter access denied"}),
        ),
        Some(caller) => {
            match crate::matter::ipc::dispatch(action, request.input, Some(caller)).await {
                Ok(data) => (StatusCode::OK, json!({"ok":true,"data":data})),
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
