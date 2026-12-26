//! Internal-only. The activity credential and process generation must resolve
//! to the same live session. Neither caller identity nor origin comes from input.
use super::{get_sidecar_state, no_store_json, request_sidecar_generation, usage_reporter_session};
use crate::im::{
    access::{AccessMode, ChannelAccessConfig},
    config_store, platform_capabilities,
    types::{ImMessage, ImPlatform, ImSourceType},
};
use crate::matter::{
    decision::{goal_known, Outcome, Reason, Signal, Trace},
    lifecycle::Chain,
    Caller, WatcherGrant,
};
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

/// This turn came from a channel that cannot tell its owner from anyone else.
fn deferred(session: &str, turn: &str) -> bool {
    INBOUND.lock().is_ok_and(|proofs| {
        proofs.iter().any(|p| {
            p.bound
                .as_ref()
                .is_some_and(|(s, t)| s == session && t == turn)
                && matches!(&p.platform,ImPlatform::OpenClaw(id) if id.contains("weixin"))
        })
    })
}

fn root_for_delegation(source: &SessionProcessSource) -> Result<(String, String), Reason> {
    if source.active_task_id.is_some() {
        return Err(Reason::AutomationTurn);
    }
    let session = &source.product_session_id;
    let origin = source.active_turn_origin.ok_or(Reason::OriginUnreported)?;
    let turn = source
        .active_turn_id
        .as_deref()
        .filter(|id| !id.is_empty())
        .ok_or(Reason::TurnMissing)?;
    match origin {
        TurnOriginKind::Desktop if source.is_desktop_turn_attended() => {}
        TurnOriginKind::ImPrivate if deferred(session, turn) => {
            return Err(Reason::PrivateDeferred)
        }
        TurnOriginKind::ImPrivate if is_owner(session, turn) => {}
        other => return Err(refused_origin(other)),
    }
    Ok((session.clone(), turn.into()))
}

/// Why an origin that failed its own admission check cannot open a matter.
fn refused_origin(origin: TurnOriginKind) -> Reason {
    match origin {
        TurnOriginKind::Desktop => Reason::DesktopUnattended,
        TurnOriginKind::ImPrivate => Reason::OwnerUnverified,
        TurnOriginKind::ImGroup => Reason::GroupChat,
        TurnOriginKind::Automation | TurnOriginKind::PeerReview => Reason::AutomationTurn,
        TurnOriginKind::SessionInbox => Reason::InternalReceipt,
        TurnOriginKind::Unknown => Reason::OriginUnreported,
    }
}

pub(crate) fn team_of(workspace: &std::path::Path) -> Option<String> {
    config_store::project_agent_for_workspace(workspace).unwrap_or_default()
}

/// Ties a request to the sender's running goal. `false` means it must not be sent.
pub(super) async fn bind_goal(
    goals: &crate::session_goal::SessionGoalManager,
    msg: &crate::inbox::PendingInboxMessage,
    source: &SessionProcessSource,
    generation: u64,
    team_of: impl FnOnce(&std::path::Path) -> Option<String>,
) -> bool {
    let session = &source.product_session_id;
    let Some(turn) = source.active_turn_id.as_deref() else {
        return true;
    };
    if !msg.reply_back
        || msg.kind != crate::inbox::InboxMessageKind::Request
        || msg.from_session_id.as_ref() != Some(session)
    {
        return true;
    }
    let key = format!("reply:{}", msg.message_id);
    let bound = goals.bind_work(session, generation, turn, &key, &msg.to_session_id);
    if bound.await.is_ok() {
        return true;
    }
    let root = root_for_delegation(source).is_ok();
    let trace = Trace {
        signal: Signal::Dispatch,
        merge_key: key,
        session_id: Some(session.clone()),
        turn_id: Some(turn.into()),
        team_id: team_of(&source.workspace_path),
        human: root && source.active_delegation.is_none(),
    };
    trace.record(Outcome::Failed, Some(Reason::GoalUnavailable), None);
    false
}

/// What a delivered request does to the matters.
#[derive(Debug)]
pub(super) enum Plan {
    /// A person's own turn: open a card, or join the one this turn already has.
    Open(Value),
    /// A receipt turn: only the card that produced the receipt may go on.
    Continue(Chain),
}

