//! Private IM `/project` command (Plan A: move the entire Channel to another Project's Agent).
use super::adapter::ImAdapter;
use super::config_store::SwitchableProjectInfo;
use super::*;
use tauri::Manager;

pub(super) const MENU_STALE_ERROR: &str = "项目列表已变化，请重新发送 /project";
pub(super) const OWNER_ONLY_ERROR: &str = "仅机器人主人可切换项目";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ProjectMenu {
    pub source_agent_id: String,
    pub source_channel_id: String,
    pub options: Vec<SwitchableProjectInfo>,
}

impl ProjectMenu {
    fn fingerprint(&self) -> Vec<(&str, &str)> {
        self.options
            .iter()
            .map(|p| (p.project_id.as_str(), p.agent_id.as_str()))
            .collect()
    }
}

pub(super) fn build_project_menu_from_list(
    source_agent_id: &str,
    source_channel_id: &str,
    options: Vec<SwitchableProjectInfo>,
) -> Result<(ProjectMenu, String), String> {
    if options.is_empty() {
        return Err("当前没有可切换的健康项目。".to_string());
    }
    let mut text = String::from("📁 可切换项目\n\n");
    for (index, item) in options.iter().enumerate() {
        let marker = if item.agent_id == source_agent_id {
            " ✓"
        } else {
            ""
        };
        text.push_str(&format!("{}. {}{}\n", index + 1, item.project_name, marker));
    }
    text.push_str("\n切换会影响此机器人的所有聊天。\n发送 /project <序号> 切换项目。");
    Ok((
        ProjectMenu {
            source_agent_id: source_agent_id.to_string(),
            source_channel_id: source_channel_id.to_string(),
            options,
        },
        text,
    ))
}

pub(super) fn build_project_menu(
    source_agent_id: &str,
    source_channel_id: &str,
) -> Result<(ProjectMenu, String), String> {
    let options = config_store::list_switchable_projects_from_disk()?;
    build_project_menu_from_list(source_agent_id, source_channel_id, options)
}

pub(super) fn resolve_project_menu_option<'a>(
    menu: &'a ProjectMenu,
    arg: &str,
) -> Result<&'a SwitchableProjectInfo, String> {
    let index = arg
        .trim()
        .parse::<usize>()
        .map_err(|_| "无效序号，请发送 /project 查看列表。".to_string())?;
    index
        .checked_sub(1)
        .and_then(|idx| menu.options.get(idx))
        .ok_or_else(|| "无效序号，请发送 /project 查看列表。".to_string())
}

pub(super) fn validate_project_menu_snapshot(
    menu: &ProjectMenu,
    current_projects: &[SwitchableProjectInfo],
    channel_owner_agent_id: Option<&str>,
) -> Result<(), String> {
    if channel_owner_agent_id != Some(menu.source_agent_id.as_str()) {
        return Err(MENU_STALE_ERROR.to_string());
    }
    let current_fp: Vec<(&str, &str)> = current_projects
        .iter()
        .map(|p| (p.project_id.as_str(), p.agent_id.as_str()))
        .collect();
    if current_fp != menu.fingerprint() {
        return Err(MENU_STALE_ERROR.to_string());
    }
    Ok(())
}

pub(super) fn format_switch_success_reply(project_name: &str) -> String {
    format!(
        "✅ 已将此机器人切换到项目「{}」。下一条消息将在新项目中开始新对话；原项目的对话历史保留。",
        project_name
    )
}

pub(super) fn format_switch_start_failure_reply(project_name: &str, error: &str) -> String {
    format!(
        "已切换到 {}，但机器人启动失败：{}，请在桌面端检查",
        project_name, error
    )
}

/// Signal returned from the background switch task to the inbound processing
/// loop once the pre-commit phase finishes.
pub(super) enum SwitchCommitSignal {
    /// Failed before moving the config entry; channel remains untouched.
    PreCommitFailed(String),
    /// Config move committed to disk; inbound loop must exit immediately so
    /// standard stop can join `process_handle` without self-deadlock.
    Committed,
}

