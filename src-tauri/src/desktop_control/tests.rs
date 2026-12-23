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
fn action() -> Action {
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
    assert_eq!(host.freeze(1, false), Engine::Cuse);
    assert_eq!(host.freeze(1, true), Engine::Cuse);
    assert_eq!(host.freeze(2, true), Engine::Pilot);
    let first = host.acquire(1).unwrap();
    assert!(host.acquire(2).is_none());
    drop(first);
    assert!(host.acquire(2).is_some());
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
