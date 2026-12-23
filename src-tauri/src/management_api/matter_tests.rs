use super::*;
use crate::session_activity::TurnOriginKind;
use serde_json::json;

#[test]
fn groups_cannot_read_or_write_even_with_an_owner_grant() {
    for action in [
        "list",
        "get",
        "create",
        "update",
        "ask-decision",
        "add-deliverable",
        "deliver",
        "wait-set",
        "wait-clear",
        "snooze",
        "undo",
    ] {
        assert_eq!(
            check_origin(action, TurnOriginKind::ImGroup, true, true, true),
            Err(StatusCode::FORBIDDEN)
        );
    }
}

#[test]
fn qr_private_and_stable_review_owner_only() {
    assert!(private_owner(
        &json!({"platform":"openclaw:weixin"}),
        "wx",
        false
    ));
    assert!(!private_owner(
        &json!({"platform":"telegram","accessMode":"open","allowedUsers":["123"]}),
        "123",
        true
    ));
    assert!(!private_owner(
        &json!({"platform":"telegram","allowedUsers":["alias"]}),
        "123",
        true
    ));
    assert!(private_owner(
        &json!({"platform":"telegram","accessMode":"review","allowedUsers":["123"]}),
        "123",
        true
    ));
    assert_eq!(
        check_origin("get", TurnOriginKind::ImPrivate, false, false, false),
        Err(StatusCode::FORBIDDEN)
    );
    assert!(check_origin("list", TurnOriginKind::ImPrivate, false, true, false).is_ok());
}

#[test]
fn bound_turns_cannot_mint_cards_or_snooze() {
    for origin in [TurnOriginKind::Automation, TurnOriginKind::SessionInbox] {
        for action in [
            "get",
            "list",
            "update",
            "wait-set",
            "wait-clear",
            "ask-decision",
            "add-deliverable",
            "deliver",
        ] {
            assert!(bound_action(action, origin));
        }
        for action in ["create", "snooze", "archive", "undo"] {
            assert!(!bound_action(action, origin));
            assert_eq!(
                check_origin(action, origin, false, false, false),
                Err(StatusCode::FORBIDDEN)
            );
        }
    }
}

#[test]
fn channel_binding_denies_group_even_under_a_desktop_turn() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("sessions.json"),
        json!([
        {"id":"g","origin":{"kind":"agent-channel","imGroup":true}},
        {"id":"p","source":"telegram_private","origin":{"kind":"agent-channel"}},
        {"id":"unknown","origin":{"kind":"agent-channel"}}
        ])
        .to_string(),
    )
    .unwrap();
    assert_eq!(non_group(dir.path(), "g"), Some(false));
    assert_eq!(non_group(dir.path(), "p"), Some(true));
    assert_eq!(non_group(dir.path(), "unknown"), Some(false));
    assert_eq!(super::known_source(dir.path(), "missing"), Some(false));
}

#[test]
fn receipt_proof_required_for_unrooted_inbox_turns() {
    let check = |proof| check_inbox_turn(TurnOriginKind::SessionInbox, false, proof, "team");
    assert_eq!(check(Some("team")), Ok(()));
    assert_eq!(check(None), Err(StatusCode::FORBIDDEN));
    assert_eq!(check(Some("other")), Err(StatusCode::FORBIDDEN));
}

#[test]
fn receipt_proof_filters_source_kind_group_and_event() {
    use crate::inbox::{InboxMessageKind, InboxSourceKind, PendingInboxMessage};
    let mut msg = PendingInboxMessage::new_reply(
        "child".into(),
        "child".into(),
        "parent".into(),
        "done".into(),
        String::new(),
    );
    msg.session_event = Some(
        json!({"sourceSessionId":"child","targetSessionId":"parent","eventId":msg.message_id,"type":"send.result"}),
    );
    let check = |msg: &PendingInboxMessage, actor: &str, private: bool, team: &str| {
        check_inbox_turn(
            TurnOriginKind::SessionInbox,
            false,
            receipt_matches(msg, actor, private).then_some(team),
            "team",
        )
    };
    assert_eq!(check(&msg, "child", true, "team"), Ok(()));
    assert_eq!(
        check(&msg, "child", false, "team"),
        Err(StatusCode::FORBIDDEN)
    );
    assert_eq!(
        check(&msg, "other", true, "team"),
        Err(StatusCode::FORBIDDEN)
    );
    assert_eq!(
        check(&msg, "child", true, "other"),
        Err(StatusCode::FORBIDDEN)
    );
    msg.source_kind = InboxSourceKind::ExternalCli;
    assert_eq!(
        check(&msg, "child", true, "team"),
        Err(StatusCode::FORBIDDEN)
    );
    msg.source_kind = InboxSourceKind::InternalSession;
    msg.kind = InboxMessageKind::Request;
    assert_eq!(
        check(&msg, "child", true, "team"),
        Err(StatusCode::FORBIDDEN)
    );
    msg.kind = InboxMessageKind::Event;
    msg.session_event.as_mut().unwrap()["type"] = json!("watch.completed");
    assert_eq!(check(&msg, "child", true, "team"), Ok(()));
}