pub(super) struct SwitchRequest<R: Runtime> {
    pub app: AppHandle<R>,
    pub sidecar_manager: ManagedSidecarManager,
    pub menu: ProjectMenu,
    pub target: SwitchableProjectInfo,
    pub chat_id: String,
    pub fallback_adapter: Arc<state::AnyAdapter>,
}

/// Lock both `(source_agent_id, channel_id)` and `(target_agent_id, channel_id)`
/// in a deterministic total order so concurrent opposite switches cannot deadlock.
async fn lock_source_and_target_channel(
    source_agent_id: &str,
    target_agent_id: &str,
    channel_id: &str,
) -> (
    tokio::sync::OwnedMutexGuard<()>,
    tokio::sync::OwnedMutexGuard<()>,
) {
    if source_agent_id <= target_agent_id {
        let first = agent_channel_lifecycle_lock(source_agent_id, channel_id)
            .lock_owned()
            .await;
        let second = agent_channel_lifecycle_lock(target_agent_id, channel_id)
            .lock_owned()
            .await;
        (first, second)
    } else {
        let first = agent_channel_lifecycle_lock(target_agent_id, channel_id)
            .lock_owned()
            .await;
        let second = agent_channel_lifecycle_lock(source_agent_id, channel_id)
            .lock_owned()
            .await;
        (second, first)
    }
}

/// Run the full Plan A channel-to-project switch:
/// 1. Acquire source & target `{agentId, channelId}` lifecycle locks.
/// 2. Re-read disk state & validate menu snapshot + ownership.
/// 3. Commit the config move atomically inside `with_config_lock` (commit point).
/// 4. Signal the inbound loop to exit, stop source channel preserving accepted
///    in-flight turns via BackgroundCompletion & preserving source peer history,
///    clear target active bindings, and start the channel under the target Agent.
/// 5. Deliver the switch result via the new adapter on success, or report start
///    failure without rolling back config on post-commit error.
pub(super) fn execute_project_switch<R: Runtime>(
    req: SwitchRequest<R>,
    commit_tx: tokio::sync::oneshot::Sender<SwitchCommitSignal>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(execute_project_switch_inner(req, commit_tx))
}

