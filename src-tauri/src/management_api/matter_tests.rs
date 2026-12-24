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
        delegation_input(dir.path(), roster(dir.path()), &grant("team"), msg).unwrap_err()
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
        delegation_input(dir.path(), roster(dir.path()), &far, &request("desk")).unwrap_err(),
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
    assert!(dispatch(&msg, Some(&source), Some(&mut own), None).is_none());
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
    assert!(dispatch(&msg, Some(&source), Some(&mut own), None).is_none());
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

fn roster(dir: &std::path::Path) -> impl Fn(&str) -> Option<Roster> {
    let dir = dir.to_owned();
    move |_: &str| {
        Some((
            "project".into(),
            crate::employee_store::read_employees_snapshot_in_dir(&dir),
        ))
    }
}

/// A data directory with one team around the session "root".
struct World(tempfile::TempDir);

impl World {
    fn new(root: Value, words: &str) -> Self {
        let world = Self(tempfile::tempdir().unwrap());
        let employee = |id: &str, team: &str, session: &str| {
            json!({"id":id,"teamAgentId":team,"name":id,"activeSessionId":session,
                   "createdAt":"2026-12-22T00:00:00Z","updatedAt":"2026-12-22T00:00:00Z"})
        };
        world.write(
            "employees.json",
            json!({"version":1,"employees":[
                employee("lead","team","root"), employee("dev","team","desk"),
                employee("reviewer","team","review"), employee("guest","other","foreign"),
            ]}),
        );
        world.write(
            "sessions.json",
            json!([root, {"id":"desk"}, {"id":"review"}, {"id":"foreign"}]),
        );
        world.say(words, json!({"source":"desktop"}));
        world
    }

    fn path(&self) -> &std::path::Path {
        self.0.path()
    }

    fn write(&self, file: &str, value: Value) {
        let path = self.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value.to_string()).unwrap();
    }

    fn say(&self, words: &str, metadata: Value) {
        use sha2::{Digest, Sha256};
        let at = "2026-12-22T00:00:00.000Z";
        let header = json!({"kind":"session-transcript","version":2,"sessionId":"root",
                            "generation":"g1","baseRevision":0,"baseline":false});
        let body = json!({"id":"b1","mode":"delta","fromRevision":1,"revision":2,"operations":[
            {"kind":"message-create","message":{"id":"u","role":"user","timestamp":at,
                "content":words,"turnId":"t","metadata":metadata}},
            {"kind":"turn-update","turn":{"id":"t","rootUserMessageId":"u","startedAt":at,
                "status":"running"}}]})
        .to_string();
        let sum = Sha256::digest(body.as_bytes());
        let dir = self.path().join("sessions-v2");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("root.jsonl"),
            format!("{header}\n{{\"batch\":{body},\"checksum\":\"{sum:x}\"}}\n"),
        )
        .unwrap();
    }

    /// Everything the deliver route does before the message leaves.
    fn send(
        &self,
        source: &SessionProcessSource,
        msg: &crate::inbox::PendingInboxMessage,
        receipt: Option<Chain>,
    ) -> Result<Plan, String> {
        let team = |_: &std::path::Path| Some("team".to_owned());
        let mut grant =
            super::super::mint_delegation_provenance_for_caller(msg, Some(source), |_| true, team);
        let plan = dispatch_in(
            Some(self.path()),
            team,
            roster(self.path()),
            msg,
            Some(source),
            grant.as_mut(),
            receipt,
        );
        if let Some((plan, _)) = plan {
            return Ok(plan);
        }
        let seen = crate::matter::decision::diagnose("team")["decisions"].clone();
        let key = format!("reply:{}", msg.message_id);
        let row = seen
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["mergeKey"] == key)
            .expect("a refusal must leave its reason");
        assert_eq!(row["outcome"], "rejected");
        Err(row["reason"].as_str().unwrap().into())
    }

    fn open(&self, text: &str) -> Value {
        let mut msg = request("desk");
        msg.text = text.into();
        match self.send(&desktop(), &msg, None) {
            Ok(Plan::Open(input)) => input,
            other => panic!("expected a new card, got {other:?}"),
        }
    }

    fn refused(&self, source: &SessionProcessSource, target: &str) -> String {
        self.send(source, &request(target), None).unwrap_err()
    }
}

fn desktop() -> SessionProcessSource {
    caller(Some(TurnOriginKind::Desktop), Some("t"))
}

fn chain() -> Chain {
    Chain {
        session: "root".into(),
        team: "team".into(),
        child: "desk".into(),
        requests: vec!["request-1".into()],
    }
}

const WORDS: &str = "修好登录页的报错";

#[test]
fn a_person_in_a_once_scheduled_session_can_open_a_matter() {
    for root in [
        json!({"id":"root","cronTaskId":"c","origin":{"kind":"desktop"}}),
        json!({"id":"root","cronTaskId":"c"}),
    ] {
        let input = World::new(root, WORDS).open("go");
        assert_eq!(input["title"], WORDS);
        assert_eq!(input["ownerEmployeeId"], "lead");
        assert_eq!(input["sourceAnchor"]["turnId"], "t");
    }
}

