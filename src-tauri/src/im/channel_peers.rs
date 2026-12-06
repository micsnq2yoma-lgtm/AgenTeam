//! Read projection of an Agent's IM Channels and their known conversation peers.
//! Used by Task Center notification destination pickers.
use super::{
    access::AccessMode,
    channel_messaging::{binding_target, ChannelCapability},
    config_store::read_agent_configs_from_disk,
    health,
    platform_capabilities::supports_access_control,
    router::SessionRouter,
    types::{
        AgentConfigRust, ChannelConfigRust, GroupPermissionStatus, ImActiveSession, ImHealthState,
        ImPlatform, ImSourceType, ImStatus, PeerSessionHistory,
    },
    HealthManager, ManagedAgents,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc};
use tokio::sync::Mutex;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChannelPeer {
    id: String,
    session_key: Option<String>,
    source_type: ImSourceType,
    source_id: String,
    name: Option<String>,
    session_id: Option<String>,
    session_ids: Vec<String>,
    access: Option<&'static str>,
}

fn agent_config(id: &str) -> Result<AgentConfigRust, String> {
    read_agent_configs_from_disk()
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "Agent workspace unavailable".to_string())
}

fn read_health(agent: &str, channel: &str) -> Result<ImHealthState, String> {
    match std::fs::read_to_string(health::agent_channel_health_path(agent, channel)) {
        Ok(text) => serde_json::from_str(crate::utils::bom::strip_bom(&text))
            .map_err(|e| format!("Channel state is unreadable: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ImHealthState::default()),
        Err(e) => Err(format!("Cannot read Channel state: {e}")),
    }
}

struct LiveChannel {
    router: Arc<Mutex<SessionRouter>>,
    health: Arc<HealthManager>,
}

async fn live_channel(agents: &ManagedAgents, agent: &str, channel: &str) -> Option<LiveChannel> {
    let guard = agents.lock().await;
    let bot = &guard.get(agent)?.channels.get(channel)?.bot_instance;
    Some(LiveChannel {
        router: bot.router.clone(),
        health: bot.health.clone(),
    })
}

/// Names the operator already gave this peer in the Channel's access settings.
fn configured_peer_name(
    channel: &ChannelConfigRust,
    source_type: &ImSourceType,
    source_id: &str,
) -> Option<String> {
    let name = match source_type {
        ImSourceType::Group => channel
            .group_permissions
            .iter()
            .find(|group| group.group_id == source_id)
            .map(|group| group.group_name.clone()),
        _ => channel.user_display_names.get(source_id).cloned(),
    };
    name.filter(|name| !name.trim().is_empty())
}

// Only existing adapter address contracts can bridge legacy records without
// observed sender metadata. In particular, native Feishu chat_id is NOT open_id.
fn legacy_user_id(channel: &ChannelConfigRust, peer: &PeerSessionHistory) -> Option<String> {
    if peer.source_type != ImSourceType::Private {
        return None;
    }
    if channel.channel_type == ImPlatform::Telegram {
        return peer
            .source_id
            .parse::<u64>()
            .ok()
            .map(|_| peer.source_id.clone());
    }
    let capability = ChannelCapability {
        id: channel.id.clone(),
        platform: channel.channel_type.clone(),
        name: None,
        mode: channel.message_delivery_mode,
        group_activation: None,
        agent_id: None,
        health_path: Default::default(),
    };
    binding_target(&capability, &peer.source_id, &peer.source_type)
        .ok()
        .filter(|target| target.target_type == "user")
        .map(|target| target.id)
}

fn user_matches(
    channel: &ChannelConfigRust,
    configured: &str,
    user: Option<&str>,
    username: Option<&str>,
) -> bool {
    user == Some(configured)
        || (channel.channel_type == ImPlatform::Telegram
            && username.is_some_and(|name| name.eq_ignore_ascii_case(configured)))
}

fn access(
    channel: &ChannelConfigRust,
    kind: &ImSourceType,
    id: &str,
    user: Option<&str>,
    username: Option<&str>,
) -> Option<&'static str> {
    if !supports_access_control(&channel.channel_type) {
        return None;
    }
    let group = *kind == ImSourceType::Group;
    if (group
        && channel
            .access
            .blocked_group_ids
            .iter()
            .any(|value| value == id))
        || (!group
            && channel
                .access
                .blocked_user_ids
                .iter()
                .any(|value| user == Some(value.as_str())))
    {
        return Some("blocked");
    }
    if channel.access.access_mode == Some(AccessMode::Open) {
        return Some("open");
    }
    if group {
        channel
            .group_permissions
            .iter()
            .find(|g| g.group_id == id)
            .map(|g| match g.status {
                GroupPermissionStatus::Pending => "pending",
                GroupPermissionStatus::Approved => "approved",
            })
    } else {
        channel
            .allowed_users
            .iter()
            .any(|id| user_matches(channel, id, user, username))
            .then_some("bound")
    }
}

fn project_peers(
    channel: &ChannelConfigRust,
    current: Vec<ImActiveSession>,
    history: Vec<PeerSessionHistory>,
) -> Vec<ChannelPeer> {
    let mut history: BTreeMap<_, _> = history
        .into_iter()
        .map(|p| (p.session_key.clone(), p))
        .collect();
    for active in &current {
        let entry = history
            .entry(active.session_key.clone())
            .or_insert_with(|| PeerSessionHistory {
                session_key: active.session_key.clone(),
                source_type: active.source_type.clone(),
                source_id: active
                    .source_id
                    .clone()
                    .unwrap_or_else(|| crate::im::router::parse_session_key(&active.session_key).1),
                source_display_name: active.source_display_name.clone(),
                user_id: None,
                user_username: None,
                workspace_path: active.workspace_path.clone(),
                session_ids: Vec::new(),
                last_announced_context: None,
            });
        if active.metadata_indexed && !entry.session_ids.contains(&active.session_id) {
            entry.session_ids.push(active.session_id.clone());
        }
    }
    let mut peers: BTreeMap<String, ChannelPeer> = BTreeMap::new();
    let mut represented_users = Vec::new();
    for peer in history.into_values() {
        let active = current.iter().find(|p| p.session_key == peer.session_key);
        let user = peer
            .user_id
            .clone()
            .or_else(|| legacy_user_id(channel, &peer));
        let configured_users: Vec<_> = if peer.source_type == ImSourceType::Private {
            channel
                .allowed_users
                .iter()
                .filter(|id| {
                    user_matches(channel, id, user.as_deref(), peer.user_username.as_deref())
                })
                .collect()
        } else {
            Vec::new()
        };
        represented_users.extend(configured_users.iter().map(|id| (*id).clone()));
        let identity = if peer.source_type == ImSourceType::Group {
            format!("group:{}", peer.source_id)
        } else if let Some(id) = configured_users
            .first()
            .map(|id| id.as_str())
            .or(user.as_deref())
        {
            format!("private:{id}")
        } else {
            format!("chat:{}", peer.source_id)
        };
        let configured_name = if peer.source_type == ImSourceType::Group {
            configured_peer_name(channel, &peer.source_type, &peer.source_id)
        } else {
            configured_users
                .iter()
                .find_map(|id| configured_peer_name(channel, &peer.source_type, id))
                .or_else(|| {
                    user.as_deref()
                        .and_then(|id| configured_peer_name(channel, &peer.source_type, id))
                })
        };
        let name = active
            .and_then(|p| p.source_display_name.clone())
            .into_iter()
            .chain(peer.source_display_name.clone())
            .chain(configured_name)
            .find(|name| {
                !name.trim().is_empty()
                    && name != &peer.source_id
                    && Some(name.as_str()) != user.as_deref()
            });
        let identity = if peers.contains_key(&identity) {
            format!("{identity}\0{}", peer.session_key)
        } else {
            identity
        };
        let next = ChannelPeer {
            id: identity.clone(),
            access: access(
                channel,
                &peer.source_type,
                &peer.source_id,
                user.as_deref(),
                peer.user_username.as_deref(),
            ),
            session_key: Some(peer.session_key),
            source_type: peer.source_type,
            source_id: peer.source_id,
            name,
            session_id: active.map(|p| p.session_id.clone()),
            session_ids: peer.session_ids,
        };
        peers.insert(identity, next);
    }
    if supports_access_control(&channel.channel_type) {
        for user in &channel.allowed_users {
            if represented_users.contains(user) {
                continue;
            }
            let id = format!("private:{user}");
            peers.entry(id.clone()).or_insert_with(|| ChannelPeer {
                id,
                session_key: None,
                source_type: ImSourceType::Private,
                source_id: user.clone(),
                name: configured_peer_name(channel, &ImSourceType::Private, user),
                session_id: None,
                session_ids: Vec::new(),
                access: access(channel, &ImSourceType::Private, user, Some(user), None),
            });
        }
        for group in &channel.group_permissions {
            let id = format!("group:{}", group.group_id);
            peers.entry(id.clone()).or_insert_with(|| ChannelPeer {
                id,
                session_key: None,
                source_type: ImSourceType::Group,
                source_id: group.group_id.clone(),
                name: configured_peer_name(channel, &ImSourceType::Group, &group.group_id),
                session_id: None,
                session_ids: Vec::new(),
                access: access(channel, &ImSourceType::Group, &group.group_id, None, None),
            });
        }
    }
    peers.into_values().collect()
}

/// Enumerate configured IM Channels and their known conversation peers for an Agent.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_im_channel_peers(
    agentState: tauri::State<'_, ManagedAgents>,
    agentId: String,
) -> Result<Value, String> {
    let cfg = agent_config(&agentId)?;
    let mut channels = Vec::new();
    for channel in &cfg.channels {
        let live = live_channel(agentState.inner(), &agentId, &channel.id).await;
        let state = if let Some(live) = &live {
            Ok(live.health.get_state().await)
        } else {
            read_health(&agentId, &channel.id)
        };
        let mut row = json!({
            "channelId": channel.id,
            "platform": channel.channel_type.to_string(),
            "name": channel.name,
            "enabled": channel.enabled,
            "setupCompleted": !channel.is_setup_incomplete(),
            "online": false,
            "status": "stopped",
            "peers": []
        });
        match state {
            Err(error) => {
                row["loadError"] = json!(error);
                row["peers"] = json!(project_peers(channel, Vec::new(), Vec::new()));
            }
            Ok(state) => {
                let running = live.is_some();
                row["online"] = json!(
                    running
                        && channel.enabled
                        && !channel.is_setup_incomplete()
                        && matches!(state.status, ImStatus::Online)
                );
                let (current, history) = if let Some(live) = live {
                    let router = live.router.lock().await;
                    (router.active_sessions(), router.peer_history())
                } else {
                    (state.active_sessions, state.peer_session_history)
                };
                row["status"] = if running {
                    json!(state.status)
                } else {
                    json!("stopped")
                };
                row["error"] = json!(state.error_message);
                row["peers"] = json!(project_peers(channel, current, history));
            }
        }
        channels.push(row);
    }
    Ok(json!({ "channels": channels }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn config() -> ChannelConfigRust {
        serde_json::from_value(json!({
            "id": "c",
            "type": "feishu",
            "enabled": true,
            "allowedUsers": ["ou_user"],
            "userDisplayNames": { "ou_user": "New user" },
            "groupPermissions": [{
                "groupId": "oc_group",
                "groupName": "New group",
                "platform": "feishu",
                "status": "pending",
                "discoveredAt": "t"
            }]
        }))
        .unwrap()
    }

    fn history(kind: &str, id: &str, user: Option<&str>) -> PeerSessionHistory {
        serde_json::from_value(json!({
            "sessionKey": format!("agent:a:feishu:{kind}:{id}"),
            "sourceType": kind,
            "sourceId": id,
            "sourceDisplayName": null,
            "userId": user,
            "workspacePath": "/synthetic",
            "sessionIds": ["old-session"]
        }))
        .unwrap()
    }

    fn rows(channel: &ChannelConfigRust, history: Vec<PeerSessionHistory>) -> Value {
        serde_json::to_value(project_peers(channel, Vec::new(), history)).unwrap()
    }

    #[test]
    fn binding_and_group_discovery_are_visible_before_a_session_exists() {
        let value = rows(&config(), Vec::new());
        assert_eq!(value.as_array().unwrap().len(), 2);
        assert_eq!(value[0]["id"], "group:oc_group");
        assert_eq!(value[0]["access"], "pending");
        assert_eq!(value[1]["name"], "New user");
        assert_eq!(value[1]["access"], "bound");
        for peer in value.as_array().unwrap() {
            assert!(peer["sessionKey"].is_null());
            assert!(peer["sessionId"].is_null());
            assert_eq!(peer["sessionIds"], json!([]));
        }
    }

    #[test]
    fn observed_private_sender_joins_configuration_to_a_distinct_delivery_chat() {
        let value = rows(
            &config(),
            vec![history("private", "oc_p2p", Some("ou_user"))],
        );
        assert_eq!(value.as_array().unwrap().len(), 2);
        assert_eq!(value[1]["id"], "private:ou_user");
        assert_eq!(value[1]["sourceId"], "oc_p2p");
        assert_eq!(value[1]["sessionKey"], "agent:a:feishu:private:oc_p2p");
        assert_eq!(value[1]["name"], "New user");
        assert_eq!(value[1]["sessionIds"], json!(["old-session"]));
    }

    #[test]
    fn old_native_feishu_history_never_guesses_a_sender_from_a_chat_id_or_name() {
        let value = rows(&config(), vec![history("private", "oc_p2p", None)]);
        assert_eq!(value.as_array().unwrap().len(), 3);
        assert_eq!(value[0]["id"], "chat:oc_p2p");
        assert!(value[2]["sessionKey"].is_null());
    }

    #[test]
    fn current_and_old_group_sessions_share_one_permission_row() {
        let channel = config();
        let old = history("group", "oc_group", None);
        let current: ImActiveSession = serde_json::from_value(json!({
            "sessionKey": old.session_key,
            "sessionId": "current",
            "sourceType": "group",
            "sourceId": "oc_group",
            "workspacePath": "/synthetic",
            "messageCount": 0,
            "metadataIndexed": true,
            "lastActive": "t"
        }))
        .unwrap();
        let value = serde_json::to_value(project_peers(&channel, vec![current], vec![old])).unwrap();
        assert_eq!(value.as_array().unwrap().len(), 2);
        assert_eq!(value[0]["access"], "pending");
        assert_eq!(value[0]["sessionId"], "current");
        assert_eq!(value[0]["sessionIds"], json!(["old-session", "current"]));
    }

    #[test]
    fn open_and_blocked_groups_do_not_request_approval() {
        let mut channel = config();
        channel.access.access_mode = Some(AccessMode::Open);
        assert_eq!(rows(&channel, vec![])[0]["access"], "open");
        channel.access.blocked_group_ids.push("oc_group".into());
        assert_eq!(rows(&channel, vec![])[0]["access"], "blocked");
    }

    #[test]
    fn legacy_user_address_contracts_and_telegram_aliases_do_not_duplicate_users() {
        let mut channel = config();
        channel.channel_type = ImPlatform::OpenClaw("wecom-openclaw-plugin".into());
        assert_eq!(
            rows(&channel, vec![history("private", "ou_user", None)])
                .as_array()
                .unwrap()
                .len(),
            2
        );
        channel.channel_type = ImPlatform::Telegram;
        channel.allowed_users = vec!["Alice".into(), "42".into()];
        let mut peer = history("private", "42", Some("42"));
        peer.user_username = Some("alice".into());
        let value = rows(&channel, vec![peer]);
        assert_eq!(value.as_array().unwrap().len(), 2);
        assert_eq!(value[1]["id"], "private:Alice");
        assert_eq!(value[1]["access"], "bound");
    }
}