async fn execute_project_switch_inner<R: Runtime>(
    req: SwitchRequest<R>,
    commit_tx: tokio::sync::oneshot::Sender<SwitchCommitSignal>,
) {
    let source_agent_id = req.menu.source_agent_id.clone();
    let target_agent_id = req.target.agent_id.clone();
    let channel_id = req.menu.source_channel_id.clone();
    let target_project_name = req.target.project_name.clone();

    let Some(agent_state_ref) = req.app.try_state::<ManagedAgents>() else {
        let _ = commit_tx.send(SwitchCommitSignal::PreCommitFailed(
            "Agent 状态暂不可用，请稍后重试。".to_string(),
        ));
        return;
    };
    let agent_state = Arc::clone(agent_state_ref.inner());

    let (_source_guard, _target_guard) =
        lock_source_and_target_channel(&source_agent_id, &target_agent_id, &channel_id).await;

    // Step 1-2: Re-read disk truth and commit config move atomically.
    let menu_for_commit = req.menu.clone();
    let source_for_commit = source_agent_id.clone();
    let target_for_commit = target_agent_id.clone();
    let channel_for_commit = channel_id.clone();
    let commit_result = tokio::task::spawn_blocking(move || {
        let home = dirs::home_dir().ok_or_else(|| "无法访问配置目录".to_string())?;
        let config_path = home.join(".agenteam").join("config.json");
        let projects = config_store::read_projects_for_agent_projection();
        with_config_lock(&config_path, true, |config| {
            let current_projects = config_store::list_switchable_projects_with(&projects, config);
            let owner = config_store::channel_owner_agent_in_value(config, &channel_for_commit);
            validate_project_menu_snapshot(&menu_for_commit, &current_projects, owner.as_deref())?;
            if !current_projects
                .iter()
                .any(|p| p.agent_id == target_for_commit)
            {
                return Err(MENU_STALE_ERROR.to_string());
            }
            config_store::move_channel_between_agents_in_value(
                config,
                &source_for_commit,
                &target_for_commit,
                &channel_for_commit,
            )
        })
        .map(|_| ())
    })
    .await
    .map_err(|e| format!("切换任务异常：{e}"))
    .and_then(|r| r);

    if let Err(error) = commit_result {
        let _ = commit_tx.send(SwitchCommitSignal::PreCommitFailed(error));
        return;
    }

    // Commit point reached: emit config change events so Desktop refreshes both Agents.
    let _ = req
        .app
        .emit("im:bot-config-changed", json!({ "botId": channel_id }));
    let _ = req.app.emit(
        "agent:config-changed",
        json!({
            "sourceAgentId": source_agent_id,
            "targetAgentId": target_agent_id,
            "channelId": channel_id,
        }),
    );

    // Signal inbound loop to break immediately before stop joins process_handle.
    let _ = commit_tx.send(SwitchCommitSignal::Committed);

    // Clear in-memory lastActivePrivateTarget / lastActiveChannel on source Agent if referencing this channel.
    {
        let agents_guard = agent_state.lock().await;
        if let Some(source_agent) = agents_guard.get(&source_agent_id) {
            {
                let mut target_lock = source_agent.last_active_private_target.write().await;
                if target_lock
                    .as_ref()
                    .is_some_and(|t| t.channel_id == channel_id)
                {
                    *target_lock = None;
                }
            }
            {
                let mut channel_lock = source_agent.last_active_channel.write().await;
                if channel_lock
                    .as_ref()
                    .is_some_and(|c| c.channel_id == channel_id)
                {
                    *channel_lock = None;
                }
            }
        }
    }

    // Step 3: Stop source channel following standard stop order, clearing live
    // bindings while preserving source peer_session_history and keeping accepted
    // turns alive via BackgroundCompletion.
    if let Err(stop_err) = agent_channel::stop_agent_channel_for_project_switch_with_lock_held(
        &req.app,
        &agent_state,
        &req.sidecar_manager,
        &source_agent_id,
        &channel_id,
    )
    .await
    {
        ulog_warn!(
            "[im-project] Failed while stopping source channel {} on agent {}: {}",
            channel_id,
            source_agent_id,
            stop_err
        );
    }

    // Ensure no stale active bindings survive on the target side either.
    let target_health_path = health::agent_channel_health_path(&target_agent_id, &channel_id);
    if let Err(err) =
        health::clear_persisted_active_sessions_preserving_history(&target_health_path)
    {
        ulog_warn!(
            "[im-project] Failed to clear target active sessions for {}/{}: {}",
            target_agent_id,
            channel_id,
            err
        );
    }

    // Step 4: Start channel under target Agent using the standard start path.
    match commands::start_agent_channel_with_lock_held(
        &req.app,
        &agent_state,
        &req.sidecar_manager,
        target_agent_id.clone(),
        channel_id.clone(),
        None,
    )
    .await
    {
        Ok(_) => {
            let new_adapter = {
                let guard = agent_state.lock().await;
                guard
                    .get(&target_agent_id)
                    .and_then(|agent| agent.channels.get(&channel_id))
                    .map(|ch| Arc::clone(&ch.bot_instance.adapter))
            };
            let reply = format_switch_success_reply(&target_project_name);
            if let Some(adapter) = new_adapter {
                if let Err(err) = adapter.send_message(&req.chat_id, &reply).await {
                    ulog_warn!(
                        "[im-project] Switched channel {} to {}, but sending confirmation failed: {}",
                        channel_id,
                        target_agent_id,
                        err
                    );
                }
            } else {
                ulog_warn!(
                    "[im-project] Switched channel {} to {}, but new adapter was unavailable for reply",
                    channel_id,
                    target_agent_id
                );
            }
            let _ = req
                .app
                .emit("im:bot-config-changed", json!({ "botId": channel_id }));
        }
        Err(start_err) => {
            // Post-commit start failure: do NOT roll back config (avoid dual-write).
            ulog_warn!(
                "[im-project] Moved channel {} from {} to {}, but target start failed (no rollback): {}",
                channel_id,
                source_agent_id,
                target_agent_id,
                start_err
            );
            let reply = format_switch_start_failure_reply(&target_project_name, &start_err);
            if let Err(send_err) = req
                .fallback_adapter
                .send_message(&req.chat_id, &reply)
                .await
            {
                ulog_warn!(
                    "[im-project] Could not send post-commit start failure notice via previous adapter: {}",
                    send_err
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::config_store::{
        channels_share_credentials, list_switchable_projects_with,
        move_channel_between_agents_in_value, PartialProjectEntry,
    };

    fn project_entry(
        id: &str,
        name: &str,
        agent_id: Option<&str>,
        path: &str,
        archived: bool,
        hidden: bool,
    ) -> PartialProjectEntry {
        PartialProjectEntry {
            id: Some(id.into()),
            name: Some(name.into()),
            display_name: None,
            agent_id: agent_id.map(str::to_string),
            path: Some(path.into()),
            archived_at: archived.then(|| "2026-12-01T00:00:00Z".into()),
            hidden: hidden.then_some(true),
            internal: None,
            purpose: None,
        }
    }

    fn base_config() -> serde_json::Value {
        json!({
            "agents": [
                {
                    "id": "agent-a",
                    "name": "Agent A",
                    "workspacePath": "/ws/a",
                    "enabled": true,
                    "lastActiveChannel": { "channelId": "ch-1", "sessionKey": "agent:agent-a:telegram:private:u1", "lastActiveAt": "2026-12-03T00:00:00" },
                    "lastActivePrivateTarget": { "channelId": "ch-1", "sessionKey": "agent:agent-a:telegram:private:u1", "lastActiveAt": "2026-12-03T00:00:00" },
                    "channels": [
                        {
                            "id": "ch-1",
                            "type": "telegram",
                            "enabled": true,
                            "botToken": "tok-111",
                            "accessMode": "review",
                            "allowedUsers": ["1001", "1002"],
                            "blockedUserIds": ["9999"],
                            "groupPermissions": [
                                { "groupId": "-100", "groupName": "Ops", "platform": "telegram", "status": "approved", "discoveredAt": "2026-12-01T00:00:00Z" }
                            ],
                            "messageDeliveryMode": "tool_only",
                            "peerProfiles": {
                                "agent:agent-a:telegram:private:1001": { "model": "claude-opus-4-6" }
                            }
                        }
                    ]
                },
                {
                    "id": "agent-b",
                    "name": "Agent B",
                    "workspacePath": "/ws/b",
                    "enabled": true,
                    "channels": [
                        {
                            "id": "ch-other",
                            "type": "telegram",
                            "enabled": true,
                            "botToken": "tok-222",
                            "allowedUsers": ["2001"]
                        }
                    ]
                },
                {
                    "id": "agent-archived",
                    "name": "Archived",
                    "workspacePath": "/ws/archived",
                    "enabled": true,
                    "channels": []
                },
                {
                    "id": "agent-conflict",
                    "name": "Conflicted",
                    "workspacePath": "/ws/conflict-1",
                    "enabled": true,
                    "channels": []
                }
            ]
        })
    }

    #[test]
    fn switchable_projects_exclude_archived_conflicted_hidden_and_agentless_entries() {
        let projects = vec![
            project_entry("p-a", "项目A", Some("agent-a"), "/ws/a", false, false),
            project_entry("p-b", "项目B", Some("agent-b"), "/ws/b", false, false),
            project_entry(
                "p-arch",
                "已归档",
                Some("agent-archived"),
                "/ws/archived",
                true,
                false,
            ),
            project_entry("p-no-agent", "无Agent", None, "/ws/no-agent", false, false),
            project_entry(
                "p-missing-agent",
                "Agent不存在",
                Some("agent-missing"),
                "/ws/missing",
                false,
                false,
            ),
            // Two projects claiming the same agent (one archived still counts as conflict per §2.1)
            project_entry(
                "p-c1",
                "冲突1",
                Some("agent-conflict"),
                "/ws/conflict-1",
                false,
                false,
            ),
            project_entry(
                "p-c2",
                "冲突2",
                Some("agent-conflict"),
                "/ws/conflict-2",
                true,
                false,
            ),
            // Hidden project excluded
            project_entry(
                "p-hidden",
                "隐藏",
                Some("agent-hidden"),
                "/ws/hidden",
                false,
                true,
            ),
        ];
        let cfg = base_config();
        let list = list_switchable_projects_with(&projects, &cfg);
        let names: Vec<&str> = list.iter().map(|p| p.project_name.as_str()).collect();
        assert_eq!(names, vec!["项目A", "项目B"]);

        let (menu, reply) = build_project_menu_from_list("agent-a", "ch-1", list.clone()).unwrap();
        assert!(reply.contains("1. 项目A ✓"));
        assert!(reply.contains("2. 项目B\n"));
        assert!(reply.contains("切换会影响此机器人的所有聊天"));

        // Valid snapshot passes; changed list or changed owner fails with stale error.
        assert!(validate_project_menu_snapshot(&menu, &list, Some("agent-a")).is_ok());
        assert_eq!(
            validate_project_menu_snapshot(&menu, &list, Some("agent-b")).unwrap_err(),
            MENU_STALE_ERROR
        );
        let shorter = vec![list[0].clone()];
        assert_eq!(
            validate_project_menu_snapshot(&menu, &shorter, Some("agent-a")).unwrap_err(),
            MENU_STALE_ERROR
        );
    }

    #[test]
    fn move_channel_preserves_credentials_access_and_delivery_while_dropping_source_state() {
        let mut cfg = base_config();
        move_channel_between_agents_in_value(&mut cfg, "agent-a", "agent-b", "ch-1").unwrap();

        // Source agent no longer holds ch-1 or stale lastActivePrivateTarget/lastActiveChannel.
        let src = &cfg["agents"][0];
        assert!(src["channels"].as_array().unwrap().is_empty());
        assert!(src.get("lastActivePrivateTarget").is_none());
        assert!(src.get("lastActiveChannel").is_none());

        // Target agent keeps its existing telegram channel AND receives ch-1 verbatim except peerProfiles.
        let dst = &cfg["agents"][1];
        assert!(dst.get("lastActivePrivateTarget").is_none());
        let dst_channels = dst["channels"].as_array().unwrap();
        assert_eq!(dst_channels.len(), 2);
        let moved = dst_channels.iter().find(|c| c["id"] == "ch-1").unwrap();
        assert_eq!(moved["botToken"], "tok-111");
        assert_eq!(moved["accessMode"], "review");
        assert_eq!(moved["allowedUsers"], json!(["1001", "1002"]));
        assert_eq!(moved["blockedUserIds"], json!(["9999"]));
        assert_eq!(moved["groupPermissions"][0]["groupId"], "-100");
        assert_eq!(moved["messageDeliveryMode"], "tool_only");
        assert!(moved.get("peerProfiles").is_none());

        // Regression guard: an old Session from source workspace is still rejected by handover.
        let err =
            super::handover::check_handover_workspace_match("/ws/b", std::path::Path::new("/ws/a"))
                .unwrap_err();
        assert!(err.starts_with("Workspace mismatch:"));
    }

    #[test]
    fn move_channel_rejects_duplicate_channel_id_or_shared_credentials() {
        let mut same_id = base_config();
        same_id["agents"][1]["channels"][0]["id"] = json!("ch-1");
        let err = move_channel_between_agents_in_value(&mut same_id, "agent-a", "agent-b", "ch-1")
            .unwrap_err();
        assert!(err.contains("同一渠道 ID"));

        let mut same_token = base_config();
        same_token["agents"][1]["channels"][0]["botToken"] = json!("tok-111");
        let err =
            move_channel_between_agents_in_value(&mut same_token, "agent-a", "agent-b", "ch-1")
                .unwrap_err();
        assert!(err.contains("相同凭据"));

        // Credential helper checks Feishu, DingTalk, and OpenClaw too.
        assert!(channels_share_credentials(
            &json!({"type": "feishu", "feishuAppId": "cli_1"}),
            &json!({"type": "feishu", "feishuAppId": "cli_1"}),
        ));
        assert!(channels_share_credentials(
            &json!({"type": "dingtalk", "dingtalkClientId": "dt_1"}),
            &json!({"type": "dingtalk", "dingtalkClientId": "dt_1"}),
        ));
        assert!(channels_share_credentials(
            &json!({"type": "openclaw:qqbot", "openclawPluginId": "qq", "openclawPluginConfig": {"appId": "99"}}),
            &json!({"type": "openclaw:qqbot", "openclawPluginId": "qq", "openclawPluginConfig": {"appId": "99", "extra": 1}}),
        ));
        assert!(!channels_share_credentials(
            &json!({"type": "feishu", "feishuAppId": "cli_1"}),
            &json!({"type": "feishu", "feishuAppId": "cli_2"}),
        ));
    }

    #[tokio::test]
    async fn clearing_peer_bindings_on_switch_preserves_source_history_in_memory_and_on_disk() {
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/ws/a"), "agent-a".into());
        router.upsert_peer_session(types::PeerSession {
            session_key: "agent:agent-a:telegram:private:1001".into(),
            session_id: "sess-old-1".into(),
            sidecar_port: 0,
            workspace_path: PathBuf::from("/ws/a"),
            source_type: ImSourceType::Private,
            source_id: "1001".into(),
            source_display_name: Some("Alice".into()),
            last_sender_name: Some("Alice".into()),
            message_count: 3,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: Instant::now(),
        });
        assert_eq!(router.active_sessions().len(), 1);
        let manager = crate::sidecar::create_sidecar_manager();
        let key = "agent:agent-a:telegram:private:1001";
        {
            let mut state = manager.lock().unwrap();
            state.insert_test_ready_frontend_sidecar(
                "sess-old-1",
                32001,
                crate::sidecar::SidecarOwner::Tab("tab".into()),
            );
            state.add_session_owner(
                "sess-old-1",
                crate::sidecar::SidecarOwner::Agent(key.into()),
            );
            assert!(state.session_has_persistent_owners("sess-old-1"));
        }
        router
            .release_bindings_preserving_history(&manager)
            .await
            .unwrap();
        assert!(!manager
            .lock()
            .unwrap()
            .session_has_persistent_owners("sess-old-1"));
        assert!(router.active_sessions().is_empty());
        let history = router.peer_history();
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].session_ids, vec!["sess-old-1"]);

        // Disk helper also clears active_sessions while keeping peer_session_history.
        let dir = tempfile::tempdir().unwrap();
        let state_path = dir.path().join("state.json");
        let state = types::ImHealthState {
            active_sessions: vec![types::ImActiveSession {
                session_key: "agent:agent-b:telegram:private:1001".into(),
                session_id: "sess-stale".into(),
                source_type: ImSourceType::Private,
                source_id: Some("1001".into()),
                source_display_name: None,
                last_sender_name: None,
                workspace_path: "/ws/b".into(),
                message_count: 1,
                metadata_birth_pending: false,
                metadata_indexed: true,
                last_active: "2026-12-03T00:00:00Z".into(),
            }],
            peer_session_history: history,
            ..Default::default()
        };
        std::fs::write(&state_path, serde_json::to_string_pretty(&state).unwrap()).unwrap();
        health::clear_persisted_active_sessions_preserving_history(&state_path).unwrap();
        let reloaded: types::ImHealthState =
            serde_json::from_str(&std::fs::read_to_string(&state_path).unwrap()).unwrap();
        assert!(reloaded.active_sessions.is_empty());
        assert_eq!(reloaded.peer_session_history.len(), 1);
        assert_eq!(
            reloaded.peer_session_history[0].session_ids,
            vec!["sess-old-1"]
        );
    }

    #[test]
    fn switch_reply_copy_matches_spec_for_success_and_post_commit_start_failure() {
        assert_eq!(
            format_switch_success_reply("AgenTeam"),
            "✅ 已将此机器人切换到项目「AgenTeam」。下一条消息将在新项目中开始新对话；原项目的对话历史保留。"
        );
        assert_eq!(
            format_switch_start_failure_reply("AgenTeam", "token revoked"),
            "已切换到 AgenTeam，但机器人启动失败：token revoked，请在桌面端检查"
        );
        assert_eq!(OWNER_ONLY_ERROR, "仅机器人主人可切换项目");
    }
}
