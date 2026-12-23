use std::sync::Arc;

use super::{adapter, types::ImSourceType, AnyAdapter, ManagedAgents, ManagedImBots};

#[derive(Clone)]
pub(crate) struct SessionChannelTarget {
    pub adapter: Arc<AnyAdapter>,
    pub chat_id: String,
    pub session_key: String,
    pub channel_id: String,
    pub source_type: ImSourceType,
    pub name: Option<String>,
    pub workspace_path: std::path::PathBuf,
}

type ChannelSnapshot = (
    String,
    Arc<AnyAdapter>,
    Arc<tokio::sync::Mutex<super::router::SessionRouter>>,
);

async fn find_in_snapshots(
    snapshots: Vec<ChannelSnapshot>,
    session_id: &str,
) -> Option<SessionChannelTarget> {
    for (channel_id, adapter, router) in snapshots {
        let router = router.lock().await;
        let peer = router
            .peer_sessions_iter()
            .find(|peer| peer.session_id == session_id)
            .map(|peer| {
                (
                    peer.source_id.clone(),
                    peer.session_key.clone(),
                    peer.source_type.clone(),
                    peer.source_display_name.clone(),
                    peer.workspace_path.clone(),
                )
            });
        drop(router);
        if let Some((chat_id, session_key, source_type, name, workspace_path)) = peer {
            return Some(SessionChannelTarget {
                adapter,
                chat_id,
                session_key,
                channel_id,
                source_type,
                name,
                workspace_path,
            });
        }
    }
    None
}

/// Tool resolution requires exact cardinality. The existing automatic router's
/// first-match behavior is intentionally not changed by this API.
pub(crate) async fn exact_live_bindings(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
) -> (
    Vec<SessionChannelTarget>,
    std::collections::HashMap<String, Arc<AnyAdapter>>,
) {
    let mut snapshots = Vec::new();
    if let Some(agents) = agents {
        let agents = agents.lock().await;
        for agent in agents.values() {
            for (id, channel) in &agent.channels {
                snapshots.push((
                    id.clone(),
                    Arc::clone(&channel.bot_instance.adapter),
                    Arc::clone(&channel.bot_instance.router),
                ));
            }
        }
    }
    if let Some(bots) = im_bots {
        let bots = bots.lock().await;
        for (id, bot) in bots.iter() {
            if !snapshots.iter().any(|(existing, _, _)| existing == id) {
                snapshots.push((
                    id.clone(),
                    Arc::clone(&bot.adapter),
                    Arc::clone(&bot.router),
                ));
            }
        }
    }
    let live_channels = snapshots
        .iter()
        .map(|(id, adapter, _)| (id.clone(), Arc::clone(adapter)))
        .collect();
    let mut bindings = Vec::new();
    for (channel_id, adapter, router) in snapshots {
        for peer in router
            .lock()
            .await
            .peer_sessions_iter()
            .filter(|peer| peer.session_id == session_id)
        {
            bindings.push(SessionChannelTarget {
                adapter: Arc::clone(&adapter),
                channel_id: channel_id.clone(),
                chat_id: peer.source_id.clone(),
                session_key: peer.session_key.clone(),
                source_type: peer.source_type.clone(),
                name: peer.source_display_name.clone(),
                workspace_path: peer.workspace_path.clone(),
            });
        }
    }
    (bindings, live_channels)
}

