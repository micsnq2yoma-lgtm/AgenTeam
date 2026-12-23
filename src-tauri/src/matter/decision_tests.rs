use super::*;

fn id(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012}")
}

fn trace(signal: Signal, key: &str, team: Option<&str>) -> Trace {
    Trace {
        signal,
        merge_key: key.into(),
        session_id: Some("s".into()),
        turn_id: Some("t".into()),
        team_id: team.map(Into::into),
        human: true,
    }
}

fn miss_in(team: &str, reason: Reason) -> Row {
    let source = trace(Signal::Dispatch, "reply:m", Some(team));
    Row::new(&source, Outcome::Rejected, Some(reason), None)
}

fn row(signal: Signal, key: &str, outcome: Outcome, reason: Option<Reason>) -> Row {
    Row::new(&trace(signal, key, Some("team")), outcome, reason, None)
}

fn miss() -> Row {
    row(
        Signal::Dispatch,
        "reply:m",
        Outcome::Rejected,
        Some(Reason::SourceTurnMissing),
    )
}

#[test]
fn keeps_the_latest_two_hundred_rows() {
    let mut log = Log::new();
    for i in 0..205 {
        let key = format!("reply:{}", id(i));
        log.push(row(Signal::Dispatch, &key, Outcome::Created, None));
    }
    let report = log.report("team");
    let rows = report["decisions"].as_array().unwrap();
    assert_eq!(rows.len(), 200);
    assert_eq!(rows[0]["mergeKey"], format!("reply:{}", id(204)));
    assert_eq!(rows[199]["mergeKey"], format!("reply:{}", id(5)));
}

#[test]
fn ten_unexplained_misses_in_a_row_alarm_once() {
    let mut log = Log::new();
    let mut alarm = |row| log.push(row).unwrap().1;
    for _ in 0..9 {
        assert!(!alarm(miss()));
    }
    // A wanted refusal, or a turn nobody proved to be human, proves nothing.
    let mut group = miss();
    group.reason = Some(Reason::GroupChat);
    assert!(!alarm(group));
    let mut unproven = miss();
    unproven.human = false;
    assert!(!alarm(unproven));
    assert!(alarm(miss()));
    assert!(!alarm(miss()));
    let landed = row(Signal::Dispatch, "reply:ok", Outcome::Created, None);
    assert!(!alarm(landed));
    for _ in 0..9 {
        assert!(!alarm(miss()));
    }
    assert!(alarm(miss()));
}

#[test]
fn a_repeated_goal_report_is_one_decision() {
    let mut log = Log::new();
    let failed = |reason| row(Signal::Goal, "goal:g", Outcome::Rejected, Some(reason));
    let landed = |outcome| row(Signal::Goal, "goal:g", outcome, None);
    assert!(log.push(failed(Reason::SourceTurnMissing)).is_some());
    assert!(log.push(failed(Reason::SourceTurnMissing)).is_none());
    assert!(log.push(failed(Reason::OwnerMissing)).is_some());
    assert!(log.push(landed(Outcome::Created)).is_some());
    assert!(log.push(landed(Outcome::Attached)).is_none());
    assert!(log.push(failed(Reason::GoalInactive)).is_none());
    // Two requests are two decisions, whatever they have in common.
    assert!(log.push(miss()).is_some());
    assert!(log.push(miss()).is_some());
}

#[test]
fn prose_in_an_identity_or_an_error_never_reaches_a_row() {
    let secret = "请把 alice@example.org 的合同发给我";
    let mut source = trace(Signal::Dispatch, &format!("reply:{secret}"), Some("team"));
    source.session_id = Some(secret.into());
    source.turn_id = Some("x".repeat(129));
    let reason = Reason::from_error(secret, Reason::StoreError);
    let mut log = Log::new();
    log.push(Row::new(
        &source,
        Outcome::Failed,
        Some(reason),
        Some(secret),
    ));
    let report = log.report("team");
    let row = &report["decisions"][0];
    assert_eq!(row["reason"], "store_error");
    assert!(!report.to_string().contains("alice"));
}

#[test]
fn a_team_sees_only_its_own_rows() {
    let mut log = Log::new();
    for team in [Some("team"), Some("other"), None] {
        let source = trace(Signal::Dispatch, "reply:m", team);
        let reason = Some(Reason::NoTitle);
        log.push(Row::new(&source, Outcome::Rejected, reason, None));
    }
    let report = log.report("team");
    assert_eq!(report["decisions"].as_array().unwrap().len(), 1);
    assert_eq!(report["reasonCounts"], json!({"no_title":1}));
    assert_eq!(report["outcomeCounts"], json!({"rejected":1}));
    assert_eq!(report["unattributed"], 1);
    assert!(!report.to_string().contains("other"));
}