fn caller(origin: Option<TurnOriginKind>, turn: Option<&str>) -> SessionProcessSource {
    SessionProcessSource {
        product_session_id: "root".into(),
        workspace_path: "unregistered-workspace".into(),
        interactive: true,
        attended_desktop: true,
        background_desktop_completion: false,
        active_turn_origin: origin,
        active_delegation: None,
        is_builtin_runtime: true,
        active_task_id: None,
        active_turn_id: turn.map(Into::into),
    }
}

fn grant(team: &str) -> crate::session_activity::DelegationProvenance {
    crate::session_activity::DelegationProvenance {
        matter_root: Some(("root".into(), "t".into())),
        root_origin: DelegationRootOrigin::Desktop,
        origin_team_agent_id: team.into(),
        hop: 1,
    }
}

fn request(target: &str) -> crate::inbox::PendingInboxMessage {
    crate::inbox::PendingInboxMessage::new_request(
        "root".into(),
        "root".into(),
        target.into(),
        "private words".into(),
        true,
    )
}

#[test]
fn every_origin_that_cannot_root_a_matter_says_why() {
    use TurnOriginKind::*;
    let root = |origin| root_for_delegation(&caller(origin, Some("t")));
    assert_eq!(root(Some(Desktop)), Ok(("root".into(), "t".into())));
    for (origin, reason) in [
        (Some(ImPrivate), Reason::OwnerUnverified),
        (Some(ImGroup), Reason::GroupChat),
        (Some(Automation), Reason::AutomationTurn),
        (Some(SessionInbox), Reason::InternalReceipt),
        (Some(Unknown), Reason::OriginUnreported),
        (None, Reason::OriginUnreported),
    ] {
        assert_eq!(root(origin), Err(reason));
    }
    let mut unattended = caller(Some(Desktop), Some("t"));
    unattended.attended_desktop = false;
    assert_eq!(
        root_for_delegation(&unattended),
        Err(Reason::DesktopUnattended)
    );
    for turn in [None, Some("")] {
        assert_eq!(
            root_for_delegation(&caller(Some(Desktop), turn)),
            Err(Reason::TurnMissing)
        );
    }
}

#[test]
fn diagnose_stays_behind_the_same_door_as_list() {
    use TurnOriginKind::*;
    for origin in [
        Desktop,
        ImPrivate,
        ImGroup,
        Automation,
        SessionInbox,
        Unknown,
    ] {
        assert!(!bound_action("diagnose", origin));
        for bits in 0..8 {
            let (a, b, c) = (bits & 1 > 0, bits & 2 > 0, bits & 4 > 0);
            assert_eq!(
                check_origin("diagnose", origin, a, b, c),
                check_origin("list", origin, a, b, c)
            );
        }
    }
}

#[test]
fn every_undeliverable_dispatch_shape_says_why() {
    let dir = tempfile::tempdir().unwrap();
    let employee = |id: &str, team: &str, session: &str| {
        json!({"id":id,"teamAgentId":team,"name":id,"activeSessionId":session,
               "createdAt":"2026-12-22T00:00:00Z","updatedAt":"2026-12-22T00:00:00Z"})
    };
    std::fs::write(
        dir.path().join("employees.json"),
        json!({"version":1,"employees":[
            employee("a","team","desk"), employee("b","other","foreign"),
            employee("c","team","shared"), employee("d","team","shared"),
        ]})
        .to_string(),
    )
    .unwrap();
    let sessions = dir.path().join("sessions.json");
    let write = |root: Value| {
        let rows = json!([root,
            {"id":"group","origin":{"imGroup":true}}, {"id":"cron","cronTaskId":"c"},
            {"id":"twice"}, {"id":"twice"}]);
        std::fs::write(&sessions, rows.to_string()).unwrap();
    };
    let check = |msg: &crate::inbox::PendingInboxMessage| {
        delegation_input(dir.path(), &grant("team"), msg).unwrap_err()
    };
    write(json!({"id":"root","cronTaskId":"c"}));
    for (target, reason) in [
        ("root", Reason::SelfTarget),
        ("group", Reason::GroupChat),
        ("cron", Reason::ScheduledSession),
        ("twice", Reason::SessionAmbiguous),
        ("nobody", Reason::TargetUnregistered),
        ("foreign", Reason::CrossTeam),
        ("shared", Reason::OwnerAmbiguous),
        // This target is fine: the reason describes the sending session.
        ("desk", Reason::ScheduledSession),
    ] {
        assert_eq!(check(&request(target)), reason, "{target}");
    }
    write(json!({"id":"someone-else"}));
    assert_eq!(check(&request("desk")), Reason::SessionUnknown);
    std::fs::write(&sessions, "not json").unwrap();
    assert_eq!(check(&request("desk")), Reason::SessionStoreUnreadable);
    let mut silent = request("desk");
    silent.reply_back = false;
    assert_eq!(check(&silent), Reason::NoReplyExpected);
    let mut far = grant("team");
    far.hop = 2;
    assert_eq!(
        delegation_input(dir.path(), &far, &request("desk")).unwrap_err(),
        Reason::HopLimit
    );
}

