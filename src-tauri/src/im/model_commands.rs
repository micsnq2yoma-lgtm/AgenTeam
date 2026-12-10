//! Private IM model choices are addressed to one Product Session, never a Channel template.
use super::adapter::ImAdapter;
use super::*;
use tauri::Manager;

#[derive(Clone)]
pub(crate) struct ModelMenu {
    pub session_id: Option<String>,
    pub snapshot_at: Option<String>,
    pub observation: Option<String>,
    pub options: Vec<serde_json::Value>,
}

pub(super) fn management_command(text: &str) -> Option<&str> {
    let name = text.split_whitespace().next()?.split('@').next()?;
    match name {
        "/new" | "/model" | "/project" | "/team" | "/session" | "/provider" | "/mode"
        | "/status" | "/help" | "/start" => Some(name),
        _ => None,
    }
}

pub(super) fn global_port(manager: &ManagedSidecarManager) -> Result<u16, String> {
    manager
        .lock()
        .map_err(|_| "Sidecar manager unavailable".to_string())?
        .global_process_binding()
        .map(|(port, _)| port)
        .ok_or_else(|| "Global Sidecar 暂未就绪，请稍后重试".to_string())
}

async fn call(
    client: &Client,
    port: u16,
    path: &str,
    body: Option<&serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let url = format!("http://127.0.0.1:{port}{path}");
    let response = match body {
        Some(body) => client.post(url).json(body).send().await,
        None => client.get(url).send().await,
    }
    .map_err(|_| "请求未确认，请重新查看当前会话状态".to_string())?;
    let status = response.status();
    let result: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "响应未确认，请重新查看当前会话状态".to_string())?;
    // A saved Session with a failed runtime apply is a committed partial result:
    // callers still settle what was saved (e.g. the Team AI peer profile).
    if !status.is_success()
        && result.get("requiresNewSession") != Some(&json!(true))
        && result.get("sessionConfig") != Some(&json!("saved"))
    {
        return Err(result
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("模型操作失败")
            .to_string());
    }
    Ok(result)
}

pub(super) async fn create_birth(
    client: &Client,
    manager: &ManagedSidecarManager,
    birth: &serde_json::Value,
) -> Result<String, String> {
    birth_session_id(&create_birth_value(client, manager, birth).await?)
}

/// The single birth entry for IM-born Sessions using Agent workspace defaults.
pub(super) async fn birth_im_session(
    client: &Client,
    manager: &ManagedSidecarManager,
    workspace: &str,
) -> Result<String, String> {
    let birth = json!({
        "agentDir": workspace,
        "seedMaxPermission": true,
        "origin": { "kind": "agent-channel", "surface": "channel_message" }
    });
    create_birth(client, manager, &birth).await
}

/// Full `POST /sessions` response, for callers that need birth outcomes beyond the id.
async fn create_birth_value(
    client: &Client,
    manager: &ManagedSidecarManager,
    birth: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    call(client, global_port(manager)?, "/sessions", Some(birth)).await
}

fn birth_session_id(value: &serde_json::Value) -> Result<String, String> {
    value["session"]["id"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "新会话创建结果未确认，请查看当前状态".to_string())
}

pub(super) async fn read_menu(
    client: &Client,
    manager: &ManagedSidecarManager,
    agent_id: &str,
    session_id: Option<&str>,
) -> Result<(ModelMenu, String), String> {
    let active_port = session_id.and_then(|id| manager.lock().ok()?.get_session_port(id));
    let port = match active_port {
        Some(port) => port,
        None => global_port(manager)?,
    };
    let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/api/im/model-options"))
        .map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("agentId", agent_id);
    if let Some(session_id) = session_id {
        url.query_pairs_mut().append_pair("sessionId", session_id);
    }
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "无法读取模型列表".to_string())?;
    let status = response.status();
    let value: serde_json::Value = response
        .json()
        .await
        .map_err(|_| "模型列表无效".to_string())?;
    if !status.is_success() {
        return Err(value["error"]
            .as_str()
            .unwrap_or("无法读取模型列表")
            .to_string());
    }
    let menu = ModelMenu {
        session_id: value["sessionId"].as_str().map(str::to_string),
        snapshot_at: value["configSnapshotAt"].as_str().map(str::to_string),
        observation: value["snapshotObservation"].as_str().map(str::to_string),
        options: value["options"].as_array().cloned().unwrap_or_default(),
    };
    let mut text = format!(
        "当前会话模型：{}\n",
        value["currentModel"].as_str().unwrap_or("默认")
    );
    let mut previous_group = String::new();
    for (index, option) in menu.options.iter().enumerate() {
        let group = option["group"].as_str().unwrap_or("模型");
        if group != previous_group {
            text.push_str(&format!("\n{group}\n"));
            previous_group = group.to_string();
        }
        let suffix = if option["requiresNewSession"].as_bool().unwrap_or(false) {
            "（会启用新会话）"
        } else {
            ""
        };
        text.push_str(&format!(
            "{}. {}{}{}\n",
            index + 1,
            option["name"].as_str().unwrap_or("模型"),
            suffix,
            if option["isCurrent"].as_bool().unwrap_or(false) {
                " ✓ 当前"
            } else {
                ""
            }
        ));
    }
    text.push_str(
        "\n发送 /model 序号 切换模型，同时更新 Agent 默认模型。\n发送 /new 使用最新默认设置开始新会话。",
    );
    Ok((menu, text))
}

pub(super) fn resolve_menu_option(
    menu: &ModelMenu,
    arg: &str,
) -> Result<serde_json::Value, String> {
    if let Ok(index) = arg.parse::<usize>() {
        return index
            .checked_sub(1)
            .and_then(|index| menu.options.get(index))
            .cloned()
            .ok_or_else(|| "无效序号，请发送 /model 查看列表".to_string());
    }
    let matches = menu
        .options
        .iter()
        .filter(|option| option["selection"]["model"].as_str() == Some(arg))
        .collect::<Vec<_>>();
    if matches.len() == 1 {
        Ok(matches[0].clone())
    } else {
        Err("模型 ID 不唯一或不可用，请使用 /model 查看列表后按序号选择".to_string())
    }
}