async fn bound_ids_in_snapshots(snapshots: Vec<ChannelSnapshot>) -> Vec<String> {
    let mut session_ids = Vec::new();
    for (_, _, router) in snapshots {
        session_ids.extend(router.lock().await.bound_session_ids());
    }
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PersistedSessionChannelBinding {
    pub channel_id: String,
    pub platform: String,
    pub channel_name: Option<String>,
    pub source_type: ImSourceType,
    pub enabled: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct PersistedChannelCandidate {
    pub channel_id: String,
    pub platform: String,
    pub channel_name: Option<String>,
    pub enabled: bool,
    pub health_path: std::path::PathBuf,
}

fn configured_channel_candidates() -> Vec<PersistedChannelCandidate> {
    let mut candidates = super::config_store::read_agent_configs_from_disk()
        .into_iter()
        .flat_map(|agent| {
            let agent_name = agent.name.clone();
            agent.channels.into_iter().map(move |channel| {
                let channel_name = channel
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        let trimmed = agent_name.trim();
                        (!trimmed.is_empty()).then(|| trimmed.to_string())
                    });
                PersistedChannelCandidate {
                    channel_id: channel.id.clone(),
                    platform: channel.channel_type.to_string(),
                    channel_name,
                    enabled: channel.enabled,
                    health_path: super::health::agent_channel_health_path(&agent.id, &channel.id),
                }
            })
        })
        .collect::<Vec<_>>();
    candidates.extend(
        super::config_store::read_im_configs_from_disk()
            .into_iter()
            .map(|(bot_id, config)| PersistedChannelCandidate {
                channel_id: bot_id.clone(),
                platform: config.platform.to_string(),
                channel_name: config
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                enabled: config.enabled,
                health_path: super::health::bot_health_path(&bot_id),
            }),
    );
    candidates
}

fn configured_channel_health_paths() -> Vec<std::path::PathBuf> {
    configured_channel_candidates()
        .into_iter()
        .map(|candidate| candidate.health_path)
        .collect()
}

pub(crate) fn find_persisted_channel_binding_in_candidates(
    candidates: &[PersistedChannelCandidate],
    session_id: &str,
) -> Option<PersistedSessionChannelBinding> {
    let trimmed_target = session_id.trim();
    if trimmed_target.is_empty() {
        return None;
    }
    for candidate in candidates {
        let Ok(content) = std::fs::read_to_string(&candidate.health_path) else {
            continue;
        };
        let Ok(state) = serde_json::from_str::<super::types::ImHealthState>(
            crate::utils::bom::strip_bom(&content),
        ) else {
            continue;
        };
        if let Some(active) = state
            .active_sessions
            .into_iter()
            .find(|session| session.session_id.trim() == trimmed_target)
        {
            return Some(PersistedSessionChannelBinding {
                channel_id: candidate.channel_id.clone(),
                platform: candidate.platform.clone(),
                channel_name: candidate.channel_name.clone(),
                source_type: active.source_type,
                enabled: candidate.enabled,
            });
        }
    }
    None
}

/// Resolve the persisted IM channel binding for a session even when the
/// channel is currently disabled, stopped, or disconnected (absent from live
/// `ManagedAgents` / `ManagedImBots`). Returns `None` for pure-desktop
/// sessions that were never bound to any configured IM channel.
pub(crate) fn find_persisted_channel_binding_for_session(
    session_id: &str,
) -> Option<PersistedSessionChannelBinding> {
    let candidates = configured_channel_candidates();
    find_persisted_channel_binding_in_candidates(&candidates, session_id)
}