/// Roots the grant and returns what this request should do once it is
/// delivered. Every other request leaves exactly one reason behind.
pub(super) fn dispatch(
    msg: &crate::inbox::PendingInboxMessage,
    source: Option<&SessionProcessSource>,
    grant: Option<&mut crate::session_activity::DelegationProvenance>,
    receipt: Option<Chain>,
) -> Option<(Plan, Trace)> {
    let data = crate::app_dirs::agenteam_data_dir();
    dispatch_in(
        data.as_deref(),
        team_of,
        identities,
        msg,
        source,
        grant,
        receipt,
    )
}

fn dispatch_in(
    data: Option<&std::path::Path>,
    team_of: impl FnOnce(&std::path::Path) -> Option<String>,
    roster: impl Fn(&str) -> Option<Roster>,
    msg: &crate::inbox::PendingInboxMessage,
    source: Option<&SessionProcessSource>,
    grant: Option<&mut crate::session_activity::DelegationProvenance>,
    receipt: Option<Chain>,
) -> Option<(Plan, Trace)> {
    if msg.kind != crate::inbox::InboxMessageKind::Request {
        return None;
    }
    let mut trace = Trace {
        signal: Signal::Dispatch,
        merge_key: format!("reply:{}", msg.message_id),
        session_id: source.map(|s| s.product_session_id.clone()),
        turn_id: source.and_then(|s| s.active_turn_id.clone()),
        team_id: None,
        human: grant.is_some(),
    };
    let result = match (grant, source) {
        (Some(grant), Some(source)) => {
            trace.team_id = Some(grant.origin_team_agent_id.clone());
            // No matter grant for the legacy desktop-origin fallback. The root must
            // have an actual active turn and a matching private admission if applicable.
            root_for_delegation(source).and_then(|root| {
                grant.matter_root = Some(root);
                let data = data.ok_or(Reason::HostUnavailable)?;
                delegation_input(data, roster, grant, msg).map(Plan::Open)
            })
        }
        (None, Some(s))
            if s.active_turn_origin == Some(TurnOriginKind::SessionInbox)
                && s.active_delegation.is_none() =>
        {
            trace.team_id = team_of(&s.workspace_path);
            (|| {
                if s.active_task_id.is_some() {
                    return Err(Reason::AutomationTurn);
                }
                if msg.source_kind != crate::inbox::InboxSourceKind::InternalSession {
                    return Err(Reason::NotInternalSession);
                }
                if msg.from_session_id.as_deref() != Some(&s.product_session_id) {
                    return Err(Reason::SenderMismatch);
                }
                let chain = verified_chain(s, receipt, trace.team_id.as_deref(), data, roster)?;
                let team = &chain.team;
                let data = data.ok_or(Reason::HostUnavailable)?;
                check_target(data, team, &chain.session, msg)?;
                Ok(Plan::Continue(chain))
            })()
        }
        (_, source) => {
            trace.team_id = source.and_then(|s| team_of(&s.workspace_path));
            let reason = Reason::from_mint(super::missing_delegation_reason(Some(&msg.message_id)));
            // Minting checks the origin before it looks up the team.
            trace.human = reason == Reason::TeamUnresolved;
            Err(reason)
        }
    };
    match result {
        Ok(plan) => Some((plan, trace)),
        Err(reason) => {
            trace.reject(reason);
            None
        }
    }
}