#[test]
fn a_refused_dispatch_leaves_one_row_without_its_text() {
    let team = "decision-row-team";
    let rows = || crate::matter::decision::diagnose(team)["decisions"].clone();
    let mut own = grant(team);
    own.matter_root = None;
    let mut msg = request("desk");
    let source = caller(Some(TurnOriginKind::Desktop), None);
    assert!(dispatch(&msg, Some(&source), Some(&mut own)).is_none());
    assert!(own.matter_root.is_none());
    let seen = rows();
    assert_eq!(seen.as_array().unwrap().len(), 1);
    assert_eq!(seen[0]["signal"], "dispatch");
    assert_eq!(seen[0]["outcome"], "rejected");
    assert_eq!(seen[0]["reason"], "turn_missing");
    assert_eq!(seen[0]["mergeKey"], format!("reply:{}", msg.message_id));
    assert!(!seen.to_string().contains("private words"));
    // A reply is not a dispatch and leaves nothing.
    msg.kind = crate::inbox::InboxMessageKind::Reply;
    assert!(dispatch(&msg, Some(&source), Some(&mut own)).is_none());
    assert_eq!(rows().as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_request_its_goal_cannot_track_says_why() {
    use crate::session_goal::SessionGoalManager;
    let team = "goal-bind-team";
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("goals.json");
    std::fs::write(&file, "not json").unwrap();
    let broken = SessionGoalManager::with_storage_path(file);
    let healthy = SessionGoalManager::with_storage_path(dir.path().join("none.json"));
    let source = caller(Some(TurnOriginKind::Desktop), Some("t"));
    let msg = request("desk");
    let team_of = |_: &std::path::Path| Some(team.to_owned());
    let rows = || crate::matter::decision::diagnose(team)["decisions"].clone();
    assert!(bind_goal(&healthy, &msg, &source, 1, team_of).await);
    assert_eq!(rows(), json!([]));
    assert!(!bind_goal(&broken, &msg, &source, 1, team_of).await);
    let seen = rows();
    assert_eq!(seen.as_array().unwrap().len(), 1);
    assert_eq!(seen[0]["signal"], "dispatch");
    assert_eq!(seen[0]["outcome"], "failed");
    assert_eq!(seen[0]["reason"], "goal_unavailable");
    assert_eq!(seen[0]["mergeKey"], format!("reply:{}", msg.message_id));
}

#[tokio::test]
async fn a_goal_without_a_turn_says_why() {
    use crate::session_goal::{SessionGoalConfig, SessionGoalManager};
    let team = "goal-turn-team";
    let dir = tempfile::tempdir().unwrap();
    let goals = SessionGoalManager::with_storage_path(dir.path().join("goals.json"));
    let config = SessionGoalConfig {
        workspace_path: "unregistered-workspace".into(),
        session_id: "root".into(),
        objective: "private words".into(),
        end_conditions: Default::default(),
        notify_enabled: false,
        permission_mode: String::new(),
    };
    let goal = goals.create_goal(config).await.unwrap();
    assert!(goal.current_turn.is_none());
    for _ in 0..2 {
        goal_started(&goal, |_: &std::path::Path| Some(team.into()));
    }
    let seen = crate::matter::decision::diagnose(team)["decisions"].clone();
    assert_eq!(seen.as_array().unwrap().len(), 1);
    assert_eq!(seen[0]["signal"], "goal");
    assert_eq!(seen[0]["reason"], "turn_missing");
    assert_eq!(seen[0]["mergeKey"], format!("goal:{}", goal.id));
    assert_eq!(seen[0]["turnId"], Value::Null);
    assert!(!seen.to_string().contains("private words"));
}