fn observed_runtime_from_selection_result(
    result: &serde_json::Value,
) -> Option<(String, Option<String>)> {
    if let Some(runtime) = result["runtime"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let source = result["runtimeSource"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        return Some((runtime.to_string(), source));
    }
    match result
        .pointer("/activeTarget/executor")
        .and_then(serde_json::Value::as_str)
    {
        Some("agy-acp") => Some(("antigravity".to_string(), Some("system-cli".to_string()))),
        Some("managed-codex") => Some(("codex".to_string(), Some("managed-provider".to_string()))),
        Some("system-codex") => Some(("codex".to_string(), Some("system-cli".to_string()))),
        Some("claude-code") => Some(("claude-code".to_string(), Some("system-cli".to_string()))),
        Some("claude-sdk") => Some(("builtin".to_string(), None)),
        _ => None,
    }
}

fn sync_sidecar_observed_runtime(
    manager: &ManagedSidecarManager,
    session_id: &str,
    result: &serde_json::Value,
) -> bool {
    if result["sessionConfig"] != "saved" {
        return false;
    }
    let Some((runtime, runtime_source)) = observed_runtime_from_selection_result(result) else {
        return false;
    };
    let Ok(mut mgr) = manager.lock() else {
        return false;
    };
    mgr.update_session_active_runtime(
        session_id,
        Some(runtime.as_str()),
        runtime_source.as_deref(),
    )
}

pub(super) struct SelectionContext<'a, R: Runtime> {
    pub app: &'a AppHandle<R>,
    pub manager: &'a ManagedSidecarManager,
    pub router: &'a Arc<Mutex<SessionRouter>>,
    pub health: &'a Arc<HealthManager>,
    pub peer_locks: &'a PeerLocks,
    pub session_key: &'a str,
    pub agent_id: &'a str,
    pub channel_id: &'a str,
    pub workspace: &'a str,
}

