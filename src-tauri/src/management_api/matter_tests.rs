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