/// Applies the plan once the outcome of the delivery is known.
pub(super) fn dispatched(plan: Plan, trace: &Trace, id: &str, target: &str, delivered: bool, keys: &[String]) {
    if !delivered {
        return trace.undelivered();
    }
    let key = format!("reply:{id}");
    let parent = match plan {
        Plan::Open(input) => {
            let parent = input["sourceAnchor"]["sessionId"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            crate::matter::lifecycle::start(input, &key, target, trace, keys);
            parent
        }
        Plan::Continue(chain) => {
            crate::matter::lifecycle::resume(&chain, &key, target, trace, keys);
            chain.session
        }
    };
    crate::inbox::retirement::reconcile_candidate(id, &parent, target);
}

fn verified_chain(
    s: &SessionProcessSource,
    receipt: Option<Chain>,
    team_id: Option<&str>,
    data: Option<&std::path::Path>,
    roster: impl Fn(&str) -> Option<Roster>,
) -> Result<Chain, Reason> {
    let chain = receipt
        .filter(|c| !c.requests.is_empty() && c.session == s.product_session_id)
        .ok_or(Reason::InternalReceipt)?;
    let team = team_id.ok_or(Reason::TeamUnresolved)?;
    if chain.team != team {
        return Err(Reason::CrossTeam);
    }
    let data = data.ok_or(Reason::HostUnavailable)?;
    live_session(data, &chain.session)?;
    let (_, employees) = roster(team).ok_or(Reason::TeamUnresolved)?;
    desk(&employees, team, &chain.session, Reason::OwnerMissing)?;
    // A newly started session has no employee. The receipt authority
    // and exact stored request still bind it to the original team.
    if employees.iter().any(|e| e.active_session_id == chain.child) {
        desk(&employees, team, &chain.child, Reason::TargetUnregistered)?;
    }
    check_session(data, &chain.child, true)?;
    Ok(chain)
}

/// A fresh target has no employee. Authenticate the sender before boot and
/// require both the registered workspace and agent to identify the same team.
pub(super) fn fresh_session(
    headers: &HeaderMap,
    req: &crate::inbox::deliver::FreshSessionStartRequest,
) -> (Trace, Result<Plan, Reason>) {
    let mut trace = Trace {
        signal: Signal::Dispatch,
        merge_key: String::new(),
        session_id: None,
        turn_id: None,
        team_id: None,
        human: false,
    };
    let plan = (|| {
        if req.source_kind != crate::inbox::InboxSourceKind::InternalSession {
            return Err(Reason::NotInternalSession);
        }
        let id = usage_reporter_session(headers).ok_or(Reason::CallerUnresolved)?;
        if req.from_session_id.as_deref() != Some(&id) {
            return Err(Reason::SenderMismatch);
        }
        let generation =
            request_sidecar_generation(headers).map_err(|_| Reason::CallerUnresolved)?;
        let manager = get_sidecar_state().ok_or(Reason::HostUnavailable)?;
        let s = manager
            .lock()
            .map_err(|_| Reason::HostUnavailable)?
            .matter_session_source(&id, generation)
            .ok_or(Reason::CallerUnresolved)?;
        trace.session_id = Some(id);
        trace.turn_id = s.active_turn_id.clone();
        trace.team_id = team_of(&s.workspace_path);
        let team = trace.team_id.as_deref().ok_or(Reason::TeamUnresolved)?;
        if !req.reply_back {
            return Err(Reason::NoReplyExpected);
        }
        if req.agent_id != team
            || team_of(std::path::Path::new(&req.workspace_path)).as_deref() != Some(team)
        {
            return Err(Reason::CrossTeam);
        }
        if s.active_task_id.is_some() {
            return Err(Reason::AutomationTurn);
        }
        if s.active_delegation.is_some() {
            return Err(Reason::HopLimit);
        }
        let data = crate::app_dirs::agenteam_data_dir().ok_or(Reason::HostUnavailable)?;
        if s.active_turn_origin == Some(TurnOriginKind::SessionInbox) {
            return verified_chain(
                &s,
                active_receipt(manager, headers, &s),
                Some(team),
                Some(&data),
                identities,
            )
            .map(Plan::Continue);
        }
        let (session, turn) = root_for_delegation(&s)?;
        trace.human = true;
        candidate_input(
            &data,
            identities,
            team,
            (&session, &turn),
            s.active_turn_origin == Some(TurnOriginKind::ImPrivate),
            None,
            Some(&req.prompt),
        )
        .map(Plan::Open)
    })();
    (trace, plan)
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
        TurnOriginKind::ImGroup
        | TurnOriginKind::Automation
        | TurnOriginKind::PeerReview
        | TurnOriginKind::Unknown => false,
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
                | "diagnose"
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
    allowed(check_session(data, id, true))
}

#[cfg(test)]
fn known_source(data: &std::path::Path, id: &str) -> Option<bool> {
    allowed(check_session(data, id, false))
}

fn allowed(check: Result<(), Reason>) -> Option<bool> {
    match check {
        Ok(()) => Some(true),
        Err(Reason::SessionStoreUnreadable) => None,
        Err(_) => Some(false),
    }
}

fn check_session(data: &std::path::Path, id: &str, allow_missing: bool) -> Result<(), Reason> {
    session_admission(data, id, allow_missing, false)
}

fn live_session(data: &std::path::Path, id: &str) -> Result<(), Reason> {
    session_admission(data, id, false, true)
}

fn session_admission(
    data: &std::path::Path,
    id: &str,
    allow_missing: bool,
    live: bool,
) -> Result<(), Reason> {
    let bindings = read_bindings(data)?;
    let bound = binding_team(&bindings, id)?;
    let missing = || {
        if allow_missing {
            Ok(())
        } else {
            Err(Reason::SessionUnknown)
        }
    };
    let raw = match std::fs::read_to_string(data.join("sessions.json")) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return missing(),
        Err(_) => return Err(Reason::SessionStoreUnreadable),
    };
    let rows: Vec<Value> = serde_json::from_str(crate::utils::bom::strip_bom(&raw))
        .map_err(|_| Reason::SessionStoreUnreadable)?;
    let mut matches = rows.iter().filter(|r| r["id"] == id);
    let Some(row) = matches.next() else {
        return missing();
    };
    if matches.next().is_some() {
        return Err(Reason::SessionAmbiguous);
    }
    check_session_row(row, live, bound.is_some())
}