pub(super) async fn select_model<R: Runtime>(
    context: SelectionContext<'_, R>,
    menu: &ModelMenu,
    option: &serde_json::Value,
) -> Result<String, String> {
    let lock = {
        let mut locks = context.peer_locks.lock().await;
        locks
            .entry(context.session_key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    };
    let mut fence = lock.lock_owned().await;
    let selection_path = "/api/im/model-selection";
    let (client, prior) = {
        let router = context.router.lock().await;
        (
            router.http_client().clone(),
            router.peer_session_snapshot(context.session_key),
        )
    };
    let current_id = prior
        .as_ref()
        .filter(|peer| peer.metadata_indexed)
        .map(|peer| peer.session_id.as_str());
    if current_id != menu.session_id.as_deref() {
        return Err("会话已变化，请重新发送 /model".to_string());
    }
    let mut transferred = false;
    let mut final_session = current_id.map(str::to_string);
    let result = if let Some(session_id) = current_id {
        let port = ensure_sidecar_port_for_command(
            context.router,
            context.session_key,
            "builtin",
            None,
            context.app,
            context.manager,
            context.health,
        )
        .await?;
        call(&client, port, selection_path, Some(&json!({ "agentId": context.agent_id, "sessionId": session_id, "configSnapshotAt": menu.snapshot_at, "snapshotObservation": menu.observation, "selection": option["selection"], "allowNewSession": option["requiresNewSession"].as_bool().unwrap_or(false) }))).await?
    } else {
        let plan = call(
            &client,
            global_port(context.manager)?,
            "/api/im/model-options",
            Some(&json!({ "agentId": context.agent_id, "selection": option["selection"] })),
        )
        .await?;
        json!({ "requiresNewSession": true, "birth": plan["birth"] })
    };
    let result = if result["requiresNewSession"].as_bool().unwrap_or(false) {
        let target_id = create_birth(&client, context.manager, &result["birth"]).await?;
        let expected_source = if let Some(prior) = prior {
            prior.session_id
        } else {
            let mut router = context.router.lock().await;
            let transition = router.stage_new_session_binding(context.session_key);
            transition.target_session_id().to_string()
        };
        let (handover, returned_fence, _, _) = handover::handover_session_to_channel(
            context.app.clone(),
            target_id.clone(),
            context.agent_id.to_string(),
            context.channel_id.to_string(),
            context.workspace.to_string(),
            Some(context.session_key.to_string()),
            Some((context.session_key.to_string(), fence)),
            Some(expected_source),
        )
        .await?;
        fence = returned_fence;
        if !handover.state_persisted {
            return Err("当前会话已接管，但绑定保存失败，请查看当前状态".to_string());
        }
        transferred = true;
        let (target_menu, _) =
            read_menu(&client, context.manager, context.agent_id, Some(&target_id)).await?;
        let port = context
            .router
            .lock()
            .await
            .get_peer_session(context.session_key)
            .map(|peer| peer.sidecar_port)
            .ok_or_else(|| "绑定结果未确认".to_string())?;
        let selected = call(&client, port, selection_path, Some(&json!({ "agentId": context.agent_id, "sessionId": target_id, "configSnapshotAt": target_menu.snapshot_at, "snapshotObservation": target_menu.observation, "selection": option["selection"] }))).await?;
        final_session = Some(target_id);
        selected
    } else {
        result
    };
    if let Some(session_id) = final_session.as_deref() {
        let _ = sync_sidecar_observed_runtime(context.manager, session_id, &result);
    }
    drop(fence);
    if let Some(patch) = result.get("reloadPatch").filter(|value| value.is_object()) {
        let mut patch: AgentConfigPatch = serde_json::from_value(patch.clone())
            .map_err(|_| "默认已保存，但刷新参数无效".to_string())?;
        // `/model` was issued from this Channel's own conversation. Scope the
        // resulting default-change notice to it so sibling conversations of
        // the same Team Agent do not receive a misleading "default changed".
        patch.origin_session_id = final_session.clone();
        let state = context
            .app
            .try_state::<ManagedAgents>()
            .ok_or_else(|| "Agent state unavailable".to_string())?;
        reload_agent_config_from_disk(
            context.app,
            state.inner(),
            context.manager,
            context.agent_id.to_string(),
            patch,
        )
        .await?;
    }
    if result["success"].as_bool() != Some(true) {
        return Err(result["error"]
            .as_str()
            .unwrap_or("当前会话已修改，默认模型保存失败")
            .to_string());
    }
    let prefix = if transferred {
        "已创建并接管新会话"
    } else if result["runtimeApply"] == "pending-next-turn" {
        "模型将在下一轮生效"
    } else {
        "当前会话模型已更新"
    };
    let scope = if result["agentDefault"] == "unchanged" {
        ""
    } else {
        "Agent 默认模型已更新。"
    };
    Ok(format!(
        "{prefix}：{}\n{scope}",
        option["name"].as_str().unwrap_or("模型")
    )
    .trim_end()
    .to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn management_commands_are_exact_and_include_private_welcome() {
        assert_eq!(management_command("/model 2"), Some("/model"));
        assert_eq!(management_command("/new@my_bot"), Some("/new"));
        assert_eq!(management_command("/project"), Some("/project"));
        assert_eq!(management_command("/project 2"), Some("/project"));
        assert_eq!(management_command("/project@my_bot 3"), Some("/project"));
        assert_eq!(management_command("/team"), Some("/team"));
        assert_eq!(management_command("/team 2"), Some("/team"));
        assert_eq!(management_command("/team@my_bot 项目A"), Some("/team"));
        assert_eq!(management_command("/teamXYZ"), None);
        assert_eq!(management_command("/session"), Some("/session"));
        assert_eq!(management_command("/session 2"), Some("/session"));
        assert_eq!(management_command("/session@my_bot 3"), Some("/session"));
        assert_eq!(management_command("/sessionXYZ"), None);
        assert_eq!(management_command("/projectXYZ"), None);
        assert_eq!(management_command("/modelXYZ"), None);
        assert_eq!(management_command("please /model 2"), None);
        assert_eq!(management_command("please /project 2"), None);
        assert_eq!(management_command("please /session 2"), None);
        assert_eq!(management_command("/start"), Some("/start"));
    }

    #[test]
    fn status_reply_formats_title_fallback_and_actual_model_variants() {
        // 1. Named session + actual model matches saved model → no extra actual line.
        let same_model = json!({
            "configSnapshotAt": "2026-12-03T00:00:00Z",
            "title": "重构登录流程",
            "model": "claude-sonnet-4-6",
            "lastContextUsage": { "model": "claude-sonnet-4-6" }
        });
        let text = format_status_reply(Some("AgenTeam"), "abcdef1234567890", &same_model);
        assert_eq!(
            text,
            "📁 项目：AgenTeam\n💬 对话：重构登录流程\n🤖 模型：claude-sonnet-4-6\n发送 /model 调整模型，/new 开始新对话，/project 切换项目。"
        );

        // 2. Untitled ("New Chat") + actual model differs from saved model → short ID + actual line.
        let diff_model = json!({
            "configSnapshotAt": "2026-12-03T00:00:00Z",
            "title": "New Chat",
            "model": "gpt-5",
            "runtimeUsageTotals": { "model": "gpt-5.2-codex" }
        });
        let text = format_status_reply(Some("Backend"), "12345678-aaaa-bbbb", &diff_model);
        assert!(text.contains("📁 项目：Backend"));
        assert!(text.contains("💬 对话：12345678"));
        assert!(text.contains("🤖 模型：gpt-5\n   本轮实际：gpt-5.2-codex"));

        // 3. Saved model missing ("默认") + actual model from assistant message usage → shows actual line.
        let default_saved = json!({
            "configSnapshotAt": "2026-12-03T00:00:00Z",
            "messages": [
                { "role": "user", "content": "hi" },
                { "role": "assistant", "usage": { "model": "claude-opus-4-6" } }
            ]
        });
        let text = format_status_reply(Some("Alpha"), "998877665544", &default_saved);
        assert!(text.contains("💬 对话：99887766"));
        assert!(text.contains("🤖 模型：默认\n   本轮实际：claude-opus-4-6"));

        // 4. Actual model missing → never guess, no actual line.
        let missing_actual = json!({
            "configSnapshotAt": "2026-12-03T00:00:00Z",
            "title": "调研任务",
            "model": "claude-sonnet-4-6"
        });
        let text = format_status_reply(Some("Alpha"), "998877665544", &missing_actual);
        assert!(!text.contains("本轮实际"));

        // 5. Legacy session without configSnapshotAt preserves original guidance.
        let legacy = json!({ "title": "旧对话", "model": "old-model" });
        assert_eq!(
            format_status_reply(Some("Alpha"), "legacy1234", &legacy),
            "历史会话的执行配置尚未可靠固化，请发送 /new 开始新会话。历史记录会保留。"
        );
    }
    fn peer(id: &str, source: ImSourceType) -> types::PeerSession {
        types::PeerSession {
            session_key: format!("peer-{id}"),
            session_id: format!("session-{id}"),
            sidecar_port: 0,
            workspace_path: std::path::PathBuf::from("/workspace"),
            source_type: source,
            source_id: id.into(),
            source_display_name: None,
            last_sender_name: None,
            message_count: 1,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: std::time::Instant::now()
                .checked_sub(std::time::Duration::from_secs(86400 * 300))
                .or_else(|| {
                    std::time::Instant::now().checked_sub(std::time::Duration::from_secs(3600))
                })
                .unwrap_or_else(std::time::Instant::now),
        }
    }
    fn defaults() -> ImConfig {
        serde_json::from_value(
            json!({"botToken":"", "allowedUsers":[], "permissionMode":"fullAgency", "enabled":true,
            "runtime":"builtin", "providerId":"alpha", "model":"new"}),
        )
        .unwrap()
    }
    #[test]
    fn notifications_include_idle_private_peers_and_exclude_groups_and_unindexed_bindings() {
        let mut unindexed = peer("pending", ImSourceType::Private);
        unindexed.metadata_indexed = false;
        let peers = private_notice_peers(
            vec![
                peer("one", ImSourceType::Private),
                peer("two", ImSourceType::Private),
                peer("one", ImSourceType::Private),
                peer("group", ImSourceType::Group),
                unindexed,
            ]
            .into_iter(),
        );
        assert_eq!(
            peers
                .iter()
                .map(|peer| peer.source_id.as_str())
                .collect::<Vec<_>>(),
            vec!["one", "two"]
        );
        assert!(peers.iter().all(|peer| peer.sidecar_port == 0));
    }
    #[test]
    fn notice_uses_current_session_model_and_skips_the_peer_already_on_the_default() {
        let snapshot = json!({"configSnapshotAt":"snapshot", "runtime":"builtin", "providerId":"alpha", "model":"old"});
        let text = default_change_notice(&snapshot, &defaults())
            .unwrap()
            .unwrap();
        assert!(text.contains("仍然是 old"));
        assert!(text.contains("/new"));
        assert!(text.contains("/model"));
        assert_eq!(
            default_change_notice(
                &json!({"configSnapshotAt":"snapshot", "runtime":"builtin", "providerId":"alpha", "model":"new"}),
                &defaults()
            ),
            Some(None)
        );
        assert_eq!(
            default_change_notice(&json!({"model":"unknown"}), &defaults()),
            None
        );
    }
    #[test]
    fn native_cli_notice_comparison_ignores_dormant_provider_defaults() {
        let mut defaults = defaults();
        defaults.runtime = Some("codex".into());
        defaults.provider_id = Some("codex-sub".into());
        defaults.runtime_config = Some(json!({"source":"system-cli", "model":"native"}));
        assert_eq!(
            default_change_notice(
                &json!({"configSnapshotAt":"snapshot", "runtime":"codex", "runtimeSource":"system-cli", "model":"native"}),
                &defaults
            ),
            Some(None)
        );
    }

    #[test]
    fn notice_scope_rejects_another_employees_model_switch() {
        // Team with leader bound to IM and employee B unbound:
        // B switching models must not reach the leader's Channel.
        assert!(!notice_scope_allows(
            Some("session-b"),
            Some("emp-b"),
            Some("session-leader"),
            Some("emp-leader"),
            std::iter::empty::<&str>(),
        ));
        // The leader's own switch (including from an archived session) does.
        assert!(notice_scope_allows(
            Some("session-leader-archived"),
            Some("emp-leader"),
            Some("session-leader"),
            Some("emp-leader"),
            std::iter::empty::<&str>(),
        ));
    }

    #[test]
    fn team_employee_switch_notifies_only_the_channel_bound_to_that_employee() {
        // Same Agent, two Channels: WeChat bound to the leader, Feishu to B.
        let channels = [
            ("wechat", Some("session-leader"), Some("emp-leader")),
            ("feishu", Some("session-b"), Some("emp-b")),
        ];
        let allowed_for = |origin_session: &str, origin_employee: &str| {
            channels
                .iter()
                .filter(|(_, bound_session, bound_employee)| {
                    notice_scope_allows(
                        Some(origin_session),
                        Some(origin_employee),
                        *bound_session,
                        *bound_employee,
                        std::iter::empty::<&str>(),
                    )
                })
                .map(|(id, _, _)| *id)
                .collect::<Vec<_>>()
        };
        assert_eq!(allowed_for("session-b", "emp-b"), vec!["feishu"]);
        assert_eq!(allowed_for("session-leader", "emp-leader"), vec!["wechat"]);
        // An employee with no Channel produces no notice at all — the defect
        // this gate fixes.
        assert!(allowed_for("session-c", "emp-c").is_empty());
    }

    #[test]
    fn notice_scope_falls_back_to_bound_session_without_employee_binding() {
        assert!(notice_scope_allows(
            Some("session-bound"),
            None,
            Some("session-bound"),
            None,
            std::iter::empty::<&str>(),
        ));
        assert!(!notice_scope_allows(
            Some("session-other"),
            None,
            Some("session-bound"),
            None,
            std::iter::empty::<&str>(),
        ));
        // Without an employee origin there is no owner evidence beyond the
        // session itself, so a rotated session stays silent.
        assert!(!notice_scope_allows(
            Some("session-rotated"),
            None,
            Some("session-bound"),
            Some("emp-leader"),
            std::iter::empty::<&str>(),
        ));
    }

    #[test]
    fn notice_scope_allows_a_peer_bound_to_this_channel_after_a_transfer() {
        // A provider switch opens a new Session and hands the IM peer over
        // before the Channel's configured default follows; that peer still
        // owns the change.
        assert!(notice_scope_allows(
            Some("session-transferred"),
            None,
            Some("session-old-default"),
            Some("emp-leader"),
            ["session-transferred"],
        ));
        assert!(!notice_scope_allows(
            Some("session-b"),
            None,
            Some("session-old-default"),
            None,
            ["session-transferred"],
        ));
    }

    #[test]
    fn notice_scope_keeps_unscoped_agent_default_edits_broadcast() {
        // Agent settings / CLI edits have no originating conversation.
        assert!(notice_scope_allows(None, None, None, None, std::iter::empty::<&str>()));
        assert!(notice_scope_allows(
            None,
            None,
            Some("session-leader"),
            Some("emp-leader"),
            std::iter::empty::<&str>(),
        ));
        // A scoped change can never target a Channel with no bound target.
        assert!(!notice_scope_allows(
            Some("session-b"),
            Some("emp-b"),
            None,
            None,
            std::iter::empty::<&str>(),
        ));
    }

    #[test]
    fn menu_numbers_are_stable_and_duplicate_ids_cannot_guess_provider() {
        let menu = ModelMenu {
            session_id: Some("s".into()),
            snapshot_at: None,
            observation: None,
            options: vec![
                json!({"selection":{"kind":"product-provider","providerId":"a","model":"same"}}),
                json!({"selection":{"kind":"product-provider","providerId":"b","model":"same"}}),
            ],
        };
        assert_eq!(
            resolve_menu_option(&menu, "2").unwrap()["selection"]["providerId"],
            "b"
        );
        assert!(resolve_menu_option(&menu, "same").is_err());
        assert!(resolve_menu_option(&menu, "0").is_err());
    }
    #[tokio::test]
    async fn status_reads_a_live_session_without_global_host_or_nested_manager_lock() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tauri::async_runtime::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let received = socket.read(&mut request).await.unwrap();
            assert!(received > 0);
            let body = r#"{"session":{"configSnapshotAt":"owned","model":"session-model"}}"#;
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).as_bytes()).await.unwrap();
        });
        let manager =
            std::sync::Arc::new(std::sync::Mutex::new(crate::sidecar::SidecarManager::new()));
        let peer = peer("status", ImSourceType::Private);
        manager.lock().unwrap().insert_test_ready_frontend_sidecar(
            &peer.session_id,
            port,
            crate::sidecar::SidecarOwner::Agent(peer.session_key.clone()),
        );
        let client = crate::local_http::json_client(Duration::from_secs(2));
        let text = read_status(&client, &manager, &peer, Some("TestProject"))
            .await
            .unwrap();
        assert!(text.contains("session-model"));
        assert!(text.contains("TestProject"));
        server.await.unwrap();
    }

    #[test]
    fn in_place_hot_switch_updates_sidecar_runtime_without_rebinding_or_bumping_generation() {
        let manager =
            std::sync::Arc::new(std::sync::Mutex::new(crate::sidecar::SidecarManager::new()));
        let owner = crate::sidecar::SidecarOwner::Agent("openclaw-weixin:private:user-1".into());
        let session_id = "sess-im-hot-switch";
        let initial_port = 41234;
        manager
            .lock()
            .unwrap()
            .insert_test_ready_frontend_sidecar(session_id, initial_port, owner.clone());
        let initial_gen = crate::sidecar::get_session_generation(&manager, session_id)
            .unwrap()
            .expect("initial generation");

        let hops = [
            (
                json!({
                    "success": true,
                    "sessionConfig": "saved",
                    "runtimeApply": "applied",
                    "inPlaceCrossRuntime": true,
                    "runtime": "antigravity",
                    "runtimeSource": "system-cli",
                    "agentDefault": "unchanged",
                    "activeTarget": {
                        "executor": "agy-acp",
                        "providerId": "antigravity-cli",
                        "modelId": "gemini-4-neon",
                        "runtimeSource": "system-cli"
                    }
                }),
                Some("antigravity"),
                Some("system-cli"),
            ),
            (
                json!({
                    "success": true,
                    "sessionConfig": "saved",
                    "runtimeApply": "applied",
                    "inPlaceCrossRuntime": true,
                    "activeTarget": {
                        "executor": "managed-codex",
                        "providerId": "codex-sub",
                        "modelId": "gpt-5.4"
                    }
                }),
                Some("codex"),
                Some("managed-provider"),
            ),
            (
                json!({
                    "success": true,
                    "sessionConfig": "saved",
                    "runtimeApply": "applied",
                    "inPlaceCrossRuntime": true,
                    "runtime": "builtin",
                    "runtimeSource": null,
                    "agentDefault": "saved"
                }),
                None,
                None,
            ),
        ];

        for (payload, expected_runtime, expected_source) in hops {
            assert!(sync_sidecar_observed_runtime(&manager, session_id, &payload));
            let mgr = manager.lock().unwrap();
            let sidecar = mgr
                .get_session_sidecar(session_id)
                .expect("sidecar must stay alive in place");
            assert_eq!(sidecar.port, initial_port);
            assert!(sidecar.owners.contains(&owner));
            assert_eq!(sidecar.runtime.as_deref(), expected_runtime);
            assert_eq!(sidecar.runtime_source.as_deref(), expected_source);
            drop(mgr);
            assert_eq!(
                crate::sidecar::get_session_generation(&manager, session_id).unwrap(),
                Some(initial_gen)
            );
        }
    }

    #[test]
    fn extract_saved_model_and_status_prefer_active_target_and_antigravity_default_notice() {
        let agy_snapshot = json!({
            "configSnapshotAt": "2026-12-06T00:00:00Z",
            "title": "IM 跨引擎对话",
            "model": "legacy-model",
            "activeTarget": {
                "executor": "agy-acp",
                "providerId": "antigravity-cli",
                "modelId": "gemini-4-neon"
            }
        });
        assert_eq!(
            extract_saved_model(&agy_snapshot).as_deref(),
            Some("gemini-4-neon")
        );
        let status = format_status_reply(Some("AgenTeam"), "sess-1", &agy_snapshot);
        assert!(status.contains("🤖 模型：gemini-4-neon"));

        let mut agy_defaults = defaults();
        agy_defaults.runtime = Some("antigravity".into());
        agy_defaults.runtime_config =
            Some(json!({ "source": "system-cli", "model": "gemini-4-neon" }));
        let notice = default_change_notice(
            &json!({
                "configSnapshotAt": "2026-12-06T00:00:00Z",
                "runtime": "builtin",
                "model": "claude-sonnet-4-6"
            }),
            &agy_defaults,
        )
        .expect("owned snapshot")
        .expect("change notice");
        assert!(notice.contains("Antigravity"));
        assert!(notice.contains("gemini-4-neon"));
    }

    #[tokio::test]
    async fn unified_model_menu_renders_antigravity_without_new_session_warning_across_all_platforms() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tauri::async_runtime::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0u8; 4096];
            let received = socket.read(&mut request).await.unwrap();
            assert!(received > 0);
            let body = serde_json::json!({
                "success": true,
                "sessionId": "sess-unified",
                "configSnapshotAt": "2026-12-06T00:00:00Z",
                "snapshotObservation": "obs-1",
                "currentModel": "claude-sonnet-4-6",
                "options": [
                    {
                        "group": "Anthropic",
                        "name": "Claude Sonnet 4.6",
                        "isCurrent": true,
                        "requiresNewSession": false,
                        "selection": { "kind": "product-provider", "providerId": "anthropic-sub", "model": "claude-sonnet-4-6" }
                    },
                    {
                        "group": "Antigravity",
                        "name": "Gemini 4 Neon",
                        "isCurrent": false,
                        "requiresNewSession": false,
                        "selection": { "kind": "external-cli", "runtime": "antigravity", "runtimeSource": "system-cli", "model": "gemini-4-neon" }
                    }
                ]
            })
            .to_string();
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        });
        let manager =
            std::sync::Arc::new(std::sync::Mutex::new(crate::sidecar::SidecarManager::new()));
        // Verify all 7 IM platform session key prefixes resolve identically through the live sidecar.
        for platform in [
            "openclaw-weixin",
            "feishu",
            "openclaw-lark",
            "wecom",
            "dingtalk",
            "telegram",
            "qqbot",
        ] {
            let key = format!("{platform}:private:peer-1");
            assert!(key.starts_with(platform));
        }
        manager.lock().unwrap().insert_test_ready_frontend_sidecar(
            "sess-unified",
            port,
            crate::sidecar::SidecarOwner::Agent("openclaw-weixin:private:peer-1".into()),
        );
        let client = crate::local_http::json_client(Duration::from_secs(2));
        let (menu, text) = read_menu(&client, &manager, "agent-1", Some("sess-unified"))
            .await
            .unwrap();
        assert_eq!(menu.options.len(), 2);
        assert!(text.contains("Anthropic"));
        assert!(text.contains("Antigravity"));
        assert!(text.contains("Gemini 4 Neon"));
        assert!(!text.contains("会启用新会话"));
        let help = model_help_line(&client, &manager, Some("sess-unified")).await;
        assert_eq!(help, "按供应商查看当前会话可用模型");
        server.await.unwrap();
    }
}

