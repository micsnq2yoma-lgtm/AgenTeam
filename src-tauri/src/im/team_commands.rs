//! Private IM `/team` command: list switchable teams (Projects/Agents) and move
//! the whole Channel to another team, binding it to that team's leader.
//!
//! `/project` remains a working alias; `/team` is the user-facing name used in
//! IM help/status copy. The heavy lifting (config move, lifecycle stop/start,
//! `openclaw-state` migration) is shared with `project_commands`, so a WeChat
//! channel keeps its QR login (`openclaw-state/` is stored per Agent + channel
//! and is migrated atomically) and needs no re-scan after switching.
use super::config_store::SwitchableProjectInfo;
use super::project_commands::{self, ProjectMenu};
use super::*;

pub(super) const GROUP_PRIVATE_ONLY_ERROR: &str = "仅支持在私聊中切换绑定团队";
pub(super) const TEAM_OWNER_ONLY_ERROR: &str = "仅机器人主人可切换团队";

/// Same authorization contract as `/project`: private chat only, and owner
/// identity comes from admission. QR-authenticated single-owner channels
/// (e.g. WeChat) admit only the paired owner and carry no multi-user ACL, so
/// `supports_access_control == false` means "admitted private == owner".
pub(super) fn can_switch_team(
    platform: &types::ImPlatform,
    source_type: &types::ImSourceType,
    admission: Option<&access::InputAdmission>,
) -> bool {
    project_commands::can_switch_project(platform, source_type, admission)
}

pub(super) fn format_already_bound_reply(team_name: &str) -> String {
    format!("当前已绑定至「{}」", team_name)
}

fn normalize_label(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Parity with `src/renderer/components/global-sidebar/leaderEmployee.ts`:
/// `EmployeeRecord` does not persist a separate leader flag, so recognition
/// checks `roleTitle` first and falls back to `name` only when it is unset.
pub(super) fn is_leader_employee(role_title: Option<&str>, name: &str) -> bool {
    if let Some(role_title) = role_title.map(str::trim).filter(|s| !s.is_empty()) {
        return is_leader_role_title(role_title);
    }
    is_leader_name(name)
}

fn is_leader_role_title(raw: &str) -> bool {
    let label = normalize_label(raw);
    if label.ends_with("负责人") {
        return true;
    }
    if matches!(label.as_str(), "总控" | "主控" | "总控智能体" | "主控智能体") {
        return true;
    }
    let lower = label.to_ascii_lowercase();
    is_leader_ascii_label(&lower)
}

fn is_leader_name(raw: &str) -> bool {
    let label = normalize_label(raw);
    if label.ends_with("负责人") {
        return true;
    }
    let lower = label.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "lead"
            | "leader"
            | "project lead"
            | "project leader"
            | "team lead"
            | "team leader"
            | "advisory lead"
            | "advisory leader"
    )
}

