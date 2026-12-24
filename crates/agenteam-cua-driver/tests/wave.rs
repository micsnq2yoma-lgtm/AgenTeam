use agenteam_cua_driver::*;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};
fn target() -> Window {
    Window {
        hwnd: 10,
        pid: 5,
        instance: 8,
        root: 10,
        layout: 1,
        dpi: 144,
        rect: [-900, 60, 500, 500],
    }
}
fn token() -> ElementToken {
    ElementToken {
        window: target(),
        snapshot: 3,
        index: 0,
    }
}
fn sample() -> Observation {
    Observation {
        token: token(),
        foreground: 11,
        password: Some(false),
        sensitive: Some(false),
        visible: true,
    }
}
fn request() -> Action {
    Action {
        id: 1,
        generation: 7,
        target: token(),
        mode: Mode::default(),
        op: Op::Scroll,
    }
}
fn setup() -> (Engine, Control, std::path::PathBuf) {
    dpi::use_per_monitor_v2_for_current_thread().unwrap();
    static N: AtomicUsize = AtomicUsize::new(0);
    let path = std::env::temp_dir().join(format!(
        "wave-{}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let control = Control::new(7);
    (
        Engine::open(&path, [42; 32], control.clone()).unwrap(),
        control,
        path,
    )
}
fn grant(a: &Action) -> Grant {
    Grant::issue(a, Instant::now() + Duration::from_secs(1))
}
#[test]
fn background_and_foreground() {
    let (mut e, _, _) = setup();
    let mut a = request();
    assert_eq!(a.mode, Mode::Background);
    let g = grant(&a);
    a.mode = Mode::ExplicitForeground;
    assert_eq!(
        e.execute(&a, g, sample, || panic!()).status,
        Status::NotExecuted
    );
    a.id += 1;
    assert_eq!(
        e.execute(&a, grant(&a), sample, || panic!()).status,
        Status::NotExecuted
    );
    a.id += 1;
    assert_eq!(
        e.execute(
            &a,
            grant(&a),
            || Observation {
                foreground: 10,
                ..sample()
            },
            || Delivery::Posted
        )
        .status,
        Status::Dispatched
    );
}
#[test]
fn sensitive_and_cancel() {
    let (mut e, c, p) = setup();
    let mut a = request();
    a.op = Op::ReplaceSelection("never-echo".into());
    for password in [None, Some(true)] {
        a.id += 1;
        let r = e.execute(
            &a,
            grant(&a),
            || Observation {
                password,
                ..sample()
            },
            || panic!(),
        );
        assert_eq!(r.error, Some(Error::PausedSensitiveHandover));
        assert!(!serde_json::to_string(&r).unwrap().contains("never-echo"));
    }
    a.id += 1;
    assert_eq!(
        e.execute(
            &a,
            grant(&a),
            || {
                c.revoke();
                sample()
            },
            || panic!()
        )
        .status,
        Status::NotExecuted
    );
    drop(e);
    assert!(!String::from_utf8_lossy(&std::fs::read(p).unwrap()).contains("never-echo"));
}
#[test]
fn restart_conflict_and_unknown() {
    let (mut e, c, p) = setup();
    let mut a = request();
    assert_eq!(
        e.execute(&a, grant(&a), sample, || Delivery::Uncertain)
            .status,
        Status::ResultUnknown
    );
    drop(e);
    let mut e = Engine::open(&p, [42; 32], c).unwrap();
    assert_eq!(
        e.execute(&a, grant(&a), sample, || panic!()).status,
        Status::ResultUnknown
    );
    a.op = Op::Invoke;
    assert_eq!(
        e.execute(&a, grant(&a), sample, || panic!()).error,
        Some(Error::IdempotencyConflict)
    );
    a.id += 1;
    assert_eq!(
        e.execute(&a, grant(&a), sample, || Delivery::Postcondition(true))
            .status,
        Status::Verified
    );
}
#[test]
fn walk_and_capture() {
    let s = Snapshot::walk(
        target(),
        3,
        Budget {
            nodes: 2,
            depth: 2,
            time: Duration::from_millis(80),
        },
        (0..10).map(|i| Node {
            depth: i,
            field_unknown: false,
        }),
    );
    assert!(s.truncated && !s.unique());
    assert_eq!(s.page(0, 1, None).len(), 1);
    assert!(!s.valid(
        token(),
        Window {
            dpi: 96,
            ..target()
        }
    ));
    let now = Instant::now();
    let f = Frame {
        source: Some(target()),
        at: now,
        hash: 9,
        anchors: vec![1, 2, 3],
    };
    let mut b = f.clone();
    b.at += Duration::from_millis(1);
    assert!(stable(target(), now, &f, &b, &[0, 1, 2]));
    assert!(!stable(target(), b.at, &f, &b, &[]));
    b.source = None;
    assert!(!stable(target(), now, &f, &b, &[]));
}
#[test]
fn stop_reader_and_last_moment_focus() {
    let (mut e, c, _) = setup();
    let mut a = request();
    let mut n = 0;
    let r = e.execute(
        &a,
        grant(&a),
        || {
            n += 1;
            Observation {
                foreground: n,
                ..sample()
            }
        },
        || panic!(),
    );
    assert_eq!(r.error, Some(Error::FocusChanged));
    a.id += 1;
    let (rx, tx) = std::io::pipe().unwrap();
    let reader = c.listen(rx).unwrap();
    let mut stop = Some((tx, reader));
    let r = e.execute(
        &a,
        grant(&a),
        || {
            let (tx, j) = stop.take().unwrap();
            drop(tx);
            j.join().unwrap();
            sample()
        },
        || panic!(),
    );
    assert_eq!(r.status, Status::NotExecuted);
}
#[test]
fn recover_page() {
    let (mut e, c, p) = setup();
    let mut a = request();
    a.op = Op::Capture {
        capture_id: 1,
        page: 0,
        previous: None,
    };
    let frame = |anchors: Vec<u64>| {
        std::thread::sleep(Duration::from_millis(1));
        Some(Frame {
            at: Instant::now(),
            source: Some(target()),
            hash: 4,
            anchors,
        })
    };
    let (r, f) = e.capture(
        &a,
        grant(&a),
        sample,
        Page {
            hidden: Instant::now(),
            previous_anchors: &[],
            recovery: None,
        },
        move |_| frame(vec![1, 2, 3]),
    );
    assert_eq!(r.status, Status::Verified);
    drop(e);
    let mut e = Engine::open(&p, [42; 32], c).unwrap();
    let f = f.unwrap();
    a.id = 2;
    a.op = Op::Capture {
        capture_id: 2,
        page: 1,
        previous: Some(1),
    };
    let (r, _) = e.capture(
        &a,
        grant(&a),
        sample,
        Page {
            hidden: Instant::now(),
            previous_anchors: &f.anchors,
            recovery: Some((1, 1)),
        },
        move |_| frame(vec![2, 3, 4]),
    );
    assert_eq!(r.status, Status::Verified);
}
#[test]
fn interrupted_intent_stays_unknown() {
    let (mut e, c, p) = setup();
    let a = request();
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        e.execute(&a, grant(&a), sample, || panic!())
    }));
    drop(e);
    let mut e = Engine::open(&p, [42; 32], c).unwrap();
    assert_eq!(
        e.execute(&a, grant(&a), sample, || panic!()).status,
        Status::ResultUnknown
    );
}
#[test]
fn preflight_rejections() {
    let (mut e, _, _) = setup();
    let mut a = request();
    a.generation = 8;
    assert_eq!(
        e.execute(&a, grant(&a), || panic!(), || panic!()).status,
        Status::NotExecuted
    );
    a.id += 1;
    a.generation = 7;
    assert_eq!(
        e.execute(
            &a,
            Grant::issue(&a, Instant::now()),
            || panic!(),
            || panic!()
        )
        .status,
        Status::NotExecuted
    );
    a.id += 1;
    assert_eq!(
        e.execute(
            &a,
            grant(&a),
            || Observation {
                visible: false,
                ..sample()
            },
            || panic!()
        )
        .error,
        Some(Error::ScrollRequired)
    );
    a.id += 1;
    a.target.window.rect = [0, 0, 1, 1];
    assert_eq!(
        e.execute(&a, grant(&a), || panic!(), || panic!()).error,
        Some(Error::Unauthorized)
    );
}
#[test]
fn unknown_field_or_truncated_never_unique() {
    let s = Snapshot::walk(
        target(),
        3,
        Budget {
            nodes: 10,
            depth: 2,
            time: Duration::from_millis(250),
        },
        std::iter::once(Node {
            depth: 0,
            field_unknown: true,
        }),
    );
    assert!(!s.unique());
    let s = Snapshot::walk(
        target(),
        3,
        Budget {
            nodes: 10,
            depth: 1,
            time: Duration::from_millis(250),
        },
        (0..3).map(|depth| Node {
            depth,
            field_unknown: false,
        }),
    );
    assert!(s.truncated);
    assert_eq!(s.page(0, 10, Some(token())).len(), 1);
}