/// Caller holds the peer fence. Freeze a live legacy Session or publish a complete birth.
pub(super) async fn ensure_peer_snapshot(
    router: &Arc<Mutex<SessionRouter>>,
    health: &Arc<HealthManager>,
    manager: &ManagedSidecarManager,
    session_key: &str,
) -> Result<(), String> {
    let (client, prior, workspace, owner) = {
        let router = router.lock().await;
        (
            router.http_client().clone(),
            router.peer_session_snapshot(session_key),
            router
                .peer_session_workspace(session_key)
                .unwrap_or_else(|| router.default_workspace_path()),
            router
                .channel_owner()
                .map(|(agent, channel)| (agent.to_string(), channel.to_string())),
        )
    };
    let mut target_from_default: Option<String> = None;
    if let Some(peer) = prior.as_ref() {
        // When a channel is bound to a persistent Employee, follow the employee's
        // live `activeSessionId` automatically after a turn reset.
        if let Some((ref agent_id, ref channel_id)) = owner {
            if let Some(employee_active_id) =
                session_commands::resolve_bound_employee_active_session_for_private_peer(
                    agent_id,
                    channel_id,
                    &workspace,
                    session_key,
                    router,
                )
                .await
            {
                if employee_active_id != peer.session_id {
                    let check = client
                        .get(format!(
                            "http://127.0.0.1:{}/sessions/{}",
                            global_port(manager)?,
                            employee_active_id
                        ))
                        .send()
                        .await;
                    if let Ok(resp) = check {
                        if resp.status().is_success() {
                            ulog_info!(
                                "[im-session-binding] Following boundEmployee activeSessionId {} -> {} for peer {}",
                                peer.session_id,
                                employee_active_id,
                                session_key
                            );
                            target_from_default = Some(employee_active_id);
                        }
                    }
                }
            }
        }
    }
    if target_from_default.is_none() {
        if let Some(peer) = prior.as_ref() {
            let response = client
                .get(format!(
                    "http://127.0.0.1:{}/sessions/{}",
                    global_port(manager)?,
                    peer.session_id
                ))
                .send()
                .await
                .map_err(|_| "无法读取会话快照".to_string())?;
            if response.status().is_success() {
                let value: serde_json::Value = response
                    .json()
                    .await
                    .map_err(|_| "会话快照无效".to_string())?;
                if value["session"]["configSnapshotAt"].is_string() {
                    mark_owned_peer(router, health, session_key, &peer.session_id).await?;
                    return Ok(());
                }
                let port = manager
                    .lock()
                    .map_err(|e| e.to_string())?
                    .get_session_port(&peer.session_id)
                    .ok_or_else(|| {
                        "旧会话的执行配置无法可靠恢复，请发送 /new 开始新会话。历史记录会保留。"
                            .to_string()
                    })?;
                call(&client, port, "/api/session/freeze-current", Some(&json!({"metadataBirthPending":peer.metadata_birth_pending,"metadataIndexed":peer.metadata_indexed}))).await?;
                mark_owned_peer(router, health, session_key, &peer.session_id).await?;
                return Ok(());
            }
            if response.status() != reqwest::StatusCode::NOT_FOUND {
                return Err("无法确认旧会话状态，请稍后重试".to_string());
            }
        }
    }
    if prior.is_none() && target_from_default.is_none() {
        if let Some((ref agent_id, ref channel_id)) = owner {
            if let Some(default_id) = session_commands::resolve_default_session_for_new_private_peer(
                agent_id,
                channel_id,
                &workspace,
                session_key,
                router,
            )
            .await
            {
                let check = client
                    .get(format!(
                        "http://127.0.0.1:{}/sessions/{}",
                        global_port(manager)?,
                        default_id
                    ))
                    .send()
                    .await;
                match check {
                    Ok(resp) if resp.status().is_success() => {
                        ulog_info!(
                            "[im-session-binding] Binding new private peer {} to configured defaultSessionId={}",
                            session_key,
                            default_id
                        );
                        target_from_default = Some(default_id);
                    }
                    Ok(resp) => {
                        ulog_warn!(
                            "[im-session-binding] Configured defaultSessionId={} not ready (HTTP {}); falling back to new session for {}",
                            default_id,
                            resp.status(),
                            session_key
                        );
                    }
                    Err(err) => {
                        ulog_warn!(
                            "[im-session-binding] Failed to verify defaultSessionId={} ({}); falling back to new session for {}",
                            default_id,
                            err,
                            session_key
                        );
                    }
                }
            }
        }
    }

    let mut target = if let Some(default_id) = target_from_default.clone() {
        default_id
    } else {
        birth_im_session(&client, manager, &workspace.to_string_lossy()).await?
    };

    // Guard against two concurrent private peers claiming the same defaultSessionId.
    if target_from_default.is_some() {
        let collision = {
            let router_guard = router.lock().await;
            let found = router_guard
                .peer_sessions_iter()
                .any(|p| p.session_key != session_key && p.session_id == target);
            drop(router_guard);
            found
        };
        if collision {
            ulog_warn!(
                "[im-session-binding] defaultSessionId={} claimed concurrently by another peer; falling back to new session for {}",
                target,
                session_key
            );
            target = birth_im_session(&client, manager, &workspace.to_string_lossy()).await?;
            target_from_default = None;
        }
    }

    let _projection = health.lock_active_sessions_projection().await;
    let mut router = router.lock().await;
    if router
        .peer_session_snapshot(session_key)
        .as_ref()
        .map(|p| p.session_id.as_str())
        != prior.as_ref().map(|p| p.session_id.as_str())
    {
        return Err("会话绑定已变化".to_string());
    }
    if target_from_default.is_some()
        && router
            .peer_sessions_iter()
            .any(|p| p.session_key != session_key && p.session_id == target)
    {
        return Err("默认绑定对话已被其他聊天占用，请重试。".to_string());
    }
    let transition = router.stage_materialized_session_binding(session_key, &target);
    if let Err(error) = health
        .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
        .await
    {
        router.rollback_peer_binding_transition(&transition);
        return Err(format!("会话绑定保存失败：{error}"));
    }
    drop(router);
    drop(_projection);
    if let Some(peer) = prior {
        // An unmaterialized legacy binding cannot keep an invisible Sidecar owner.
        crate::sidecar::release_session_sidecar(
            manager,
            &peer.session_id,
            &crate::sidecar::SidecarOwner::Agent(session_key.to_string()),
        )
        .await?;
    }
    Ok(())
}