fn is_leader_ascii_label(lower: &str) -> bool {
    if matches!(
        lower,
        "lead" | "leader" | "coordinator" | "team coordinator"
    ) {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "project",
        "team",
        "advisory",
        "tech",
        "engineering",
        "product",
        "execution",
    ];
    PREFIXES.iter().any(|prefix| {
        let lead = format!("{prefix} lead");
        let leader = format!("{prefix} leader");
        lower == lead.as_str() || lower == leader.as_str()
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TeamLeaderBinding {
    pub employee_id: String,
    pub session_id: String,
}

/// Resolve the team's designated leader employee ONLY (single source of truth:
/// `is_leader_employee`). Unlike `default_binding_for_team_in_dir` used by
/// `/team` switching, this NEVER falls back to a non-leader member: teams
/// without a leader return `None` so existing unbound fallback behavior stays
/// intact.
pub(crate) fn leader_binding_for_team_in_dir(
    data_dir: &Path,
    team_agent_id: &str,
) -> Option<TeamLeaderBinding> {
    let employees =
        crate::employee_store::list_employees_in_dir(data_dir, Some(team_agent_id)).ok()?;
    let mut ordered: Vec<_> = employees.iter().collect();
    ordered.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
    let leader = ordered.into_iter().find(|employee| {
        is_leader_employee(employee.role_title.as_deref(), employee.name.as_str())
            && !employee.active_session_id.trim().is_empty()
    })?;
    Some(TeamLeaderBinding {
        employee_id: leader.id.clone(),
        session_id: leader.active_session_id.trim().to_string(),
    })
}

/// Resolve the target team's default responsible employee.
///
/// 1. Prefer the employee recognized as the team leader (role title / name).
/// 2. Otherwise use the earliest-created employee, so a team without an
///    explicitly named leader still has a deterministic default.
/// 3. A team with no employees returns `None`; the switch then clears any
///    stale source binding so the target Agent routes through its own default
///    main conversation.
pub(super) fn default_binding_for_team_in_dir(
    data_dir: &Path,
    team_agent_id: &str,
) -> Option<TeamLeaderBinding> {
    let employees =
        crate::employee_store::list_employees_in_dir(data_dir, Some(team_agent_id)).ok()?;
    let mut ordered: Vec<_> = employees.iter().collect();
    // Deterministic order by creation time, then identity.
    ordered.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
    let leader_index = ordered.iter().position(|employee| {
        is_leader_employee(employee.role_title.as_deref(), employee.name.as_str())
    });
    if let Some(index) = leader_index {
        let leader = ordered.remove(index);
        ordered.insert(0, leader);
    }
    let employee = ordered
        .into_iter()
        .find(|employee| !employee.active_session_id.trim().is_empty())?;
    Some(TeamLeaderBinding {
        employee_id: employee.id.clone(),
        session_id: employee.active_session_id.trim().to_string(),
    })
}

pub(super) fn default_binding_for_team(team_agent_id: &str) -> Option<TeamLeaderBinding> {
    let data_dir = crate::app_dirs::agenteam_data_dir()?;
    default_binding_for_team_in_dir(&data_dir, team_agent_id)
}

pub(super) fn build_team_menu_from_list(
    source_agent_id: &str,
    source_channel_id: &str,
    options: Vec<SwitchableProjectInfo>,
) -> Result<(ProjectMenu, String), String> {
    if options.is_empty() {
        return Err("当前没有可切换的团队。".to_string());
    }
    let mut text = String::from("👥 可切换团队\n\n");
    for (index, item) in options.iter().enumerate() {
        let marker = if item.agent_id == source_agent_id {
            "  ✓ 当前"
        } else {
            ""
        };
        text.push_str(&format!("{}. {}{}\n", index + 1, item.project_name, marker));
    }
    text.push_str("\n切换会影响此机器人的所有聊天。\n发送 /team <序号> 切换团队。");
    Ok((
        ProjectMenu {
            source_agent_id: source_agent_id.to_string(),
            source_channel_id: source_channel_id.to_string(),
            options,
            command: "/team",
        },
        text,
    ))
}

pub(super) fn build_team_menu(
    source_agent_id: &str,
    source_channel_id: &str,
) -> Result<(ProjectMenu, String), String> {
    let options = config_store::list_switchable_projects_from_disk()?;
    build_team_menu_from_list(source_agent_id, source_channel_id, options)
}

/// Resolve `/team <arg>`: numeric index first, then an exact (trimmed) team
/// name. Ambiguous duplicate names must be disambiguated by index.
pub(super) fn resolve_team_menu_option<'a>(
    menu: &'a ProjectMenu,
    arg: &str,
) -> Result<&'a SwitchableProjectInfo, String> {
    let arg = arg.trim();
    if arg.is_empty() {
        return Err("请先发送 /team 查看列表，再按序号切换团队。".to_string());
    }
    if let Ok(index) = arg.parse::<usize>() {
        return index
            .checked_sub(1)
            .and_then(|idx| menu.options.get(idx))
            .ok_or_else(|| "无效序号，请发送 /team 查看列表。".to_string());
    }
    let mut matches = menu
        .options
        .iter()
        .filter(|option| option.project_name.trim() == arg);
    match (matches.next(), matches.next()) {
        (Some(option), None) => Ok(option),
        (None, _) => Err("未找到该团队，请发送 /team 查看列表。".to_string()),
        (Some(_), Some(_)) => Err("存在同名团队，请使用 /team <序号> 选择。".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::access;
    use crate::im::config_store;
    use crate::im::types::{ImPlatform, ImSourceType};

    fn team(id: &str, name: &str, agent_id: &str) -> SwitchableProjectInfo {
        SwitchableProjectInfo {
            project_id: id.into(),
            project_name: name.into(),
            agent_id: agent_id.into(),
            workspace_path: format!("/ws/{agent_id}"),
        }
    }

    fn admission(owner: bool) -> access::InputAdmission {
        access::InputAdmission {
            sender_is_owner: owner,
            group_approved: false,
            triggered: true,
            existing_interaction: None,
        }
    }

    #[test]
    fn team_menu_numbers_teams_marks_current_and_hints_switch() {
        let options = vec![
            team("p-a", "项目A", "agent-a"),
            team("p-b", "项目B", "agent-b"),
            team("p-c", "项目C", "agent-c"),
        ];
        let (menu, reply) =
            build_team_menu_from_list("agent-b", "ch-1", options.clone()).unwrap();
        assert!(reply.starts_with("👥 可切换团队"));
        assert!(reply.contains("1. 项目A\n"));
        assert!(reply.contains("2. 项目B  ✓ 当前\n"));
        assert!(reply.contains("3. 项目C\n"));
        assert!(reply.contains("发送 /team <序号> 切换团队。"));
        assert_eq!(menu.options, options);
        assert_eq!(menu.command, "/team");

        // Empty list is a clear error, not an empty menu.
        assert_eq!(
            build_team_menu_from_list("agent-a", "ch-1", Vec::new()).unwrap_err(),
            "当前没有可切换的团队。"
        );
    }

    #[test]
    fn team_option_resolves_by_index_and_exact_name_and_rejects_bad_input() {
        let (menu, _) = build_team_menu_from_list(
            "agent-a",
            "ch-1",
            vec![team("p-a", "项目A", "agent-a"), team("p-b", "项目B", "agent-b")],
        )
        .unwrap();

        assert_eq!(resolve_team_menu_option(&menu, "1").unwrap().agent_id, "agent-a");
        assert_eq!(resolve_team_menu_option(&menu, " 2 ").unwrap().agent_id, "agent-b");
        assert_eq!(
            resolve_team_menu_option(&menu, "项目B").unwrap().agent_id,
            "agent-b"
        );

        assert_eq!(
            resolve_team_menu_option(&menu, "0").unwrap_err(),
            "无效序号，请发送 /team 查看列表。"
        );
        assert_eq!(
            resolve_team_menu_option(&menu, "9").unwrap_err(),
            "无效序号，请发送 /team 查看列表。"
        );
        assert_eq!(
            resolve_team_menu_option(&menu, "不存在").unwrap_err(),
            "未找到该团队，请发送 /team 查看列表。"
        );
        assert_eq!(
            resolve_team_menu_option(&menu, "").unwrap_err(),
            "请先发送 /team 查看列表，再按序号切换团队。"
        );

        let (dup_menu, _) = build_team_menu_from_list(
            "agent-a",
            "ch-1",
            vec![team("p-a", "同名", "agent-a"), team("p-b", "同名", "agent-b")],
        )
        .unwrap();
        assert_eq!(
            resolve_team_menu_option(&dup_menu, "同名").unwrap_err(),
            "存在同名团队，请使用 /team <序号> 选择。"
        );
        // Index still disambiguates duplicates.
        assert_eq!(
            resolve_team_menu_option(&dup_menu, "2").unwrap().agent_id,
            "agent-b"
        );
    }

    #[test]
    fn team_switch_replies_are_concise_and_already_bound_is_a_noop_message() {
        assert_eq!(
            format_already_bound_reply("项目A"),
            "当前已绑定至「项目A」"
        );
        assert_eq!(
            project_commands::format_switch_success_reply("项目A", project_commands::SwitchKind::Team),
            "✅ 已切换至「项目A」，后续消息将由该团队接管。"
        );
        assert_eq!(GROUP_PRIVATE_ONLY_ERROR, "仅支持在私聊中切换绑定团队");
        assert_eq!(TEAM_OWNER_ONLY_ERROR, "仅机器人主人可切换团队");
    }

    #[test]
    fn team_auth_requires_private_owner_with_wechat_qr_exception() {
        let non_owner = admission(false);
        let owner = admission(true);

        // WeChat / QR single-owner channels: admitted private sender is the owner.
        for plugin in ["weixin", "openclaw-weixin"] {
            let platform = ImPlatform::OpenClaw(plugin.into());
            assert!(can_switch_team(
                &platform,
                &ImSourceType::Private,
                Some(&non_owner),
            ));
            assert!(!can_switch_team(
                &platform,
                &ImSourceType::Private,
                None,
            ));
            assert!(!can_switch_team(
                &platform,
                &ImSourceType::Group,
                Some(&non_owner),
            ));
        }

        // ACL-managed platforms require a real owner and a private chat.
        for platform in [
            ImPlatform::Telegram,
            ImPlatform::Feishu,
            ImPlatform::Dingtalk,
            ImPlatform::OpenClaw("wecom".into()),
            ImPlatform::OpenClaw("openclaw-lark".into()),
            ImPlatform::OpenClaw("qqbot".into()),
        ] {
            assert!(!can_switch_team(
                &platform,
                &ImSourceType::Private,
                Some(&non_owner),
            ));
            assert!(can_switch_team(
                &platform,
                &ImSourceType::Private,
                Some(&owner),
            ));
            assert!(!can_switch_team(
                &platform,
                &ImSourceType::Group,
                Some(&owner),
            ));
        }
    }

    #[test]
    fn leader_recognition_matches_renderer_rules() {
        for title in [
            "负责人",
            "项目负责人",
            "总控",
            "主控",
            "总控智能体",
            "Lead",
            "Project Lead",
            "Engineering Lead",
            "team coordinator",
        ] {
            assert!(is_leader_employee(Some(title), "某人"), "title={title}");
        }
        for title in ["执行智能体", "顾问专家", "Executor", "Advisor"] {
            assert!(!is_leader_employee(Some(title), "负责人"), "title={title}");
        }
        // Role title is authoritative; name fallback only when it is unset.
        assert!(is_leader_employee(None, "项目负责人"));
        assert!(is_leader_employee(Some("  "), "Project Lead"));
        assert!(!is_leader_employee(None, "执行者"));
    }

    #[test]
    fn default_binding_prefers_leader_then_earliest_employee() {
        let dir = tempfile::tempdir().unwrap();
        let write = |employees: serde_json::Value| {
            std::fs::write(
                dir.path().join("employees.json"),
                serde_json::json!({ "version": 1, "employees": employees }).to_string(),
            )
            .unwrap();
        };
        let employee = |id: &str, name: &str, role: Option<&str>, session: &str, created: &str| {
            serde_json::json!({
                "id": id,
                "teamAgentId": "team-1",
                "name": name,
                "roleTitle": role,
                "activeSessionId": session,
                "archivedSessionIds": [],
                "createdAt": created,
                "updatedAt": created,
            })
        };

        // No employees -> no binding (target Agent default main conversation).
        write(serde_json::json!([]));
        assert!(default_binding_for_team_in_dir(dir.path(), "team-1").is_none());

        // A designated leader wins even when created later.
        write(serde_json::json!([
            employee("emp-member", "执行者", Some("执行智能体"), "sess-member", "2026-12-01T00:00:00Z"),
            employee("emp-lead", "项目负责人", Some("负责人"), "sess-lead", "2026-12-02T00:00:00Z"),
        ]));
        assert_eq!(
            default_binding_for_team_in_dir(dir.path(), "team-1").unwrap(),
            TeamLeaderBinding {
                employee_id: "emp-lead".into(),
                session_id: "sess-lead".into(),
            }
        );

        // No recognizable leader -> earliest created employee.
        write(serde_json::json!([
            employee("emp-late", "乙", Some("执行智能体"), "sess-late", "2026-12-02T00:00:00Z"),
            employee("emp-early", "甲", Some("顾问专家"), "sess-early", "2026-12-01T00:00:00Z"),
        ]));
        assert_eq!(
            default_binding_for_team_in_dir(dir.path(), "team-1").unwrap(),
            TeamLeaderBinding {
                employee_id: "emp-early".into(),
                session_id: "sess-early".into(),
            }
        );

        // Employees from another team are ignored.
        assert!(default_binding_for_team_in_dir(dir.path(), "team-other").is_none());
    }

    #[test]
    fn leader_binding_returns_only_designated_leader_and_none_without_leader() {
        let dir = tempfile::tempdir().unwrap();
        let write = |employees: serde_json::Value| {
            std::fs::write(
                dir.path().join("employees.json"),
                serde_json::json!({ "version": 1, "employees": employees }).to_string(),
            )
            .unwrap();
        };
        let employee = |id: &str, name: &str, role: Option<&str>, session: &str, created: &str| {
            serde_json::json!({
                "id": id,
                "teamAgentId": "team-1",
                "name": name,
                "roleTitle": role,
                "activeSessionId": session,
                "archivedSessionIds": [],
                "createdAt": created,
                "updatedAt": created,
            })
        };

        // Without a leader -> must return None (never fall back to a regular member).
        write(serde_json::json!([
            employee("emp-a", "甲", Some("执行智能体"), "sess-a", "2026-12-01T00:00:00Z"),
            employee("emp-b", "乙", Some("顾问专家"), "sess-b", "2026-12-02T00:00:00Z"),
        ]));
        assert!(leader_binding_for_team_in_dir(dir.path(), "team-1").is_none());

        // With a leader -> returns leader even when created later.
        write(serde_json::json!([
            employee("emp-a", "甲", Some("执行智能体"), "sess-a", "2026-12-01T00:00:00Z"),
            employee("emp-lead", "项目负责人", Some("负责人"), "sess-lead", "2026-12-02T00:00:00Z"),
        ]));
        assert_eq!(
            leader_binding_for_team_in_dir(dir.path(), "team-1"),
            Some(TeamLeaderBinding {
                employee_id: "emp-lead".into(),
                session_id: "sess-lead".into(),
            })
        );
    }

    #[test]
    fn switching_team_moves_openclaw_state_so_wechat_needs_no_rescan() {
        // `openclaw-state/` lives under `agents/<agent_id>/channels/<channel_id>`,
        // so moving the channel across Agents must carry the QR credentials
        // along. `/team` reuses the same migration used by `/project`.
        let root = tempfile::tempdir().unwrap();
        let src = root
            .path()
            .join("agents")
            .join("agent-a")
            .join("channels")
            .join("ch-1")
            .join("openclaw-state");
        let dst = root
            .path()
            .join("agents")
            .join("agent-b")
            .join("channels")
            .join("ch-1")
            .join("openclaw-state");
        std::fs::create_dir_all(src.join("openclaw-weixin").join("accounts")).unwrap();
        std::fs::write(
            src.join("openclaw-weixin").join("accounts").join("bot.json"),
            r#"{"token":"qr-login-token"}"#,
        )
        .unwrap();
        std::fs::write(
            src.join("openclaw-weixin")
                .join("accounts")
                .join("bot.context-tokens.json"),
            r#"{"owner":"ctx-1"}"#,
        )
        .unwrap();

        assert!(
            project_commands::migrate_openclaw_state_dir(&src, &dst).unwrap(),
            "cross-Agent switch must migrate openclaw-state"
        );
        assert!(!src.exists());
        assert_eq!(
            std::fs::read_to_string(dst.join("openclaw-weixin").join("accounts").join("bot.json"))
                .unwrap(),
            r#"{"token":"qr-login-token"}"#
        );
        assert_eq!(
            std::fs::read_to_string(
                dst.join("openclaw-weixin")
                    .join("accounts")
                    .join("bot.context-tokens.json")
            )
            .unwrap(),
            r#"{"owner":"ctx-1"}"#
        );
    }

    #[test]
    fn channel_switch_writes_binding_atomically_and_clears_stale_source_binding() {
        // Mirrors the commit phase: move the channel, then apply the binding.
        let mut config = serde_json::json!({
            "agents": [
                {
                    "id": "agent-a",
                    "name": "A",
                    "channels": [{
                        "id": "ch-1",
                        "type": "openclaw:openclaw-weixin",
                        "enabled": true,
                        "boundEmployeeId": "emp-from-a",
                        "defaultSessionId": "sess-from-a"
                    }]
                },
                { "id": "agent-b", "name": "B", "channels": [] }
            ]
        });
        config_store::move_channel_between_agents_with_command_in_value(
            &mut config,
            "agent-a",
            "agent-b",
            "ch-1",
            "/team",
        )
        .unwrap();
        assert_eq!(config["agents"][0]["channels"], serde_json::json!([]));
        // Move drops session binding but preserves boundEmployeeId until the
        // explicit binding write below (same config lock).
        let moved = &config["agents"][1]["channels"][0];
        assert_eq!(moved["boundEmployeeId"], "emp-from-a");
        assert!(moved.get("defaultSessionId").is_none());

        config_store::set_channel_binding_in_value(
            &mut config,
            "agent-b",
            "ch-1",
            &config_store::ChannelBindingUpdate::Set {
                employee_id: "emp-lead-b".into(),
                session_id: "sess-lead-b".into(),
            },
        )
        .unwrap();
        let moved = &config["agents"][1]["channels"][0];
        assert_eq!(moved["boundEmployeeId"], "emp-lead-b");
        assert_eq!(moved["defaultSessionId"], "sess-lead-b");

        // A team with no employee system clears both fields.
        config_store::set_channel_binding_in_value(
            &mut config,
            "agent-b",
            "ch-1",
            &config_store::ChannelBindingUpdate::Clear,
        )
        .unwrap();
        let moved = &config["agents"][1]["channels"][0];
        assert!(moved.get("boundEmployeeId").is_none());
        assert!(moved.get("defaultSessionId").is_none());

        // Keep is a no-op.
        config_store::set_channel_binding_in_value(
            &mut config,
            "agent-b",
            "ch-1",
            &config_store::ChannelBindingUpdate::Keep,
        )
        .unwrap();
        assert!(config["agents"][1]["channels"][0]
            .get("boundEmployeeId")
            .is_none());
    }
}