fn check_session_row(row: &Value, live: bool, bound_private: bool) -> Result<(), Reason> {
    if row["origin"]["imGroup"] == true
        || row["imGroup"] == true
        || row["sourceType"] == "group"
        || row["groupId"].as_str().is_some_and(|s| !s.is_empty())
    {
        return Err(Reason::GroupChat);
    }
    if crate::session_visibility::is_system_maintenance_session(row) {
        return Err(Reason::SystemSession);
    }
    if crate::session_visibility::is_meeting_session(row) {
        return Err(Reason::MeetingSession);
    }

    let source = row["source"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if source.ends_with("_group") || matches!(source.as_str(), "group" | "team_ai") {
        return Err(Reason::GroupChat);
    }
    if !live
        && matches!(
            source.as_str(),
            "cron" | "heartbeat" | "task_run" | "internal_watcher"
        )
    {
        return Err(Reason::AutomationTurn);
    }
    if !live && crate::im::session_commands::is_automation_or_maintenance_session(row) {
        return Err(Reason::ScheduledSession);
    }
    if crate::session_metadata::is_group_chat_session_record(row)
        && !bound_private
        && !source.ends_with("_private")
        && row["origin"]["imGroup"] != false
    {
        return Err(Reason::ChannelUnverified);
    }
    Ok(())
}

type Bindings = std::collections::HashMap<String, Vec<(String, Value)>>;

fn read_bindings(data: &std::path::Path) -> Result<Bindings, Reason> {
    let mut bindings = Bindings::new();
    let config = data.join("config.json");
    if !config.try_exists().map_err(|_| Reason::ChannelUnverified)? {
        return Ok(bindings);
    }
    for ch in config_store::read_channel_discovery_configs(&config)
        .map_err(|_| Reason::ChannelUnverified)?
    {
        let Some(team) = ch.agent_id else {
            continue;
        };
        if [&team, &ch.id]
            .iter()
            .any(|s| s.is_empty() || s.contains("..") || s.contains(['/', '\\', ':']) || *s == ".")
        {
            return Err(Reason::ChannelUnverified);
        }
        let path = data
            .join("agents")
            .join(&team)
            .join("channels")
            .join(ch.id)
            .join("state.json");
        let raw = match std::fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(Reason::ChannelUnverified),
        };
        let state: Value = serde_json::from_str(crate::utils::bom::strip_bom(&raw))
            .map_err(|_| Reason::ChannelUnverified)?;
        for binding in state["activeSessions"].as_array().into_iter().flatten() {
            if let Some(id) = binding["sessionId"].as_str() {
                bindings
                    .entry(id.into())
                    .or_default()
                    .push((team.clone(), binding["sourceType"].clone()));
            }
        }
    }
    Ok(bindings)
}

fn binding_team<'a>(bindings: &'a Bindings, id: &str) -> Result<Option<&'a str>, Reason> {
    let mut owner = None;
    for (team, kind) in bindings.get(id).into_iter().flatten() {
        match kind.as_str() {
            Some("private") => {
                if owner.replace(team.as_str()).is_some_and(|old| old != team) {
                    return Err(Reason::CrossTeam);
                }
            }
            Some("group") => return Err(Reason::GroupChat),
            _ => return Err(Reason::ChannelUnverified),
        }
    }
    Ok(owner)
}

