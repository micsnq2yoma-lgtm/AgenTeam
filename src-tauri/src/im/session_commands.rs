//! Unified IM channel session binding primitive and private IM `/session` command.
//!
//! One authoritative Rust transaction serves all four product surfaces:
//! - Desktop ChannelWizard (`defaultSessionId`)
//! - Desktop Agent Settings / ChannelDetailView (`cmd_rebind_agent_channel_session`)
//! - Private IM `/session` slash command (all 7 platforms)
//! - Local authenticated HTTP / `agenteam im bind-session` CLI
use super::*;
use crate::sidecar::{release_session_sidecar, SidecarOwner};
use serde::Serialize;
use serde_json::Value;
use tauri::Manager;

pub(super) const OWNER_ONLY_ERROR: &str = "仅私聊机器人主人可切换对话";
pub(super) const MAX_MENU_SESSIONS: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BindableSessionInfo {
    pub id: String,
    pub title: String,
    pub last_active_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SessionMenu {
    pub workspace_path: String,
    pub options: Vec<BindableSessionInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebindChannelSessionResult {
    pub ok: bool,
    pub agent_id: String,
    pub channel_id: String,
    pub session_key: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_session_id: Option<String>,
    pub changed: bool,
}

/// Check whether an inbound message is authorized to invoke `/session` switching.
///
/// Mirrors `project_commands::can_switch_project`:
/// - Strictly private-chat only and must have passed `access::admit`.
/// - QR-authenticated single-owner platforms without multi-user ACLs
///   (`!supports_access_control`, e.g. WeChat) admit the QR-bound private owner
///   even though `sender_is_owner` remains `false`.
/// - All ACL-managed platforms strictly require `sender_is_owner`.
pub(super) fn can_switch_session(
    platform: &types::ImPlatform,
    source_type: &types::ImSourceType,
    admission: Option<&access::InputAdmission>,
) -> bool {
    if *source_type != types::ImSourceType::Private {
        return false;
    }
    let Some(admission) = admission else {
        return false;
    };
    if !platform_capabilities::supports_access_control(platform) {
        return true;
    }
    admission.sender_is_owner
}

fn is_legacy_im_channel_source(lower: &str) -> bool {
    if lower.is_empty() {
        return false;
    }
    matches!(lower, "im" | "agent-channel")
        || lower.contains("_private")
        || lower.contains("_group")
        || lower.contains("weixin")
        || lower.contains("wecom")
        || lower.contains("feishu")
        || lower.contains("telegram")
        || lower.contains("dingtalk")
        || lower.contains("qqbot")
        || lower.contains("discord")
        || lower.contains("slack")
        || lower.contains("whatsapp")
}

/// Returns `true` when a persisted `sessions.json` record is a scheduled,
/// automation, or internal maintenance session that must never be bound to an
/// IM channel conversation or promoted to an employee.
///
/// Birth `origin` is authoritative over `cronTaskId`: an ordinary desktop or
/// IM employee session that was once targeted by a `single-session` scheduled
/// task carries `cronTaskId` as a historical attachment, not as its birth kind.
pub(crate) fn is_automation_or_maintenance_session(session: &Value) -> bool {
    if session
        .get("systemMaintenanceKind")
        .and_then(Value::as_str)
        .is_some_and(|kind| !kind.trim().is_empty())
    {
        return true;
    }

    if let Some(origin) = session.get("origin").and_then(Value::as_object) {
        let kind = origin
            .get("kind")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let surface = origin
            .get("surface")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if kind == Some("automation")
            || matches!(
                surface,
                Some(
                    "cron"
                        | "task_run"
                        | "task_notification"
                        | "memory_update"
                        | "channel_heartbeat"
                )
            )
        {
            return true;
        }

        if kind.is_some_and(|k| k != "unknown") {
            return false;
        }
    }

    if let Some(source) = session.get("source").and_then(Value::as_str) {
        let lower = source.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "cron" | "scheduled" | "automation" | "task" | "heartbeat" | "memory_update"
        ) {
            return true;
        }
        if is_legacy_im_channel_source(&lower) {
            return false;
        }
    }

    session
        .get("cronTaskId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.trim().is_empty())
}

/// Returns `true` when a `sessions.json` record belongs to `expected_workspace`
/// and is eligible to be bound to an IM channel conversation.
pub(crate) fn is_bindable_session_record(session: &Value, expected_workspace: &str) -> bool {
    if session
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .is_none_or(str::is_empty)
    {
        return false;
    }
    if session
        .get("materializationState")
        .and_then(Value::as_str)
        == Some("prepared")
    {
        return false;
    }
    if crate::session_visibility::is_hidden_or_ephemeral(session)
        || is_automation_or_maintenance_session(session)
    {
        return false;
    }
    let expected = crate::cron_task::normalize_path(expected_workspace);
    if expected.is_empty() {
        return false;
    }
    let Some(agent_dir) = session.get("agentDir").and_then(Value::as_str) else {
        return false;
    };
    crate::cron_task::normalize_path(agent_dir) == expected
}

fn sessions_file_path() -> Result<PathBuf, String> {
    crate::app_dirs::agenteam_data_dir()
        .map(|dir| dir.join("sessions.json"))
        .ok_or_else(|| "无法定位 AgenTeam 数据目录".to_string())
}

fn read_sessions_file(path: &Path) -> Result<Vec<Value>, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("读取会话列表失败：{err}")),
    };
    serde_json::from_str(strip_bom(&content)).map_err(|err| format!("解析会话列表失败：{err}"))
}

