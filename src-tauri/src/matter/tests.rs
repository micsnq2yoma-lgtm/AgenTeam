use super::*;
use serde_json::json;
use std::{fs, sync::Arc};

fn create() -> Value {
    json!({"expectedRevision":0, "title":"report", "teamId":"team", "workspaceId":"ws",
           "ownerEmployeeId":"owner", "sourceAnchor":{"sessionId":"s","messageId":"u","turnId":"t",
           "channelKind":"desktop","quote":"report"}})
}

fn fixture() -> (tempfile::TempDir, MatterStore) {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("sessions")).unwrap();
    fs::write(
        dir.path().join("sessions/s.jsonl"),
        r#"{"id":"u","role":"user","turnId":"t","content":"write a report"}"#,
    )
    .unwrap();
    let store = MatterStore::open(dir.path()).unwrap();
    (dir, store)
}

fn agent() -> Caller {
    Caller {
        delegated: false,
        bound_only: false,
        employee_ids: vec![],
        watcher: None,
        actor_session_id: "s".into(),
        actor_turn_id: "t".into(),
        session_id: "s".into(),
        turn_id: "t".into(),
        team_id: "team".into(),
        channel_kind: "desktop".into(),
        generation: 1,
    }
}

#[test]
fn durable_revision_locks_undo_and_suppression() {
    let (dir, store) = fixture();
    let a = agent();
    let mut forged = create();
    forged["sourceAnchor"]["quote"] = json!("invented");
    assert!(store.execute("create", forged, Some(&a)).is_err());
    let item = store.execute("create", create(), Some(&a)).unwrap();
    let id = &item["id"];
    assert_eq!(item["confidenceTier"], "candidate");
    let snapshot = dir.path().join("matters/snapshot.json");
    let old = fs::read(&snapshot).unwrap();
    let patch = json!({"id":id,"expectedRevision":1,"patch":{"title":"locked"}});
    store.execute("update", patch.clone(), None).unwrap();
    drop(store);
    fs::write(snapshot, old).unwrap();
    let store = MatterStore::open(dir.path()).unwrap();
    assert!(store.execute("update", patch, None).is_err());
    assert!(store
        .execute(
            "update",
            json!({"id":id,"expectedRevision":2,"patch":{"title":"agent"}}),
            Some(&a)
        )
        .is_err());
    store
        .execute(
            "update",
            json!({"id":id,"expectedRevision":2,"patch":{"progressSummary":"later"}}),
            Some(&a),
        )
        .unwrap();
    let restored = store
        .execute(
            "undo",
            json!({"id":id,"expectedRevision":3,"targetRevision":2}),
            None,
        )
        .unwrap();
    assert_eq!(restored["title"], "report");
    assert_eq!(restored["progressSummary"], "later");
    store
        .execute(
            "update",
            json!({"id":id,"expectedRevision":4,"patch":{"progressSummary":"manual"}}),
            None,
        )
        .unwrap();
    assert!(store
        .execute(
            "undo",
            json!({"id":id,"expectedRevision":5,"targetRevision":3}),
            None
        )
        .unwrap_err()
        .contains("progressSummary"));
}

#[test]
fn undo_create_suppresses_recreation_across_restart() {
    let (dir, store) = fixture();
    let item = store.execute("create", create(), None).unwrap();
    store
        .execute(
            "undo",
            json!({"id":item["id"],"expectedRevision":1,"targetRevision":1}),
            None,
        )
        .unwrap();
    drop(store);
    let store = MatterStore::open(dir.path()).unwrap();
    assert!(store.execute("create", create(), Some(&agent())).is_err());
    assert_eq!(store.execute("list", json!({}), None).unwrap(), json!([]));
}

#[test]
fn require_all_real_artifacts_and_acceptance_then_preserve_history() {
    let (dir, store) = fixture();
    let mut request = create();
    request["requireHumanAcceptance"] = json!(true);
    let item = store.execute("create", request, None).unwrap();
    let id = &item["id"];
    let path = dir.path().join("report.txt");
    let deliver = |rev| store.execute("deliver", json!({"id":id,"expectedRevision":rev}), None);
    let attach = |kind: &str, path: &str| {
        store.execute(
            "add-deliverable",
            json!({
                "id":id,"expectedRevision":1,"deliverable":{"id":"d","label":"report",
                "pathOrUrl":path,"kind":kind,"required":true,"version":1}
            }),
            None,
        )
    };
    assert!(deliver(1).is_err());
    assert!(attach("url", "javascript:run()").is_err());
    assert!(attach("local_file", path.to_str().unwrap()).is_err());
    fs::write(&path, "").unwrap();
    assert!(attach("image", path.to_str().unwrap()).is_err());
    for ext in ["EXE", "cmd", "ps1", "msi", "bat", "vbs"] {
        let p = path.with_extension(ext);
        fs::write(&p, "content").unwrap();
        assert!(attach("local_file", p.to_str().unwrap()).is_err());
    }
    fs::write(&path, "done").unwrap();
    let row = attach("local_file", path.to_str().unwrap()).unwrap();
    assert_eq!(row["deliverables"][0]["verifiedSizeBytes"], 4);
    assert!(deliver(2).is_err());
    assert_eq!(row["awaitingAcceptance"], true);
    let snooze = store
        .execute(
            "snooze",
            json!({"id":id,"expectedRevision":2,"snoozedUntilMs":now()+60000}),
            None,
        )
        .unwrap();
    assert!(snooze["snoozedUntilMs"].is_number());
    store
        .execute("accept", json!({"id":id,"expectedRevision":3}), None)
        .map(|r| assert!(r["snoozedUntilMs"].is_null()))
        .unwrap();
    assert_eq!(deliver(4).unwrap()["status"], "delivered");
    fs::remove_file(path).unwrap();
    let row = store.execute("get", json!({"id":id}), None).unwrap();
    assert_eq!(row["status"], "delivered");
    assert_eq!(row["deliverables"][0]["verificationStatus"], "unavailable");
    assert_eq!(row["deliverables"][0]["verifiedSizeBytes"], 4);
    store
        .execute("archive", json!({"id":id,"expectedRevision":5}), None)
        .unwrap();
    drop(store);
    assert_eq!(
        MatterStore::open(dir.path())
            .unwrap()
            .execute("get", json!({"id":id}), None)
            .unwrap()["status"],
        "archived"
    );
}

#[test]
fn concurrent_claim_has_one_winner_and_confirmation_clears_badge() {
    let (_dir, store) = fixture();
    let store = Arc::new(store);
    let item = store.execute("create", create(), None).unwrap();
    let id = item["id"].as_str().unwrap();
    store.execute("ask-decision", json!({"id":id,"expectedRevision":1,"decision":{
        "decisionId":"d","kind":"business_choice","prompt":"approve?","options":["yes","no"],
        "sourceSessionId":"s","sourceGeneration":1,"sourceTurnId":"t","requestId":"req"
    }}),None).unwrap();
    let wins = std::thread::scope(|s| {
        let handles: Vec<_> = ["im", "desktop"]
            .into_iter()
            .map(|action| {
                let store = store.clone();
                s.spawn(move || {
                    store
                        .claim_decision(id, "d", 2, action, "yes")
                        .ok()
                        .map(|_| action)
                })
            })
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(wins.len(), 1);
    let claimed = store.claim_decision(id, "d", 2, wins[0], "yes").unwrap();
    assert_eq!(claimed["revision"], 3);
    let current = store.execute("get", json!({"id":id}), None).unwrap();
    assert_eq!(current["status"], "needs_me");
    assert_eq!(current["decisions"][0]["status"], "confirming");
    assert!(store.confirm_decision_delivery(id, "d", "wrong").is_err());
    let resolved = store.confirm_decision_delivery(id, "d", wins[0]).unwrap();
    assert_eq!(resolved["status"], "in_progress");
    assert_eq!(resolved["decisions"][0]["status"], "resolved");
    assert_eq!(
        store.claim_decision(id, "d", 2, wins[0], "yes").unwrap(),
        claimed
    );
}

#[test]
fn optional_verified_file_cannot_substitute_for_required_unverified_link() {
    let (dir, store) = fixture();
    let item = store.execute("create", create(), None).unwrap();
    let id = &item["id"];
    let file = dir.path().join("readme.txt");
    fs::write(&file, "ok").unwrap();
    store.execute("add-deliverable",json!({"id":id,"expectedRevision":1,"deliverable":{
        "id":"file","kind":"local_file","label":"report","pathOrUrl":file,"version":1,"required":false
    }}),None).unwrap();
    let link = store.execute("add-deliverable",json!({"id":id,"expectedRevision":2,"deliverable":{
        "id":"pr","kind":"pr","label":"PR","pathOrUrl":"https://example.org/pr","version":1,"required":true
    }}),None).unwrap();
    assert_eq!(link["deliverables"][1]["verificationStatus"], "attached");
    assert!(store
        .execute("deliver", json!({"id":id,"expectedRevision":3}), None)
        .is_err());
    assert_eq!(
        store.execute("get", json!({"id":id}), None).unwrap()["status"],
        "in_progress"
    );
    assert!(store.execute("add-deliverable",json!({"id":id,"expectedRevision":3,"deliverable":{
        "id":"pr","kind":"url","label":"PR","pathOrUrl":"https://example.org/pr","version":2,"required":false
    }}),None).is_err());
}

#[test]
fn candidates_never_raise_badges_and_claimed_evidence_survives_restart() {
    let (dir, store) = fixture();
    let caller = agent();
    let mut request = create();
    request["confidenceTier"] = json!("confirmed");
    assert!(store.execute("create", request, Some(&caller)).is_err());
    let item = store.execute("create", create(), Some(&caller)).unwrap();
    assert_eq!(
        item["expiresAtMs"].as_i64().unwrap() - item["createdAtMs"].as_i64().unwrap(),
        2 * 3_600_000
    );
    let id = &item["id"];
    let pending = store
        .execute(
            "ask-decision",
            json!({"id":id,"expectedRevision":1,"decision":{
                "decisionId":"d","kind":"external_action","prompt":"send?","options":[],
                "sourceSessionId":"s","sourceGeneration":1,"sourceTurnId":"t","requestId":"q"
            }}),
            Some(&caller),
        )
        .unwrap();
    assert_eq!(pending["status"], "in_progress");
    assert!(store
        .claim_decision(id.as_str().unwrap(), "d", 2, "action", "yes")
        .is_err());
    let approved = store
        .execute("confirm", json!({"id":id,"expectedRevision":2}), None)
        .unwrap();
    assert_eq!(approved["status"], "needs_me");
    let receipt = store
        .claim_decision(id.as_str().unwrap(), "d", 3, "action", "yes")
        .unwrap();
    drop(store);
    let reopened = MatterStore::open(dir.path()).unwrap();
    assert_eq!(
        reopened
            .claim_decision(id.as_str().unwrap(), "d", 3, "action", "yes")
            .unwrap(),
        receipt
    );
}

#[test]
fn v2_source_and_decision_bind_to_host_identity() {
    let (dir, store) = fixture();
    let transcript: Value = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/session-transcript-v2.json"
    ))
    .unwrap();
    fs::create_dir(dir.path().join("sessions-v2")).unwrap();
    fs::write(
        dir.path().join("sessions-v2/fixture-session.jsonl"),
        transcript["cases"][0]["wire"].as_str().unwrap(),
    )
    .unwrap();
    let caller = Caller {
        session_id: "fixture-session".into(),
        turn_id: "t1".into(),
        ..agent()
    };
    let mut request = create();
    let mut minimal = json!({"title":"proposal"});
    lifecycle::prepare(dir.path(), &caller, &mut minimal, None, None).unwrap();
    assert_eq!(minimal["sourceAnchor"]["quote"], "第一条问题🙂");
    assert_eq!(minimal["sourceAnchor"]["messageId"], "u1");
    request["sourceAnchor"] = json!({"quote":"第一条问题"});
    let row = store.execute("create", request, Some(&caller)).unwrap();
    assert_eq!(row["sourceAnchor"]["messageId"], "u1");
    let mut ask = json!({"id":row["id"], "expectedRevision":1,"decision":{
        "kind":"business_choice","options":[],"prompt":"send?","decisionId":"d","requestId":"q"
    }});
    ask["decision"]["sourceGeneration"] = json!(44);
    assert!(store
        .execute("ask-decision", ask.clone(), Some(&caller))
        .is_err());
    ask["decision"]
        .as_object_mut()
        .unwrap()
        .remove("sourceGeneration");
    let row = store.execute("ask-decision", ask, Some(&caller)).unwrap();
    assert_eq!(row["decisions"][0]["sourceGeneration"], 1);
    assert_eq!(row["decisions"][0]["sourceSessionId"], "s");
    assert_eq!(row["decisions"][0]["sourceTurnId"], "t");
}

