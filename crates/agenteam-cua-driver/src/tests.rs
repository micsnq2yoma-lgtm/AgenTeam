use super::*;
use std::cell::Cell;
fn request() -> Request {
    Request {
        action_id: 1,
        rect: Rect {
            x: -80,
            y: 10,
            w: 40,
            h: 22,
        },
        op: Op::Check,
    }
}
#[test]
fn strict_schema() {
    assert!(decode(br#"{"op":"check","action_id":1,"rect":[1,2,3,4]}"#).is_none());
    for op in [
        "click",
        "scroll",
        "type_text",
        "set_value",
        "capture",
        "live",
        "focus",
        "paste",
        "update",
    ] {
        assert!(
            decode(
                format!(r#"{{"action_id":1,"op":"{op}","rect":{{"x":1,"y":1,"w":1,"h":1}}}}"#)
                    .as_bytes()
            )
            .is_none()
        );
    }
    for extra in [
        r#","no_overlay":true"#,
        r#","text":"secret""#,
        r#","action_id":2"#,
        r#","hwnd":123"#,
    ] {
        assert!(
            decode(
                format!(
                    r#"{{"action_id":1,"op":"check","rect":{{"x":1,"y":1,"w":1,"h":1}}{extra}}}"#
                )
                .as_bytes()
            )
            .is_none()
        );
    }
    assert!(decode(&[32; 513]).is_none());
    assert!(decode(br#"{"op":"check","action_id":1}"#).is_none());
}
#[test]
fn deny_before_any_effect() {
    let q = request();
    for password in [None, Some(true)] {
        assert_eq!(
            run(q, Some(q), password, || panic!("effect")),
            Status::NotExecuted
        );
    }
    assert_eq!(
        run(q, None, Some(false), || panic!("no ack")),
        Status::NotExecuted
    );
    for rect in [
        Rect {
            x: 0,
            y: 0,
            ..q.rect
        },
        Rect {
            x: i32::MAX,
            ..q.rect
        },
        Rect { h: 0, ..q.rect },
        Rect { w: -1, ..q.rect },
    ] {
        let bad = Request { rect, ..q };
        assert_eq!(
            run(bad, Some(bad), Some(false), || panic!("coordinates")),
            Status::NotExecuted
        );
        assert_eq!(
            run(q, Some(bad), Some(false), || panic!("target")),
            Status::NotExecuted
        );
    }
}
#[test]
fn once_even_if_unknown() {
    let mut ledger = Ledger::default();
    let q = request();
    let count = Cell::new(0);
    for _ in 0..2 {
        assert_eq!(
            ledger.once(q, || {
                count.set(count.get() + 1);
                Status::ResultUnknown
            }),
            Status::ResultUnknown
        );
    }
    assert_eq!(count.get(), 1);
    assert_eq!(
        ledger.once(
            Request {
                rect: Rect { x: 22, ..q.rect },
                ..q
            },
            || panic!()
        ),
        Status::NotExecuted
    );
}
#[test]
fn receipts() {
    for (s, name) in [
        (Status::NotExecuted, "not_executed"),
        (Status::Dispatched, "dispatched"),
        (Status::Verified, "verified"),
        (Status::ResultUnknown, "result_unknown"),
    ] {
        assert_eq!(
            receipt(7, s),
            format!(r#"{{"action_id":7,"status":"{name}"}}"#)
        );
    }
}
#[test]
fn native_edit() {
    dpi::use_per_monitor_v2_for_current_thread().unwrap();
    let q = Request {
        rect: native::BOX,
        ..request()
    };
    assert_eq!(native::check(q, None, false), None);
    if native::ordinary().is_none() {
        assert_eq!(native::check(q, Some(q), false), None);
        return;
    }
    assert_eq!(native::check(q, Some(q), true), Some(Status::NotExecuted));
    assert_eq!(native::check(q, Some(q), false), Some(Status::Verified));
}