fn session_display_title(session: &Value) -> String {
    session
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| "未命名对话".to_string())
}

pub(crate) fn list_bindable_sessions_from_file(
    sessions_path: &Path,
    workspace_path: &str,
) -> Result<Vec<BindableSessionInfo>, String> {
    let sessions = read_sessions_file(sessions_path)?;
    let mut items: Vec<BindableSessionInfo> = sessions
        .iter()
        .filter(|session| is_bindable_session_record(session, workspace_path))
        .filter_map(|session| {
            let id = session.get("id")?.as_str()?.trim().to_string();
            let last_active_at = session
                .get("lastActiveAt")
                .or_else(|| session.get("createdAt"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            Some(BindableSessionInfo {
                id,
                title: session_display_title(session),
                last_active_at,
            })
        })
        .collect();
    items.sort_by(|a, b| {
        b.last_active_at
            .cmp(&a.last_active_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(items)
}

pub(crate) fn list_bindable_sessions_for_workspace(
    workspace_path: &Path,
) -> Result<Vec<BindableSessionInfo>, String> {
    let path = sessions_file_path()?;
    list_bindable_sessions_from_file(&path, &workspace_path.to_string_lossy())
}

/// Validate that `session_id` exists in `sessions_path`, belongs to
/// `workspace_path`, and is not an automation/scheduled/maintenance session.
pub(crate) fn validate_bindable_session_from_file(
    sessions_path: &Path,
    workspace_path: &str,
    session_id: &str,
) -> Result<BindableSessionInfo, String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err("目标对话 ID 不能为空。".to_string());
    }
    let sessions = read_sessions_file(sessions_path)?;
    let Some(record) = sessions
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some(trimmed))
    else {
        return Err("目标对话不存在，请刷新后重试。".to_string());
    };
    if crate::session_visibility::is_hidden_or_ephemeral(record)
        || crate::session_visibility::is_prepared_session(record)
    {
        return Err("目标对话尚未就绪，暂不可绑定。".to_string());
    }
    if is_automation_or_maintenance_session(record) {
        return Err("不能将机器人绑定到定时任务或自动化会话。".to_string());
    }
    let expected = crate::cron_task::normalize_path(workspace_path);
    let actual = record
        .get("agentDir")
        .and_then(Value::as_str)
        .map(crate::cron_task::normalize_path)
        .unwrap_or_default();
    if expected.is_empty() || actual != expected {
        return Err("目标对话不属于当前项目，无法绑定。".to_string());
    }
    Ok(BindableSessionInfo {
        id: trimmed.to_string(),
        title: session_display_title(record),
        last_active_at: record
            .get("lastActiveAt")
            .or_else(|| record.get("createdAt"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    })
}

pub(crate) fn validate_bindable_session_for_workspace(
    workspace_path: &Path,
    session_id: &str,
) -> Result<BindableSessionInfo, String> {
    let path = sessions_file_path()?;
    validate_bindable_session_from_file(&path, &workspace_path.to_string_lossy(), session_id)
}

/// Resolve a channel's configured `defaultSessionId` for a brand-new private peer.
///
/// Safety boundaries:
/// - Only applies to private chats (`ImSourceType::Private`).
/// - Must exist in `sessions.json`, belong to `workspace`, and be non-automation.
/// - Must not already be bound to another active peer on the same channel router.
/// Returns `None` (with structured warning) so callers safely fall back to creating a new session.
pub(super) async fn resolve_default_session_for_new_private_peer(
    agent_id: &str,
    channel_id: &str,
    workspace: &Path,
    session_key: &str,
    router: &Arc<Mutex<SessionRouter>>,
) -> Result<Option<String>, String> {
    let (source_type, _) = router::parse_session_key(session_key);
    if source_type != ImSourceType::Private {
        return Ok(None);
    }
    let Some(default_session_id) = config_store::checked_channel_default(agent_id, channel_id)?
    else {
        return Ok(None);
    };
    if let Err(reason) = validate_bindable_session_for_workspace(workspace, &default_session_id) {
        ulog_warn!(
            "[im-session-binding] Ignoring invalid defaultSessionId={} for channel={} agent={} session_key={}: {}",
            default_session_id,
            channel_id,
            agent_id,
            session_key,
            reason
        );
        return Ok(None);
    }
    let occupied_by_other = {
        let router_guard = router.lock().await;
        let found = router_guard
            .peer_sessions_iter()
            .any(|peer| peer.session_key != session_key && peer.session_id == default_session_id);
        drop(router_guard);
        found
    };
    if occupied_by_other {
        ulog_warn!(
            "[im-session-binding] Default session {} is already bound to another peer on channel={}; falling back to new session for {}",
            default_session_id,
            channel_id,
            session_key
        );
        return Ok(None);
    }
    Ok(Some(default_session_id))
}

/// Resolve the live `activeSessionId` for a channel's `boundEmployeeId` so an
/// existing private peer automatically follows an employee across turn resets.
pub(super) async fn resolve_bound_employee_active_session_for_private_peer(
    agent_id: &str,
    channel_id: &str,
    workspace: &Path,
    session_key: &str,
    router: &Arc<Mutex<SessionRouter>>,
) -> Result<Option<String>, String> {
    let (source_type, _) = router::parse_session_key(session_key);
    if source_type != ImSourceType::Private {
        return Ok(None);
    }
    let Some(employee_id) = config_store::read_channel_bound_employee_id(agent_id, channel_id)
    else {
        return Ok(None);
    };
    let Some(dir) = crate::app_dirs::agenteam_data_dir() else {
        return Ok(None);
    };
    let Some(active_session_id) =
        crate::employee_store::checked_employee_session(&dir, &employee_id)?
    else {
        return Ok(None);
    };
    if let Err(reason) = validate_bindable_session_for_workspace(workspace, &active_session_id) {
        ulog_warn!(
            "[im-session-binding] Ignoring invalid activeSessionId={} for boundEmployeeId={} channel={} agent={} session_key={}: {}",
            active_session_id,
            employee_id,
            channel_id,
            agent_id,
            session_key,
            reason
        );
        return Ok(None);
    }
    let occupied_by_other = {
        let router_guard = router.lock().await;
        let found = router_guard
            .peer_sessions_iter()
            .any(|peer| peer.session_key != session_key && peer.session_id == active_session_id);
        drop(router_guard);
        found
    };
    if occupied_by_other {
        ulog_warn!(
            "[im-session-binding] Employee {} active session {} is already bound to another peer on channel={}",
            employee_id,
            active_session_id,
            channel_id
        );
        return Ok(None);
    }
    Ok(Some(active_session_id))
}

pub(super) fn build_session_menu_from_list(
    workspace_path: &str,
    options: Vec<BindableSessionInfo>,
    current_session_id: Option<&str>,
) -> Result<(SessionMenu, String), String> {
    if options.is_empty() {
        return Err("当前项目暂无可切换的历史对话，直接发消息或发送 /new 开始新对话。".to_string());
    }
    let limited: Vec<BindableSessionInfo> = options.into_iter().take(MAX_MENU_SESSIONS).collect();
    let mut text = String::from("💬 可切换对话\n\n");
    for (index, item) in limited.iter().enumerate() {
        let marker = if current_session_id == Some(item.id.as_str()) {
            " ✓ 当前"
        } else {
            ""
        };
        let short_id: String = item.id.chars().take(8).collect();
        text.push_str(&format!(
            "{}. {} ({}){}\n",
            index + 1,
            item.title,
            short_id,
            marker
        ));
    }
    text.push_str("\n发送 /session <序号> 切换到对应对话，或发送 /new 开始新对话。");
    Ok((
        SessionMenu {
            workspace_path: workspace_path.to_string(),
            options: limited,
        },
        text,
    ))
}

pub(super) fn build_session_menu(
    workspace: &Path,
    current_session_id: Option<&str>,
) -> Result<(SessionMenu, String), String> {
    let options = list_bindable_sessions_for_workspace(workspace)?;
    build_session_menu_from_list(&workspace.to_string_lossy(), options, current_session_id)
}

pub(super) fn resolve_session_menu_option<'a>(
    menu: &'a SessionMenu,
    arg: &str,
) -> Result<&'a BindableSessionInfo, String> {
    let index = arg
        .trim()
        .parse::<usize>()
        .map_err(|_| "无效序号，请发送 /session 查看对话列表。".to_string())?;
    index
        .checked_sub(1)
        .and_then(|idx| menu.options.get(idx))
        .ok_or_else(|| "无效序号，请发送 /session 查看对话列表。".to_string())
}

/// Core live-peer atomic rebind helper. Caller MUST hold the per-peer lock
/// (`peer_locks`) for `session_key`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn rebind_live_peer_session_locked<R: Runtime>(
    app: Option<&AppHandle<R>>,
    agent_id: &str,
    channel_id: &str,
    session_key: &str,
    target_session_id: Option<&str>,
    workspace: &Path,
    runtime: &str,
    router: &Arc<Mutex<SessionRouter>>,
    health: &Arc<HealthManager>,
    manager: &ManagedSidecarManager,
    consumers: &ImConsumers,
    group_history: &Arc<Mutex<GroupHistoryBuffer>>,
    interaction_menus: &Arc<Mutex<state::InteractionMenus>>,
) -> Result<RebindChannelSessionResult, String> {
    let replies = consumers
        .lock()
        .await
        .get(session_key)
        .map(|h| h.reply_router.clone());
    if let Some(replies) = replies {
        if replies.lock().await.slot_count() > 0 {
            return Err("当前对话正在回复中，请稍候再切换。".to_string());
        }
    }

    let prior = router.lock().await.peer_session_snapshot(session_key);
    let previous_session_id = prior.as_ref().map(|p| p.session_id.clone());

    let resolved_target = if let Some(target_id) = target_session_id {
        let info = validate_bindable_session_for_workspace(workspace, target_id)?;
        if previous_session_id.as_deref() == Some(info.id.as_str()) {
            interaction_menus.lock().await.clear_for_peer(session_key);
            return Ok(RebindChannelSessionResult {
                ok: true,
                agent_id: agent_id.to_string(),
                channel_id: channel_id.to_string(),
                session_key: session_key.to_string(),
                session_id: info.id,
                previous_session_id,
                changed: false,
            });
        }
        let occupied = {
            let router_guard = router.lock().await;
            let found = router_guard
                .peer_sessions_iter()
                .any(|peer| peer.session_key != session_key && peer.session_id == info.id);
            drop(router_guard);
            found
        };
        if occupied {
            return Err("该对话已被当前机器人的其他聊天绑定，请先解除或选择其他对话。".to_string());
        }
        info.id
    } else {
        let client = { router.lock().await.http_client().clone() };
        super::model_commands::birth_im_session(
            &client,
            manager,
            &workspace.to_string_lossy(),
            session_key,
        )
        .await?
    };

    let committed_id = agent_channel::rotate_peer_binding_for_new_command(
        session_key,
        runtime,
        router,
        health,
        manager,
        &resolved_target,
        consumers,
    )
    .await?;

    group_history.lock().await.clear(session_key);
    interaction_menus.lock().await.clear_for_peer(session_key);
    if let Some(app) = app {
        let _ = app.emit(
            "agent:status-changed",
            json!({ "agentId": agent_id, "channelId": channel_id, "event": "sessions_updated" }),
        );
    }

    Ok(RebindChannelSessionResult {
        ok: true,
        agent_id: agent_id.to_string(),
        channel_id: channel_id.to_string(),
        session_key: session_key.to_string(),
        session_id: committed_id,
        previous_session_id,
        changed: true,
    })
}

/// Authoritative cross-surface channel session rebind primitive (live or stopped).
pub(crate) async fn rebind_channel_session<R: Runtime>(
    app: Option<&AppHandle<R>>,
    agents: &ManagedAgents,
    manager: &ManagedSidecarManager,
    agent_id: &str,
    channel_id: &str,
    session_key: &str,
    target_session_id: Option<&str>,
) -> Result<RebindChannelSessionResult, String> {
    let Some((disk_agent, _disk_channel)) = config_store::read_agent_configs_from_disk()
        .into_iter()
        .find(|a| a.id == agent_id)
        .and_then(|a| {
            let ch = a.channels.iter().find(|c| c.id == channel_id).cloned()?;
            Some((a, ch))
        })
    else {
        return Err("渠道已不存在，请刷新后重试。".to_string());
    };
    let workspace = PathBuf::from(&disk_agent.resolved_workspace_path);

    let lifecycle = agent_channel::agent_channel_lifecycle_lock(agent_id, channel_id);
    let channel_guard = lifecycle.lock().await;
    let snapshot = {
        let agents_guard = agents.lock().await;
        agents_guard
            .get(agent_id)
            .and_then(|a| a.channels.get(channel_id))
            .map(|ch| {
                let bot = &ch.bot_instance;
                (
                    bot.peer_locks.clone(),
                    bot.router.clone(),
                    bot.health.clone(),
                    bot.im_consumers.clone(),
                    bot.runtime.clone(),
                    bot.group_history.clone(),
                    bot.interaction_menus.clone(),
                )
            })
    };

    let Some((peers, router, health, consumers, runtime_lock, group_history, interaction_menus)) =
        snapshot
    else {
        // Channel runtime is stopped: persist directly to state.json under the lifecycle lock.
        let target_id = target_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "渠道未运行时需要指定目标对话 ID。".to_string())?;
        let info = validate_bindable_session_for_workspace(&workspace, target_id)?;
        let health_path = health::agent_channel_health_path(agent_id, channel_id);
        let (changed, replaced_old) = health::rebind_persisted_peer(
            &health_path,
            session_key,
            &info.id,
            &disk_agent.resolved_workspace_path,
        )?;
        if let Some(old_id) = replaced_old.as_deref() {
            let owner = SidecarOwner::Agent(session_key.to_string());
            if let Err(error) = release_session_sidecar(manager, old_id, &owner).await {
                ulog_warn!(
                    "[im-session-binding] Failed to release lingering sidecar owner during stopped-channel rebind (session={}, key={}): {}",
                    old_id,
                    session_key,
                    error
                );
            }
        }
        if let Some(app) = app {
            let _ = app.emit(
                "agent:status-changed",
                json!({ "agentId": agent_id, "channelId": channel_id, "event": "sessions_updated" }),
            );
        }
        return Ok(RebindChannelSessionResult {
            ok: true,
            agent_id: agent_id.to_string(),
            channel_id: channel_id.to_string(),
            session_key: session_key.to_string(),
            session_id: info.id,
            previous_session_id: replaced_old,
            changed,
        });
    };

    // Release lifecycle lock before acquiring per-peer fence (same lock order as cmd_detach_channel_session).
    drop(channel_guard);
    let _peer = handover::acquire_peer_operation_fence(&peers, session_key).await;
    let _channel = lifecycle
        .try_lock()
        .map_err(|_| "渠道状态正在变更，请稍后重试。".to_string())?;
    if !agents
        .lock()
        .await
        .get(agent_id)
        .and_then(|a| a.channels.get(channel_id))
        .is_some_and(|ch| Arc::ptr_eq(&ch.bot_instance.router, &router))
    {
        return Err("渠道已重启，请刷新后重试。".to_string());
    }

    let runtime = runtime_lock.read().await.clone();
    rebind_live_peer_session_locked(
        app,
        agent_id,
        channel_id,
        session_key,
        target_session_id,
        &workspace,
        &runtime,
        &router,
        &health,
        manager,
        &consumers,
        &group_history,
        &interaction_menus,
    )
    .await
}