#[test]
fn an_ascii_secret_in_an_identity_never_reaches_a_row() {
    for secret in [
        "sk-live-secret123456",
        "Bearer.abc123",
        "ou_1234567890abcdef",
        "o9cq80xAbCdEf@im.wechat",
        "user@example.com",
        "alice",
        "emp-alice",
        "turn-sk-live-secret123456",
        "0123456789abcdef0123456789abcdef",
        "goal_0123456789abcdef-secret",
    ] {
        for key in [
            format!("reply:{secret}"),
            format!("goal:{secret}"),
            secret.into(),
        ] {
            let mut source = trace(Signal::Dispatch, &key, Some("team"));
            source.session_id = Some(secret.into());
            source.turn_id = Some(secret.into());
            let mut log = Log::new();
            let reason = Some(Reason::StoreError);
            // The log line is written from the row that `push` returns.
            let row = Row::new(&source, Outcome::Failed, reason, Some(secret));
            let (row, _) = log.push(row).unwrap();
            let line = serde_json::to_string(&row).unwrap();
            assert!(!line.contains(secret), "{line}");
            assert!(!log.report("team").to_string().contains(secret));
            // Rows about the same identity can still be matched to each other.
            assert_eq!(row.session_id, row.turn_id);
            assert_ne!(row.session_id, Some(opaque("someone-else")));
        }
    }
    let goal = format!("goal_{}", id(7).replace('-', ""));
    for host_minted in [id(7), goal] {
        assert_eq!(opaque(&host_minted), host_minted);
    }
}

#[test]
fn each_team_counts_its_own_misses() {
    let mut log = Log::new();
    let miss = |team| miss_in(team, Reason::SourceTurnMissing);
    for _ in 0..9 {
        assert!(!log.push(miss("a")).unwrap().1);
    }
    assert!(!log.push(miss("b")).unwrap().1);
    let landed = trace(Signal::Dispatch, "reply:ok", Some("b"));
    log.push(Row::new(&landed, Outcome::Created, None, None));
    assert!(!log.push(miss("b")).unwrap().1);
    assert_eq!(log.report("a")["consecutiveMisses"], 9);
    assert_eq!(log.report("b")["consecutiveMisses"], 1);
    assert_eq!(log.report("c")["consecutiveMisses"], 0);
    assert!(log.push(miss("a")).unwrap().1);
    assert_eq!(log.report("a")["consecutiveMisses"], 10);
    assert_eq!(log.report("b")["consecutiveMisses"], 1);
}

#[test]
fn a_refusal_the_rules_ask_for_is_not_a_miss() {
    for reason in [
        Reason::ScheduledSession,
        Reason::FreshSession,
        Reason::GroupChat,
        Reason::CrossTeam,
        Reason::AutomationTurn,
        Reason::InternalReceipt,
        Reason::SourceSuppressed,
        Reason::SourceArchived,
        Reason::SourceExpired,
    ] {
        let mut log = Log::new();
        for _ in 0..ALARM_AFTER {
            assert!(!log.push(miss_in("team", reason)).unwrap().1, "{reason:?}");
        }
        assert_eq!(log.report("team")["consecutiveMisses"], 0, "{reason:?}");
    }
}

#[test]
fn the_miss_counts_stay_bounded() {
    let mut log = Log::new();
    for i in 0..=TEAMS {
        log.push(miss_in(&id(i as u32), Reason::StoreError));
    }
    assert_eq!(log.misses.len(), TEAMS);
    assert_eq!(log.misses(Some(&id(0))), 0);
    assert_eq!(log.misses(Some(&id(TEAMS as u32))), 1);
}

#[test]
fn a_standalone_session_is_a_legitimate_target() {
    for reason in [Reason::TargetUnregistered, Reason::OwnerMissing] {
        let mut log = Log::new();
        for _ in 0..ALARM_AFTER {
            assert!(!log.push(miss_in("team", reason)).unwrap().1, "{reason:?}");
        }
        let report = log.report("team");
        assert_eq!(report["consecutiveMisses"], 0, "{reason:?}");
        assert_eq!(report["reasonCounts"][code(&reason)], ALARM_AFTER);
    }
}

#[test]
fn ambiguous_merge_is_a_landed_decision_without_raw_evidence() {
    let source = trace(
        Signal::Dispatch,
        "artifact:workspace/1222-private/secret.html",
        Some("team"),
    );
    let entry = Row::new(
        &source,
        Outcome::Suggested,
        Some(Reason::AmbiguousMerge),
        Some(&id(1)),
    );
    assert!(entry.landed());
    let value = json!(entry);
    assert_eq!(value["outcome"], "suggested");
    assert_eq!(value["reason"], "ambiguous_merge");
    assert!(value["matterId"].is_string());
    assert!(value["mergeKey"].as_str().unwrap().starts_with("artifact:"));
    assert!(!value.to_string().contains("private"));
}