#[test]
fn the_title_is_what_the_person_said() {
    let root = json!({"id":"root","origin":{"kind":"desktop"}});
    let wrapped = |words: &str| {
        format!(
            "<system-reminder>\n<CHANNEL_CONTEXT version=\"1\">\n\
             The human is on a phone.\n</CHANNEL_CONTEXT>\n</system-reminder>\n{words}"
        )
    };
    let input = World::new(root.clone(), &wrapped(WORDS)).open("go");
    assert_eq!(input["title"], WORDS);
    assert_eq!(input["sourceAnchor"]["quote"], WORDS);
    // A bare answer names nothing, so the dispatched work does.
    for short in ["A", "方案 B", "继续"] {
        let world = World::new(root.clone(), &wrapped(short));
        let input = world.open("## 重构登录模块并补测试\n细节");
        assert_eq!(input["title"], "重构登录模块并补测试", "{short}");
        assert_eq!(input["sourceAnchor"]["quote"], short);
    }
    // Neither says anything safe: refuse to create a short-confirmation fragment card (ISS-040 4A).
    let mut secret_msg = request("desk");
    secret_msg.text = "https://example.org/?token=secret".into();
    assert!(World::new(root, "继续")
        .send(&desktop(), &secret_msg, None)
        .is_err());
}

#[test]
fn turns_no_person_started_open_nothing() {
    use TurnOriginKind::*;
    let world = World::new(json!({"id":"root","origin":{"kind":"desktop"}}), WORDS);
    for (origin, reason) in [
        (Automation, "automation_turn"),
        (ImGroup, "group_chat"),
        (Unknown, "origin_unreported"),
    ] {
        let source = caller(Some(origin), Some("t"));
        assert_eq!(world.refused(&source, "desk"), reason);
        // Not even a receipt lets such a turn go on with a matter.
        let held = world.send(&source, &request("desk"), Some(chain()));
        assert_eq!(held.unwrap_err(), reason);
    }
    assert_eq!(world.refused(&desktop(), "foreign"), "cross_team");
    let mut task = desktop();
    task.active_task_id = Some("live-task".into());
    assert_eq!(world.refused(&task, "desk"), "automation_turn");
}

#[test]
fn a_group_session_stays_closed_to_its_desktop_user() {
    let born = json!({"id":"root","origin":{"kind":"agent-channel","imGroup":true}});
    let world = World::new(born, WORDS);
    assert_eq!(world.refused(&desktop(), "desk"), "group_chat");

    // Born on the desktop, handed to a group later. Only the channel knows.
    let world = World::new(json!({"id":"root","origin":{"kind":"desktop"}}), WORDS);
    world.open("go");
    world.write(
        "config.json",
        json!({"agents":[{"id":"team","name":"team","channels":[{"id":"ch","type":"feishu"}]}]}),
    );
    let bind = |kind: &str| {
        world.write(
            "agents/team/channels/ch/state.json",
            json!({"activeSessions":[{"sessionId":"root","sourceType":kind}]}),
        )
    };
    bind("private");
    world.open("go");
    bind("group");
    assert_eq!(world.refused(&desktop(), "desk"), "group_chat");
    assert_eq!(
        verdicts(world.path(), &["root".into(), "desk".into()]),
        [Some(Reason::GroupChat), None]
    );
}

#[test]
fn a_message_that_hides_its_channel_opens_nothing() {
    let world = World::new(json!({"id":"root"}), WORDS);
    world.say(WORDS, json!({"sourceId":"chat-1","senderName":"someone"}));
    let refused = crate::matter::admits(world.path(), world.open("go")).unwrap_err();
    assert_eq!(
        Reason::from_error(&refused, Reason::StoreError),
        Reason::ChannelUnverified
    );
}

#[test]
fn a_receipt_turn_may_only_go_on_with_its_own_matter() {
    let world = World::new(json!({"id":"root","origin":{"kind":"desktop"}}), WORDS);
    let receipt = caller(Some(TurnOriginKind::SessionInbox), Some("t2"));
    let send = |msg: &crate::inbox::PendingInboxMessage, chain| {
        world.send(&receipt, msg, chain).map(|plan| match plan {
            Plan::Continue(chain) => chain.requests,
            Plan::Open(_) => panic!("a receipt turn opened a card"),
        })
    };
    let ask = |target: &str| send(&request(target), Some(chain()));
    assert_eq!(ask("review"), Ok(vec!["request-1".to_owned()]));
    assert_eq!(ask("foreign"), Err("cross_team".into()));
    assert_eq!(ask("root"), Err("self_target".into()));
    assert_eq!(ask("stranger"), Err("target_unregistered".into()));
    let mut silent = request("review");
    silent.reply_back = false;
    assert_eq!(
        send(&silent, Some(chain())),
        Err("no_reply_expected".into())
    );
    // Without a receipt that names a request there is nothing to go on with.
    let mut watch = chain();
    watch.requests.clear();
    for held in [None, Some(watch)] {
        assert_eq!(
            send(&request("review"), held),
            Err("internal_receipt".into())
        );
    }
    let mut elsewhere = chain();
    elsewhere.team = "other".into();
    assert_eq!(
        send(&request("review"), Some(elsewhere)),
        Err("cross_team".into())
    );
}