/// Tauri command: rebind an IM channel peer to an existing (or fresh) Product Session.
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_rebind_agent_channel_session<R: Runtime>(
    app: AppHandle<R>,
    agentId: String,
    channelId: String,
    sessionKey: String,
    targetSessionId: Option<String>,
) -> Result<RebindChannelSessionResult, String> {
    let agents = app.state::<ManagedAgents>();
    let manager = app.state::<ManagedSidecarManager>();
    rebind_channel_session(
        Some(&app),
        agents.inner(),
        manager.inner(),
        &agentId,
        &channelId,
        &sessionKey,
        targetSessionId.as_deref(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admission(sender_is_owner: bool) -> access::InputAdmission {
        access::InputAdmission {
            sender_is_owner,
            group_approved: false,
            triggered: true,
            existing_interaction: None,
        }
    }

    #[test]
    fn can_switch_session_covers_all_seven_platforms_and_wechat_private_owner() {
        let wechat = ImPlatform::OpenClaw("openclaw-weixin".to_string());
        // WeChat has accessControl: false and sender_is_owner == false; private admitted message is allowed.
        assert!(can_switch_session(
            &wechat,
            &ImSourceType::Private,
            Some(&admission(false))
        ));
        // WeChat group chat is never allowed.
        assert!(!can_switch_session(
            &wechat,
            &ImSourceType::Group,
            Some(&admission(true))
        ));
        // Unadmitted message is never allowed.
        assert!(!can_switch_session(&wechat, &ImSourceType::Private, None));

        // All 6 ACL-managed platforms require private + sender_is_owner == true.
        let acl_platforms = [
            ImPlatform::Feishu,
            ImPlatform::Dingtalk,
            ImPlatform::Telegram,
            ImPlatform::OpenClaw("openclaw-lark".to_string()),
            ImPlatform::OpenClaw("wecom".to_string()),
            ImPlatform::OpenClaw("qqbot".to_string()),
            ImPlatform::OpenClaw("custom-plugin".to_string()),
        ];
        for platform in &acl_platforms {
            assert!(
                can_switch_session(platform, &ImSourceType::Private, Some(&admission(true))),
                "private owner should be allowed on {platform}"
            );
            assert!(
                !can_switch_session(platform, &ImSourceType::Private, Some(&admission(false))),
                "private non-owner must be rejected on {platform}"
            );
            assert!(
                !can_switch_session(platform, &ImSourceType::Group, Some(&admission(true))),
                "group chat must be rejected on {platform}"
            );
            assert!(
                !can_switch_session(platform, &ImSourceType::Private, None),
                "unadmitted message must be rejected on {platform}"
            );
        }
    }

    #[test]
    fn bindable_session_filter_rejects_automation_cron_prepared_and_other_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let sessions_path = dir.path().join("sessions.json");
        let ws = dir.path().join("ws-main");
        let other_ws = dir.path().join("ws-other");
        let ws_str = ws.to_string_lossy().to_string();
        let other_str = other_ws.to_string_lossy().to_string();

        let records = json!([
            {
                "id": "sess-normal-older",
                "agentDir": ws_str,
                "title": "管家负责人",
                "lastActiveAt": "2026-12-06T01:00:00Z",
                "origin": { "kind": "desktop", "surface": "new_chat_button" }
            },
            {
                "id": "sess-normal-newer",
                "agentDir": ws_str,
                "title": "项目总控",
                "lastActiveAt": "2026-12-06T03:00:00Z",
                "origin": { "kind": "agent-channel", "surface": "channel_message" }
            },
            {
                "id": "sess-cron",
                "agentDir": ws_str,
                "title": "定时巡检",
                "cronTaskId": "task-123",
                "lastActiveAt": "2026-12-06T04:00:00Z"
            },
            {
                "id": "sess-automation-origin",
                "agentDir": ws_str,
                "title": "后台任务",
                "origin": { "kind": "automation", "surface": "task_run" },
                "lastActiveAt": "2026-12-06T04:00:00Z"
            },
            {
                "id": "sess-maintenance",
                "agentDir": ws_str,
                "title": "记忆更新",
                "systemMaintenanceKind": "memory_update",
                "lastActiveAt": "2026-12-06T04:00:00Z"
            },
            {
                "id": "sess-private", "agentDir": ws_str, "hidden": true, "title": "Hidden"
            },
            {
                "id": "sess-prepared",
                "agentDir": ws_str,
                "title": "预创建",
                "materializationState": "prepared",
                "lastActiveAt": "2026-12-06T04:00:00Z"
            },
            {
                "id": "sess-other-ws",
                "agentDir": other_str,
                "title": "其他项目对话",
                "lastActiveAt": "2026-12-06T05:00:00Z"
            }
        ]);
        std::fs::write(&sessions_path, serde_json::to_vec(&records).unwrap()).unwrap();

        let listed = list_bindable_sessions_from_file(&sessions_path, &ws_str).unwrap();
        let ids: Vec<&str> = listed.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["sess-normal-newer", "sess-normal-older"]);

        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-normal-older").is_ok());
        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-cron")
            .unwrap_err()
            .contains("定时任务"));
        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-automation-origin")
            .unwrap_err()
            .contains("定时任务"));
        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-private").is_err());
        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-other-ws")
            .unwrap_err()
            .contains("不属于当前项目"));
        assert!(validate_bindable_session_from_file(&sessions_path, &ws_str, "sess-missing")
            .unwrap_err()
            .contains("不存在"));
    }

    #[test]
    fn session_menu_marks_current_and_resolves_one_based_index() {
        let options = vec![
            BindableSessionInfo {
                id: "11111111-aaaa".to_string(),
                title: "管家负责人".to_string(),
                last_active_at: "2026-12-06T03:00:00Z".to_string(),
            },
            BindableSessionInfo {
                id: "22222222-bbbb".to_string(),
                title: "研发总控".to_string(),
                last_active_at: "2026-12-06T02:00:00Z".to_string(),
            },
        ];
        let (menu, text) =
            build_session_menu_from_list("/tmp/ws", options, Some("11111111-aaaa")).unwrap();
        assert!(text.contains("1. 管家负责人 (11111111) ✓ 当前"));
        assert!(text.contains("2. 研发总控 (22222222)"));
        assert_eq!(resolve_session_menu_option(&menu, "2").unwrap().id, "22222222-bbbb");
        assert!(resolve_session_menu_option(&menu, "0").is_err());
        assert!(resolve_session_menu_option(&menu, "3").is_err());
        assert!(resolve_session_menu_option(&menu, "abc").is_err());
    }

    #[test]
    fn ordinary_sessions_with_attached_cron_task_id_are_not_treated_as_automation() {
        let im_lead = json!({
            "id": "5e2a9865-28b3-4846-8d50-c3dda95a7a9a",
            "origin": { "kind": "agent-channel", "surface": "channel_message" },
            "source": "openclaw-weixin_private",
            "cronTaskId": "e2c78b00-1111-2222-3333-444444444444"
        });
        assert!(!is_automation_or_maintenance_session(&im_lead));

        let desktop_emp = json!({
            "id": "3cb59054-7bad-4fb9-890f-d571eafe4536",
            "origin": { "kind": "desktop", "surface": "launcher_input" },
            "cronTaskId": "41e89bf6-1111-2222-3333-444444444444"
        });
        assert!(!is_automation_or_maintenance_session(&desktop_emp));

        let legacy_im = json!({
            "id": "legacy-im-1",
            "origin": { "kind": "unknown", "surface": "unknown" },
            "source": "openclaw-weixin_private",
            "cronTaskId": "task-attached"
        });
        assert!(!is_automation_or_maintenance_session(&legacy_im));

        let true_automation = json!({
            "id": "auto-1",
            "origin": { "kind": "automation", "surface": "task_run" },
            "cronTaskId": "task-auto"
        });
        assert!(is_automation_or_maintenance_session(&true_automation));

        let legacy_cron = json!({
            "id": "legacy-cron-1",
            "cronTaskId": "task-legacy"
        });
        assert!(is_automation_or_maintenance_session(&legacy_cron));
    }
}
