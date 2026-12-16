//! Exact IM topic routing after normal channel admission and command handling.
use super::{
    access,
    types::{ImMessage, ImPlatform, ImSourceType},
};
use crate::task::{Subscription, TaskStatus, TaskStore, ThreadActor, ThreadKey, ThreadRole};
use serde_json::json;
use std::path::Path;

// A reply target is not necessarily a root. Never substitute the immediate
// parent, the current message ID, a group ID, or text for a missing topic.
fn topic(msg: &ImMessage) -> Option<(&'static str, &str)> {
    let meta = &msg.source_metadata;
    let thread = meta
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let root = meta
        .parent_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    match &msg.platform {
        ImPlatform::Telegram => Some(("telegram", thread?)),
        ImPlatform::Feishu => Some(("feishu", root.or(thread)?)),
        ImPlatform::Dingtalk => Some(("dingtalk", thread?)),
        ImPlatform::OpenClaw(plugin) if matches!(plugin.as_str(), "weixin" | "openclaw-weixin") => {
            Some(("wechat", thread?))
        }
        ImPlatform::OpenClaw(plugin)
            if matches!(plugin.as_str(), "lark" | "feishu" | "openclaw-lark") =>
        {
            Some(("feishu", thread?))
        }
        _ => None,
    }
}

fn container_id(msg: &ImMessage) -> &str {
    if msg.platform == ImPlatform::Dingtalk && msg.source_type == ImSourceType::Group {
        return msg.chat_id.strip_prefix("group:").unwrap_or(&msg.chat_id);
    }
    &msg.chat_id
}

pub(super) async fn dispatch(msg: &mut ImMessage, workspace: &Path, bot: &str) -> bool {
    if topic(msg).is_none() {
        return false;
    }
    let (Some(store), Some(dir)) = (
        crate::task::get_task_store(),
        crate::app_dirs::agenteam_data_dir(),
    ) else {
        return false;
    };
    route(store, msg, workspace, &dir.join("config.json"), bot).await
}