/// One read per metadata file, including channel state. No store recovery or transcript scans.
pub(crate) fn evaluate_sessions(data: &std::path::Path, ids: &[String]) -> Vec<Value> {
    let bindings = read_bindings(data);
    let team_for = config_store::workspace_team_lookup(&data.join("projects.json"));
    let rows = std::fs::read_to_string(data.join("sessions.json"))
        .ok()
        .and_then(|raw| {
            serde_json::from_str::<Vec<Value>>(crate::utils::bom::strip_bom(&raw)).ok()
        });
    let mut index = std::collections::HashMap::new();
    for row in rows.iter().flatten() {
        if let Some(id) = row["id"].as_str() {
            index
                .entry(id)
                .and_modify(|v| *v = Err(Reason::SessionAmbiguous))
                .or_insert(Ok(row));
        }
    }
    let mut teams = std::collections::HashMap::new();
    let mut evaluate = |id: &str| -> Result<(String, &'static str), Reason> {
        let bound = binding_team(bindings.as_ref().map_err(|e| *e)?, id)?;
        if rows.is_none() {
            return Err(Reason::SessionStoreUnreadable);
        }
        let row = (*index.get(id).ok_or(Reason::SessionUnknown)?)?;
        check_session_row(row, false, bound.is_some())?;
        let origin = row["origin"]["kind"].as_str();
        let private = bound.is_some()
            || row["source"]
                .as_str()
                .is_some_and(|s| s.ends_with("_private"))
            || (origin == Some("agent-channel") && row["origin"]["imGroup"] == false);
        if !private
            && origin != Some("desktop")
            && !(origin.is_none() && row["source"] == "desktop")
        {
            return Err(Reason::SessionUnknown);
        }
        let path = row["agentDir"].as_str().ok_or(Reason::TeamUnresolved)?;
        let team = teams
            .entry(path)
            .or_insert_with(|| team_for(path))
            .clone()
            .ok_or(Reason::TeamUnresolved)?;
        if bound.is_some_and(|t| t != team) || row["teamId"].as_str().is_some_and(|t| t != team) {
            return Err(Reason::CrossTeam);
        }
        Ok((team, if private { "im_private" } else { "desktop" }))
    };
    ids.iter().map(|id| match evaluate(id) {
        Ok((team, channel)) => json!({"sessionId":id,"teamId":team,"admitted":true,"reason":null,"channelKind":channel}),
        Err(reason) => json!({"sessionId":id,"teamId":null,"admitted":false,"reason":reason,"channelKind":null}),
    }).collect()
}

/// Whether each session may carry matters at all, for lists that have no live
/// turn to judge. `None` means yes.
#[cfg(test)]
fn verdicts(data: &std::path::Path, ids: &[String]) -> Vec<Option<Reason>> {
    ids.iter()
        .map(|id| check_session(data, id, false).err())
        .collect()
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
    let team = team_of(&source.workspace_path)?;
    Some(crate::session_activity::InboxAuthority::Receipt {
        team,
        child: actor.clone(),
        requests: answered_requests(msg.session_event.as_ref()?),
    })
}