fn persisted_bound_session_ids(paths: impl IntoIterator<Item = std::path::PathBuf>) -> Vec<String> {
    let mut session_ids = paths
        .into_iter()
        .flat_map(|path| super::health::persisted_active_session_ids(&path))
        .collect::<Vec<_>>();
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

fn configured_bound_session_ids() -> Vec<String> {
    persisted_bound_session_ids(configured_channel_health_paths())
}

pub(crate) fn configured_session_binding_exists(session_id: &str) -> bool {
    configured_bound_session_ids()
        .iter()
        .any(|bound_id| bound_id == session_id)
}

pub(crate) async fn has_session_binding(
    agents: &ManagedAgents,
    im_bots: &ManagedImBots,
    session_id: &str,
) -> bool {
    configured_session_binding_exists(session_id)
        || find_channel_for_session(Some(agents), Some(im_bots), session_id)
            .await
            .is_some()
}

/// Resolve the live IM channel bound to a session without holding an outer
/// ManagedAgents/ManagedImBots lock across router awaits.
pub(crate) async fn find_channel_for_session(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
) -> Option<SessionChannelTarget> {
    if let Some(agents) = agents {
        let snapshots = {
            let agents = agents.lock().await;
            agents
                .values()
                .flat_map(|agent| {
                    agent.channels.iter().map(|(channel_id, channel)| {
                        (
                            channel_id.clone(),
                            Arc::clone(&channel.bot_instance.adapter),
                            Arc::clone(&channel.bot_instance.router),
                        )
                    })
                })
                .collect::<Vec<_>>()
        };
        if let Some(target) = find_in_snapshots(snapshots, session_id).await {
            return Some(target);
        }
    }

    if let Some(im_bots) = im_bots {
        let snapshots = {
            let bots = im_bots.lock().await;
            bots.iter()
                .map(|(bot_id, bot)| {
                    (
                        bot_id.clone(),
                        Arc::clone(&bot.adapter),
                        Arc::clone(&bot.router),
                    )
                })
                .collect::<Vec<_>>()
        };
        return find_in_snapshots(snapshots, session_id).await;
    }

    None
}

/// Snapshot every Session identity retained by an IM channel binding.
/// Bindings remain authoritative in channel health state while a channel is
/// stopped or temporarily detached for replacement, so neither an absent live
/// router nor an absent `SidecarOwner::Agent` permits transcript deletion.
pub(crate) async fn bound_session_ids(
    agents: &ManagedAgents,
    im_bots: &ManagedImBots,
) -> Vec<String> {
    let mut snapshots = {
        let agents = agents.lock().await;
        agents
            .values()
            .flat_map(|agent| {
                agent.channels.iter().map(|(channel_id, channel)| {
                    (
                        channel_id.clone(),
                        Arc::clone(&channel.bot_instance.adapter),
                        Arc::clone(&channel.bot_instance.router),
                    )
                })
            })
            .collect::<Vec<_>>()
    };
    {
        let bots = im_bots.lock().await;
        snapshots.extend(bots.iter().map(|(bot_id, bot)| {
            (
                bot_id.clone(),
                Arc::clone(&bot.adapter),
                Arc::clone(&bot.router),
            )
        }));
    }
    let mut session_ids = bound_ids_in_snapshots(snapshots).await;
    session_ids.extend(configured_bound_session_ids());
    session_ids.sort();
    session_ids.dedup();
    session_ids
}

/// Push one completed assistant response through the original session's IM
/// channel. Returns false for desktop-only sessions.
pub(crate) async fn push_assistant_text_for_session(
    agents: Option<&ManagedAgents>,
    im_bots: Option<&ManagedImBots>,
    session_id: &str,
    text: &str,
) -> Result<bool, String> {
    let body = super::outbound_sanitize::channel_body(text);
    let text = body.as_str();
    if text.trim().is_empty() {
        return Ok(false);
    }
    let Some(target) = find_channel_for_session(agents, im_bots, session_id).await else {
        return Ok(false);
    };
    push_assistant_text(&target, text).await?;
    Ok(true)
}

/// Normalize a session router's `source_id` into the exact outbound transport
/// target expected by each IM adapter (matching `channel_handoff` / `channel_send`).
/// Unknown third-party OpenClaw plugins fall back to the raw `chat_id`.
pub(crate) fn resolve_delivery_chat_id_for_platform(
    channel_id: &str,
    platform: &super::types::ImPlatform,
    source_type: &ImSourceType,
    raw_chat_id: &str,
) -> String {
    let capability = super::channel_messaging::ChannelCapability {
        id: channel_id.to_string(),
        platform: platform.clone(),
        name: None,
        mode: super::types::ChannelDeliveryMode::Auto,
        group_activation: None,
        agent_id: None,
        health_path: std::path::PathBuf::new(),
    };
    match super::channel_messaging::binding_target(&capability, raw_chat_id, source_type) {
        Ok(target) => super::channel_messaging::transport_target(platform, &target),
        Err(_) => raw_chat_id.to_string(),
    }
}

pub(crate) fn resolve_delivery_chat_id(target: &SessionChannelTarget) -> String {
    match target.adapter.routing_platform() {
        Ok(platform) => resolve_delivery_chat_id_for_platform(
            &target.channel_id,
            &platform,
            &target.source_type,
            &target.chat_id,
        ),
        Err(_) => target.chat_id.clone(),
    }
}

pub(crate) async fn push_assistant_text(
    target: &SessionChannelTarget,
    text: &str,
) -> Result<(), String> {
    let body = super::outbound_sanitize::channel_body(text);
    let text = body.as_str();
    if text.trim().is_empty() || should_suppress_silent_reply(&target.source_type, text) {
        return Ok(());
    }
    let delivery_chat_id = resolve_delivery_chat_id(target);
    let send_result = if super::weixin_quota::is_weixin_adapter(target.adapter.as_ref()) {
        super::weixin_quota::send_weixin_text_with_quota(
            target.adapter.as_ref(),
            &target.channel_id,
            &delivery_chat_id,
            text,
            true,
        )
        .await
        .map(|_| ())
    } else {
        adapter::push_text_preferring_stream(target.adapter.as_ref(), &delivery_chat_id, text).await
    };
    send_result.map_err(|error| {
        format!(
            "failed to push assistant response to channel {}: {}",
            target.channel_id, error
        )
    })
}

pub(crate) fn is_silent_assistant_reply_text(text: &str) -> bool {
    !text.trim().is_empty()
        && text
            .split_whitespace()
            .all(|part| matches!(part, "<NO_REPLY>" | "NO_REPLY"))
}

fn should_suppress_silent_reply(_source_type: &ImSourceType, text: &str) -> bool {
    is_silent_assistant_reply_text(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silent_reply_is_not_delivered_in_group_or_private_chats() {
        for source_type in [&ImSourceType::Group, &ImSourceType::Private] {
            assert!(should_suppress_silent_reply(source_type, " <NO_REPLY> "));
            assert!(should_suppress_silent_reply(source_type, "NO_REPLY"));
            assert!(should_suppress_silent_reply(
                source_type,
                "<NO_REPLY>\nNO_REPLY"
            ));
            assert!(!should_suppress_silent_reply(
                source_type,
                "Progress update"
            ));
            assert!(!should_suppress_silent_reply(
                source_type,
                "不要显示 <NO_REPLY>"
            ));
        }
    }

    #[test]
    fn persisted_bindings_survive_a_detached_channel_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.json");
        let mut state = super::super::types::ImHealthState::default();
        state.active_sessions = vec![super::super::types::ImActiveSession {
            session_key: "agent:a:weixin:private:u1".to_string(),
            session_id: "detached-session".to_string(),
            source_type: ImSourceType::Private,
            source_id: Some("u1".to_string()),
            source_display_name: None,
            last_sender_name: None,
            workspace_path: "/tmp/workspace".to_string(),
            message_count: 1,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: chrono::Utc::now().to_rfc3339(),
            weixin_quota_exhausted: false,
        }];
        std::fs::write(&path, serde_json::to_vec(&state).expect("serialize state"))
            .expect("write state");

        assert_eq!(
            persisted_bound_session_ids([path]),
            vec!["detached-session".to_string()]
        );
    }

    #[test]
    fn finds_persisted_channel_binding_when_disabled_across_all_platforms_and_returns_none_for_desktop() {
        let dir = tempfile::tempdir().expect("tempdir");
        let platforms = [
            ("wx-ch", "openclaw:openclaw-weixin", "微信助手", "sess-wx", false),
            ("fs-ch", "feishu", "飞书助手", "sess-fs", false),
            ("dt-ch", "dingtalk", "钉钉助手", "sess-dt", true),
            ("tg-ch", "telegram", "TG助手", "sess-tg", false),
        ];
        let mut candidates = Vec::new();
        for (channel_id, platform, name, session_id, enabled) in platforms {
            let path = dir.path().join(format!("{channel_id}.json"));
            let mut state = super::super::types::ImHealthState::default();
            state.active_sessions = vec![super::super::types::ImActiveSession {
                session_key: format!("agent:a:{platform}:private:u1"),
                session_id: session_id.to_string(),
                source_type: ImSourceType::Private,
                source_id: Some("u1".to_string()),
                source_display_name: None,
                last_sender_name: None,
                workspace_path: "/tmp/workspace".to_string(),
                message_count: 1,
                metadata_birth_pending: false,
                metadata_indexed: true,
                last_active: chrono::Utc::now().to_rfc3339(),
                weixin_quota_exhausted: false,
            }];
            std::fs::write(&path, serde_json::to_vec(&state).expect("serialize"))
                .expect("write state");
            candidates.push(PersistedChannelCandidate {
                channel_id: channel_id.to_string(),
                platform: platform.to_string(),
                channel_name: Some(name.to_string()),
                enabled,
                health_path: path,
            });
        }

        for (channel_id, platform, name, session_id, enabled) in platforms {
            let found = find_persisted_channel_binding_in_candidates(&candidates, session_id)
                .expect("bound session must resolve even when channel is stopped/disabled");
            assert_eq!(found.channel_id, channel_id);
            assert_eq!(found.platform, platform);
            assert_eq!(found.channel_name.as_deref(), Some(name));
            assert_eq!(found.enabled, enabled);
        }

        // Pure desktop session without any persisted IM binding must return None.
        assert!(find_persisted_channel_binding_in_candidates(&candidates, "desktop-only").is_none());
    }

    #[test]
    fn resolve_delivery_chat_id_normalizes_all_im_platforms() {
        use super::super::types::ImPlatform;

        for (platform, source_type, raw_id, expected) in [
            (
                ImPlatform::OpenClaw("openclaw-weixin".into()),
                ImSourceType::Private,
                "o9cq80x@im.wechat",
                "o9cq80x@im.wechat",
            ),
            (
                ImPlatform::Feishu,
                ImSourceType::Private,
                "oc_private_chat",
                "oc_private_chat",
            ),
            (
                ImPlatform::OpenClaw("openclaw-lark".into()),
                ImSourceType::Private,
                "ou_alice",
                "user:ou_alice",
            ),
            (
                ImPlatform::OpenClaw("openclaw-lark".into()),
                ImSourceType::Group,
                "oc_group_1",
                "chat:oc_group_1",
            ),
            (
                ImPlatform::OpenClaw("wecom".into()),
                ImSourceType::Private,
                "zhangsan",
                "zhangsan",
            ),
            (
                ImPlatform::OpenClaw("wecom".into()),
                ImSourceType::Group,
                "wr_chat_1",
                "wr_chat_1",
            ),
            (
                ImPlatform::Dingtalk,
                ImSourceType::Private,
                "staff_001",
                "staff_001",
            ),
            (
                ImPlatform::Dingtalk,
                ImSourceType::Group,
                "cid_group_1",
                "group:cid_group_1",
            ),
            (
                ImPlatform::Dingtalk,
                ImSourceType::Group,
                "group:cid_group_1",
                "group:cid_group_1",
            ),
            (
                ImPlatform::Telegram,
                ImSourceType::Private,
                "123456789",
                "123456789",
            ),
            (
                ImPlatform::OpenClaw("qqbot".into()),
                ImSourceType::Private,
                "openid_123",
                "c2c:openid_123",
            ),
            (
                ImPlatform::OpenClaw("qqbot".into()),
                ImSourceType::Group,
                "group_openid_456",
                "group:group_openid_456",
            ),
            (
                ImPlatform::OpenClaw("qqbot".into()),
                ImSourceType::Group,
                "channel:789",
                "channel:789",
            ),
            (
                ImPlatform::OpenClaw("custom-third-party".into()),
                ImSourceType::Private,
                "custom-peer-id",
                "custom-peer-id",
            ),
        ] {
            assert_eq!(
                resolve_delivery_chat_id_for_platform("chan-1", &platform, &source_type, raw_id),
                expected,
                "platform={platform:?} source_type={source_type:?} raw_id={raw_id}"
            );
        }
    }
}
