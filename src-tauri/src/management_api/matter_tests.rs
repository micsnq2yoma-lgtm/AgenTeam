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