/// A batched receipt answers several requests, a plain one exactly one.
fn answered_requests(event: &Value) -> Vec<String> {
    let mut ids: Vec<String> = event["requestEventIds"]
        .as_array()
        .into_iter()
        .flatten()
        .chain([&event["requestEventId"]])
        .filter_map(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(Into::into)
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// The receipt this session is reading right now. It only says which matter may
/// go on; it is never a grant, and a turn under a grant has no use for it.
pub(super) fn active_receipt(
    manager: &crate::sidecar::ManagedSidecarManager,
    headers: &HeaderMap,
    source: &SessionProcessSource,
) -> Option<Chain> {
    if source.active_delegation.is_some()
        || source.active_turn_origin != Some(TurnOriginKind::SessionInbox)
    {
        return None;
    }
    let Ok(generation) = request_sidecar_generation(headers) else {
        return None;
    };
    let Ok(state) = manager.lock() else {
        return None;
    };
    receipt_for_turn(
        &state,
        &source.product_session_id,
        generation,
        source.active_turn_id.as_deref()?,
    )
}

pub(super) fn receipt_for_turn(
    state: &crate::sidecar::SidecarManager,
    session: &str,
    generation: u64,
    turn: &str,
) -> Option<Chain> {
    match state.active_receipt(session, generation, Some(turn))? {
        crate::session_activity::InboxAuthority::Receipt {
            team,
            child,
            requests,
        } => Some(Chain {
            session: session.to_owned(),
            team: team.clone(),
            child: child.clone(),
            requests: requests.clone(),
        }),
        crate::session_activity::InboxAuthority::Request(_) => None,
    }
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

fn mandate(headers: &HeaderMap, request: &Request) -> Option<(String, String)> {
    let generation = request_sidecar_generation(headers).ok()?;
    let session = usage_reporter_session(headers)?;
    let manager = get_sidecar_state()?;
    let source = manager
        .lock()
        .ok()?
        .resolve_session_process_source(&request.sidecar_id, generation)?;
    if source.product_session_id != session
        || source.active_turn_id.as_ref() != Some(&request.turn_id)
        || source.active_turn_origin != Some(request.origin)
        || source.active_delegation.is_some()
        || source.active_task_id.is_some()
    {
        return None;
    }
    let team = team_of(&source.workspace_path)?;
    let data = crate::app_dirs::agenteam_data_dir()?;
    live_session(&data, &session).ok()?;
    let rows: Vec<Value> =
        serde_json::from_slice(&std::fs::read(data.join("sessions.json")).ok()?).ok()?;
    if crate::session_visibility::is_hidden_or_ephemeral(rows.iter().find(|r| r["id"] == session)?)
    {
        return None;
    }
    if !crate::employee_store::read_employees_snapshot_in_dir(&data)
        .iter()
        .any(|e| {
            e.team_agent_id == team
                && e.active_session_id == session
                && e.coordinator_guardrails.is_some()
        })
    {
        return None;
    }
    if request.origin == TurnOriginKind::SessionInbox {
        let chain = active_receipt(manager, headers, &source)?;
        if chain.session != session
            || chain.team != team
            || !crate::dispatch::valid_receipt(&team, &session, &chain.child, &chain.requests)
        {
            return None;
        }
    } else {
        root_for_delegation(&source).ok()?;
    }
    Some((team, session))
}

pub(super) async fn pool_status(
    headers: HeaderMap,
    body: Json<Request>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    schedule(Path("status".into()), headers, body).await
}
pub(super) async fn schedule(
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(request): Json<Request>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let caller = crate::dispatch::agent_action(&action)
        .ok()
        .and_then(|_| mandate(&headers, &request));
    let (status, value) = match caller {
        None => (
            StatusCode::FORBIDDEN,
            json!({"ok":false,"code":"DISPATCH_FORBIDDEN","error":"Coordinator access denied"}),
        ),
        Some((team, root)) => {
            match crate::dispatch::request(&team, &root, &action, request.input) {
                Ok(data) => (StatusCode::OK, json!({"ok":true,"data":data})),
                Err(error) => (StatusCode::BAD_REQUEST, json!({"ok":false,"error":error})),
            }
        }
    };
    let (headers, body) = no_store_json(value);
    (status, headers, body)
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
    if live_session(&data, &session_id).is_err() {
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
            if !delegated || live_session(&data, &root.0).is_err() {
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
        fill_identity(input, identities(&team_id), &team_id, &root.0).ok()?;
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

/// The project of one team, and every registered employee.
type Roster = (String, Vec<crate::employee_store::EmployeeRecord>);

fn identities(team: &str) -> Option<Roster> {
    let project = config_store::project_id_for_agent(team)?;
    if config_store::agent_id_for_project(&project)? != team {
        return None;
    }
    let employees = crate::employee_store::read_employees_snapshot_in_dir(
        &crate::app_dirs::agenteam_data_dir()?,
    );
    Some((project, employees))
}

fn fill_identity(
    input: &mut Value,
    roster: Option<Roster>,
    team: &str,
    session: &str,
) -> Result<(), Reason> {
    let (project, employees) = roster.ok_or(Reason::TeamUnresolved)?;
    let owner = desk(&employees, team, session, Reason::OwnerMissing)?;
    let obj = input.as_object_mut().ok_or(Reason::InvalidInput)?;
    for (k, v) in [
        ("workspaceId", json!(project)),
        ("teamId", json!(team)),
        ("ownerEmployeeId", json!(owner.id)),
        ("expectedRevision", json!(0)),
    ] {
        if obj.entry(k).or_insert_with(|| v.clone()) != &v {
            return Err(Reason::IdentityConflict);
        }
    }
    if let Some(ids) = input.get("participantEmployeeIds") {
        for id in ids.as_array().ok_or(Reason::InvalidInput)? {
            if !employees
                .iter()
                .any(|e| e.team_agent_id == team && id == &e.id)
            {
                return Err(Reason::IdentityConflict);
            }
        }
    }
    Ok(())
}

/// The one employee of this team whose current desk is this session.
fn desk<'a>(
    employees: &'a [crate::employee_store::EmployeeRecord],
    team: &str,
    session: &str,
    missing: Reason,
) -> Result<&'a crate::employee_store::EmployeeRecord, Reason> {
    let mut rows = employees.iter().filter(|e| e.active_session_id == session);
    let row = rows.next().ok_or(missing)?;
    if row.team_agent_id != team {
        return Err(Reason::CrossTeam);
    }
    if rows.next().is_some() {
        return Err(Reason::OwnerAmbiguous);
    }
    Ok(row)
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
    if !session.is_empty() {
        let verdict = evaluate_sessions(&crate::app_dirs::agenteam_data_dir()?, &[session.into()]).pop()?;
        if verdict["admitted"] != true || verdict["teamId"] != team {
            return None;
        }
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
    data: &std::path::Path,
    roster: impl Fn(&str) -> Option<Roster>,
    team: &str,
    (session, turn): (&str, &str),
    private: bool,
    goal: Option<&str>,
    task: Option<&str>,
) -> Result<Value, Reason> {
    live_session(data, session)?;
    if private && deferred(session, turn) {
        return Err(Reason::PrivateDeferred);
    }
    if private && !is_owner(session, turn) {
        return Err(Reason::OwnerUnverified);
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
    fill_identity(&mut input, roster(team), team, session)?;
    crate::matter::lifecycle::prepare(data, &caller, &mut input, goal, task)
        .map_err(|e| Reason::from_error(&e, Reason::TranscriptUnreadable))?;
    Ok(input)
}

fn check_target(
    data: &std::path::Path,
    team: &str,
    session: &str,
    msg: &crate::inbox::PendingInboxMessage,
) -> Result<(), Reason> {
    if !msg.reply_back {
        return Err(Reason::NoReplyExpected);
    }

    if msg.network_return.is_some() {
        return Err(Reason::NetworkTarget);
    }
    if msg.to_session_id == session {
        return Err(Reason::SelfTarget);
    }

    check_session(data, &msg.to_session_id, true)?;
    let employees = crate::employee_store::read_employees_snapshot_in_dir(data);
    desk(
        &employees,
        team,
        &msg.to_session_id,
        Reason::TargetUnregistered,
    )?;
    Ok(())
}

fn delegation_input(
    data: &std::path::Path,
    roster: impl Fn(&str) -> Option<Roster>,
    grant: &crate::session_activity::DelegationProvenance,
    msg: &crate::inbox::PendingInboxMessage,
) -> Result<Value, Reason> {
    let (session, turn) = grant.matter_root.as_ref().ok_or(Reason::TurnMissing)?;
    if grant.hop != 1 {
        return Err(Reason::HopLimit);
    }
    let team = &grant.origin_team_agent_id;
    check_target(data, team, session, msg)?;
    candidate_input(
        data,
        roster,
        team,
        (session, turn),
        grant.root_origin == DelegationRootOrigin::ImPrivate,
        None,
        Some(&msg.text),
    )
}

pub(super) fn goal_started(
    goal: &crate::session_goal::SessionGoal,
    team_of: impl FnOnce(&std::path::Path) -> Option<String>,
) {
    let key = format!("goal:{}", goal.id);
    let result = goal_input(goal);
    if matches!(&result, Err(reason) if goal_known(&key, *reason)) {
        return;
    }
    let trace = Trace {
        signal: Signal::Goal,
        merge_key: key.clone(),
        session_id: Some(goal.session_id.clone()),
        turn_id: goal.current_turn.as_ref().map(|t| t.queue_id.clone()),
        team_id: team_of(std::path::Path::new(&goal.workspace_path)),
        human: result.is_ok(),
    };
    match result {
        Ok(input) => crate::matter::lifecycle::start(input, &key, &goal.session_id, &trace, &[]),
        Err(reason) => trace.reject(reason),
    }
}

fn goal_input(goal: &crate::session_goal::SessionGoal) -> Result<Value, Reason> {
    use crate::session_goal::{GoalStatus, GoalTurnKind};
    use crate::sidecar::SidecarOwner;
    let turn = goal.current_turn.as_ref().ok_or(Reason::TurnMissing)?;
    if goal.status != GoalStatus::Active {
        return Err(Reason::GoalInactive);
    }
    if turn.kind != GoalTurnKind::UserQuery {
        return Err(Reason::GoalContinuation);
    }
    let session = &goal.session_id;
    let (source, owners) = {
        let state = get_sidecar_state().ok_or(Reason::HostUnavailable)?;
        let state = state.lock().map_err(|_| Reason::HostUnavailable)?;
        (
            state
                .matter_session_source(session, turn.sidecar_generation)
                .ok_or(Reason::CallerUnresolved)?,
            state
                .session_owners_and_workspace(session)
                .ok_or(Reason::CallerUnresolved)?
                .0,
        )
    };
    if source.active_turn_id.as_deref() != Some(&turn.queue_id) {
        return Err(Reason::TurnMissing);
    }
    if source.active_task_id.is_some() || owners.iter().any(|o| matches!(o, SidecarOwner::Task(_)))
    {
        return Err(Reason::AutomationTurn);
    }
    let private = match source.active_turn_origin.ok_or(Reason::OriginUnreported)? {
        TurnOriginKind::Desktop
            if owners
                .iter()
                .any(|o| matches!(o, SidecarOwner::Tab(_) | SidecarOwner::Companion(_))) =>
        {
            false
        }
        TurnOriginKind::ImPrivate => true,
        other => return Err(refused_origin(other)),
    };
    let team = team_of(&source.workspace_path).ok_or(Reason::TeamUnresolved)?;
    if team_of(std::path::Path::new(&goal.workspace_path)).ok_or(Reason::TeamUnresolved)? != team {
        return Err(Reason::CrossTeam);
    }
    let data = crate::app_dirs::agenteam_data_dir().ok_or(Reason::HostUnavailable)?;
    candidate_input(
        &data,
        identities,
        &team,
        (session, &turn.queue_id),
        private,
        Some(&goal.id),
        Some(&goal.objective),
    )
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
        || live_session(&crate::app_dirs::agenteam_data_dir()?, session).is_err()
    {
        return None;
    }
    let team = team_of(&source.workspace_path)?;
    let mut input = json!({});
    fill_identity(&mut input, identities(&team), &team, session).ok()?;
    input["turnId"] = json!(source.active_turn_id?);
    Some(input)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HierarchyQueryRequest {
    team_id: String,
    #[serde(default)]
    matter_id: Option<String>,
    #[serde(default)]
    caller_session_id: String,
    #[serde(default)]
    caller_turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct HierarchySyncRequest {
    team_id: String,
    matter_id: String,
    #[serde(default)]
    owner_employee_id: Option<String>,
    #[serde(default)]
    direct_bypass: Option<Value>,
    #[serde(default)]
    dispatch_stats: Option<Value>,
}

pub(super) async fn hierarchy_query(
    Json(req): Json<HierarchyQueryRequest>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let (status, body) = match crate::matter::ipc::hierarchy_query(
        req.team_id.trim(),
        req.matter_id.as_deref(),
        req.caller_session_id.trim(),
        req.caller_turn_id.as_deref(),
    ) {
        Ok(data) => (StatusCode::OK, json!({ "ok": true, "data": data })),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "ok": false, "error": error }),
        ),
    };
    let (headers, json) = no_store_json(body);
    (status, headers, json)
}

pub(super) async fn hierarchy_sync(
    Json(req): Json<HierarchySyncRequest>,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let (status, body) = match crate::matter::ipc::hierarchy_sync(
        req.team_id.trim(),
        req.matter_id.trim(),
        req.owner_employee_id,
        req.direct_bypass,
        req.dispatch_stats,
    ) {
        Ok(data) => (StatusCode::OK, json!({ "ok": true, "data": data })),
        Err(error) => {
            let status = if error == "Matter not found" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, json!({ "ok": false, "error": error }))
        }
    };
    let (headers, json) = no_store_json(body);
    (status, headers, json)
}

#[cfg(test)]
#[tokio::test]
async fn dispatch_resume_is_forbidden_even_before_resolving_caller() {
    let request = Request {
        sidecar_id: "agent".into(),
        turn_id: "turn".into(),
        origin: TurnOriginKind::Desktop,
        input: json!({}),
    };
    let (status, _, _) = schedule(Path("resume".into()), HeaderMap::new(), Json(request)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