#[test]
fn a_session_list_is_judged_by_birth() {
    let dir = tempfile::tempdir().unwrap();
    let rows = json!([
        {"id":"attached","cronTaskId":"c","origin":{"kind":"desktop"}},
        {"id":"born","cronTaskId":"c","origin":{"kind":"automation","surface":"cron"}},
        {"id":"old","cronTaskId":"c"},
        {"id":"beat","source":"heartbeat"},
        {"id":"group","source":"feishu_group"},
    ]);
    std::fs::write(dir.path().join("sessions.json"), rows.to_string()).unwrap();
    let ids = ["attached", "born", "old", "beat", "group", "gone"].map(str::to_owned);
    assert_eq!(
        verdicts(dir.path(), &ids),
        [
            None,
            Some(Reason::ScheduledSession),
            Some(Reason::ScheduledSession),
            Some(Reason::AutomationTurn),
            Some(Reason::GroupChat),
            Some(Reason::SessionUnknown),
        ]
    );
}

#[test]
fn a_channel_without_owner_control_waits_for_its_binding() {
    let bind = |session: &str, platform: ImPlatform| {
        INBOUND.lock().unwrap().push_back(Inbound {
            nonce: session.into(),
            channel: "ch".into(),
            platform,
            sender: "someone".into(),
            owner: false,
            bound: Some((session.into(), "t".into())),
        });
    };
    bind("wx-private", ImPlatform::OpenClaw("weixin".into()));
    bind("tg-private", ImPlatform::Telegram);
    assert!(deferred("wx-private", "t"));
    assert!(!deferred("wx-private", "another"));
    assert!(!deferred("tg-private", "t"));
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("sessions.json"),
        r#"[{"id":"wx-private","source":"weixin_private"}]"#,
    )
    .unwrap();
    let refused = candidate_input(
        dir.path(),
        roster(dir.path()),
        "team",
        ("wx-private", "t"),
        true,
        None,
        None,
    );
    assert_eq!(refused.unwrap_err(), Reason::PrivateDeferred);
}

#[test]
fn desktop_projection_is_read_only_and_rejects_unknown_sources() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path();
    let write = |name: &str, value: Value| {
        let path = data.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value.to_string()).unwrap();
    };
    write(
        "projects.json",
        json!([{"id":"p","agentId":"team","path":"/ws"}]),
    );
    write(
        "config.json",
        json!({"agents":[{"id":"team","name":"team","channels":[{"id":"ch","type":"feishu"}]}]}),
    );
    write(
        "agents/team/channels/ch/state.json",
        json!({"activeSessions":[
            {"sessionId":"private","sourceType":"private"},{"sessionId":"group","sourceType":"group"}
        ]}),
    );
    write(
        "sessions.json",
        json!([
            {"id":"desk","agentDir":"/ws","origin":{"kind":"desktop"},"cronTaskId":"old"},
            {"id":"private","agentDir":"/ws","origin":{"kind":"agent-channel","imGroup":false}},
            {"id":"group","agentDir":"/ws","origin":{"kind":"desktop"}},
            {"id":"cron","agentDir":"/ws","origin":{"kind":"automation","surface":"cron"}},
            {"id":"unknown","agentDir":"/ws"},
            {"id":"other","agentDir":"/ws","teamId":"other","origin":{"kind":"desktop"}}
        ]),
    );
    let ids = ["desk", "private", "group", "cron", "unknown", "other"].map(String::from);
    let result = evaluate_sessions(data, &ids);
    assert_eq!(result[0]["admitted"], true);
    assert_eq!(result[1]["channelKind"], "im_private");
    assert_eq!(result[1]["teamId"], "team");
    for (row, reason) in result[2..].iter().zip([
        "group_chat",
        "scheduled_session",
        "session_unknown",
        "cross_team",
    ]) {
        assert_eq!(row["admitted"], false);
        assert_eq!(row["reason"], reason);
    }
    assert!(!data.join("matters").exists());
    write("matters/wal.jsonl", json!({"sequence":1}));
    write("matters/snapshot.json", json!({"sequence":0}));
    let bytes = || {
        ["wal.jsonl", "snapshot.json"]
            .map(|name| std::fs::read(data.join("matters").join(name)).unwrap())
    };
    let before = bytes();
    assert_eq!(evaluate_sessions(data, &ids), result);
    assert_eq!(bytes(), before);
}
