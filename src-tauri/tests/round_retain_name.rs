use app_lib::employee_store::{
    ensure_migrated_in_dir, list_employees_in_dir, reset_employee_turn_in_dir,
    resolve_employee_active_session_in_dir,
};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn read(dir: &Path, file: &str) -> Value {
    serde_json::from_slice(&fs::read(dir.join(file)).unwrap()).unwrap()
}
fn put(dir: &Path, file: &str, data: &Value) {
    fs::write(dir.join(file), serde_json::to_vec(data).unwrap()).unwrap();
}

fn fixture(runtime: &str) -> tempfile::TempDir {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let workspace = dir.join("workspace");
    fs::create_dir(&workspace).unwrap();
    put(
        dir,
        "projects.json",
        &json!([{"id":"project","agentId":"team","path":workspace}]),
    );
    put(
        dir,
        "employees.json",
        &json!({"version":1,"employees":[{
        "id":"emp-a","teamAgentId":"team","name":"原工位","activeSessionId":"previous",
        "archivedSessionIds":["history"],"roleTitle":"审校","permissionMode":"plan",
        "defaultTarget":{"runtime":runtime,"model":"fixture-model"},
        "createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-02T00:00:00Z"
    }],"deletedSessionIds":["past"],"deletedEmployeeIds":["past-employee"]}),
    );
    put(
        dir,
        "sessions.json",
        &json!([
            {"id":"previous","employeeId":"emp-a","agentDir":workspace,"title":"原工位","runtime":runtime},
            {"id":"next","agentDir":workspace,"title":"New Chat","runtime":runtime,
              "createdAt":"2026-01-03T00:00:00Z","lastActiveAt":"2026-01-03T00:00:00Z"}
        ]),
    );
    fs::create_dir(dir.join("sessions-v2")).unwrap();
    for sid in ["previous", "history", "next"] {
        fs::write(dir.join(format!("sessions-v2/{sid}.jsonl")), sid).unwrap();
    }
    tmp
}

fn assert_single_owner(dir: &Path) {
    for _ in 0..2 {
        let desks = list_employees_in_dir(dir, None).unwrap();
        assert_eq!(desks.len(), 1, "published reset split the desk: {desks:?}");
        assert_eq!(desks[0].id, "emp-a");
        assert_eq!(desks[0].name, "原工位");
        assert_eq!(desks[0].active_session_id, "next");
        assert_eq!(desks[0].archived_session_ids, ["history", "previous"]);
        assert_eq!(
            resolve_employee_active_session_in_dir(dir, "emp-a").as_deref(),
            Some("next")
        );
        assert_eq!(resolve_employee_active_session_in_dir(dir, "next"), None);
    }
    let raw = read(dir, "employees.json");
    assert_eq!(raw["employees"].as_array().unwrap().len(), 1);
    assert_eq!(raw["employees"][0]["permissionMode"], "plan");
    assert_eq!(raw["employees"][0]["roleTitle"], "审校");
    assert_eq!(
        raw["employees"][0]["defaultTarget"]["model"],
        "fixture-model"
    );
    assert_eq!(raw["deletedEmployeeIds"], json!(["past-employee"]));
    assert_eq!(raw["deletedSessionIds"], json!(["past"]));
    for sid in ["previous", "history", "next"] {
        assert_eq!(
            fs::read_to_string(dir.join(format!("sessions-v2/{sid}.jsonl"))).unwrap(),
            sid
        );
    }
}

#[test]
fn published_desktop_reset_does_not_promote_its_own_target() {
    for runtime in ["builtin", "claude-code", "codex", "antigravity"] {
        let tmp = fixture(runtime);
        let dir = tmp.path();
        reset_employee_turn_in_dir(dir, "emp-a", "next").unwrap();
        reset_employee_turn_in_dir(dir, "emp-a", "next").unwrap();
        assert_single_owner(dir);
    }
}

#[test]
fn explicit_binding_survives_a_roster_read_before_commit() {
    let tmp = fixture("builtin");
    let dir = tmp.path();
    let mut sessions = read(dir, "sessions.json");
    sessions[1]["employeeId"] = json!("emp-a");
    put(dir, "sessions.json", &sessions);
    assert_eq!(ensure_migrated_in_dir(dir).unwrap(), 0);
    reset_employee_turn_in_dir(dir, "emp-a", "next").unwrap();
    assert_single_owner(dir);
}

// Create the extra record through production promotion, then replay the legacy
// binding write. No ownership inference from timestamps, title, or array order.
fn split(dir: &Path, reverse: bool, explicit: bool) {
    assert_eq!(ensure_migrated_in_dir(dir).unwrap(), 1);
    let mut raw = read(dir, "employees.json");
    raw["employees"][0]["activeSessionId"] = json!("next");
    raw["employees"][0]["archivedSessionIds"] = json!(["history", "previous"]);
    if reverse {
        raw["employees"].as_array_mut().unwrap().reverse();
    }
    put(dir, "employees.json", &raw);
    if explicit {
        let mut sessions = read(dir, "sessions.json");
        sessions[1]["employeeId"] = json!("emp-a");
        put(dir, "sessions.json", &sessions);
    }
}

