//! Cross-conversation sends reuse the Channel Router and ordinary Inbox.
//! No authorization mutation, outbound probe, or second Session registry.
use super::{
    adapter::ImAdapter,
    channel_messaging::{
        binding_target, inbound_peer_id, transport_target, ChannelCapability, ChannelTarget,
    },
    channel_send::{failure_status, send_text, SendProgress},
    health::HealthManager,
    model_commands,
    peer_names::{PeerDisplayName, PeerKind, PeerNameTargets},
    router::SessionRouter,
    state::{ChannelModelWorkGate, PeerLocks},
    types::{ChannelDeliveryMode, ImPlatform, ImSourceType},
    AnyAdapter, ImBotInstance, ManagedAgents, ManagedImBots,
};
use crate::inbox::{
    deliver::{prepare_existing_delivery, DeliverOutcome},
    PendingInboxMessage,
};
use crate::sidecar::ManagedSidecarManager;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::Mutex;

pub(crate) struct ChannelOwner {
    pub adapter: Arc<AnyAdapter>,
    router: Arc<Mutex<SessionRouter>>,
    health: Arc<HealthManager>,
    peer_locks: PeerLocks,
    gate: Arc<ChannelModelWorkGate>,
}
impl From<&ImBotInstance> for ChannelOwner {
    fn from(bot: &ImBotInstance) -> Self {
        Self {
            adapter: bot.adapter.clone(),
            router: bot.router.clone(),
            health: bot.health.clone(),
            peer_locks: bot.peer_locks.clone(),
            gate: bot.model_work_gate.clone(),
        }
    }
}
pub(crate) async fn channel_owner(
    agents: Option<&ManagedAgents>,
    bots: Option<&ManagedImBots>,
    id: &str,
) -> Result<ChannelOwner, String> {
    if let Some(agents) = agents {
        for agent in agents.lock().await.values() {
            if let Some(channel) = agent.channels.get(id) {
                return Ok(ChannelOwner::from(&channel.bot_instance));
            }
        }
    }
    if let Some(bots) = bots {
        if let Some(bot) = bots.lock().await.get(id) {
            return Ok(ChannelOwner::from(bot));
        }
    }
    Err("Channel is offline. Start it before sending.".into())
}

pub(crate) struct Conversation {
    pub target: ChannelTarget,
    session_key: String,
    source_type: ImSourceType,
    name: Option<String>,
}
fn useful_name(name: Option<String>, id: &str) -> Option<String> {
    name.filter(|s| !s.trim().is_empty() && s != id)
}
impl Conversation {
    pub fn world(&self, channel: &ChannelCapability, platform: &ImPlatform) -> Value {
        let mut connection = json!({"channelId":channel.id,"platform":platform.to_string()});
        if let Some(name) = &channel.name {
            connection["name"] = json!(name);
        }
        let mut conversation = json!({"id":self.target.id,"idType":self.target.id_type,"kind":
            if self.target.id_type == "channel_id" { "channel" } else if self.source_type == ImSourceType::Private { "direct" } else { "group" }});
        if let Some(name) = &self.name {
            conversation["name"] = json!(name);
        }
        json!({"connection":connection,"conversation":conversation})
    }
}
// Directory APIs consume platform IDs; transport prefixes belong only to routing.
fn directory_targets(target: &ChannelTarget, kind: &ImSourceType) -> PeerNameTargets {
    if *kind == ImSourceType::Private {
        PeerNameTargets {
            users: vec![target.id.clone()],
            groups: vec![],
        }
    } else {
        PeerNameTargets {
            users: vec![],
            groups: vec![target.id.clone()],
        }
    }
}
fn lark_group_name(id: &str, names: &[PeerDisplayName]) -> Result<String, String> {
    names.iter().find(|p| p.id == id && p.kind == PeerKind::Group).map(|p| p.name.clone())
        .ok_or_else(|| "Cannot resolve this Lark chat_id to an inbound group. For a private conversation use the user's open_id; no message was sent.".into())
}

pub(crate) enum NotificationDeliveryOutcome {
    /// Handed off to the destination Session's Inbox for a follow-up turn.
    Inbox(DeliverOutcome),
    /// Handled directly on the IM channel (same-session execution); TaskStore already settled.
    Settled,
}

#[derive(Debug, PartialEq, Eq)]
enum SameSessionNotificationPlan {
    Send(String),
    Suppress(String),
}

fn same_session_notification_plan(
    mode: ChannelDeliveryMode,
    _source_type: &ImSourceType,
    title: &str,
    result: &str,
    status_only: bool,
) -> SameSessionNotificationPlan {
    if !mode.allows_automatic() {
        return SameSessionNotificationPlan::Suppress(
            "Channel delivery mode is tool_only; automatic notification suppressed".into(),
        );
    }
    let body = super::outbound_sanitize::channel_body(result);
    if !result.trim().is_empty() && body.trim().is_empty() {
        return SameSessionNotificationPlan::Suppress("Silent reply token suppressed".into());
    }
    let result = body.as_str();
    let trimmed = result.trim();
    let text = if status_only {
        if trimmed.is_empty() {
            title.trim().to_string()
        } else if title.trim().is_empty() {
            trimmed.to_string()
        } else {
            format!("{}\n\n{}", title.trim(), trimmed)
        }
    } else if !trimmed.is_empty() {
        result.to_string()
    } else {
        title.trim().to_string()
    };
    if text.trim().is_empty() {
        return SameSessionNotificationPlan::Suppress("Task notification text is empty".into());
    }
    SameSessionNotificationPlan::Send(text)
}