#[test]
fn manual_evidence_cannot_be_replaced_by_a_newer_agent_version() {
    let (_dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let mut input = json!({"id":row["id"],"expectedRevision":1,"deliverable":{
        "id":"report","kind":"url","version":1,"required":true,
        "label":"report","pathOrUrl":"https://example.org/report"
    }});
    store
        .execute("add-deliverable", input.clone(), None)
        .unwrap();
    input["expectedRevision"] = json!(2);
    input["deliverable"]["version"] = json!(2);
    input["deliverable"]["pathOrUrl"] = json!("https://example.org/different");
    assert!(store
        .execute("add-deliverable", input, Some(&agent()))
        .is_err());
}

#[test]
fn only_desktop_can_dismiss_an_unclaimed_decision() {
    let (_dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let id = &row["id"];
    store
        .execute(
            "ask-decision",
            json!({"id":id,"expectedRevision":1,"decision":{
                "kind":"approval","decisionId":"d","prompt":"approve?","options":[],
                "sourceSessionId":"s","sourceTurnId":"t","sourceGeneration":1,"requestId":"r"
            }}),
            None,
        )
        .unwrap();
    let input = json!({"id":id,"decisionId":"d","expectedRevision":2});
    assert!(store
        .execute("dismiss", input.clone(), Some(&agent()))
        .is_err());
    let dismissed = store.execute("dismiss", input, None).unwrap();
    assert_eq!(dismissed["status"], "in_progress");
    assert_eq!(dismissed["decisions"][0]["status"], "dismissed");
}

#[test]
fn runtime_event_persists_needs_me_across_restart() {
    let (dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let mut input: Value =
        serde_json::from_str(include_str!("../../../src/shared/fixtures/matter-e3.json")).unwrap();
    input["id"] = row["id"].clone();
    let caller = Caller {
        actor_turn_id: "turn-live".into(),
        turn_id: "turn-live".into(),
        generation: 7,
        ..agent()
    };
    store.execute("ask-decision", input, Some(&caller)).unwrap();
    drop(store);
    let reopened = MatterStore::open(dir.path()).unwrap();
    let rows = reopened.execute("list", json!({}), None).unwrap();
    assert_eq!(rows[0]["status"], "needs_me");
    assert_eq!(rows[0]["decisions"][0]["requestId"], "q");
    assert_eq!(rows[0]["decisions"][0]["status"], "pending");
}

#[test]
fn wait_replay_and_aba() {
    let (_dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let id = &row["id"];
    let set = |rev| {
        store.execute("wait-set",json!({"id":id,"expectedRevision":rev,"waitKey":"ci","kind":"external","ref":"build","reason":"CI"}),None).unwrap()
    };
    let first = set(1);
    assert_eq!(set(2)["revision"], 2);
    assert!(store.goal_waiting("s", "t").unwrap());
    assert!(!store.goal_waiting("s", "other").unwrap());
    assert!(!store.goal_waiting("other", "t").unwrap());
    let callback = |added, outcome: &str| {
        store.execute("wait-clear",json!({"id":id,"expectedRevision":2,"waitKey":"ci","waitId":first["externalWaits"][0]["waitId"],"callback":{"teamId":"team","workspaceId":"ws","matterId":id,"addedRevision":added,"sourceRevision":2,"outcome":outcome}}),None)
    };
    assert!(callback(1, "completed").is_err());
    assert!(callback(2, "revoked").is_err());
    assert!(store
        .execute("deliver", json!({"id":id,"expectedRevision":2}), None)
        .unwrap_err()
        .contains("wait"));
    let clear = |rev| {
        store.execute("wait-clear",json!({"id":id,"expectedRevision":rev,"waitKey":"ci","waitId":first["externalWaits"][0]["waitId"]}),None).unwrap()
    };
    clear(2);
    assert!(!store.goal_waiting("s", "t").unwrap());
    assert_eq!(clear(3)["revision"], 3);
    let next = set(3);
    assert_eq!(clear(4)["externalWaits"], next["externalWaits"]);
    assert_eq!(next["externalWaits"][0]["addedRevision"], 4);
    let end = store
        .execute("archive", json!({"id":id,"expectedRevision":4}), None)
        .unwrap();
    assert_eq!(end["externalWaits"], json!([]));
}

#[test]
fn confirmed_scope_and_legacy_snapshot() {
    let (_dir, store) = fixture();
    let value = store.execute("create", create(), None).unwrap();
    let id = value["id"].as_str().unwrap();
    let mut row = store.lock().unwrap().get(id).unwrap();
    let mut legacy = serde_json::to_value(&row).unwrap();
    legacy.as_object_mut().unwrap().remove("externalWaits");
    legacy.as_object_mut().unwrap().remove("snoozedUntilMs");
    let old: MatterRecord = serde_json::from_value(legacy).unwrap();
    assert!(old.external_waits.is_empty() && old.snoozed_until_ms.is_none());
    let mut actor = Caller {
        bound_only: true,
        actor_session_id: "other".into(),
        employee_ids: vec!["owner".into()],
        ..agent()
    };
    assert!(store.execute("create", create(), Some(&actor)).is_err());
    let patch = json!({"id":id,"expectedRevision":1,"patch":{"title":"changed"}});
    store.execute("update", patch, Some(&actor)).unwrap();
    actor.team_id = "wrong".into();
    assert!(!row.visible(Some(&actor)));
    actor.team_id = "team".into();
    actor.employee_ids.clear();
    assert!(!row.visible(Some(&actor)));
    row.watcher_generations.insert("task".into(), 3);
    actor.watcher = Some(WatcherGrant {
        task_id: "task".into(),
        workspace: "ws".into(),
        generation: 3,
        parents: vec![id.into()],
    });
    assert!(row.visible(Some(&actor)));
    row.watcher_generations.insert("task".into(), 4);
    assert!(!row.visible(Some(&actor)));
    actor.watcher = None;
    row.participant_employee_ids.push("p".into());
    actor.employee_ids.push("p".into());
    assert!(row.visible(Some(&actor)));
    row.confidence_tier = Confidence::Candidate;
    assert!(!row.visible(Some(&actor)));
}

#[test]
fn snooze_requires_desktop_and_new_decision_invalidates_it() {
    let (_dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let id = &row["id"];
    let ask = |rev, key: &str| {
        store.execute("ask-decision",json!({"id":id,"expectedRevision":rev,"decision":{
 "kind":"approval","decisionId":key,"prompt":"approve?","options":[],"sourceSessionId":"s","sourceTurnId":"t","sourceGeneration":1,"requestId":key}}),None).unwrap()
    };
    ask(1, "d1");
    let input = json!({"id":id,"expectedRevision":2,"snoozedUntilMs":now()+60000});
    assert!(store
        .execute("snooze", input.clone(), Some(&agent()))
        .is_err());
    assert!(store.execute("snooze", input, None).unwrap()["snoozedUntilMs"].is_number());
    assert!(ask(3, "d2")["snoozedUntilMs"].is_null());
}

#[test]
fn acceptance_rechecks_required_files_and_version() {
    let (dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let id = &row["id"];
    let path = dir.path().join("evidence.txt");
    let attach = |rev, v| {
        store.execute("add-deliverable",json!({"id":id,"expectedRevision":rev,"deliverable":{"id":"file","kind":"local_file","pathOrUrl":path,"required":true,"label":"File","version":v}}),None).unwrap()
    };
    fs::write(&path, "ok").unwrap();
    attach(1, 1);
    fs::remove_file(&path).unwrap();
    let accept = json!({"id":id,"expectedRevision":2});
    assert!(store.execute("accept", accept.clone(), None).is_err());
    fs::write(&path, "ok").unwrap();
    assert!(store.execute("accept", accept, None).unwrap()["acceptedAtMs"].is_number());
    assert!(attach(3, 2)["acceptedAtMs"].is_null());
}

#[test]
fn old_deadline_cannot_release_redeclared_time_wait() {
    let (_dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let id = &row["id"];
    let at = now() + 60000;
    let declare = |rev| {
        store.execute("wait-set",json!({"id":id,"expectedRevision":rev,"waitKey":"retry","kind":"time","ref":"clock","reason":"retry","notBeforeMs":at}),None).unwrap()
    };
    declare(1);
    let old = store.next_deadline().unwrap().unwrap();
    store
        .execute(
            "wait-clear",
            json!({"id":id,"expectedRevision":2,"waitKey":"retry"}),
            None,
        )
        .unwrap();
    declare(3);
    assert!(!store.expire(&old, at).unwrap());
    let live = store.next_deadline().unwrap().unwrap();
    assert!(!store.expire(&live, at - 1).unwrap());
    assert!(store.expire(&live, at).unwrap());
    assert!(!store.expire(&live, at).unwrap());
    assert_eq!(
        store.execute("get", json!({"id":id}), None).unwrap()["revision"],
        5
    );
}

#[test]
fn desktop_commit_invalidates_but_reads_do_not() {
    let (_dir, store) = fixture();
    let seq = || store.lock().unwrap().snapshot.sequence;
    let before = seq();
    store.execute("create", create(), None).unwrap();
    let mut events = 0;
    ipc::notify_commit(before, seq(), || events += 1);
    let before = seq();
    store.execute("list", json!({}), None).unwrap();
    ipc::notify_commit(before, seq(), || events += 1);
    assert_eq!(events, 1);
}

#[test]
fn interaction_outcomes_require_exact_identity_and_never_steal_claims() {
    let (_dir, store) = fixture();
    let item = store.execute("create", create(), None).unwrap();
    let id = &item["id"];
    let caller = agent();
    store.execute("ask-decision",json!({"id":id,"expectedRevision":1,"decision":{
        "decisionId":"e3-q","kind":"runtime_question","prompt":"choose","options":[],"requestId":"q"
    }}),Some(&caller)).unwrap();
    let apply = |kind, outcome| store.reconcile(&caller, "q", kind, outcome).unwrap();
    for outcome in ["cancelled", "interrupted"] {
        apply("ask-user-question", outcome);
    }
    apply("permission", "answered");
    assert_eq!(
        store.execute("get", json!({"id":id}), None).unwrap()["revision"],
        2
    );
    store
        .claim_decision(id.as_str().unwrap(), "e3-q", 2, "action", "choice")
        .unwrap();
    apply("ask-user-question", "answered");
    assert_eq!(
        store.execute("get", json!({"id":id}), None).unwrap()["decisions"][0]["status"],
        "confirming"
    );
    store
        .confirm_decision_delivery(id.as_str().unwrap(), "e3-q", "action")
        .unwrap();
    for (rev, outcome, status) in [(4, "answered", "resolved"), (6, "denied", "dismissed")] {
        let key = format!("q{rev}");
        store.execute("ask-decision",json!({"id":id,"expectedRevision":rev,"decision":{
            "decisionId":format!("e3-{key}"),"kind":"runtime_question","prompt":"choose","options":[],"requestId":key
        }}),Some(&caller)).unwrap();
        store
            .reconcile(&caller, &key, "ask-user-question", outcome)
            .unwrap();
        let row = store.execute("get", json!({"id":id}), None).unwrap();
        assert_eq!(
            row["decisions"].as_array().unwrap().last().unwrap()["status"],
            status
        );
    }
}

fn artifact_fixture() -> (tempfile::TempDir, MatterStore, Value) {
    let (dir, store) = fixture();
    let row = store.execute("create", create(), None).unwrap();
    let path = dir.path().join("draft.md");
    fs::write(&path, "one\ntwo").unwrap();
    let saved=store.execute("add-deliverable",json!({"id":row["id"],"expectedRevision":1,"deliverable":{"id":"d","label":"draft","kind":"local_file","required":true,"version":1,"pathOrUrl":path}}),None).unwrap();
    (dir, store, saved)
}

fn artifact(store: &MatterStore, row: &Value, mut data: Value) -> Result<Value, String> {
    let item = &row["deliverables"][0];
    data["deliverableId"] = json!("d");
    data["version"] = item["version"].clone();
    data["sha256"] = item["sha256"].clone();
    store.execute(
        "update",
        json!({"id":row["id"],"expectedRevision":row["revision"],"artifact":data}),
        None,
    )
}

#[test]
fn artifact_equal_length_edit_invalidates_acceptance_and_preserves_comments() {
    let (dir, store, row) = artifact_fixture();
    assert_eq!(
        row["deliverables"][0]["sha256"].as_str().map(str::len),
        Some(64)
    );
    let noted = artifact(
        &store,
        &row,
        json!({"op":"comment","excerpt":"two","startLine":2,"endLine":2,"body":"change"}),
    )
    .unwrap();
    let resolved = artifact(
        &store,
        &noted,
        json!({"op":"resolve","commentId":noted["deliverables"][0]["comments"][0]["id"]}),
    )
    .unwrap();
    let accepted = store
        .execute(
            "accept",
            json!({"id":row["id"],"expectedRevision":resolved["revision"]}),
            None,
        )
        .unwrap();
    fs::write(dir.path().join("draft.md"), "one\nsix").unwrap();
    assert!(store
        .execute(
            "deliver",
            json!({"id":row["id"],"expectedRevision":accepted["revision"]}),
            None
        )
        .is_err());
    let stale = store.execute("get", json!({"id":row["id"]}), None).unwrap();
    assert_eq!(stale["deliverables"][0]["stale"], true);
    assert!(stale["acceptedAtMs"].is_null());
    let new = artifact(&store, &stale, json!({"op":"refresh"})).unwrap();
    assert!(artifact(&store, &stale, json!({"op":"refresh"})).is_err());
    assert_eq!(new["deliverables"][0]["version"], 2);
    assert_eq!(new["deliverables"][0]["comments"][0]["status"], "resolved");
    let diff = artifact(&store, &new, json!({"op":"diff","from":1,"to":2})).unwrap();
    assert_eq!(diff["diff"], " one\n-two\n+six");
}

#[test]
fn artifact_sealed_revision_and_gate() {
    let (_dir, store, row) = artifact_fixture();
    let gated = artifact(&store, &row, json!({"op":"gate","enabled":true})).unwrap();
    let deliver = |r: &Value| {
        store.execute(
            "deliver",
            json!({"id":r["id"],"expectedRevision":r["revision"]}),
            None,
        )
    };
    assert!(deliver(&gated).is_err());
    assert!(artifact(
        &store,
        &gated,
        json!({"op":"collect","verdict":"PASS","isolationMode":"host_isolated_blind"})
    )
    .is_err());
    let off = artifact(&store, &gated, json!({"op":"gate","enabled":false})).unwrap();
    let sealed = deliver(&off).unwrap();
    assert!(artifact(&store, &sealed, json!({"op":"refresh"})).is_err());
    let draft = artifact(&store, &sealed, json!({"op":"revise"})).unwrap();
    assert_ne!(draft["id"], sealed["id"]);
    assert_eq!(
        store.execute("create", create(), None).unwrap()["id"],
        sealed["id"]
    );
    assert_eq!(draft["revisionOfMatterId"], sealed["id"]);
    assert_eq!(draft["status"], "in_progress");
    assert_eq!(
        store.execute("get", json!({"id":row["id"]}), None).unwrap()["status"],
        "delivered"
    );
}

#[test]
fn host_collects_one_matching_review_and_rejects_replays_and_swaps() {
    for swap in [false, true] {
        let (dir, store, row) = artifact_fixture();
        let root = dir.path();
        let gated = artifact(&store, &row, json!({"op":"gate","enabled":true})).unwrap();
        let member = |team: &str, session: &str| {
            fs::write(root.join("employees.json"),json!({"employees":[{"id":"checker","teamAgentId":team,"activeSessionId":session,"name":"Checker","createdAt":"a","updatedAt":"b"}]}).to_string()).unwrap()
        };
        let request = || {
            artifact(
                &store,
                &gated,
                json!({"op":"request","employeeId":"checker"}),
            )
        };
        member("other", "checker-session");
        assert!(request().is_err());
        member("team", "s");
        assert!(request().is_err());
        member("team", "checker-session");
        fs::write(
            root.join("sessions.json"),
            r#"[{"id":"checker-session","source":"group"}]"#,
        )
        .unwrap();
        assert!(request().is_err());
        fs::write(root.join("sessions.json"), "[]").unwrap();
        let pending = request().unwrap();
        let mut answer = pending["dispatch"]["payload"].clone();
        let collect = json!({"op":"collect","requestId":answer["requestId"],"isolationMode":"host_isolated_blind"});
        let save = |a: &Value| {
            fs::write(root.join("sessions/checker-session.jsonl"),json!({"id":"r","role":"assistant","usage":{"modelUsage":{"m":{}}},"content":a.to_string()}).to_string()).unwrap()
        };
        answer["verdict"] = json!("PASS");
        answer["summary"] = json!("checked");
        let mut wrong = answer.clone();
        wrong["sha256"] = json!("bad");
        save(&wrong);
        assert!(artifact(&store, &pending, collect.clone()).is_err());
        save(&answer);
        let set_time = |t: Value| {
            store
                .lock()
                .unwrap()
                .snapshot
                .records
                .get_mut(row["id"].as_str().unwrap())
                .unwrap()
                .deliverables[0]
                .pending_review
                .as_mut()
                .unwrap()["requestedAt"] = t
        };
        set_time(json!(0));
        assert!(artifact(&store, &pending, collect.clone()).is_err());
        set_time(json!(now()));
        let signed = artifact(&store, &pending, collect.clone()).unwrap();
        let review = &signed["deliverables"][0]["reviews"][0];
        assert_eq!(review["isolationMode"], "independent_review");
        assert_eq!(review["reviewerModel"], "m");
        assert!(artifact(&store, &signed, collect).is_err());
        if swap {
            fs::write(root.join("draft.md"), "one\nsix").unwrap();
        }
        let result = store.execute(
            "deliver",
            json!({"id":row["id"],"expectedRevision":signed["revision"]}),
            None,
        );
        if swap {
            assert!(result.is_err());
            let stale = store.execute("get", json!({"id":row["id"]}), None).unwrap();
            assert_eq!(stale["deliverables"][0]["reviews"][0]["stale"], true);
        } else {
            assert_eq!(result.unwrap()["status"], "delivered");
        }
    }
}

#[test]
fn artifact_management_access_and_snapshot_limits() {
    let (dir, store, row) = artifact_fixture();
    let update = |c: &Caller| {
        store.execute("update",json!({"id":row["id"],"expectedRevision":row["revision"],"artifact":{"op":"comment","deliverableId":"d","version":1,"sha256":row["deliverables"][0]["sha256"],"excerpt":"one","body":"change"}}),Some(c))
    };
    let mut wrong = agent();
    wrong.team_id = "other".into();
    assert_eq!(update(&wrong).unwrap_err(), "Matter not found");
    let mut group = agent();
    group.channel_kind = "im_group".into();
    assert_eq!(update(&group).unwrap_err(), "Matter not found");
    let noted = update(&agent()).unwrap();
    assert_eq!(noted["deliverables"][0]["comments"][0]["author"], "s");
    fs::write(dir.path().join("draft.md"), vec![b'a'; 65537]).unwrap();
    let large = artifact(&store, &noted, json!({"op":"refresh"})).unwrap();
    let version = &large["deliverables"][0]["versions"][1];
    assert_eq!(version["bytes"], 65537);
    assert_eq!(version["hasText"], false);
    assert!(artifact(&store, &large, json!({"op":"diff","from":1,"to":2})).is_err());
}

#[test]
fn wave1_root_survives_restart_and_never_authorizes_receipt_creation() {
    let (dir, store) = fixture();
    let item = store.execute("create", create(), Some(&agent())).unwrap();
    drop(store);
    let store = MatterStore::open(dir.path()).unwrap();
    let replay = store.execute("create", create(), Some(&agent())).unwrap();
    assert_eq!(item["id"], replay["id"]);
    let mut receipt = agent();
    receipt.bound_only = true;
    assert!(store.execute("create", create(), Some(&receipt)).is_err());
    assert!(store
        .execute("get", json!({"id":item["id"]}), Some(&receipt))
        .is_err());
}

#[test]
fn wave1_source_kinds_are_host_only() {
    let (_dir, store) = fixture();
    for kind in ["manual", "goal", "legacy_migration"] {
        let mut input = create();
        input["sourceAnchor"] = json!({"sourceKind":kind,"sessionId":"s","goalId":if kind=="goal"{Some("g")}else{None},"legacyId":if kind=="legacy_migration"{Some("old")}else{None}});
        assert!(store
            .execute("create", input.clone(), Some(&agent()))
            .is_err());
        let row = store.execute("create", input, None).unwrap();
        assert_eq!(row["sourceAnchor"]["sourceKind"], kind);
        assert_eq!(row["sourceAnchor"]["quote"], "");
    }
}

#[test]
fn wave1_host_lifecycle() {
    let (dir, store) = fixture();
    let mut input = create();
    input["sourceAnchor"]["goalId"] = json!("goal-1");
    let row = store
        .host_start(input.clone(), "goal:goal-1", "s")
        .unwrap()
        .0;
    assert_eq!(row["confidenceTier"], "candidate");
    assert!(row["expiresAtMs"].is_null());
    assert_eq!(row["hostGoalActive"], true);
    assert_eq!(row["hostAutoTitle"], true);
    drop(store);
    let store = MatterStore::open(dir.path()).unwrap();
    let end = now();
    store.host_finish("goal:goal-1", "s", true, end).unwrap();
    store
        .host_finish("goal:goal-1", "s", false, end + 100)
        .unwrap();
    let saved = store.execute("get", json!({"id":row["id"]}), None).unwrap();
    assert_eq!(saved["expiresAtMs"], end + 2 * 3_600_000i64);
    assert_eq!(saved["hostBlocked"], true);
    assert_eq!(saved["hostGoalActive"], false);
    store
        .execute(
            "archive",
            json!({"id":row["id"],"expectedRevision":saved["revision"]}),
            None,
        )
        .unwrap();
    assert!(store.host_start(input, "goal:goal-1", "s").is_err());
    assert!(store.execute("create", create(), Some(&agent())).is_err());
}

#[test]
fn wave1_delegation_scoped_expiry_is_not_renewed_by_replay() {
    let (_dir, store) = fixture();
    let item = store.host_start(create(), "reply:a", "child").unwrap().0;
    let second = store.host_start(create(), "reply:b", "child").unwrap().0;
    assert_eq!(item["id"], second["id"]);
    assert_eq!(second["pendingDelegations"], 2);
    assert_eq!(second["participantEmployeeIds"], json!([]));
    assert!(!store.host_finish("reply:a", "wrong", false, now()).unwrap());
    store.host_finish("reply:a", "child", false, now()).unwrap();
    let read = || store.execute("get", json!({"id":item["id"]}), None);
    assert!(read().unwrap()["expiresAtMs"].is_null());
    store
        .host_finish("reply:b", "child", false, now() - 8 * 86_400_000)
        .unwrap();
    store
        .host_settle(&receipt("child", &["b"]), now() - 8 * 86_400_000)
        .unwrap();
    assert!(read().is_err());
    assert!(store.host_start(create(), "reply:a", "child").is_err());
    assert_eq!(store.lock().unwrap().snapshot.records.len(), 1);
}

#[test]
fn wave1_private_root_remains_bound_without_persisting_live_grants() {
    let (dir, store) = fixture();
    fs::write(dir.path().join("sessions/s.jsonl"),json!({"id":"u","role":"user","turnId":"t","content":"write a report","metadata":{"source":"feishu_private"}}).to_string()).unwrap();
    let mut input = create();
    input["sourceAnchor"]["channelKind"] = json!("im_private");
    let row = store
        .host_start(input, "reply:private", "target")
        .unwrap()
        .0;
    drop(store);
    let reopened = MatterStore::open(dir.path()).unwrap();
    let item = reopened
        .execute("get", json!({"id":row["id"]}), None)
        .unwrap();
    assert_eq!(item["sourceAnchor"]["channelKind"], "im_private");
    assert_eq!(item["sourceAnchor"]["turnId"], "t");
    assert!(!reopened
        .host_finish("reply:private", "other", false, now())
        .unwrap());
    assert!(reopened
        .host_finish("reply:private", "target", false, now())
        .unwrap());
    assert_eq!(
        evidence::safe_excerpt("请帮我整理报告 https://example.org/?token=secret").as_deref(),
        Some("整理报告")
    );
}

#[test]
fn host_start_reports_what_the_store_actually_did() {
    use super::decision::{Outcome, Reason};
    let (dir, store) = fixture();
    let start = |key: &str| store.host_start(create(), key, "child");
    let refused = |key: &str| lifecycle::refusal(&start(key).unwrap_err());
    let (row, outcome, reason) = start("reply:a").unwrap();
    assert_eq!((outcome, reason), (Outcome::Created, None));
    let (_, outcome, reason) = start("reply:b").unwrap();
    assert_eq!((outcome, reason), (Outcome::Attached, None));
    let (row, outcome, reason) = {
        let again = start("reply:a").unwrap();
        assert_eq!(again.0["id"], row["id"]);
        again
    };
    assert_eq!(
        (outcome, reason),
        (Outcome::Attached, Some(Reason::AlreadyLinked))
    );
    store
        .execute(
            "archive",
            json!({"id":row["id"],"expectedRevision":row["revision"]}),
            None,
        )
        .unwrap();
    assert_eq!(
        refused("reply:c"),
        (Outcome::Rejected, Reason::SourceArchived)
    );
    drop(dir);
}

#[test]
fn an_undone_source_is_reported_as_suppressed() {
    use super::decision::{Outcome, Reason};
    let (_dir, store) = fixture();
    let item = store.execute("create", create(), None).unwrap();
    store
        .execute(
            "undo",
            json!({"id":item["id"],"expectedRevision":1,"targetRevision":1}),
            None,
        )
        .unwrap();
    let error = store.host_start(create(), "reply:a", "child").unwrap_err();
    assert_eq!(
        lifecycle::refusal(&error),
        (Outcome::Suppressed, Reason::SourceSuppressed)
    );
}

fn receipt(child: &str, requests: &[&str]) -> lifecycle::Chain {
    lifecycle::Chain {
        session: "s".into(),
        team: "team".into(),
        child: child.into(),
        requests: requests.iter().map(|id| id.to_string()).collect(),
    }
}

fn read(store: &MatterStore, id: &Value) -> Value {
    store.execute("get", json!({"id":id}), None).unwrap()
}

#[test]
fn a_chain_of_receipts_stays_on_one_card() {
    use super::decision::{Outcome, Reason};
    let (_dir, store) = fixture();
    let id = store.host_start(create(), "reply:dev", "dev").unwrap().0["id"].clone();
    store.host_settle(&receipt("dev", &["dev"]), now()).unwrap();
    // Development answers, its receipt asks for a review, which asks for a merge.
    for (done, child, next, target) in [
        ("dev", "dev", "review", "reviewer"),
        ("review", "reviewer", "merge", "merger"),
    ] {
        let at = now();
        store
            .host_finish(&format!("reply:{done}"), child, false, at)
            .unwrap();
        // The receipt turn is still running, so the work is not over yet.
        let open = store.lock().unwrap().get(id.as_str().unwrap()).unwrap();
        assert_eq!(open.host_trace.unwrap().ended, None);
        let (row, outcome, reason) = store
            .host_continue(&receipt(child, &[done]), &format!("reply:{next}"), target)
            .unwrap();
        assert_eq!((outcome, reason), (Outcome::Attached, None));
        assert_eq!(row["id"], id);
        assert!(row["expiresAtMs"].is_null());
        assert!(!store.host_settle(&receipt(child, &[done]), now()).unwrap());
    }
    let again = store.host_continue(&receipt("reviewer", &["review"]), "reply:merge", "merger");
    assert_eq!(again.unwrap().2, Some(Reason::AlreadyLinked));
    let end = now();
    store
        .host_finish("reply:merge", "merger", false, end)
        .unwrap();
    assert!(!store
        .host_settle(&receipt("merger", &["unrelated"]), end)
        .unwrap());
    assert!(store
        .host_settle(&receipt("merger", &["merge"]), end)
        .unwrap());
    assert!(!store
        .host_settle(&receipt("merger", &["merge"]), end)
        .unwrap());
    assert_eq!(read(&store, &id)["expiresAtMs"], end + 2 * 3_600_000);
    assert_eq!(store.lock().unwrap().snapshot.records.len(), 1);
}

#[test]
fn a_receipt_never_opens_or_borrows_a_card() {
    use super::decision::{Outcome, Reason};
    let (_dir, store) = fixture();
    let row = store.host_start(create(), "reply:a", "dev").unwrap().0;
    let refused = |chain: lifecycle::Chain| {
        let error = store
            .host_continue(&chain, "reply:next", "reviewer")
            .unwrap_err();
        lifecycle::refusal(&error)
    };
    let unknown = (Outcome::Rejected, Reason::InternalReceipt);
    assert_eq!(refused(receipt("dev", &["other"])), unknown);
    assert_eq!(refused(receipt("dev", &[])), unknown);
    assert_eq!(refused(receipt("stranger", &["a"])), unknown);
    let mut chain = receipt("dev", &["a"]);
    chain.team = "other".into();
    assert_eq!(refused(chain), unknown);
    let mut chain = receipt("dev", &["a"]);
    chain.session = "elsewhere".into();
    assert_eq!(refused(chain), unknown);
    store
        .execute(
            "archive",
            json!({"id":row["id"],"expectedRevision":row["revision"]}),
            None,
        )
        .unwrap();
    assert_eq!(
        refused(receipt("dev", &["a"])),
        (Outcome::Rejected, Reason::SourceArchived)
    );
    assert!(store.lock().unwrap().snapshot.records.is_empty());
}

#[test]
fn a_confirmed_matter_keeps_track_and_reopens() {
    use super::decision::Outcome;
    let (dir, store) = fixture();
    let row = store.host_start(create(), "reply:a", "dev").unwrap().0;
    let id = row["id"].clone();
    let row = store
        .execute(
            "confirm",
            json!({"id":id,"expectedRevision":row["revision"]}),
            None,
        )
        .unwrap();
    assert_eq!(row["confidenceTier"], "confirmed");
    let (row, outcome, _) = store.host_start(create(), "reply:b", "dev").unwrap();
    assert_eq!(outcome, Outcome::Attached);
    assert_eq!(row["pendingDelegations"], 2);
    for key in ["reply:a", "reply:b"] {
        store
            .host_finish(key, "dev", key == "reply:b", now())
            .unwrap();
    }
    assert!(store.host_settle(&receipt("dev", &["b"]), now()).unwrap());
    let done = read(&store, &id);
    assert_eq!(done["hostBlocked"], true);
    // A confirmed matter never expires, however its work ended.
    assert!(done["expiresAtMs"].is_null());
    drop(store);
    let store = MatterStore::open(dir.path()).unwrap();
    let chain = receipt("dev", &["b"]);
    let (row, ..) = store.host_continue(&chain, "reply:c", "dev").unwrap();
    assert_eq!(row["id"], id);
    assert_eq!(row["pendingDelegations"], 1);
    // The new work is a fresh attempt.
    assert_eq!(row["hostBlocked"], false);
    let live = store.lock().unwrap().get(id.as_str().unwrap()).unwrap();
    assert_eq!(live.host_trace.unwrap().ended, None);
}

#[test]
fn an_ended_candidate_reopens_without_a_red_dot() {
    let (_dir, store) = fixture();
    let id = store.host_start(create(), "reply:a", "dev").unwrap().0["id"].clone();
    let quiet = || {
        let row = read(&store, &id);
        assert_eq!(row["confidenceTier"], "candidate");
        assert_eq!(row["status"], "in_progress");
        assert_eq!(row["decisions"], json!([]));
        row
    };
    store.host_finish("reply:a", "dev", true, now()).unwrap();
    store.host_settle(&receipt("dev", &["a"]), now()).unwrap();
    assert!(quiet()["expiresAtMs"].is_number());
    let again = store.host_start(create(), "reply:b", "dev").unwrap().0;
    assert_eq!(again["id"], id);
    let row = quiet();
    assert!(row["expiresAtMs"].is_null());
    assert_eq!(row["pendingDelegations"], 1);
    assert_eq!(store.lock().unwrap().snapshot.records.len(), 1);
}

#[test]
fn a_store_written_before_this_version_still_opens() {
    let (dir, store) = fixture();
    let id = store.host_start(create(), "reply:a", "dev").unwrap().0["id"].clone();
    let id = id.as_str().unwrap();
    // Exactly what the previous version wrote.
    let old = json!({"pending":{},"finished":{"reply:a":"dev"},"ended":now(),
                     "blocked":false,"auto_title":true});
    let mut row = serde_json::to_value(store.lock().unwrap().get(id).unwrap()).unwrap();
    row["hostTrace"] = old.clone();
    row["revision"] = json!(2);
    drop(store);
    let wal = dir.path().join("matters/wal.jsonl");
    let snapshot = dir.path().join("matters/snapshot.json");
    let mut saved: Value = serde_json::from_slice(&fs::read(&snapshot).unwrap()).unwrap();
    saved["records"][id] = row.clone();
    fs::write(&snapshot, saved.to_string()).unwrap();
    let store = MatterStore::open(dir.path()).unwrap();
    let kept = store.lock().unwrap().get(id).unwrap();
    // Untouched records are written back the way they were read.
    assert_eq!(serde_json::to_value(&kept).unwrap()["hostTrace"], old);
    let chain = receipt("dev", &["a"]);
    let (row, ..) = store.host_continue(&chain, "reply:b", "dev").unwrap();
    assert_eq!(row["id"], id);
    drop(store);
    // The journal alone carries the change past a lost snapshot.
    assert!(wal.exists());
    fs::write(&snapshot, saved.to_string()).unwrap();
    let store = MatterStore::open(dir.path()).unwrap();
    assert_eq!(read(&store, &json!(id))["pendingDelegations"], 1);
}

#[test]
fn a_long_lived_matter_stays_small() {
    let (_dir, store) = fixture();
    let id = store.host_start(create(), "reply:0", "dev").unwrap().0["id"].clone();
    for n in 0..2100 {
        store
            .host_finish(&format!("reply:{n}"), "dev", false, now())
            .unwrap();
        let chain = receipt("dev", &[&n.to_string()]);
        store
            .host_continue(&chain, &format!("reply:{}", n + 1), "dev")
            .unwrap();
    }
    let row = store.lock().unwrap().get(id.as_str().unwrap()).unwrap();
    let trace = row.host_trace.unwrap();
    assert_eq!(trace.finished.len(), 2048);
    // The oldest go first, not the smallest.
    assert!(!trace.finished.contains_key("reply:0"));
    assert!(trace.finished.contains_key("reply:2099"));
}

#[test]
fn the_excerpt_is_what_the_person_wrote() {
    let excerpt = |text: &str| evidence::safe_excerpt(text);
    for wrapper in [
        "<system-reminder>\nnoise\n<HEARTBEAT>\nmore\n</HEARTBEAT>\n</system-reminder>",
        "<SYSTEM-REMINDER>noise</SYSTEM-REMINDER>",
        "<CHANNEL_CONTEXT version=\"1\">\nnoise\n</CHANNEL_CONTEXT>",
        "<agenteam-session-event type=\"send.result\">\nnoise\n</agenteam-session-event>",
        "<QUOTED_MESSAGE from=\"a\">\nnoise\n</QUOTED_MESSAGE>",
        "<task-notification>\nnoise\n</task-notification>",
    ] {
        for text in [
            format!("{wrapper}\n整理发布说明"),
            format!("整理发布说明\n{wrapper}"),
            format!("{wrapper}\n<user-request>\n整理发布说明\n</user-request>"),
        ] {
            assert_eq!(excerpt(&text).as_deref(), Some("整理发布说明"), "{text}");
        }
        assert_eq!(excerpt(wrapper), None, "{wrapper}");
    }
    // Cut off before its closing tag: nothing after it is the person's.
    assert_eq!(excerpt("<system-reminder>\nnoise\n整理发布说明"), None);
    assert_eq!(excerpt("- 整理发布说明").as_deref(), Some("整理发布说明"));
    assert_eq!(excerpt("write a < b report").as_deref(), Some("write a"));
}

#[test]
fn a_message_from_an_unnamed_channel_is_not_the_desktop() {
    use super::decision::{Outcome, Reason};
    let (dir, store) = fixture();
    let say = |metadata: Value| {
        let row = json!({"id":"u","role":"user","turnId":"t","content":"write a report",
                         "metadata":metadata});
        fs::write(dir.path().join("sessions/s.jsonl"), row.to_string()).unwrap();
    };
    let link = |row: Value| {
        fs::write(dir.path().join("sessions.json"), json!([row]).to_string()).unwrap();
    };
    let refused = || {
        let error = store.host_start(create(), "reply:a", "dev").unwrap_err();
        assert_eq!(
            lifecycle::refusal(&error),
            (Outcome::Rejected, Reason::ChannelUnverified)
        );
    };
    for metadata in [
        json!({"sourceId":"chat-1"}),
        json!({"senderName":"someone"}),
        json!({"source":"somewhere_new"}),
    ] {
        say(metadata);
        refused();
    }
    say(json!({}));
    for session in [
        json!({"id":"s","source":"weixin_private"}),
        json!({"id":"s","origin":{"kind":"agent-channel","surface":"channel_message"}}),
    ] {
        link(session);
        refused();
    }
    assert!(store.lock().unwrap().snapshot.records.is_empty());
    link(json!({"id":"s","origin":{"kind":"desktop"}}));
    store.host_start(create(), "reply:a", "dev").unwrap();
}

fn dispatch_sample(dir: &Path, store: &MatterStore, n: usize, body: &str) -> Value {
    use std::io::Write;
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(dir.join("sessions/s.jsonl"))
        .unwrap();
    let turn = format!("t{n}");
    let msg = format!("u{n}");
    writeln!(
        file,
        "\n{}",
        json!({"id":msg,"turnId":turn,"role":"user","content":"write a report"})
    )
    .unwrap();
    let mut input = create();
    input["sourceAnchor"]["turnId"] = json!(turn);
    input["sourceAnchor"]["messageId"] = json!(msg);
    input["title"] = json!(if n < 30 { "design" } else { "B2" });
    let keys = ownership::extract(body);
    let mut proof = ownership::Evidence {
        keys: &keys,
        ..Default::default()
    };
    let (row, outcome, reason) = store
        .dispatch_with_keys(input, &format!("reply:r{n}"), "child", &mut proof)
        .unwrap();
    if !row["suggestedMergeMatterIds"].is_null() {
        assert_eq!(outcome, decision::Outcome::Suggested);
        assert_eq!(reason, Some(decision::Reason::AmbiguousMerge));
        assert!(proof.matched.is_some());
    } else if proof.matched.is_some() {
        assert_eq!(outcome, decision::Outcome::Attached);
    }
    row
}

#[test]
fn evidence_replay_39() {
    let (dir, store) = fixture();
    let mut ids = Vec::new();
    for n in 0..39 {
        let topic = if n < 30 { n } else { (n - 30) % 5 };
        let body = match n {
            0..30 => format!("Design topic {topic}"),
            30..35 => format!("A develop workspace/1222-task-{topic}/preview.html"),
            _ => format!("D review PR #{}", 466 + topic),
        };
        let row = dispatch_sample(dir.path(), &store, n, &body);
        if n < 35 {
            let reply = if n < 30 {
                format!("workspace/1222-task-{topic}/preview.html")
            } else {
                format!("https://github.com/team/repo/pull/{}", 466 + topic)
            };
            let request = format!("r{n}");
            store
                .finish_with_keys(
                    &format!("reply:{request}"),
                    "child",
                    false,
                    now(),
                    &ownership::extract(&reply),
                )
                .unwrap();
            let chain = receipt("child", &[&request]);
            if n == 30 {
                let (review, ..) = store
                    .continue_with_keys(
                        &chain,
                        "reply:review",
                        "reviewer",
                        &ownership::extract("PR #466"),
                        "receipt-turn",
                    )
                    .unwrap();
                assert_eq!(review["id"], row["id"]);
                store
                    .host_finish("reply:review", "reviewer", false, now())
                    .unwrap();
            }
            store.host_settle(&chain, now()).unwrap();
        }
        ids.push(row["id"].clone());
    }
    assert_eq!(store.lock().unwrap().snapshot.records.len(), 30);
    for n in 30..39 {
        assert_eq!(ids[n], ids[(n - 30) % 5]);
    }
}

#[test]
fn reply_evidence_survives_reopen_and_short_turns() {
    let (dir, store) = fixture();
    let row = dispatch_sample(dir.path(), &store, 1, "Design");
    store
        .execute(
            "confirm",
            json!({"id":row["id"],"expectedRevision":1}),
            None,
        )
        .unwrap();
    let keys=ownership::extract("[preview](file:///C:/Agent/Workspace/1222-Toast/Preview.HTML#L12) https://github.com/Org/Repo/pull/466");
    assert!(store
        .finish_with_keys("reply:r1", "child", false, now(), &keys)
        .unwrap());
    assert!(store
        .host_settle(&receipt("child", &["r1"]), now())
        .unwrap());
    drop(store);
    let store = MatterStore::open(dir.path()).unwrap();
    for (n, body) in [
        (31, "A workspace/1222-toast/preview.html"),
        (32, "D PR #466"),
    ] {
        let next = dispatch_sample(dir.path(), &store, n, body);
        assert_eq!(next["id"], row["id"]);
        assert_eq!(next["title"], "design");
        assert_eq!(next["confidenceTier"], "confirmed");
        assert!(next["expiresAtMs"].is_null());
    }
    let t = store
        .lock()
        .unwrap()
        .get(row["id"].as_str().unwrap())
        .unwrap()
        .host_trace
        .unwrap();
    assert_eq!(t.source_turn_ids, ["t1", "t31", "t32"]);
    assert!(t.ended.is_none());
}

#[test]
fn ambiguous_evidence_only_suggests() {
    let (dir, store) = fixture();
    let x = dispatch_sample(dir.path(), &store, 1, "workspace/1222-alpha/");
    let y = dispatch_sample(dir.path(), &store, 2, "PR #484");
    let z = dispatch_sample(
        dir.path(),
        &store,
        3,
        "workspace/1222-alpha/preview.html PR#484",
    );
    assert_ne!(x["id"], z["id"]);
    assert_ne!(y["id"], z["id"]);
    let ids = z["suggestedMergeMatterIds"].as_array().unwrap();
    assert_eq!(ids.len(), 2);
    assert!(ids.contains(&x["id"]) && ids.contains(&y["id"]));
}

#[test]
fn generic_references_never_link_shared_workers() {
    let (dir, store) = fixture();
    let generic = r"C:\Users\me\Desktop\AgenTeam C:\Users\me\.agenteam\projects\team workspace/ workspace/1222-task/CLAUDE.md /home/project/SKILL.md /proj/04-MEMORY.md /proj/package.json /proj/Cargo.toml /proj/node_modules/a/report.md /proj/target/release/result.html #1 #L12 #484848";
    assert!(ownership::extract(generic).is_empty());
    let a = dispatch_sample(dir.path(), &store, 1, generic);
    let b = dispatch_sample(dir.path(), &store, 2, generic);
    assert_ne!(a["id"], b["id"]);
    let x = dispatch_sample(dir.path(), &store, 3, "https://github.com/one/a/pull/24");
    let y = dispatch_sample(dir.path(), &store, 4, "https://github.com/two/b/pull/24");
    assert_ne!(x["id"], y["id"]);
}

#[test]
fn bounded_evidence() {
    let mut t = HostTrace::default();
    for n in 0..1200 {
        t.register(
            &[format!("pr:#{n}"), format!("pr:#{n}")],
            &format!("turn{n}"),
        );
    }
    assert_eq!(t.merge_keys.len(), 512);
    assert_eq!(t.source_turn_ids.len(), 1024);
    assert_eq!(t.merge_keys.last().unwrap(), "pr:#1199");
}

#[test]
fn evidence_scope_and_archive() {
    let (dir, store) = fixture();
    let x = dispatch_sample(dir.path(), &store, 1, "PR #61");
    let keys = ownership::extract("PR #61");
    for field in ["teamId", "workspaceId", "sessionId"] {
        let mut input = create();
        if field == "sessionId" {
            input["sourceAnchor"][field] = json!("other");
        } else {
            input[field] = json!("other");
        }
        let mut proof = ownership::Evidence {
            keys: &keys,
            ..Default::default()
        };
        assert!(proof
            .resolve(
                &store.lock().unwrap(),
                &serde_json::from_value(input).unwrap()
            )
            .is_none());
    }
    store
        .execute("archive", json!({"id":x["id"],"expectedRevision":1}), None)
        .unwrap();
    assert_ne!(
        dispatch_sample(dir.path(), &store, 2, "PR #61")["id"],
        x["id"]
    );
}

#[test]
fn stale_candidate_ttl_2h_strip_wrapper_and_legacy_self_heal_never_touches_confirmed() {
    let (dir, store) = fixture();
    // 1. System-injected wrapper / auto-reply boilerplate (literal & escaped entities) must be stripped/rejected.
    assert!(evidence::safe_excerpt("<NETWORK_RESUME>reconnecting</NETWORK_RESUME>").is_none());
    assert!(evidence::safe_excerpt(
        "<CHANNEL_CONTEXT>当前处于自动回复模式，你输出的文本会自动推送到用户所</CHANNEL_CONTEXT>"
    )
    .is_none());
    assert!(evidence::safe_excerpt("当前处于自动回复模式，你输出的文本会自动推送到用户所").is_none());
    assert!(evidence::safe_excerpt(
        "&lt;CHANNEL_CONTEXT version=\"1\"&gt;\nnoise\n&lt;/CHANNEL_CONTEXT&gt;"
    )
    .is_none());
    assert_eq!(
        evidence::safe_excerpt(
            "&lt;CHANNEL_CONTEXT version=\"1\"&gt;\nnoise\n&lt;/CHANNEL_CONTEXT&gt;\n整理发布说明"
        )
        .as_deref(),
        Some("整理发布说明")
    );
    assert!(evidence::has_wrapper_noise(
        "&lt;CHANNEL_CONTEXT version=\"1\"&gt;dirty&lt;/CHANNEL_CONTEXT&gt;"
    ));
    assert!(evidence::has_wrapper_noise(
        "&lt;system-reminder&gt;injected&lt;/system-reminder&gt;"
    ));

    // 2. reply: finish clearing last pending sets 2h TTL (never None).
    let (cand, _, _) = store.host_start(create(), "reply:r1", "child-1").unwrap();
    let cand_id = cand["id"].as_str().unwrap().to_owned();
    assert_eq!(cand["candidateActive"], json!(true));
    let t0 = now();
    assert!(store.host_finish("reply:r1", "child-1", false, t0).unwrap());
    let after = store
        .execute("get", json!({"id": cand_id}), None)
        .unwrap();
    assert_eq!(after["candidateActive"], json!(false));
    let exp = after["expiresAtMs"].as_i64().expect("must have 2h TTL");
    assert_eq!(exp, t0 + 2 * 3_600_000);

    // 3. Upgrade self-heal hides stale legacy candidates (>2h idle or wrapper title) while never touching Confirmed.
    let confirmed = store
        .execute(
            "create",
            json!({
                "expectedRevision": 0,
                "title": "confirmed report",
                "teamId": "team",
                "workspaceId": "ws",
                "ownerEmployeeId": "owner",
                "sourceAnchor": {
                    "sourceKind": "manual",
                    "sessionId": "s",
                    "channelKind": "desktop"
                }
            }),
            None,
        )
        .unwrap();
    let confirmed_id = confirmed["id"].as_str().unwrap().to_owned();
    {
        let mut st = store.lock().unwrap();
        let mut stale = st.get(&cand_id).unwrap();
        stale.expires_at_ms = None;
        stale.updated_at_ms = now() - 3 * 3_600_000;
        st.save(&stale).unwrap();
        let mut ok_confirmed = st.get(&confirmed_id).unwrap();
        ok_confirmed.updated_at_ms = now() - 10 * 3_600_000;
        st.save(&ok_confirmed).unwrap();
    }
    let list = store.execute("list", json!({}), None).unwrap();
    let ids: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["id"].as_str())
        .collect();
    assert!(!ids.contains(&cand_id.as_str()));
    assert!(ids.contains(&confirmed_id.as_str()));
    drop(dir);
}

#[test]
fn short_confirmation_never_creates_short_title_and_binds_unique_decision() {
    let (dir, store) = fixture();
    // Write a short-option user turn "B2" in sessions/s.jsonl
    fs::write(
        dir.path().join("sessions/s.jsonl"),
        concat!(
            r#"{"id":"u","role":"user","turnId":"t","content":"write a report"}"#,
            "\n",
            r#"{"id":"u2","role":"user","turnId":"t2","content":"B2"}"#
        ),
    )
    .unwrap();
    let short_caller = Caller {
        turn_id: "t2".into(),
        actor_turn_id: "t2".into(),
        ..agent()
    };
    let mut input = json!({
        "expectedRevision": 0,
        "teamId": "team",
        "workspaceId": "ws",
        "ownerEmployeeId": "owner"
    });
    // Without a >=6-char task fallback, short confirmation must be rejected (no "B2" candidate card).
    assert!(lifecycle::prepare(dir.path(), &short_caller, &mut input, None, None).is_err());

    // Unique active decision in same scope allows strong-evidence resolution without guessing.
    let m1 = store.execute("create", create(), None).unwrap();
    store
        .execute(
            "ask-decision",
            json!({
                "id": m1["id"],
                "expectedRevision": 1,
                "decision": {
                    "decisionId": "d1",
                    "kind": "business_choice",
                    "prompt": "Pick A or B2",
                    "options": ["A", "B2"],
                    "sourceSessionId": "s",
                    "sourceGeneration": 1,
                    "sourceTurnId": "t",
                    "requestId": "req-1",
                    "expiresAtMs": null
                }
            }),
            None,
        )
        .unwrap();
    let mut proof = ownership::Evidence::default();
    let short_create: Create = serde_json::from_value(json!({
        "expectedRevision": 0,
        "title": "fallback long title",
        "teamId": "team",
        "workspaceId": "ws",
        "ownerEmployeeId": "owner",
        "sourceAnchor": {
            "sessionId": "s",
            "messageId": "u2",
            "turnId": "t2",
            "channelKind": "desktop",
            "quote": "B2"
        }
    }))
    .unwrap();
    let resolved = proof.resolve(&store.lock().unwrap(), &short_create);
    assert_eq!(resolved.as_ref().map(|r| r.id.as_str()), m1["id"].as_str());
}

#[test]
fn host_disk_wait_clears_confirmed_only_with_goal_exclusion_and_zero_red_dot() {
    let (_dir, store) = fixture();
    // Candidate must NEVER be auto-cleared/continued.
    let cand = store.execute("create", create(), Some(&agent())).unwrap();
    let cand_id = cand["id"].as_str().unwrap().to_owned();
    store
        .execute(
            "wait-set",
            json!({
                "id": cand_id,
                "expectedRevision": 1,
                "waitKey": "disk-ready",
                "kind": "external",
                "ref": "disk:watch-1",
                "reason": "wait build artifact",
                "notBeforeMs": null
            }),
            None,
        )
        .unwrap();
    {
        let mut st = store.lock().unwrap();
        let mut row = st.get(&cand_id).unwrap();
        row.watcher_generations.insert("watch-1".into(), 1);
        st.save(&row).unwrap();
    }
    let res_cand = store
        .resolve_watcher_disk_waits("watch-1", 1, std::slice::from_ref(&cand_id), |_| false)
        .unwrap();
    assert_eq!(res_cand.cleared, 0);

    // Confirmed matter with matching lease generation clears wait at 0 tokens; active goal blocks continuation.
    let conf = store
        .execute(
            "create",
            json!({
                "expectedRevision": 0,
                "title": "confirmed watch target",
                "teamId": "team",
                "workspaceId": "ws",
                "ownerEmployeeId": "owner",
                "sourceAnchor": {
                    "sourceKind": "manual",
                    "sessionId": "s",
                    "channelKind": "desktop"
                }
            }),
            None,
        )
        .unwrap();
    let conf_id = conf["id"].as_str().unwrap().to_owned();
    store
        .execute(
            "wait-set",
            json!({
                "id": conf_id,
                "expectedRevision": 1,
                "waitKey": "disk-ready",
                "kind": "external",
                "ref": "disk:watch-2",
                "reason": "wait build artifact",
                "notBeforeMs": null
            }),
            None,
        )
        .unwrap();
    {
        let mut st = store.lock().unwrap();
        let mut row = st.get(&conf_id).unwrap();
        row.watcher_generations.insert("watch-2".into(), 3);
        st.save(&row).unwrap();
    }
    // Wrong generation is rejected.
    let wrong_gen = store
        .resolve_watcher_disk_waits("watch-2", 2, std::slice::from_ref(&conf_id), |_| false)
        .unwrap();
    assert_eq!(wrong_gen.cleared, 0);

    // Active goal blocks zero-token clear/continue (strict mutual exclusion).
    let blocked_by_goal = store
        .resolve_watcher_disk_waits("watch-2", 3, std::slice::from_ref(&conf_id), |_| true)
        .unwrap();
    assert_eq!(blocked_by_goal.cleared, 0);

    // Matching generation & no active goal clears once and signals zero-red-dot continuation.
    let cleared = store
        .resolve_watcher_disk_waits("watch-2", 3, std::slice::from_ref(&conf_id), |_| false)
        .unwrap();
    assert_eq!(cleared.cleared, 1);
    assert_eq!(cleared.continuations.len(), 1);
    assert_eq!(cleared.continuations[0].session_id, "s");
    assert_eq!(cleared.continuations[0].matter_id, conf_id);
    let updated = store.execute("get", json!({"id": conf_id}), None).unwrap();
    assert_eq!(updated["externalWaits"], json!([]));
    assert_eq!(updated["status"], "in_progress");
    // Second call is idempotent (consumed once).
    let replay = store
        .resolve_watcher_disk_waits("watch-2", 3, std::slice::from_ref(&conf_id), |_| false)
        .unwrap();
    assert_eq!(replay.cleared, 0);
    assert!(replay.continuations.is_empty());
}

#[tokio::test]
async fn watcher_disk_wait_delivers_non_red_dot_continuation_once_and_respects_goal_exclusion() {
    let (_dir, store) = fixture();
    let conf = store
        .execute(
            "create",
            json!({
                "expectedRevision": 0,
                "title": "confirmed async delivery",
                "teamId": "team",
                "workspaceId": "ws",
                "ownerEmployeeId": "owner",
                "sourceAnchor": {
                    "sourceKind": "manual",
                    "sessionId": "s",
                    "channelKind": "desktop"
                }
            }),
            None,
        )
        .unwrap();
    let conf_id = conf["id"].as_str().unwrap().to_owned();
    store
        .execute(
            "wait-set",
            json!({
                "id": conf_id,
                "expectedRevision": 1,
                "waitKey": "disk-artifact",
                "kind": "external",
                "ref": "disk:watch-deliv",
                "reason": "wait disk output",
                "notBeforeMs": null
            }),
            None,
        )
        .unwrap();
    {
        let mut st = store.lock().unwrap();
        let mut row = st.get(&conf_id).unwrap();
        row.watcher_generations.insert("watch-deliv".into(), 7);
        st.save(&row).unwrap();
    }

    let delivered = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut active_goals = std::collections::HashSet::new();
    active_goals.insert("s".to_string());

    // 1. Active goal suppresses both clear and delivery.
    let d1 = Arc::clone(&delivered);
    let blocked = waits::resolve_and_deliver_watcher_disk_waits(
        &store,
        "watch-deliv",
        7,
        std::slice::from_ref(&conf_id),
        &active_goals,
        move |msg| {
            let d = Arc::clone(&d1);
            async move {
                d.lock().unwrap().push(msg);
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(blocked.cleared, 0);
    assert!(delivered.lock().unwrap().is_empty());

    // 2. Without active goal, wait clears once and delivers exactly one non-red-dot Event continuation.
    active_goals.clear();
    let d2 = Arc::clone(&delivered);
    let ok = waits::resolve_and_deliver_watcher_disk_waits(
        &store,
        "watch-deliv",
        7,
        std::slice::from_ref(&conf_id),
        &active_goals,
        move |msg| {
            let d = Arc::clone(&d2);
            async move {
                d.lock().unwrap().push(msg);
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(ok.cleared, 1);
    {
        let msgs = delivered.lock().unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].to_session_id, "s");
        assert_eq!(msgs[0].kind, crate::inbox::types::InboxMessageKind::Event);
        assert!(!msgs[0].reply_back);
        assert!(msgs[0].message_id.starts_with("matter-wait-continue:"));
    }
    let after = store.execute("get", json!({"id": conf_id}), None).unwrap();
    assert_eq!(after["status"], "in_progress");

    // 3. Replaying the same watcher trigger is strictly idempotent (zero duplicate deliveries).
    let d3 = Arc::clone(&delivered);
    let replay = waits::resolve_and_deliver_watcher_disk_waits(
        &store,
        "watch-deliv",
        7,
        std::slice::from_ref(&conf_id),
        &active_goals,
        move |msg| {
            let d = Arc::clone(&d3);
            async move {
                d.lock().unwrap().push(msg);
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(replay.cleared, 0);
    assert_eq!(delivered.lock().unwrap().len(), 1);
}

#[test]
fn matter_attribution_projects_parallel_readonly_metrics_without_composite_score() {
    let (_dir, store) = fixture();
    let conf = store.execute("create", create(), None).unwrap();
    let attr = &conf["attribution"];
    assert_eq!(attr["matterId"], conf["id"]);
    assert!(attr.get("humanInterventions").is_some());
    assert!(attr.get("firstPassAccepted").is_some());
    assert!(attr.get("reportedTurns").is_some());
    assert!(attr.get("compositeScore").is_none());
    assert!(attr.get("rank").is_none());
}

#[test]
fn iss045_matter_owner_direct_bypasses_and_legacy_deserialization() {
    let (dir, store) = fixture();
    let created = store.execute("create", create(), None).unwrap();
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["ownerEmployeeId"], "owner");
    assert!(created.get("directBypasses").is_none());
    assert!(created.get("dispatchStats").is_none());

    // Update ownerEmployeeId + directBypasses + dispatchStats cleanly.
    let updated = store
        .execute(
            "update",
            json!({
                "id": id,
                "expectedRevision": created["revision"],
                "patch": {
                    "ownerEmployeeId": "emp-coord-2",
                    "directBypasses": [{
                        "atMs": 1798260000000i64,
                        "callerSessionId": "sess-lead",
                        "callerEmployeeId": "emp-lead",
                        "targetEmployeeId": "emp-worker-1",
                        "targetSessionId": "sess-worker-1",
                        "reason": "urgent",
                        "summary": "P0 hotfix"
                    }],
                    "dispatchStats": {
                        "workItems": 3,
                        "distinctWorkers": ["emp-worker-1", "emp-worker-2", "emp-worker-3"],
                        "roundTrips": 4
                    }
                }
            }),
            None,
        )
        .unwrap();
    assert_eq!(updated["ownerEmployeeId"], "emp-coord-2");
    assert_eq!(updated["directBypasses"][0]["reason"], "urgent");
    assert_eq!(updated["dispatchStats"]["workItems"], 3);

    // Reopen from disk and verify persistence.
    drop(store);
    let reopened = MatterStore::open(dir.path()).unwrap();
    let fetched = reopened.execute("get", json!({ "id": id }), None).unwrap();
    assert_eq!(fetched["ownerEmployeeId"], "emp-coord-2");
    assert_eq!(fetched["directBypasses"][0]["targetEmployeeId"], "emp-worker-1");
    assert_eq!(fetched["dispatchStats"]["roundTrips"], 4);

    // Legacy persisted MatterRecord JSON without directBypasses / dispatchStats
    // still deserializes losslessly.
    let raw_record = reopened
        .lock()
        .unwrap()
        .snapshot
        .records
        .get(&id)
        .unwrap()
        .clone();
    let mut legacy_val = serde_json::to_value(&raw_record).unwrap();
    legacy_val.as_object_mut().unwrap().remove("directBypasses");
    legacy_val.as_object_mut().unwrap().remove("dispatchStats");
    let decoded: MatterRecord = serde_json::from_value(legacy_val).unwrap();
    assert_eq!(decoded.owner_employee_id, "emp-coord-2");
    assert!(decoded.direct_bypasses.is_empty());
    assert!(decoded.dispatch_stats.is_none());
}

#[test]
fn iss045_hierarchy_query_and_sync_single_writer_roundtrip() {
    let (dir, store) = fixture();
    let created = store.execute("create", create(), None).unwrap();
    let id = created["id"].as_str().unwrap().to_string();

    // 1. Explicit matter_id lookup succeeds for owning team and rejects cross-team.
    let q_ok = store
        .hierarchy_query("team", Some(&id), "s", None)
        .unwrap();
    assert_eq!(q_ok["found"], true);
    assert_eq!(q_ok["matterId"], id);
    assert_eq!(q_ok["ownerEmployeeId"], "owner");

    let q_cross = store
        .hierarchy_query("team-other", Some(&id), "s", None)
        .unwrap();
    assert_eq!(q_cross["found"], false);

    // 2. Active (session_id, turn_id) implicit lookup matches the Matter.
    let q_turn = store
        .hierarchy_query("team", None, "s", Some("t"))
        .unwrap();
    assert_eq!(q_turn["found"], true);
    assert_eq!(q_turn["matterId"], id);

    // 3. Single-writer hierarchy_sync updates ownerEmployeeId, appends directBypass, and stores dispatchStats.
    let synced = store
        .hierarchy_sync(
            "team",
            &id,
            Some("emp-coord-1".into()),
            Some(json!({
                "atMs": 1798260000123i64,
                "callerSessionId": "s",
                "callerEmployeeId": "emp-lead",
                "targetEmployeeId": "emp-w-1",
                "targetSessionId": "sess-w-1",
                "reason": "urgent",
                "summary": "P0 hotfix"
            })),
            Some(json!({
                "workItems": 3,
                "distinctWorkers": ["emp-w-1", "emp-w-2", "emp-w-3"],
                "roundTrips": 3
            })),
        )
        .unwrap();
    assert_eq!(synced["ok"], true);
    assert_eq!(synced["ownerEmployeeId"], "emp-coord-1");
    assert_eq!(synced["directBypassCount"], 1);

    // 4. Reopen MatterStore from disk and verify durable single-writer persistence.
    drop(store);
    let reopened = MatterStore::open(dir.path()).unwrap();
    let after = reopened
        .hierarchy_query("team", Some(&id), "s", None)
        .unwrap();
    assert_eq!(after["found"], true);
    assert_eq!(after["ownerEmployeeId"], "emp-coord-1");
    assert_eq!(after["directBypasses"][0]["reason"], "urgent");
    assert_eq!(after["dispatchStats"]["workItems"], 3);
}
