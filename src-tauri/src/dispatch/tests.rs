use super::*;
#[test]
fn credentials_and_disable_survive_cooldown() {
    for status in [401, 403] {
        let mut h = Health::default();
        h.fail(status, "", 0, 0, false);
        assert!(!h.ready(999999));
        h.disabled = true;
        h.rotate();
        assert!(!h.ready(999999));
    }
}
#[test]
fn admission_and_routing() {
    assert!(!disk_ok(9 * GIB, 0, false, false));
    assert!(!disk_ok(14 * GIB, 0, true, false));
    assert!(disk_ok(15 * GIB, 0, true, false));
    assert!(!independent(Some("gpt"), "gpt"));
    assert!(!independent(Some("gpt"), ""));
    assert!(independent(Some("gpt"), "gemini"));
    assert!(Policy::default().metered.is_none());
    assert!(rank(false, 1, 0, 85, false, false, 0, 0) < rank(false, 1, 1, 10, false, false, 0, 0));
}
#[test]
fn queue_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dispatch.json");
    assert!(path.starts_with(dir.path()) && dir.path().starts_with(std::env::temp_dir()));
    let mut q = Queue::default();
    q.paused = true;
    let job = Job {
        id: "a".into(),
        prompt: "test".into(),
        ..Default::default()
    };
    assert!(q.add("team", "root", vec![job.clone(); 9]).is_err());
    q.add(
        "team",
        "root",
        vec![
            job,
            Job {
                id: "b".into(),
                depends_on: vec!["a".into()],
                prompt: "test".into(),
                ..Default::default()
            },
        ],
    )
    .unwrap();
    q.save(&path).unwrap();
    let mut q = Queue::load(&path).unwrap();
    assert!(q.paused && !q.runnable(0));
    q.paused = false;
    assert!(q.runnable(0) && !q.runnable(1));
    q.items[0].state = State::Done;
    assert!(q.runnable(1));
    assert_eq!(agent_action("resume"), Err(403));
}
#[test]
fn bounded_refresh_and_single_probe() {
    let mut h = Health::default();
    h.fail(401, "", 10, 90, true);
    assert!(h.refreshed && !h.ready(99) && h.ready(100));
    h.probe = true;
    assert!(!h.ready(101));
    h.fail(401, "", 102, 0, true);
    assert!(h.blocked && !h.ready(i64::MAX));
    h.rotate();
    assert!(h.ready(i64::MAX));
    h.fail(402, "openrouter_inflight", 0, 0, false);
    assert!(!h.debt);
    h.fail(402, "deepseek_balance", 0, 0, false);
    assert!(h.debt);
}
#[test]
fn rejects_cycles_and_allows_eight() {
    let mut q = Queue::default();
    let jobs: Vec<_> = (0..8)
        .map(|n| Job {
            id: n.to_string(),
            prompt: "p".into(),
            ..Default::default()
        })
        .collect();
    let mut cyclic = jobs.clone();
    cyclic[0].depends_on.push("1".into());
    cyclic[1].depends_on.push("0".into());
    assert!(q.add("team", "root", cyclic).is_err());
    assert!(q.items.is_empty());
    q.add("team", "root", jobs).unwrap();
    assert_eq!(q.items.len(), 8);
    assert!(!serde_json::to_string(&q.policy).unwrap().contains("amount"));
}
#[test]
fn volume_reservation_and_priority_boundaries() {
    assert!(!disk_ok(21 * GIB, 2 * GIB, false, true));
    assert!(disk_ok(21 * GIB, GIB, false, true));
    assert!(!disk_ok(12 * GIB, 3 * GIB, false, false));
    assert!(rank(true, 2, 1, 86, true, false, 2, 5) < rank(false, 1, 0, 0, false, false, 0, 0));
    assert!(rank(false, 1, 0, 79, true, true, 2, 5) < rank(false, 1, 0, 80, false, false, 0, 0));
    assert!(rank(false, 1, 0, 0, false, false, 0, 2) < rank(false, 1, 0, 0, false, false, 0, 3));
}