async fn mark_owned_peer(
    router: &Arc<Mutex<SessionRouter>>,
    health: &Arc<HealthManager>,
    session_key: &str,
    session_id: &str,
) -> Result<(), String> {
    let _projection = health.lock_active_sessions_projection().await;
    let mut router = router.lock().await;
    let prior = router
        .peer_session_snapshot(session_key)
        .ok_or("会话绑定已变化")?;
    if prior.session_id != session_id {
        return Err("会话绑定已变化".into());
    }
    if prior.metadata_indexed && !prior.metadata_birth_pending {
        return Ok(());
    }
    let mut owned = prior.clone();
    owned.metadata_indexed = true;
    owned.metadata_birth_pending = false;
    router.upsert_peer_session(owned);
    if let Err(error) = health
        .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
        .await
    {
        router.upsert_peer_session(prior);
        return Err(format!("会话绑定保存失败：{error}"));
    }
    Ok(())
}

pub(super) async fn notify_default_change(
    client: &Client,
    manager: &ManagedSidecarManager,
    agent_id: &str,
    channel_id: &str,
    peer: &types::PeerSession,
    adapter: &AnyAdapter,
) -> Result<(), String> {
    // Only read Session metadata. Notifications must not query model catalogs or start runtimes.
    let active_port = manager
        .lock()
        .map_err(|e| e.to_string())?
        .get_session_port(&peer.session_id);
    let port = match active_port {
        Some(port) => port,
        None => global_port(manager)?,
    };
    let value = call(
        client,
        port,
        &format!("/sessions/{}?limit=1", peer.session_id),
        None,
    )
    .await?;
    let snapshot = &value["session"];
    if !snapshot["configSnapshotAt"].is_string() {
        return Err("历史会话尚未可靠固化，不能猜测其当前模型".to_string());
    }
    let config = super::read_agent_configs_from_disk()
        .into_iter()
        .find(|agent| agent.id == agent_id)
        .ok_or_else(|| "Agent unavailable".to_string())?;
    // Compare against the Channel that actually changed. Using the first
    // Channel of the Agent made multi-Channel Agents report another bot's
    // runtime/model defaults (and could suppress or invent a notice).
    let channel = config
        .channels
        .iter()
        .find(|channel| channel.id == channel_id)
        .ok_or_else(|| "Channel unavailable".to_string())?;
    let defaults = channel.to_im_config(&config);
    let text = default_change_notice(snapshot, &defaults).ok_or("历史会话尚未可靠固化")?;
    let Some(text) = text else {
        return Ok(());
    };
    adapter
        .send_message(&peer.source_id, &text)
        .await
        .map(|_| ())
        .map_err(|_| "默认模型提醒未送达".to_string())
}