#[test]
fn cold_recovery_of_confirmed_promotion_is_order_independent_and_lossless() {
    // The test knows how the split arose. A cold reader has no such evidence.
    for reverse in [false, true] {
        let tmp = fixture("builtin");
        split(tmp.path(), reverse, true);
        let dir = tmp.path();
        let before = read(dir, "employees.json");
        let index = read(dir, "sessions.json");
        for _ in 0..2 {
            assert_eq!(list_employees_in_dir(dir, None).unwrap().len(), 2);
            for id in ["emp-a", "next"] {
                assert_eq!(resolve_employee_active_session_in_dir(dir, id), None);
            }
            assert!(reset_employee_turn_in_dir(dir, "emp-a", "next").is_err());
            assert_eq!(read(dir, "employees.json"), before);
            assert_eq!(read(dir, "sessions.json"), index);
            for id in ["previous", "history", "next"] {
                assert_eq!(
                    fs::read_to_string(dir.join(format!("sessions-v2/{id}.jsonl"))).unwrap(),
                    id
                );
            }
        }
    }
}

#[test]
fn legacy_split_without_target_owner_cannot_be_resolved_by_order() {
    for reverse in [false, true] {
        let tmp = fixture("builtin");
        let dir = tmp.path();
        split(dir, reverse, false);
        assert!(read(dir, "sessions.json")[1].get("employeeId").is_none());
        let before = fs::read(dir.join("employees.json")).unwrap();
        let index = fs::read(dir.join("sessions.json")).unwrap();
        ensure_migrated_in_dir(dir).unwrap();
        assert_eq!(fs::read(dir.join("employees.json")).unwrap(), before);
        assert_eq!(fs::read(dir.join("sessions.json")).unwrap(), index);
        assert_eq!(list_employees_in_dir(dir, None).unwrap().len(), 2);
    }
}

#[test]
fn ambiguous_or_customized_desk_is_not_consumed_by_repair_or_reset() {
    for variant in [
        "unproven",
        "custom",
        "foreign",
        "archive",
        "owner-changed",
        "extension",
    ] {
        let tmp = fixture("builtin");
        let dir = tmp.path();
        split(dir, false, variant != "unproven");
        let mut raw = read(dir, "employees.json");
        match variant {
            "extension" => raw["employees"][1]["futureField"] = json!("preserve"),
            "custom" => raw["employees"][1]["permissionMode"] = json!("plan"),
            "foreign" => raw["employees"][1]["teamAgentId"] = json!("other"),
            "archive" => raw["employees"][1]["archivedSessionIds"] = json!(["valuable"]),
            "owner-changed" => {
                let mut sessions = read(dir, "sessions.json");
                sessions[1]["employeeId"] = json!("someone-else");
                put(dir, "sessions.json", &sessions);
            }
            _ => {}
        }
        put(dir, "employees.json", &raw);
        let before = fs::read(dir.join("employees.json")).unwrap();
        ensure_migrated_in_dir(dir).unwrap();
        assert_eq!(fs::read(dir.join("employees.json")).unwrap(), before);
        assert!(
            reset_employee_turn_in_dir(dir, "emp-a", "next").is_err(),
            "{variant}"
        );
        assert_eq!(fs::read(dir.join("employees.json")).unwrap(), before);
    }
}

#[test]
fn concurrent_claimants_cannot_both_commit_the_same_session() {
    let tmp = fixture("builtin");
    let dir = tmp.path();
    let mut raw = read(dir, "employees.json");
    let mut other = raw["employees"][0].clone();
    other["id"] = json!("emp-b");
    other["activeSessionId"] = json!("other");
    other["name"] = json!("另一个工位");
    other["archivedSessionIds"] = json!([]);
    raw["employees"].as_array_mut().unwrap().push(other);
    put(dir, "employees.json", &raw);
    let start = std::sync::Barrier::new(2);
    let claim = |id: &str| {
        start.wait();
        reset_employee_turn_in_dir(dir, id, "next")
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(|| claim("emp-a"));
        let b = claim("emp-b");
        assert_ne!(a.join().unwrap().is_ok(), b.is_ok());
    });
    assert_eq!(
        list_employees_in_dir(dir, None)
            .unwrap()
            .iter()
            .filter(|e| e.active_session_id == "next")
            .count(),
        1
    );
}