fn apply_direct_send_settlement(
    delivery: &mut crate::task::notification::NotificationDelivery,
    result: Result<SendProgress, (SendProgress, String)>,
) {
    use crate::task::notification::DeliveryState;
    delivery.attempt_id = None;
    delivery.retry_at = None;
    match result {
        Ok(progress) => {
            delivery.state = DeliveryState::Sent;
            delivery.message_ids = progress.ids;
            delivery.accepted_parts = progress.accepted;
            delivery.error = None;
        }
        Err((progress, error)) => {
            delivery.message_ids = progress.ids;
            delivery.accepted_parts = progress.accepted;
            delivery.state = if progress.accepted > 0 {
                DeliveryState::Partial
            } else if failure_status(&error) == "failed" {
                DeliveryState::Failed
            } else {
                DeliveryState::Unknown
            };
            delivery.error = Some(error);
        }
    }
}

impl ChannelOwner {
    pub(crate) async fn notification_peer(&self, key: &str) -> Option<super::types::PeerSession> {
        self.router.lock().await.peer_session_snapshot(key)
    }

    pub(crate) async fn latest_notification_private(&self) -> Option<String> {
        self.router.lock().await.latest_private_peer_session_target().map(|p| p.session_key)
    }

    fn resolve_same_session_transport(
        &self,
        channel: &ChannelCapability,
        peer: &super::types::PeerSession,
    ) -> Result<(ChannelTarget, String), String> {
        let protocol = self.adapter.routing_platform()?;
        let resolved = ChannelCapability {
            id: channel.id.clone(),
            platform: protocol.clone(),
            name: channel.name.clone(),
            mode: channel.mode,
            group_activation: channel.group_activation.clone(),
            agent_id: channel.agent_id.clone(),
            health_path: channel.health_path.clone(),
        };
        let target = binding_target(&resolved, &peer.source_id, &peer.source_type)?;
        let transport = transport_target(&protocol, &target);
        Ok((target, transport))
    }