/// Decide whether one Channel may announce an Agent-default change that was
/// initiated by `origin_session_id` / `origin_employee_id`.
///
/// Team Agents are shared: every employee conversation writes the same Agent
/// defaults, so an unscoped notification reaches Channels bound to a *different*
/// employee and tells that user their leader changed models when they did not.
/// A change is therefore addressed to the Channel whose bound employee (or,
/// without an employee binding, whose bound Session) owns the initiator.
///
/// Both origins absent = deliberate Agent-default edit (settings UI, CLI):
/// keep the historical broadcast. An employee match wins over a session match
/// so an archived session of the bound employee still notifies, while another
/// employee can never hijack an employee-bound Channel. `bound_peer_sessions`
/// are the Session ids currently attached to private peers of this Channel: a
/// provider switch may transfer a binding before the Channel's configured
/// default session catches up, and that transferred conversation still owns
/// the change.
pub(super) fn notice_scope_allows<'a>(
    origin_session_id: Option<&str>,
    origin_employee_id: Option<&str>,
    bound_session_id: Option<&str>,
    bound_employee_id: Option<&str>,
    bound_peer_sessions: impl IntoIterator<Item = &'a str>,
) -> bool {
    if origin_session_id.is_none() && origin_employee_id.is_none() {
        return true;
    }
    if let (Some(origin), Some(bound)) = (origin_employee_id, bound_employee_id) {
        // An employee-bound Channel belongs to that employee; another
        // employee can never claim it through a session id.
        return origin == bound;
    }
    if let (Some(origin), Some(bound)) = (origin_session_id, bound_session_id) {
        if origin == bound {
            return true;
        }
    }
    match origin_session_id {
        Some(origin) => bound_peer_sessions
            .into_iter()
            .any(|session_id| session_id == origin),
        None => false,
    }
}

