use super::*;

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
        let key = format!("reply:{i}");
        log.push(row(Signal::Dispatch, &key, Outcome::Created, None));
    }
    let report = log.report("team");
    let rows = report["decisions"].as_array().unwrap();
    assert_eq!(rows.len(), 200);
    assert_eq!(rows[0]["mergeKey"], "reply:204");
    assert_eq!(rows[199]["mergeKey"], "reply:5");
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
    for key in ["mergeKey", "sessionId", "turnId", "matterId"] {
        assert_eq!(row[key], "invalid", "{key}");
    }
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
