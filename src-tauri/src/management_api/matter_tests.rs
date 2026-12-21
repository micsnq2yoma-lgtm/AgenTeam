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
}