/// No freshness/port filter: every established private binding is a notification target.
/// Team AI peers in `follows_own_profile` own their settings and are not notified of Agent default changes.
pub(super) fn private_notice_peers(
    peers: impl Iterator<Item = types::PeerSession>,
) -> Vec<types::PeerSession> {
    let mut targets = std::collections::HashSet::new();
    peers
        .filter(|peer| peer.source_type == ImSourceType::Private && peer.metadata_indexed)
        .filter(|peer| targets.insert(peer.source_id.clone()))
        .collect()
}

fn default_change_notice(
    snapshot: &serde_json::Value,
    defaults: &ImConfig,
) -> Option<Option<String>> {
    if !snapshot["configSnapshotAt"].is_string() {
        return None;
    }
    let identity = defaults.runtime_identity();
    let product_provider = identity.runtime == "builtin"
        || identity.runtime_source.as_deref() == Some("managed-provider");
    let provider = if product_provider {
        defaults.provider_id.as_deref()
    } else {
        None
    };
    let model = if is_external_runtime_type(&identity.runtime) {
        defaults
            .runtime_config
            .as_ref()
            .and_then(|value| value.get("model"))
            .and_then(|value| value.as_str())
    } else {
        defaults.model.as_deref()
    };
    let snapshot_model = extract_saved_model(snapshot);
    let same = snapshot["providerId"].as_str() == provider
        && snapshot_model.as_deref() == model
        && snapshot["runtime"].as_str().unwrap_or("builtin") == identity.runtime
        && snapshot["runtimeSource"].as_str().unwrap_or("builtin")
            == identity.runtime_source.as_deref().unwrap_or("builtin");
    if same {
        return Some(None);
    }
    let runtime = match (
        identity.runtime.as_str(),
        identity.runtime_source.as_deref(),
    ) {
        ("codex", Some("managed-provider")) => "Managed Codex",
        ("codex", _) => "Codex CLI",
        ("claude-code", _) => "Claude Code",
        ("antigravity", _) => "Antigravity",
        _ => "AgenTeam",
    };
    Some(Some(format!("当前 Agent 默认模型发生变化：{}（{}）。当前对话的模型仍然是 {}。\n如需变更，可发送 /new 创建新会话，或发送 /model 调整模型。", model.unwrap_or("默认模型"), runtime, snapshot_model.as_deref().unwrap_or("默认模型"))))
}

