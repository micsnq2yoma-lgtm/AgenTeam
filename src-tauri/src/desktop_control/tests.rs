use super::*;
fn observed() -> Observation {
    Observation {
        window: 2,
        layout: Some(3),
        focused: true,
        takeover: false,
        safe: true,
    }
}
fn action() -> Action<'static> {
    Action {
        id: 1,
        kind: Kind::Invoke,
        rect: Some([-5, 1, 8, 8]),
        payload: b"a",
    }
}
#[test]
fn one_desktop_one_engine() {
    let mut host = Host::default();
    assert_eq!(host.freeze(1, false, None), Engine::Cuse);
    assert_eq!(host.freeze(1, true, None), Engine::Cuse);
    assert_eq!(host.freeze(2, true, None), Engine::Cuse);
    // Exercise contention independently of the signed distribution fixture.
    host.sessions.insert(3, Engine::Pilot);
    assert_eq!(host.freeze(3, false, None), Engine::Pilot);
    let first = host.acquire(1).unwrap();
    assert!(host.acquire(3).is_none());
    host.close(1);
    assert!(host.acquire(1).is_none());
    assert!(host.acquire(3).is_none());
    drop(first);
    assert!(host.acquire(3).is_some());
}
#[test]
fn fail_closed() {
    for fault in 0..8 {
        let mut g = Gate::new(1, 2, Timeout::Short);
        assert!(g.approve(1, 2, observed()));
        let now = Instant::now();
        let mut step = g.prepare(action(), observed(), now).unwrap();
        let mut obs = observed();
        let mut at = now;
        match fault {
            0 => at = step.deadline,
            1 => g.pause(),
            2 => step.generation += 1,
            3 => step.seq += 1,
            4 => obs.layout = None,
            5 => obs.focused = false,
            6 => obs.takeover = true,
            _ => obs.safe = false,
        }
        assert!(!g.consume(step, Ack::Clear, obs, at));
        assert!(g.paused);
        assert_eq!(g.lookup(action()), Ok(Some(Receipt::NotExecuted)));
    }
}
#[test]
fn single_pending_and_receipts() {
    let mut g = Gate::new(1, 2, Timeout::Long);
    let now = Instant::now();
    let step = g.prepare(action(), observed(), now).unwrap();
    assert!(g
        .prepare(Action { id: 2, ..action() }, observed(), now)
        .is_none());
    assert!(g.consume(step, Ack::Clear, observed(), now));
    assert_eq!(g.lookup(action()), Ok(Some(Receipt::Dispatched)));
    assert!(g.prepare(action(), observed(), now).is_none());
    assert!(g
        .lookup(Action {
            payload: b"b",
            ..action()
        })
        .is_err());
    g.pause();
    assert_eq!(g.lookup(action()), Ok(Some(Receipt::ResultUnknown)));
}
#[test]
fn reject_origin_and_unsigned() {
    assert!(
        cua_pilot_installer::origin("https://download.agenteamhub.com.evil.invalid/a").is_err()
    );
    assert!(cua_pilot_installer::manifest(b"{}", b"unsigned").is_err());
}

#[test]
fn explicit_consent_and_one_shot_ack() {
    let now = Instant::now();
    let mut g = Gate::new(1, 2, Timeout::Short);
    let a = Action {
        kind: Kind::Physical,
        ..action()
    };
    assert!(!g.approve(2, 2, observed()));
    assert!(!g.approve(1, 3, observed()));
    assert!(!g.approve(
        1,
        2,
        Observation {
            focused: false,
            ..observed()
        }
    ));
    assert!(g.prepare(a, observed(), now).is_none());
    assert!(g.paused);
    let mut g = Gate::new(1, 2, Timeout::Long);
    assert!(g.approve(1, 2, observed()));
    let s = g.prepare(a, observed(), now).unwrap();
    assert_eq!(s.deadline - now, Duration::from_millis(250));
    assert!(g.consume(s, Ack::Moved, observed(), now));
    assert!(g.verified(a.id));
    assert!(!g.consume(s, Ack::Moved, observed(), now));
    assert!(g.paused);
    assert_eq!(g.lookup(a), Ok(Some(Receipt::Verified)));
}

#[test]
fn job_is_non_inheritable() {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{GetHandleInformation, HANDLE_FLAG_INHERIT};
    let job = process::job().unwrap();
    let mut flags = 0;
    assert_ne!(
        unsafe { GetHandleInformation(job.as_raw_handle(), &mut flags) },
        0
    );
    assert_eq!(flags & HANDLE_FLAG_INHERIT, 0);
}

#[test]
fn only_component_https_origin() {
    for url in [
        "http://download.agenteamhub.com/components/cua-pilot/v1",
        "https://example.org/components/cua-pilot/v1",
        "https://download.agenteamhub.com/components/other/v1",
        "https://download.agenteamhub.com:8443/components/cua-pilot/v1",
    ] {
        assert!(cua_pilot_installer::origin(url).is_err());
    }
    assert!(cua_pilot_installer::origin(
        "https://download.agenteamhub.com/components/cua-pilot/v1"
    )
    .is_ok());
}

#[test]
fn reject_unknown_layout_and_reuse_of_foreground_consent() {
    let mut gate = Gate::new(1, 2, Timeout::Short);
    assert!(gate
        .prepare(
            action(),
            Observation {
                layout: Some(0),
                ..observed()
            },
            Instant::now()
        )
        .is_none());
    let mut gate = Gate::new(1, 2, Timeout::Short);
    assert!(gate.approve(1, 2, observed()));
    let click = Action {
        kind: Kind::Physical,
        ..action()
    };
    let step = gate.prepare(click, observed(), Instant::now()).unwrap();
    assert!(gate.consume(step, Ack::Clear, observed(), Instant::now()));
    assert!(gate
        .prepare(Action { id: 2, ..click }, observed(), Instant::now())
        .is_none());
}