// A second read must never register an Open-mode sender. Evaluate the
// production admission rules on a disposable copy of the current channel.
async fn recheck(msg: &ImMessage, config: &Path, bot: &str) -> Option<bool> {
    let path = config.to_owned();
    let bot = bot.to_owned();
    let mut channel = tokio::task::spawn_blocking(move || {
        let cfg = crate::config_io::read_config_json(&path).ok()?;
        let legacy = cfg["imBotConfigs"].as_array().into_iter().flatten();
        let agents = cfg["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|agent| agent["channels"].as_array().into_iter().flatten());
        let mut channels = legacy.chain(agents).filter(|v| v["id"] == bot);
        let channel = channels.next()?;
        channels.next().is_none().then(|| channel.clone())
    })
    .await
    .ok()??;
    if channel["enabled"] == false {
        return None;
    }
    let stable = channel["allowedUsers"].as_array().is_some_and(|ids| {
        ids.iter()
            .any(|id| id.as_str() == Some(msg.sender_id.as_str()))
    });
    let fresh = access::admit(&mut channel, msg, false, None).ok()??;
    if !fresh.triggered
        || (msg.source_type == ImSourceType::Group
            && !fresh.sender_is_owner
            && !fresh.group_approved)
    {
        return None;
    }
    Some(stable && fresh.sender_is_owner)
}

async fn route(
    store: &TaskStore,
    msg: &mut ImMessage,
    workspace: &Path,
    config: &Path,
    bot: &str,
) -> bool {
    let Some(original) = msg
        .access_admission
        .as_ref()
        .filter(|a| a.triggered && a.existing_interaction.is_none())
    else {
        return false;
    };
    let Some((platform, thread)) = topic(msg) else {
        return false;
    };
    let container = container_id(msg);
    let Ok(key) = ThreadKey::new(platform, container, thread) else {
        return false;
    };
    let Ok(tasks) = store
        .find_tasks_by_external_thread(platform, container, thread)
        .await
    else {
        return false;
    };
    let mut matches = tasks
        .into_iter()
        .filter(|t| Path::new(&t.workspace_path) == workspace)
        .peekable();
    if matches.peek().is_none() {
        return false;
    }
    let Some(owner) = recheck(msg, config, bot).await else {
        return false;
    };
    let human = msg.source_metadata.sender_is_bot == Some(false)
        && !msg.sender_id.trim().is_empty()
        && msg
            .source_metadata
            .parts
            .iter()
            .all(|p| p.sender_id == msg.sender_id && p.sender_is_bot == Some(false));
    let authorized = owner && original.sender_is_owner;
    let mut links = Vec::new();
    let mut woke = false;
    for task in matches {
        match task.continuity.thread_state(&key) {
            Some((ThreadRole::Owner, Subscription::Dormant))
                if human
                    && authorized
                    && task.status == TaskStatus::Done
                    && msg.attachments.is_empty()
                    && !msg.text.trim().is_empty() =>
            {
                let actor = ThreadActor {
                    key: key.clone(),
                    actor_id: msg.sender_id.clone(),
                    human,
                    authorized,
                };
                match store
                    .wake_dormant_task_from_external_thread(&task.id, actor, &msg.text)
                    .await
                {
                    Ok(_) => woke = true,
                    Err(_) => crate::ulog_warn!("[im] external wake rejected for Task {}", task.id),
                }
            }
            Some((_, Subscription::Active))
                if matches!(
                    task.status,
                    TaskStatus::Todo
                        | TaskStatus::Running
                        | TaskStatus::Verifying
                        | TaskStatus::Blocked
                ) =>
            {
                links.push(json!({"linkedTaskId":task.id,"status":task.status,"missingEvidence":task.continuity.missing_evidence}));
            }
            _ => {}
        }
    }
    if !links.is_empty() {
        let context = json!({"linkedTasks":links,"readOnly":true});
        msg.text = format!("[Task context] {context}\n{}", msg.text);
    }
    woke
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::{access, inbound_metadata, types::*};
    use crate::task::{self, TaskStatus, TaskUpdateStatusInput, ThreadRole, TransitionActor};
    use serde_json::{json, Value};
    use std::sync::Arc;
    fn message(platform: ImPlatform, group: bool, text: &str) -> ImMessage {
        ImMessage {
            access_admission: None,
            source_metadata: ImSourceMetadata::default(),
            chat_id: if group { "group-1" } else { "private-1" }.into(),
            message_id: "message-1".into(),
            text: text.into(),
            sender_id: "123".into(),
            sender_name: Some("Alice".into()),
            account_id: None,
            source_type: if group {
                ImSourceType::Group
            } else {
                ImSourceType::Private
            },
            platform,
            timestamp: chrono::Utc::now(),
            attachments: vec![],
            media_group_id: None,
            is_mention: true,
            reply_to_bot: false,
            hint_group_name: Some("Test group".into()),
            reply_to_body: None,
            group_system_prompt: None,
            request_id: String::new(),
            delivery_protocol: None,
        }
    }

    fn telegram(bot: bool) -> ImMessage {
        let mut msg = message(ImPlatform::Telegram, true, "check again");
        msg.source_metadata = inbound_metadata::telegram(
            &json!({"message_thread_id":42,"message_id":123,"from":{"is_bot":bot}}),
            None,
            None,
            true,
            false,
        );
        msg
    }

    #[test]
    fn native_anchors_only() {
        let m = telegram(false);
        assert_eq!(topic(&m), Some(("telegram", "42")));
        for key in ["via_bot", "sender_chat"] {
            let meta = inbound_metadata::telegram(
                &json!({"from":{"is_bot":false},(key):{"id":42}}),
                None,
                None,
                true,
                false,
            );
            assert_ne!(meta.sender_is_bot, Some(false));
        }
        let mut f = message(ImPlatform::Feishu, true, "hello");
        f.source_metadata = inbound_metadata::feishu(
            &json!({"root_id":"root","parent_id":"reply","thread_id":"topic"}),
            &json!({"sender_type":"user"}),
            None,
            true,
        );
        assert_eq!(topic(&f), Some(("feishu", "root")));
        let mut d = message(ImPlatform::Dingtalk, true, "hello");
        d.source_metadata = inbound_metadata::dingtalk(
            &json!({"threadId":"topic","msgId":"msg","conversationId":"room"}),
        );
        assert_eq!(topic(&d), Some(("dingtalk", "topic")));
        d.chat_id = "group:ding-group".into();
        assert_eq!(container_id(&d), "ding-group");
        let mut bridge = message(ImPlatform::OpenClaw("weixin".into()), false, "hello");
        bridge.source_metadata.thread_id = Some("actual".into());
        assert_eq!(topic(&bridge), Some(("wechat", "actual")));
        for platform in [
            ImPlatform::Feishu,
            ImPlatform::Telegram,
            ImPlatform::Dingtalk,
            ImPlatform::OpenClaw("weixin".into()),
        ] {
            for group in [true, false] {
                let mut unbound = message(platform.clone(), group, "topic 42");
                unbound.source_metadata.context_data = Some(json!({"reply":{"messageId":"42"}}));
                assert_eq!(topic(&unbound), None);
            }
        }
    }

    #[tokio::test]
    async fn admitted_thread_continuity() {
        const CHILD: &str = "AGENTEAM_TEST_IM_THREAD_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let status = crate::process_cmd::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "im::thread_task::tests::admitted_thread_continuity",
                    "--nocapture",
                ])
                .env(CHILD, "1")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        task::ensure_test_docs_root();
        let worker = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        tauri::async_runtime::set(worker.handle().clone());
        let dir = tempfile::tempdir().unwrap();
        let ws = dir.path();
        let config = ws.join("config.json");
        let store = Arc::new(TaskStore::new(ws.into()));
        task::set_task_store(store.clone());
        let channel = json!({"id":"bot","accessMode":"open","allowedUsers":["123"],"groupActivation":"always"});
        let save = |ch: &Value| {
            std::fs::write(&config, json!({"agents":[{"channels":[ch]}]}).to_string()).unwrap()
        };
        save(&channel);
        let admit = |mut m: ImMessage| {
            m.access_admission = access::admit(&mut channel.clone(), &m, false, None).unwrap();
            m
        };
        let make = |name: &str| {
            store.create_direct(serde_json::from_value(json!({"name":name,"workspaceId":"ws","workspacePath":ws,"taskMdContent":"check","executionMode":"once","executor":"agent"})).unwrap())
        };
        let key = ThreadKey::new("telegram", "group-1", "42").unwrap();
        let update = |id: &str, status| {
            store.update_status(TaskUpdateStatusInput {
                id: id.into(),
                status,
                actor: TransitionActor::User,
                source: None,
                message: None,
            })
        };
        let row = make("owner").await.unwrap();
        let id = &row.id;
        for platform in [
            ImPlatform::Telegram,
            ImPlatform::Feishu,
            ImPlatform::Dingtalk,
            ImPlatform::OpenClaw("weixin".into()),
        ] {
            for group in [true, false] {
                let mut input = admit(message(platform.clone(), group, "hello"));
                assert!(!route(&store, &mut input, ws, &config, "bot").await);
                assert_eq!(input.text, "hello");
            }
        }
        let mut plain = admit(telegram(false));
        assert!(!route(&store, &mut plain, ws, &config, "bot").await);
        assert_eq!(plain.text, "check again");
        store
            .bind_external_thread(id, key.clone(), ThreadRole::Owner)
            .await
            .unwrap();
        update(id, TaskStatus::Running).await.unwrap();
        update(id, TaskStatus::Done).await.unwrap();
        let before = serde_json::to_value(store.get(id).await.unwrap()).unwrap();
        assert_eq!(before["dormant"], true);
        let mut guest = telegram(false);
        guest.sender_id = "999".into();
        let mut unknown = telegram(false);
        unknown.source_metadata.sender_is_bot = None;
        let mut wrong = telegram(false);
        wrong.source_metadata.thread_id = Some("43".into());
        let mut mixed = telegram(false);
        mixed
            .source_metadata
            .parts
            .push(ImSourcePart::from_message(&telegram(true)));
        for mut input in [
            admit(telegram(true)),
            admit(guest.clone()),
            admit(unknown),
            admit(wrong),
            admit(mixed),
            telegram(false),
        ] {
            assert!(!route(&store, &mut input, ws, &config, "bot").await);
            assert_eq!(input.text, "check again");
        }
        let mut stale = channel.clone();
        stale["allowedUsers"] = json!([]);
        save(&stale);
        assert!(!route(&store, &mut admit(telegram(false)), ws, &config, "bot").await);
        let mut blocked = channel.clone();
        blocked["blockedUserIds"] = json!(["123"]);
        save(&blocked);
        assert!(!route(&store, &mut admit(telegram(false)), ws, &config, "bot").await);
        save(&channel);
        assert!(
            !route(
                &store,
                &mut admit(telegram(false)),
                &ws.join("other"),
                &config,
                "bot"
            )
            .await
        );
        assert_eq!(
            serde_json::to_value(store.get(id).await.unwrap()).unwrap(),
            before
        );
        let mut second = telegram(false);
        second.message_id = "message-2".into();
        let mut combined = crate::im::inbound_coalesce::merge_coalesced_messages(vec![
            admit(telegram(false)),
            admit(second),
        ])
        .primary;
        assert_eq!(combined.text, "check again\ncheck again");
        assert!(route(&store, &mut combined, ws, &config, "bot").await);
        let running = store.get(id).await.unwrap();
        assert_eq!(running.status, TaskStatus::Running);
        assert_eq!(
            running.continuity.external_follow_up.as_deref(),
            Some("check again\ncheck again")
        );
        assert!(running.status_history.len() > row.status_history.len());
        store.unbind_or_revoke_external_thread(id).await.unwrap();
        assert!(!route(&store, &mut admit(telegram(false)), ws, &config, "bot").await);
        assert!(store.get(id).await.unwrap().continuity.revoked);

        let observer = make("observer").await.unwrap();
        let id = &observer.id;
        store
            .bind_external_thread(id, key, ThreadRole::Observer)
            .await
            .unwrap();
        store.change_continuity(id,serde_json::from_value(json!({"op":"add","id":"deploy","label":"deployment","kind":"verification","required":true})).unwrap(),task::EvidencePrincipal::Api).await.unwrap();
        update(id, TaskStatus::Running).await.unwrap();
        for status in ["running", "blocked"] {
            if status == "blocked" {
                update(id, TaskStatus::Done).await.unwrap();
            }
            let mut input = admit(guest.clone());
            let before = serde_json::to_value(store.get(id).await.unwrap()).unwrap();
            assert!(!route(&store, &mut input, ws, &config, "bot").await);
            assert!(!input.access_admission.unwrap().sender_is_owner);
            assert!(
                input.text.contains(id)
                    && input.text.contains("linkedTaskId")
                    && input.text.contains(status)
            );
            if status == "blocked" {
                assert!(input.text.contains("missingEvidence") && input.text.contains("deploy"));
            }
            assert_eq!(
                serde_json::to_value(store.get(id).await.unwrap()).unwrap(),
                before
            );
        }
        store
            .change_continuity(
                id,
                task::ContinuityAction::Satisfy {
                    id: "deploy".into(),
                    proof: "ready".into(),
                },
                task::EvidencePrincipal::Api,
            )
            .await
            .unwrap();
        let observer_before = serde_json::to_value(store.get(id).await.unwrap()).unwrap();
        assert_eq!(observer_before["dormant"], true);
        let mut owner = admit(telegram(false));
        assert!(!route(&store, &mut owner, ws, &config, "bot").await);
        assert_eq!(
            serde_json::to_value(store.get(id).await.unwrap()).unwrap(),
            observer_before
        );
        worker.shutdown_background();
    }
}