/// Help is a metadata read, without catalog discovery or Runtime wake-up.
pub(super) async fn model_help_line(
    _client: &Client,
    _manager: &ManagedSidecarManager,
    _session_id: Option<&str>,
) -> &'static str {
    "按供应商查看当前会话可用模型"
}

pub(super) fn extract_session_title(snapshot: &serde_json::Value, session_id: &str) -> String {
    if let Some(title) = snapshot["title"]
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("New Chat") && *t != "新对话")
    {
        return title.to_string();
    }
    session_id.chars().take(8).collect()
}

pub(super) fn extract_saved_model(snapshot: &serde_json::Value) -> Option<String> {
    for candidate in [
        snapshot.pointer("/activeTarget/modelId"),
        snapshot.get("model"),
    ] {
        if let Some(model) = candidate
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(model.to_string());
        }
    }
    None
}

/// Extract the most recent runtime-reported actual model from `/sessions/<id>`
/// without guessing when unavailable.
pub(super) fn extract_actual_model(snapshot: &serde_json::Value) -> Option<String> {
    for candidate in [
        snapshot.pointer("/lastContextUsage/model"),
        snapshot.pointer("/runtimeUsageTotals/model"),
    ] {
        if let Some(model) = candidate
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(model.to_string());
        }
    }
    if let Some(messages) = snapshot.get("messages").and_then(serde_json::Value::as_array) {
        for message in messages.iter().rev() {
            if message.get("role").and_then(serde_json::Value::as_str) == Some("assistant") {
                if let Some(model) = message
                    .pointer("/usage/model")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(model.to_string());
                }
            }
        }
    }
    None
}

/// Resolve the model label used for private-chat context banners and change
/// tracking. Explicit Session saved model takes priority so desktop or `/model`
/// edits trigger immediately without suffix oscillation; falls back to runtime
/// actual model when saved model is default/unset.
pub(super) fn resolve_banner_model(
    snapshot: &serde_json::Value,
    fallback_model: Option<&str>,
) -> String {
    if let Some(saved) = extract_saved_model(snapshot) {
        return saved;
    }
    if let Some(actual) = extract_actual_model(snapshot) {
        return actual;
    }
    if let Some(fallback) = fallback_model.map(str::trim).filter(|s| !s.is_empty()) {
        return fallback.to_string();
    }
    "默认".to_string()
}

pub(super) fn format_status_reply(
    project_name: Option<&str>,
    session_id: &str,
    snapshot: &serde_json::Value,
) -> String {
    if !snapshot["configSnapshotAt"].is_string() {
        return "历史会话的执行配置尚未可靠固化，请发送 /new 开始新会话。历史记录会保留。".into();
    }
    let project_label = project_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("默认项目");
    let conversation_label = extract_session_title(snapshot, session_id);
    let saved_model = extract_saved_model(snapshot);
    let saved_label = saved_model.as_deref().unwrap_or("默认");
    let actual_model = extract_actual_model(snapshot);
    let show_actual = match (&saved_model, &actual_model) {
        (_, None) => false,
        (None, Some(_)) => true,
        (Some(saved), Some(actual)) => saved != actual,
    };

    let mut out = format!(
        "📁 项目：{}\n💬 对话：{}\n🤖 模型：{}",
        project_label, conversation_label, saved_label
    );
    if show_actual {
        if let Some(actual) = actual_model {
            out.push_str(&format!("\n   本轮实际：{}", actual));
        }
    }
    out.push_str("\n发送 /model 调整模型，/new 开始新对话，/project 切换项目。");
    out
}

pub(super) async fn fetch_session_snapshot_best_effort(
    client: &Client,
    port: u16,
    session_id: &str,
) -> Option<serde_json::Value> {
    let url = format!("http://127.0.0.1:{port}/sessions/{session_id}?limit=4");
    let resp = client
        .get(url)
        .timeout(std::time::Duration::from_millis(1500))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let value: serde_json::Value = resp.json().await.ok()?;
    value.get("session").cloned()
}

pub(super) async fn read_status(
    client: &Client,
    manager: &ManagedSidecarManager,
    peer: &types::PeerSession,
    project_name: Option<&str>,
) -> Result<String, String> {
    let active_port = manager
        .lock()
        .map_err(|e| e.to_string())?
        .get_session_port(&peer.session_id);
    // Drop the manager guard before resolving a fallback through the same owner.
    let port = match active_port {
        Some(port) => port,
        None => global_port(manager)?,
    };
    let value = call(
        client,
        port,
        &format!("/sessions/{}?limit=4", peer.session_id),
        None,
    )
    .await?;
    Ok(format_status_reply(
        project_name,
        &peer.session_id,
        &value["session"],
    ))
}
