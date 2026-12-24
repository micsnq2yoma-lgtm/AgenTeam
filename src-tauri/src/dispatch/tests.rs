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
    q.configure("team", true, None).unwrap();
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
#[test]
fn desktop_team_contract() {
    let mut q = Queue::default();
    q.configure("b", true, None).unwrap();
    q.configure("a", false, None).unwrap();
    assert_eq!(q.desktop("b", 100)["enabled"], true);
    q.add(
        "b",
        "root",
        vec![Job {
            id: "j".into(),
            prompt: "secret".into(),
            ..Default::default()
        }],
    )
    .unwrap();
    let i = &mut q.items[0];
    i.state = State::Running;
    i.assignment = Some(Assignment {
        temporary: true,
        session: "s".into(),
        message: "m".into(),
        ..Default::default()
    });
    assert!(q.record("a", "m").is_err());
    assert!(q.stop_target("a", "m").is_err());
    assert_eq!(q.stop_target("b", "m").unwrap(), "s");
    assert!(!q.record("b", "m").unwrap().contains("secret"));
    q.pin("b", "m", true).unwrap();
    assert!(q.cancel_temp("a", "m").is_err());
    q.cancel_temp("b", "m").unwrap();
    assert!(!q.paused && q.items[0].state == State::Cancelled);
    q.items[0].settled = Some(1);
    assert_eq!(q.desktop("b", 1000)["assistants"][0]["pinned"], true);
    q.pin("b", "m", false).unwrap();
    assert_eq!(q.desktop("b", 1000)["assistants"], json!([]));
}
#[test]
fn prepaid() {
    let mut b = Budget::default();
    assert!(!b.reserve("a", None, 100));
    assert!(b.reserve("a", Some(60), 100));
    assert!(!b.reserve("b", Some(60), 100));
    b.finish("a", None).unwrap();
    assert!(b.reserve("b", Some(100), 100));
    b.finish("b", Some(40)).unwrap();
    assert!(b.reserve("c", Some(60), 100));
}
#[test]
fn backup_boundary() {
    let mut route = Borrow::new("backup", 10);
    assert!(!route.restore(610, true));
    route.proven = true;
    assert!(!route.restore(609, true));
    assert!(!route.restore(610, false));
    assert!(route.restore(610, true));
}

#[test]
fn bootstrap_and_paid_limits() {
    let tmp = tempfile::tempdir().unwrap();
    assert!(tmp.path().starts_with(std::env::temp_dir()));
    std::fs::write(tmp.path().join("projects.json"), r#"[{"agentId":"old"}]"#).unwrap();
    let mut q = Queue::default();
    bootstrap(&mut q, tmp.path()).unwrap();
    assert!(!q.enabled("old") && q.enabled("new"));
    assert!(serde_json::from_value::<Limits>(
        json!({"daily":1,"turns":1,"concurrent":1,"amount":10})
    )
    .is_err());
    q.add(
        "new",
        "root",
        vec![Job {
            id: "one".into(),
            prompt: "job".into(),
            ..Default::default()
        }],
    )
    .unwrap();
    let a = Assignment {
        message: "req".into(),
        paid: true,
        ..Default::default()
    };
    assert!(q.reserve_count(0, &a).is_err());
    q.configure(
        "new",
        true,
        Some(Limits {
            daily: 1,
            turns: 1,
            concurrent: 1,
        }),
    )
    .unwrap();
    q.reserve_count(0, &a).unwrap();
    let b = Assignment {
        message: "other".into(),
        paid: true,
        ..Default::default()
    };
    assert!(q.reserve_count(0, &b).is_err());
    q.finish_count("req", false).unwrap();
    q.reserve_count(0, &b).unwrap();
    q.finish_count("other", true).unwrap();
    assert!(q.reserve_count(0, &a).is_err());
}

#[test]
fn concurrent_budget_persists_one_winner() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    assert!(root.starts_with(std::env::temp_dir()));
    let successes = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..8)
            .map(|n| {
                scope.spawn(move || {
                    access_in(root, true, |q, _| {
                        Ok(q.budgets.entry("day".into()).or_default().reserve(
                            &n.to_string(),
                            Some(60),
                            100,
                        ))
                    })
                    .unwrap()
                })
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .filter(|v| *v)
            .count()
    });
    assert_eq!(successes, 1);
    assert_eq!(
        Queue::load(&root.join("dispatch-v1.json")).unwrap().budgets["day"]
            .held
            .len(),
        1
    );
}
#[test]
fn fixed_backup_requires_exact_family_and_preserves_primary() {
    let primary:Seat=serde_json::from_value(json!({
 "team":"t","root":"root","session":"fixed","employee":"e","workspace":"repo","family":"gpt","model":"original","provider":"p","effort":"medium","role":"dev","quality":1,"cost":"Included","accountScope":"first","pool":"a","permission":"suggest","context":0,"matter":null,"scarce":false,"expires":999,"fingerprint":"f","write":false,"heavy":false,"browser":false,"peakBytes":0
 })).unwrap();
    let mut b = Backup {
        primary: primary.clone(),
        target: Seat {
            session: String::new(),
            employee: None,
            pool: "b".into(),
            provider: "alternate".into(),
            account_scope: "second".into(),
            ..primary.clone()
        },
    };
    assert!(b.valid());
    b.target.family = "other".into();
    assert!(!b.valid());
    assert!(b.primary == primary);
}