#[test]
fn two_rotations_keep_the_chain_and_the_original_route() {
    let tmp = fixture("codex");
    let dir = tmp.path();
    let mut rows = read(dir, "sessions.json");
    rows[1]["employeeId"] = json!("emp-a");
    put(dir, "sessions.json", &rows);
    reset_employee_turn_in_dir(dir, "emp-a", "next").unwrap();
    let mut tail = rows[1].clone();
    tail["id"] = json!("third");
    rows.as_array_mut().unwrap().push(tail);
    put(dir, "sessions.json", &rows);
    reset_employee_turn_in_dir(dir, "emp-a", "third").unwrap();
    for _ in 0..2 {
        let desks = list_employees_in_dir(dir, None).unwrap();
        assert_eq!(desks.len(), 1);
        assert_eq!(
            desks[0].archived_session_ids,
            ["history", "previous", "next"]
        );
        assert_eq!(desks[0].name, "原工位");
        assert_eq!(
            resolve_employee_active_session_in_dir(dir, "emp-a").as_deref(),
            Some("third")
        );
    }
}

#[test]
fn provider_continuation_does_not_erase_an_independent_custom_desk() {
    let tmp = fixture("antigravity");
    let dir = tmp.path();
    let mut raw = read(dir, "employees.json");
    raw["employees"].as_array_mut().unwrap().push(json!({
        "id":"next","name":"New Chat","teamAgentId":"team","activeSessionId":"next",
        "roleTitle":"定制角色","archivedSessionIds":["valuable"],"permissionMode":"plan",
        "createdAt":"2026-01-03T00:00:00Z","updatedAt":"2026-01-03T00:00:00Z"
    }));
    put(dir, "employees.json", &raw);
    let mut sessions = read(dir, "sessions.json");
    sessions[1]["continuationOf"] = json!({"sessionId":"previous","at":"2026-01-03T00:00:00Z"});
    put(dir, "sessions.json", &sessions);
    ensure_migrated_in_dir(dir).unwrap();
    assert_eq!(read(dir, "employees.json"), raw);
}

#[test]
fn external_refresh_before_bind_cannot_leave_two_routes() {
    let tmp = fixture("claude-code");
    let dir = tmp.path();
    assert_eq!(ensure_migrated_in_dir(dir).unwrap(), 1);
    let mut sessions = read(dir, "sessions.json");
    sessions[1]["employeeId"] = json!("emp-a");
    put(dir, "sessions.json", &sessions);
    let before = read(dir, "employees.json");
    let index = read(dir, "sessions.json");
    assert!(reset_employee_turn_in_dir(dir, "emp-a", "next").is_err());
    assert_eq!(list_employees_in_dir(dir, None).unwrap().len(), 2);
    assert_eq!(read(dir, "employees.json"), before);
    assert_eq!(read(dir, "sessions.json"), index);
    assert_eq!(
        resolve_employee_active_session_in_dir(dir, "emp-a").as_deref(),
        Some("previous")
    );
    // These two desks still have distinct active sessions. Refusing the attempted
    // collision must not disable an existing single active binding.
    assert_eq!(
        resolve_employee_active_session_in_dir(dir, "next").as_deref(),
        Some("next")
    );
}

#[test]
fn one_reset_must_not_repair_an_unrelated_pair() {
    for (team, name) in [
        ("team", "independent"),
        ("other", "independent"),
        ("team", "原工位"),
    ] {
        let tmp = fixture("builtin");
        let dir = tmp.path();
        split(dir, false, true);
        let mut raw = read(dir, "employees.json");
        let pair = raw["employees"].clone();
        raw["employees"].as_array_mut().unwrap().push(json!({
            "id":"independent","name":name,"teamAgentId":team,"activeSessionId":"src",
            "archivedSessionIds":[],"createdAt":"a","updatedAt":"a"
        }));
        put(dir, "employees.json", &raw);
        let index = fs::read(dir.join("sessions.json")).unwrap();
        reset_employee_turn_in_dir(dir, "independent", "dst").unwrap();
        let result = read(dir, "employees.json");
        assert_eq!(
            &result["employees"].as_array().unwrap()[..2],
            pair.as_array().unwrap()
        );
        assert_eq!(result["employees"][2]["activeSessionId"], "dst");
        assert_eq!(fs::read(dir.join("sessions.json")).unwrap(), index);
    }
}

#[test]
fn explicit_target_does_not_authorize_removing_a_channel_owner() {
    let tmp = fixture("builtin");
    let dir = tmp.path();
    split(dir, true, true);
    put(
        dir,
        "config.json",
        &json!({"agents":[{"id":"team","channels":[{"id":"channel","boundEmployeeId":"next"}]}]}),
    );
    let before = fs::read(dir.join("employees.json")).unwrap();
    ensure_migrated_in_dir(dir).unwrap();
    assert_eq!(fs::read(dir.join("employees.json")).unwrap(), before);
}

#[cfg(unix)]
#[test]
fn dangling_persona_directory_does_not_prove_no_persona() {
    let tmp = fixture("builtin");
    let dir = tmp.path();
    split(dir, false, true);
    fs::create_dir(dir.join("workspace/employees")).unwrap();
    std::os::unix::fs::symlink(dir.join("offline"), dir.join("workspace/employees/next")).unwrap();
    let before = fs::read(dir.join("employees.json")).unwrap();
    ensure_migrated_in_dir(dir).unwrap();
    assert_eq!(fs::read(dir.join("employees.json")).unwrap(), before);
}