    async fn deliver_same_session_notification(
        &self,
        fence: tokio::sync::MutexGuard<'_, ()>,
        store: &crate::task::TaskStore,
        task_id: &str,
        delivery: &crate::task::notification::NotificationDelivery,
        channel: &ChannelCapability,
        peer: &super::types::PeerSession,
    ) -> Result<NotificationDeliveryOutcome, String> {
        use crate::task::notification::DeliveryState;
        let attempt = delivery
            .attempt_id
            .as_deref()
            .ok_or("Missing notification attempt")?;
        let status_only = !delivery.events.iter().any(|e| e == "execution");
        match same_session_notification_plan(
            channel.mode,
            &peer.source_type,
            &delivery.title,
            &delivery.result,
            status_only,
        ) {
            SameSessionNotificationPlan::Suppress(reason) => {
                store
                    .mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
                        if d.state != DeliveryState::Waiting {
                            return Err("Notification is no longer waiting".into());
                        }
                        d.state = DeliveryState::Suppressed;
                        d.target_session_id = Some(peer.session_id.clone());
                        d.attempt_id = None;
                        d.retry_at = None;
                        d.error = Some(reason);
                        Ok(())
                    })
                    .await?;
                Ok(NotificationDeliveryOutcome::Settled)
            }
            SameSessionNotificationPlan::Send(text) => {
                let (target, transport) = self.resolve_same_session_transport(channel, peer)?;
                store
                    .mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
                        if d.state != DeliveryState::Waiting {
                            return Err("Notification is no longer waiting".into());
                        }
                        d.state = DeliveryState::Sending;
                        d.target_session_id = Some(peer.session_id.clone());
                        d.message_ids.clear();
                        d.accepted_parts = 0;
                        d.error = None;
                        Ok(())
                    })
                    .await?;
                drop(fence);
                let send_result = send_text(
                    self.adapter.as_ref(),
                    &target,
                    &transport,
                    &text,
                    Some(std::time::Duration::from_secs(30)),
                )
                .await;
                if let Err(error) = store
                    .mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
                        if d.state != DeliveryState::Sending {
                            return Err("Notification is no longer sending".into());
                        }
                        apply_direct_send_settlement(d, send_result);
                        Ok(())
                    })
                    .await
                {
                    crate::ulog_warn!(
                        "[task-notification] failed to persist direct IM send receipt for task={} delivery={}: {}",
                        task_id,
                        delivery.id,
                        error
                    );
                }
                Ok(NotificationDeliveryOutcome::Settled)
            }
        }
    }

    /// Keep the ordinary /new peer fence through the short Inbox admission.
    /// The model's beforeDispatch guard rechecks the binding after queueing.
    /// When the Task executed directly in the bound IM Session (`same_session`),
    /// the execution turn suppressed direct IM mirroring under `caller-owned`
    /// delivery, so deliver (or suppress in `tool_only`) directly here without
    /// launching a redundant second turn.
    pub(crate) async fn deliver_notification(
        &self, app: &tauri::AppHandle, manager: &ManagedSidecarManager,
        store: &crate::task::TaskStore, task_id: &str,
        delivery: &crate::task::notification::NotificationDelivery,
        channel: &ChannelCapability,
    ) -> Result<NotificationDeliveryOutcome, String> {
        use crate::task::notification::DeliveryState;
        let address = delivery.target.as_ref().ok_or("Missing notification target")?;
        let attempt = delivery.attempt_id.as_deref().ok_or("Missing notification attempt")?;
        let _work = self.gate.try_enter().ok_or("Channel is restarting")?;
        let fence = self.peer_locks.lock().await.entry(address.session_key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone();
        let _fence = fence.lock().await;
        model_commands::ensure_peer_snapshot(&self.router, &self.health, manager, &address.session_key).await?;
        let peer = match self.notification_peer(&address.session_key).await {
            Some(peer) if delivery.execution_session_id.as_deref() == Some(&peer.session_id) => {
                return self
                    .deliver_same_session_notification(_fence, store, task_id, delivery, channel, &peer)
                    .await;
            }
            _ => {
                SessionRouter::ensure_sidecar(&self.router, &address.session_key, app, manager).await?;
                self.notification_peer(&address.session_key)
                    .await
                    .ok_or("Notification conversation no longer exists")?
            }
        };
        if delivery.execution_session_id.as_deref() == Some(&peer.session_id) {
            return self
                .deliver_same_session_notification(_fence, store, task_id, delivery, channel, &peer)
                .await;
        }
        let status_only = !delivery.events.iter().any(|e| e == "execution");
        store.mutate_notification(task_id, &delivery.id, Some(attempt), |d| {
            if d.state != DeliveryState::Waiting { return Err("Notification is no longer waiting".into()); }
            d.state = DeliveryState::Preparing;
            d.target_session_id = Some(peer.session_id.clone());
            Ok(())
        }).await?;
        let mut message = PendingInboxMessage::new_request(
            delivery.execution_session_id.clone().unwrap_or_else(|| peer.session_id.clone()),
            "Task result".into(), peer.session_id.clone(), delivery.result.clone(), false,
        );
        message.kind = crate::inbox::InboxMessageKind::Event;
        message.message_id = attempt.to_string();
        message.session_event = Some(json!({
            "version":1,"type":"task.result","eventId":attempt,"createdAt":chrono::Utc::now().to_rfc3339(),
            "sourceSessionId":delivery.execution_session_id,"targetSessionId":peer.session_id,
            "taskId":task_id,"deliveryId":delivery.id,"attemptId":attempt,
            "conversation":address,"title":delivery.title,"payload":delivery.result,
            "statusOnly":status_only,"sameSession":false
        }));
        Ok(NotificationDeliveryOutcome::Inbox(
            match prepare_existing_delivery(app, manager, message, peer.workspace_path).await {
                Ok(prepared) => prepared.admit(app, None, || Ok(())).await,
                Err(outcome) => outcome,
            },
        ))
    }

    pub async fn source_world(
        &self,
        channel: &ChannelCapability,
        session: &str,
    ) -> Result<Option<Value>, String> {
        let router = self.router.lock().await;
        let mut peers = router
            .peer_sessions_iter()
            .filter(|peer| peer.session_id == session);
        let Some(peer) = peers.next() else {
            return Ok(None);
        };
        if peers.next().is_some() {
            return Err("Ambiguous source Session binding".into());
        }
        let id = peer.source_id.as_str();
        Ok(Some(
            Conversation {
                target: binding_target(channel, id, &peer.source_type)?,
                session_key: peer.session_key.clone(),
                source_type: peer.source_type.clone(),
                name: useful_name(peer.source_display_name.clone(), id),
            }
            .world(channel, &self.adapter.routing_platform()?),
        ))
    }

    pub async fn resolve(
        &self,
        channel: &ChannelCapability,
        target: &ChannelTarget,
    ) -> Result<Conversation, String> {
        let platform = self.adapter.routing_platform()?;
        // Existing bindings already carry the platform's inbound identity/kind.
        // Telegram private user_id and chat_id refer to the same numeric peer.
        {
            let router = self.router.lock().await;
            let mut resolved = None;
            for peer in router.peer_sessions_iter() {
                let id = peer.source_id.as_str();
                let canonical = binding_target(channel, id, &peer.source_type)?;
                let same = canonical == *target
                    || (channel.platform == ImPlatform::Telegram
                        && canonical.id == target.id
                        && peer.source_type == ImSourceType::Private);
                if same {
                    if resolved.is_some() {
                        return Err(
                            "Ambiguous target Channel binding; reconnect to reconcile it".into(),
                        );
                    }
                    resolved = Some(Conversation {
                        target: canonical,
                        session_key: peer.session_key.clone(),
                        source_type: peer.source_type.clone(),
                        name: useful_name(peer.source_display_name.clone(), id),
                    });
                }
            }
            if let Some(conversation) = resolved {
                return Ok(conversation);
            }
        }
        let (source_id, source_type, mut name) = match self.adapter.as_ref() {
            AnyAdapter::Telegram(adapter) => adapter.resolve_channel_chat(&target.id).await?,
            AnyAdapter::Feishu(adapter) => adapter.resolve_channel_chat(target).await?,
            _ => {
                let kind = if target.target_type == "user" {
                    ImSourceType::Private
                } else {
                    ImSourceType::Group
                };
                let id = inbound_peer_id(&platform, &transport_target(&platform, target));
                // Lark chat_id may also be a p2p alias. Only an exact directory
                // group result proves that a previously unseen chat is a group.
                if matches!(&channel.platform, ImPlatform::OpenClaw(p) if matches!(p.as_str(), "openclaw-lark" | "feishu"))
                    && target.target_type == "chat"
                {
                    let names = self
                        .adapter
                        .peer_names(&directory_targets(target, &kind))
                        .await;
                    let name = lark_group_name(&target.id, &names)?;
                    (id, kind, Some(name))
                } else {
                    (id, kind, None)
                }
            }
        };
        let canonical = binding_target(channel, &source_id, &source_type)?;
        if name.is_none() {
            let targets = directory_targets(target, &source_type);
            name = self
                .adapter
                .peer_names(&targets)
                .await
                .into_iter()
                .find(|p| {
                    (p.id == target.id || p.id == source_id)
                        && (p.kind == PeerKind::User) == (source_type == ImSourceType::Private)
                })
                .map(|p| p.name);
        }
        Ok(Conversation {
            target: canonical,
            session_key: self.router.lock().await.session_key_for_peer(
                &platform,
                &source_type,
                &source_id,
            ),
            name: useful_name(name, &source_id),
            source_type,
        })
    }

    pub async fn deliver(
        &self,
        app: &tauri::AppHandle,
        manager: &ManagedSidecarManager,
        channel: &ChannelCapability,
        request: HandoffRequest,
    ) -> Result<Value, String> {
        let HandoffRequest {
            conversation,
            source_session,
            source_world,
            text,
            context,
            attachments,
        } = request;
        let _work = self
            .gate
            .try_enter()
            .ok_or("Channel is restarting; request was not admitted")?;
        // Retain the Router's resolved peer key. Re-read its current Session
        // under the same fence as inbound and /new; never cache a Session ID.
        let key = conversation.session_key.clone();
        let fence = self
            .peer_locks
            .lock()
            .await
            .entry(key.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        let _fence = fence.lock().await;
        model_commands::ensure_peer_snapshot(&self.router, &self.health, manager, &key).await?;
        if let Some(name) = &conversation.name {
            let _projection = self.health.lock_active_sessions_projection().await;
            let mut router = self.router.lock().await;
            if let Some(mut peer) = router.peer_session_snapshot(&key) {
                peer.source_display_name = Some(name.clone());
                router.upsert_peer_session(peer);
                self.health
                    .persist_active_sessions_snapshot(
                        router.active_sessions(),
                        router.peer_history(),
                    )
                    .await?;
            }
        }
        SessionRouter::ensure_sidecar(&self.router, &key, app, manager).await?;
        let (session, workspace) = {
            let router = self.router.lock().await;
            let peer = router
                .peer_session_snapshot(&key)
                .ok_or("Target binding unavailable")?;
            (peer.session_id, peer.workspace_path)
        };
        if session == source_session {
            return Err(
                "Target resolves to the source Session; use its default destination".into(),
            );
        }
        let mut message = PendingInboxMessage::new_request(
            source_session.clone(),
            "Channel Session".into(),
            session.clone(),
            text.clone(),
            false,
        );
        let world = conversation.world(channel, &self.adapter.routing_platform()?);
        let imported = import_attachments(&workspace, &message.message_id, attachments).await?;
        let mut handoff = json!({"target":world,"context":context});
        if let Some(source) = source_world {
            handoff["source"] = source;
        }
        if !imported.is_empty() {
            handoff["attachments"] = json!(imported);
        }
        message.session_event = Some(
            json!({"version":1,"type":"send.request","eventId":message.message_id,
            "sourceSessionId":source_session,"sourceKind":"internal-session","sourceLabel":"Channel Session",
            "targetSessionId":session,"sourceNotification":"none","createdAt":chrono::Utc::now().to_rfc3339(),
            "payload":text,"channelHandoff":handoff}),
        );
        let event_id = message.message_id.clone();
        // Original Inbox prepare resumes the already materialized Channel Session.
        // Keep the peer fence through the queue ACK so /new cannot change it midway.
        let outcome =
            match prepare_existing_delivery(app, manager, message, workspace.clone()).await {
                Ok(prepared) => prepared.admit(app, None, || Ok(())).await,
                Err(outcome) => outcome,
            };
        let (status, error) = finish_delivery(&workspace, &event_id, outcome).await;
        let mut result = json!({"action":"handoff","status":status,"eventId":event_id,"targetSessionId":session,
        "connection":world["connection"],"conversation":world["conversation"],
        "message": match status {
            "accepted" => "目标队列已接纳；尚不能确认模型已消费或平台已发送。",
            "unknown" => "无法确认目标队列是否已接纳；可能已经在处理。保留本回执，先检查目标 Session，勿盲目重发。",
            _ => "本次未接纳，未通过此请求外发。",
        }});
        if let Some(error) = error {
            result["error"] = json!(error);
        }
        Ok(result)
    }
}

pub(crate) struct HandoffRequest {
    pub conversation: Conversation,
    pub source_session: String,
    pub source_world: Option<Value>,
    pub text: String,
    pub context: String,
    pub attachments: Vec<HandoffAttachment>,
}

pub(crate) struct HandoffAttachment {
    pub bytes: Vec<u8>,
    pub name: String,
    pub mime_type: String,
    pub image: bool,
    pub caption: Option<String>,
}
async fn import_attachments(
    workspace: &std::path::Path,
    event: &str,
    attachments: Vec<HandoffAttachment>,
) -> Result<Vec<Value>, String> {
    use base64::Engine;
    if attachments.is_empty() {
        return Ok(vec![]);
    }
    let files = attachments
        .iter()
        .map(|a| crate::workspace_files::files_b64::Base64FileEntry {
            name: a.name.clone(),
            content: base64::engine::general_purpose::STANDARD.encode(&a.bytes),
        })
        .collect();
    let imported = crate::workspace_files::files_b64::cmd_workspace_import_files_b64(
        workspace.to_string_lossy().into(),
        files,
        Some(format!("{}/channel-handoff/{event}", crate::workspace_files::WORKSPACE_FILES_DIR)),
    )
    .await;
    let imported = match imported {
        Ok(imported) => imported,
        Err(error) => {
            discard_import(workspace, event).await;
            return Err(error);
        }
    };
    Ok(imported.files.into_iter().zip(attachments).map(|(path,a)| {
        let mut value = json!({"path":workspace.join(path),"name":a.name,"mimeType":a.mime_type,"image":a.image});
        if let Some(caption) = a.caption { value["caption"] = json!(caption); }
        value
    }).collect())
}

// Unknown ACKs may already be executing; only definite rejection owns cleanup.
async fn finish_delivery(
    workspace: &std::path::Path,
    event: &str,
    outcome: DeliverOutcome,
) -> (&'static str, Option<String>) {
    let result = match outcome {
        DeliverOutcome::Delivered { .. } => ("accepted", None),
        DeliverOutcome::Unconfirmed { reason } => ("unknown", Some(reason)),
        DeliverOutcome::DeliveryFailed { reason, .. } | DeliverOutcome::Rejected { reason } => {
            ("failed", Some(reason))
        }
        DeliverOutcome::SessionNotFound => {
            ("failed", Some("Target Session no longer exists".into()))
        }
    };
    if result.0 == "failed" {
        discard_import(workspace, event).await;
    }
    result
}

async fn discard_import(workspace: &std::path::Path, event: &str) {
    if let Err(error) = crate::workspace_files::delete::cmd_workspace_delete(
        workspace.to_string_lossy().into(),
        format!("{}/channel-handoff/{event}", crate::workspace_files::WORKSPACE_FILES_DIR),
        Some(true),
    )
    .await
    {
        crate::ulog_warn!(
            "[channel-handoff] Could not release rejected event attachments: {}",
            error
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    // Same fixtures exercise the real Bridge dispatch paths in TypeScript.
    #[tokio::test]
    async fn registered_identity_reuses_inbound_binding_and_new_target_key() {
        let rows: Value = serde_json::from_str(include_str!(
            "../../../src/shared/__fixtures__/channel-context/routing-identities.json"
        ))
        .unwrap();
        for row in rows.as_array().unwrap() {
            let protocol = row["registered"].as_str().unwrap().to_string();
            let captured = protocol.clone();
            let service = axum::Router::new()
                .route(
                    "/capabilities",
                    axum::routing::get(move || {
                        let p = captured.clone();
                        async move { axum::Json(json!({"pluginId":p})) }
                    }),
                )
                .route(
                    "/peer-names",
                    axum::routing::post(
                        |axum::Json(query): axum::Json<PeerNameTargets>| async move {
                            axum::Json(
                                query
                                    .groups
                                    .into_iter()
                                    .map(|id| PeerDisplayName {
                                        id,
                                        kind: PeerKind::Group,
                                        name: "Team".into(),
                                    })
                                    .collect::<Vec<_>>(),
                            )
                        },
                    ),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, service).await.unwrap()
            });
            let configured = row["configured"].as_str().unwrap().to_string();
            let mut adapter = super::super::bridge::BridgeAdapter::new(configured.clone(), port);
            assert!(adapter.routing_platform().is_err());
            adapter.sync_capabilities().await;
            assert_eq!(
                adapter.routing_platform().unwrap(),
                ImPlatform::OpenClaw(protocol.clone())
            );
            // Installation/tool identity remains unchanged.
            assert_eq!(adapter.plugin_id(), configured);
            let owner = ChannelOwner {
                adapter: Arc::new(AnyAdapter::Bridge(Arc::new(adapter))),
                router: Arc::new(Mutex::new(SessionRouter::new_for_agent(
                    PathBuf::from("/synthetic"),
                    "a".into(),
                ))),
                health: Arc::new(HealthManager::new(PathBuf::from(
                    "/nonexistent/channel-test-health",
                ))),
                peer_locks: Arc::new(Mutex::new(Default::default())),
                gate: ChannelModelWorkGate::new(),
            };
            let channel = ChannelCapability {
                id: "bot".into(),
                platform: ImPlatform::OpenClaw(configured),
                name: None,
                mode: ChannelDeliveryMode::Auto,
                group_activation: None,
                agent_id: Some("a".into()),
                health_path: PathBuf::new(),
            };
            let source_type = if row["kind"] == "private" {
                ImSourceType::Private
            } else {
                ImSourceType::Group
            };
            let target = ChannelTarget {
                channel_id: "bot".into(),
                target_type: if source_type == ImSourceType::Private {
                    "user"
                } else {
                    "chat"
                }
                .into(),
                id: row["id"].as_str().unwrap().into(),
                id_type: row["idType"].as_str().unwrap().into(),
            };
            let expected = owner.router.lock().await.session_key_for_peer(
                &ImPlatform::OpenClaw(protocol),
                &source_type,
                row["inbound"].as_str().unwrap(),
            );
            // First handoff creates exactly the key that a real inbound uses.
            let first = owner.resolve(&channel, &target).await.unwrap();
            assert_eq!(first.session_key, expected, "{}", row);
            owner
                .router
                .lock()
                .await
                .stage_materialized_session_binding(&first.session_key, "existing-session");
            // Repeated handoff resolves the exact binding. A /new between
            // resolution and admission changes only its Session, not its fence.
            let resolved = owner.resolve(&channel, &target).await.unwrap();
            assert_eq!(resolved.session_key, expected);
            owner
                .router
                .lock()
                .await
                .stage_materialized_session_binding(&expected, "new-session");
            assert_eq!(
                owner
                    .router
                    .lock()
                    .await
                    .peer_session_snapshot(&resolved.session_key)
                    .unwrap()
                    .session_id,
                "new-session"
            );
            assert_eq!(owner.router.lock().await.active_sessions().len(), 1);
            let world = owner
                .source_world(&channel, "new-session")
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                world["connection"]["platform"],
                format!("openclaw:{}", row["registered"].as_str().unwrap())
            );
            // Compare the two real Rust producers, not duplicated expected
            // strings: Inbox guard consumes this scope and this handoff world.
            let bound = super::super::session_delivery::SessionChannelTarget {
                session_key: "test-peer".into(),
                adapter: owner.adapter.clone(),
                chat_id: row["inbound"].as_str().unwrap().into(),
                channel_id: "bot".into(),
                source_type: source_type.clone(),
                name: None,
                workspace_path: std::path::PathBuf::new(),
            };
            let scope = super::super::channel_messaging::resolve_scope_from_channels(
                vec![channel],
                &[bound],
                &std::collections::HashMap::from([("bot".into(), owner.adapter.clone())]),
                "new-session",
                std::path::Path::new("/synthetic"),
            )
            .unwrap()
            .projection();
            assert_eq!(
                scope["channels"][0]["platform"], world["connection"]["platform"],
                "{}",
                row
            );
            assert_eq!(
                scope["defaultTarget"]["channelId"],
                world["connection"]["channelId"]
            );
            assert_eq!(scope["defaultTarget"]["id"], world["conversation"]["id"]);
            assert_eq!(
                scope["defaultTarget"]["idType"],
                world["conversation"]["idType"]
            );
            server.abort();
        }
    }

    #[test]
    fn lark_directory_uses_raw_ids_and_requires_group_evidence() {
        let target = ChannelTarget {
            channel_id: "bot".into(),
            target_type: "chat".into(),
            id: "oc_x".into(),
            id_type: "chat_id".into(),
        };
        let query = directory_targets(&target, &ImSourceType::Group);
        assert_eq!(query.groups, vec!["oc_x"]);
        assert!(query.users.is_empty());
        assert_eq!(
            transport_target(&ImPlatform::OpenClaw("openclaw-lark".into()), &target),
            "chat:oc_x"
        );
        let group = PeerDisplayName {
            id: "oc_x".into(),
            kind: PeerKind::Group,
            name: "work".into(),
        };
        assert_eq!(lark_group_name(&target.id, &[group]).unwrap(), "work");
        let private = PeerDisplayName {
            id: "oc_x".into(),
            kind: PeerKind::User,
            name: "person".into(),
        };
        assert!(lark_group_name(&target.id, &[private]).is_err());
        assert!(lark_group_name(&target.id, &[]).is_err());
    }

    #[tokio::test]
    async fn unknown_ack_retains_target_owned_attachment_but_rejection_releases_it() {
        let workspace =
            crate::workspace_files::test_support::make_test_workspace("channel_handoff");
        let event = uuid::Uuid::new_v4().to_string();
        let files = import_attachments(
            &workspace,
            &event,
            vec![HandoffAttachment {
                bytes: b"target-owned copy".to_vec(),
                name: "note.txt".into(),
                mime_type: "text/plain".into(),
                image: false,
                caption: None,
            }],
        )
        .await
        .unwrap();
        let path = std::path::Path::new(files[0]["path"].as_str().unwrap());
        let result = finish_delivery(
            &workspace,
            &event,
            DeliverOutcome::Unconfirmed {
                reason: "ACK lost".into(),
            },
        )
        .await;
        assert_eq!(result.0, "unknown");
        assert_eq!(std::fs::read(path).unwrap(), b"target-owned copy");
        let result = finish_delivery(
            &workspace,
            &event,
            DeliverOutcome::Rejected {
                reason: "binding changed".into(),
            },
        )
        .await;
        assert_eq!(result.0, "failed");
        assert!(!path.exists());
        std::fs::remove_dir_all(&workspace).unwrap();
    }

    #[test]
    fn inbound_keys_and_canonical_targets_share_the_original_router_contract() {
        let router = SessionRouter::new_for_agent(PathBuf::from("/workspace"), "agent".into());
        for (platform, source, inbound, kind, id, id_type) in [
            (
                ImPlatform::Telegram,
                ImSourceType::Private,
                "123",
                "chat",
                "123",
                "chat_id",
            ),
            (
                ImPlatform::Feishu,
                ImSourceType::Private,
                "oc_p2p",
                "chat",
                "oc_p2p",
                "chat_id",
            ),
            (
                ImPlatform::Dingtalk,
                ImSourceType::Group,
                "group:cid",
                "chat",
                "cid",
                "conversation_id",
            ),
            (
                ImPlatform::OpenClaw("openclaw-lark".into()),
                ImSourceType::Private,
                "ou_x",
                "user",
                "ou_x",
                "open_id",
            ),
            (
                ImPlatform::OpenClaw("wecom".into()),
                ImSourceType::Private,
                "userid",
                "user",
                "userid",
                "userid",
            ),
            (
                ImPlatform::OpenClaw("wecom".into()),
                ImSourceType::Group,
                "chatid",
                "chat",
                "chatid",
                "chatid",
            ),
            (
                ImPlatform::OpenClaw("openclaw-weixin".into()),
                ImSourceType::Private,
                "user",
                "user",
                "user",
                "user_id",
            ),
            (
                ImPlatform::OpenClaw("qqbot".into()),
                ImSourceType::Group,
                "channel:123",
                "chat",
                "123",
                "channel_id",
            ),
        ] {
            let channel = ChannelCapability {
                id: "bot".into(),
                platform: platform.clone(),
                name: None,
                mode: ChannelDeliveryMode::Auto,
                group_activation: None,
                agent_id: Some("agent".into()),
                health_path: PathBuf::new(),
            };
            let target = binding_target(&channel, inbound, &source).unwrap();
            assert_eq!(
                (&*target.target_type, &*target.id, &*target.id_type),
                (kind, id, id_type)
            );
            let key = router.session_key_for_peer(&platform, &source, inbound);
            assert_eq!(
                key,
                format!(
                    "agent:agent:{platform}:{}:{inbound}",
                    if source == ImSourceType::Private {
                        "private"
                    } else {
                        "group"
                    }
                )
            );
            let world = Conversation {
                target,
                session_key: key,
                source_type: source,
                name: None,
            }
            .world(&channel, &platform);
            assert!(world["conversation"].get("name").is_none());
            assert_eq!(
                world["conversation"]["kind"],
                if id_type == "channel_id" {
                    "channel"
                } else if kind == "user" || inbound == "123" || inbound == "oc_p2p" {
                    "direct"
                } else {
                    "group"
                }
            );
        }
    }

    #[test]
    fn same_session_notification_plan_respects_delivery_mode_silence_and_status_only() {
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "任务「巡检」执行结束",
                "巡检结果正常\n详情见日志",
                false,
            ),
            SameSessionNotificationPlan::Send("巡检结果正常\n详情见日志".into())
        );
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "任务「巡检」执行结束",
                "   ",
                false,
            ),
            SameSessionNotificationPlan::Send("任务「巡检」执行结束".into())
        );
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "  ",
                "  ",
                false,
            ),
            SameSessionNotificationPlan::Suppress("Task notification text is empty".into())
        );
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "任务「巡检」done",
                "完成说明",
                true,
            ),
            SameSessionNotificationPlan::Send("任务「巡检」done\n\n完成说明".into())
        );
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "任务「巡检」done",
                "",
                true,
            ),
            SameSessionNotificationPlan::Send("任务「巡检」done".into())
        );
        for source_type in [&ImSourceType::Group, &ImSourceType::Private] {
            for token in ["NO_REPLY", " <NO_REPLY> "] {
                assert_eq!(
                    same_session_notification_plan(
                        ChannelDeliveryMode::Auto,
                        source_type,
                        "任务「巡检」执行结束",
                        token,
                        false,
                    ),
                    SameSessionNotificationPlan::Suppress("Silent reply token suppressed".into())
                );
            }
        }
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::Auto,
                &ImSourceType::Private,
                "任务「私聊巡检」执行结束",
                "不要显示 <NO_REPLY>",
                false,
            ),
            SameSessionNotificationPlan::Send("不要显示 <NO_REPLY>".into())
        );
        assert_eq!(
            same_session_notification_plan(
                ChannelDeliveryMode::ToolOnly,
                &ImSourceType::Private,
                "任务「巡检」执行结束",
                "不应自动推送",
                false,
            ),
            SameSessionNotificationPlan::Suppress(
                "Channel delivery mode is tool_only; automatic notification suppressed".into()
            )
        );
    }

    #[test]
    fn direct_send_settlement_maps_sent_partial_failed_and_unknown_precisely() {
        use crate::task::notification::{DeliveryState, NotificationDelivery};

        let sample = || NotificationDelivery {
            id: "delivery-1".into(),
            events: vec!["execution".into()],
            policy: crate::task::NotificationConfig::default(),
            state: DeliveryState::Sending,
            created_at: 1,
            updated_at: 1,
            title: "任务「巡检」执行结束".into(),
            result: "ok".into(),
            execution_session_id: Some("session-1".into()),
            target: None,
            agent_id: Some("agent-1".into()),
            target_session_id: Some("session-1".into()),
            attempt_id: Some("attempt-1".into()),
            prepared_text: None,
            message_ids: Vec::new(),
            accepted_parts: 0,
            error: Some("stale".into()),
            retry_at: Some(99),
        };

        let mut sent = sample();
        apply_direct_send_settlement(
            &mut sent,
            Ok(SendProgress {
                ids: vec!["m1".into(), "m2".into()],
                accepted: 2,
            }),
        );
        assert_eq!(sent.state, DeliveryState::Sent);
        assert_eq!(sent.message_ids, vec!["m1", "m2"]);
        assert_eq!(sent.accepted_parts, 2);
        assert!(sent.error.is_none());
        assert!(sent.attempt_id.is_none());
        assert!(sent.retry_at.is_none());

        let mut partial = sample();
        apply_direct_send_settlement(
            &mut partial,
            Err((
                SendProgress {
                    ids: vec!["m1".into()],
                    accepted: 1,
                },
                "request timed out".into(),
            )),
        );
        assert_eq!(partial.state, DeliveryState::Partial);
        assert_eq!(partial.message_ids, vec!["m1"]);
        assert_eq!(partial.accepted_parts, 1);
        assert_eq!(partial.error.as_deref(), Some("request timed out"));
        assert!(partial.attempt_id.is_none());

        let mut failed = sample();
        apply_direct_send_settlement(
            &mut failed,
            Err((SendProgress::default(), "Bot kicked from group".into())),
        );
        assert_eq!(failed.state, DeliveryState::Failed);
        assert_eq!(failed.accepted_parts, 0);
        assert_eq!(failed.error.as_deref(), Some("Bot kicked from group"));

        let mut unknown = sample();
        apply_direct_send_settlement(
            &mut unknown,
            Err((SendProgress::default(), "Network timeout".into())),
        );
        assert_eq!(unknown.state, DeliveryState::Unknown);
        assert_eq!(unknown.accepted_parts, 0);
        assert_eq!(unknown.error.as_deref(), Some("Network timeout"));
    }

    #[tokio::test]
    async fn same_session_direct_send_routes_all_registered_bridge_platforms_to_send_text() {
        let rows: Value = serde_json::from_str(include_str!(
            "../../../src/shared/__fixtures__/channel-context/routing-identities.json"
        ))
        .unwrap();
        for row in rows.as_array().unwrap() {
            let protocol = row["registered"].as_str().unwrap().to_string();
            let captured_protocol = protocol.clone();
            let sent_payloads: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
            let sent_capture = sent_payloads.clone();
            let service = axum::Router::new()
                .route(
                    "/capabilities",
                    axum::routing::get(move || {
                        let p = captured_protocol.clone();
                        async move { axum::Json(json!({"pluginId": p})) }
                    }),
                )
                .route(
                    "/send-text",
                    axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                        let sink = sent_capture.clone();
                        async move {
                            sink.lock().await.push(body);
                            axum::Json(json!({"messageId": "bridge-msg-1"}))
                        }
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, service).await.unwrap()
            });
            let configured = row["configured"].as_str().unwrap().to_string();
            let mut adapter = super::super::bridge::BridgeAdapter::new(configured.clone(), port);
            adapter.sync_capabilities().await;
            let owner = ChannelOwner {
                adapter: Arc::new(AnyAdapter::Bridge(Arc::new(adapter))),
                router: Arc::new(Mutex::new(SessionRouter::new_for_agent(
                    PathBuf::from("/synthetic"),
                    "a".into(),
                ))),
                health: Arc::new(HealthManager::new(PathBuf::from(
                    "/nonexistent/channel-test-health",
                ))),
                peer_locks: Arc::new(Mutex::new(Default::default())),
                gate: ChannelModelWorkGate::new(),
            };
            let channel = ChannelCapability {
                id: "bot".into(),
                platform: ImPlatform::OpenClaw(configured),
                name: None,
                mode: ChannelDeliveryMode::Auto,
                group_activation: None,
                agent_id: Some("a".into()),
                health_path: PathBuf::new(),
            };
            let source_type = if row["kind"] == "private" {
                ImSourceType::Private
            } else {
                ImSourceType::Group
            };
            let peer = super::super::types::PeerSession {
                session_key: "test-key".into(),
                session_id: "same-session-id".into(),
                sidecar_port: 0,
                workspace_path: PathBuf::from("/synthetic"),
                source_type: source_type.clone(),
                source_id: row["inbound"].as_str().unwrap().into(),
                source_display_name: None,
                last_sender_name: None,
                message_count: 1,
                metadata_birth_pending: false,
                metadata_indexed: true,
                last_active: std::time::Instant::now(),
            };
            let (target, transport) = owner
                .resolve_same_session_transport(&channel, &peer)
                .unwrap();
            let progress = send_text(
                owner.adapter.as_ref(),
                &target,
                &transport,
                "scheduled result",
                Some(std::time::Duration::from_secs(5)),
            )
            .await
            .unwrap_or_else(|(_, error)| panic!("direct send failed for {row}: {error}"));
            assert_eq!(progress.accepted, 1);
            assert_eq!(progress.ids, vec!["bridge-msg-1"]);
            let captured = sent_payloads.lock().await;
            assert_eq!(captured.len(), 1, "{row}");
            assert_eq!(captured[0]["chatId"], transport, "{row}");
            assert_eq!(captured[0]["text"], "scheduled result", "{row}");
            server.abort();
        }
    }
}
