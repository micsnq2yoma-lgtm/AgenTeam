// ISS-027-03 Rust inbox delivery guard (archived sessions, late replies and
// ownership snapshots). Mirrors the TypeScript `delivery-guard.ts` decision
// table as a last line of defense right before admission and handoff.
//
// Invariants:
// - `deletedSessionIds` tombstones always win over any roster visibility.
// - Rust never picks between multiple active owners; it rejects as ambiguous.
// - Late replies must match both the recorded request snapshot and the current
//   active ownership; A's reply is never routed to a new round or owner B.
// - This module is read-only: it never clears tombstones, edits employees.json
//   or deletes history.

use std::path::Path;

use serde_json::Value;

use super::types::{InboxMessageKind, PendingInboxMessage};

#[derive(Debug, Clone, PartialEq, Eq)]
struct Owner {
    employee_id: String,
    team_agent_id: String,
    active_session_id: String,
}

#[derive(Debug, Default)]
struct Store {
    employees: Vec<Employee>,
    deleted_employee_ids: Vec<String>,
    deleted_session_ids: Vec<String>,
}

#[derive(Debug, Clone)]
struct Employee {
    id: String,
    team_agent_id: String,
    active_session_id: String,
    archived_session_ids: Vec<String>,
}

impl Store {
    fn live_employees(&self) -> impl Iterator<Item = &Employee> {
        self.employees
            .iter()
            .filter(|emp| !self.deleted_employee_ids.iter().any(|id| id == &emp.id))
    }

    fn active_owners(&self, session_id: &str) -> Vec<Owner> {
        self.live_employees()
            .filter(|emp| emp.active_session_id == session_id)
            .map(to_owner)
            .collect()
    }

    fn archived_owners(&self, session_id: &str) -> Vec<Owner> {
        self.live_employees()
            .filter(|emp| {
                emp.active_session_id != session_id
                    && emp.archived_session_ids.iter().any(|sid| sid == session_id)
            })
            .map(to_owner)
            .collect()
    }

    fn is_session_deleted(&self, session_id: &str) -> bool {
        if self.deleted_session_ids.iter().any(|sid| sid == session_id) {
            return true;
        }
        // Match the TS guard: a deleted owner's sessions are not standalone.
        // A live active reassignment wins over a stale employee row.
        !self.deleted_employee_ids.is_empty()
            && self.employees.iter().any(|emp| {
                self.deleted_employee_ids.contains(&emp.id)
                    && (emp.active_session_id == session_id
                        || emp.archived_session_ids.iter().any(|sid| sid == session_id))
            })
            && !self.live_employees().any(|emp| emp.active_session_id == session_id)
    }
}

fn to_owner(emp: &Employee) -> Owner {
    Owner {
        employee_id: emp.id.clone(),
        team_agent_id: emp.team_agent_id.clone(),
        active_session_id: emp.active_session_id.clone(),
    }
}

fn string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn string_list(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|entry| entry.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn load_store(data_dir: &Path) -> Option<Store> {
    let raw = std::fs::read_to_string(data_dir.join("employees.json")).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let root: Value = serde_json::from_str(trimmed).ok()?;
    let mut employees = Vec::new();
    let entries = if let Some(arr) = root.as_array() {
        arr.as_slice()
    } else {
        root.get("employees").and_then(|v| v.as_array()).map(|v| v.as_slice()).unwrap_or(&[])
    };
    for entry in entries {
        let id = string_field(entry, "id");
        if id.is_empty() {
            continue;
        }
        employees.push(Employee {
            id,
            team_agent_id: string_field(entry, "teamAgentId"),
            active_session_id: string_field(entry, "activeSessionId"),
            archived_session_ids: string_list(entry, "archivedSessionIds"),
        });
    }
    Some(Store {
        employees,
        deleted_employee_ids: string_list(&root, "deletedEmployeeIds"),
        deleted_session_ids: string_list(&root, "deletedSessionIds"),
    })
}

fn owner_snapshot(value: &Value, key: &str) -> Option<Owner> {
    let snap = value.get(key)?;
    if !snap.is_object() {
        return None;
    }
    let employee_id = string_field(snap, "employeeId");
    let active_session_id = string_field(snap, "activeSessionId");
    if employee_id.is_empty() || active_session_id.is_empty() {
        return None;
    }
    Some(Owner {
        employee_id,
        team_agent_id: string_field(snap, "teamAgentId"),
        active_session_id,
    })
}

/// Read the durable request snapshot from `<data>/inbox-requests/*.json`.
/// Scans by `messageId` so it does not need to replicate the TS file-name
/// hash fallback for non-safe IDs.
fn load_request_record(data_dir: &Path, request_id: &str) -> Option<Value> {
    if request_id.is_empty() {
        return None;
    }
    let dir = data_dir.join("inbox-requests");
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(record) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if string_field(&record, "messageId") == request_id {
            return Some(record);
        }
    }
    None
}

fn reply_request_id(message: &PendingInboxMessage) -> String {
    message
        .session_event
        .as_ref()
        .and_then(|event| event.get("requestEventId"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| message.in_reply_to.clone().unwrap_or_default())
}

fn explicit_id_field_conflicts(entry: &Value, key: &str, expected: &str) -> bool {
    match entry.get(key) {
        None => false,
        Some(value) => match value.as_str() {
            Some(raw) => {
                let trimmed = raw.trim();
                trimmed.is_empty() || expected.is_empty() || trimmed != expected
            }
            None => true,
        },
    }
}

fn metadata_conflict(data_dir: &Path, session_id: &str, owner: &Owner) -> bool {
    let Ok(raw) = std::fs::read_to_string(data_dir.join("sessions.json")) else {
        return false;
    };
    let Ok(root) = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')) else {
        return false;
    };
    let entries = if let Some(arr) = root.as_array() {
        arr.as_slice()
    } else {
        root.get("sessions")
            .and_then(|v| v.as_array())
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    };
    for entry in entries {
        let id = string_field(entry, "id");
        let alt_id = string_field(entry, "sessionId");
        if id != session_id && alt_id != session_id {
            continue;
        }
        // Missing id fields are neutral (normal metadata often has only agentDir + employeeId).
        // Any present employeeId/agentId must be a non-empty string matching the unique
        // active owner; inspect every matching row so a conflicting duplicate cannot hide.
        if explicit_id_field_conflicts(entry, "employeeId", &owner.employee_id) {
            return true;
        }
        if explicit_id_field_conflicts(entry, "agentId", &owner.team_agent_id) {
            return true;
        }
    }
    false
}

fn check_with_store(
    store: &Store,
    message: &PendingInboxMessage,
    data_dir: &Path,
) -> Result<(), String> {
    let to_sid = message.to_session_id.as_str();
    if store.is_session_deleted(to_sid) {
        return Err("SESSION_DELETED".to_string());
    }
    if message.kind == InboxMessageKind::Reply {
        let from_sid = message.from_session_id.clone().unwrap_or_default();
        let to_sid_owned = message.to_session_id.clone();
        let target_active = store.active_owners(&to_sid_owned);
        let target_archived = store.archived_owners(&to_sid_owned);
        let source_active = store.active_owners(&from_sid);
        let source_archived = store.archived_owners(&from_sid);

        if target_active.is_empty() && !target_archived.is_empty() {
            return Err("SESSION_ARCHIVED".to_string());
        }
        if target_active.len() > 1 {
            return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
        }
        if target_active.len() == 1
            && metadata_conflict(data_dir, &to_sid_owned, &target_active[0])
        {
            return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
        }
        if store.is_session_deleted(&from_sid)
            || (source_active.is_empty() && !source_archived.is_empty())
        {
            return Err("SOURCE_SESSION_ARCHIVED".to_string());
        }
        if source_active.len() > 1 {
            return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
        }
        if source_active.len() == 1
            && metadata_conflict(data_dir, &from_sid, &source_active[0])
        {
            return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
        }
        let request_id = reply_request_id(message);
        if let Some(record) = load_request_record(data_dir, &request_id) {
            if let Some(recorded_target) = owner_snapshot(&record, "targetOwner") {
                let matches = source_active
                    .first()
                    .is_some_and(|owner| *owner == recorded_target && owner.active_session_id == from_sid);
                if !matches {
                    return Err("SESSION_OWNERSHIP_CHANGED".to_string());
                }
            } else if source_active.len() == 1 && !source_archived.is_empty() {
                return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
            }
            if let Some(recorded_caller) = owner_snapshot(&record, "callerOwner") {
                let matches = target_active
                    .first()
                    .is_some_and(|owner| *owner == recorded_caller && owner.active_session_id == to_sid_owned);
                if !matches {
                    return Err("SESSION_OWNERSHIP_CHANGED".to_string());
                }
            } else if target_active.len() == 1 && !target_archived.is_empty() {
                return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
            }
            return Ok(());
        }
        if (target_active.len() == 1 && !target_archived.is_empty())
            || (source_active.len() == 1 && !source_archived.is_empty())
        {
            return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
        }
        return Ok(());
    }

    if message.kind == InboxMessageKind::Request {
        if let Some(from_sid) = message
            .from_session_id
            .as_deref()
            .map(str::trim)
            .filter(|sid| !sid.is_empty())
        {
            if store.is_session_deleted(from_sid) {
                return Err("SOURCE_SESSION_DELETED".to_string());
            }
            let source_active = store.active_owners(from_sid);
            if source_active.len() > 1 {
                return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
            }
            if source_active.len() == 1
                && metadata_conflict(data_dir, from_sid, &source_active[0])
            {
                return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
            }
            if source_active.is_empty() && !store.archived_owners(from_sid).is_empty() {
                return Err("SOURCE_SESSION_ARCHIVED".to_string());
            }
        }
    }

    let active = store.active_owners(to_sid);
    let archived = store.archived_owners(to_sid);
    if active.len() > 1 {
        return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
    }
    if active.len() == 1 && metadata_conflict(data_dir, to_sid, &active[0]) {
        return Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string());
    }
    if active.is_empty() && !archived.is_empty() {
        return Err("SESSION_ARCHIVED".to_string());
    }
    Ok(())
}

/// Decision table entry used by `deliver.rs` (`prepare_delivery` and
/// `admit_handoff`). Returns `Err(reason)` to reject the delivery.
pub(crate) fn check_delivery_in_dir(
    message: &PendingInboxMessage,
    data_dir: &Path,
) -> Result<(), String> {
    let Some(store) = load_store(data_dir) else {
        return Ok(());
    };
    check_with_store(&store, message, data_dir)
}

pub(crate) fn check_delivery(message: &PendingInboxMessage) -> Result<(), String> {
    let Some(data_dir) = crate::app_dirs::agenteam_data_dir() else {
        return Ok(());
    };
    check_delivery_in_dir(message, &data_dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "agenteam-inbox-guard-{}-{}-{}",
            std::process::id(),
            label,
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn write_store(dir: &Path, json: &str) {
        std::fs::write(dir.join("employees.json"), json).expect("write employees.json");
    }

    fn request(to_session_id: &str) -> PendingInboxMessage {
        PendingInboxMessage::new_request(
            "caller".to_string(),
            "Caller".to_string(),
            to_session_id.to_string(),
            "hello".to_string(),
            true,
        )
    }

    fn reply(from_session_id: &str, to_session_id: &str, request_id: &str) -> PendingInboxMessage {
        let mut message = PendingInboxMessage::new_request(
            from_session_id.to_string(),
            "Target".to_string(),
            to_session_id.to_string(),
            "result".to_string(),
            false,
        );
        message.kind = InboxMessageKind::Reply;
        message.session_event = Some(serde_json::json!({
            "type": "send.result",
            "requestEventId": request_id
        }));
        message
    }

    #[test]
    fn archived_target_is_rejected_but_tombstone_wins() {
        let dir = temp_dir("archived");
        write_store(
            &dir,
            r#"{"version":1,"employees":[{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"s-new","archivedSessionIds":["s-old"],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request("s-old"), &dir),
            Err("SESSION_ARCHIVED".to_string())
        );
        assert!(check_delivery_in_dir(&request("s-new"), &dir).is_ok());

        write_store(
            &dir,
            r#"{"version":1,"employees":[{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"s-old","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":["s-old"]}"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request("s-old"), &dir),
            Err("SESSION_DELETED".to_string())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleted_owner_sessions_are_blocked_unless_reassigned_to_a_live_owner() {
        let dir = temp_dir("deleted-owner");
        write_store(
            &dir,
            r#"{"employees":[
                {"id":"gone","activeSessionId":"current","archivedSessionIds":["past","shared"]},
                {"id":"live","activeSessionId":"shared"}
            ],"deletedEmployeeIds":["gone"]}"#,
        );
        for sid in ["current", "past"] {
            assert_eq!(
                check_delivery_in_dir(&request(sid), &dir),
                Err("SESSION_DELETED".to_string())
            );
            assert_eq!(
                check_delivery_in_dir(&request_from(sid, "desktop"), &dir),
                Err("SOURCE_SESSION_DELETED".to_string())
            );
            assert_eq!(
                check_delivery_in_dir(&reply("desktop", sid, "legacy"), &dir),
                Err("SESSION_DELETED".to_string())
            );
        }
        for sid in ["shared", "desktop"] {
            assert_eq!(check_delivery_in_dir(&request(sid), &dir), Ok(()));
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ambiguous_dual_active_is_rejected_and_snapshot_mismatch_is_changed() {
        let dir = temp_dir("dual");
        write_store(
            &dir,
            r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"s-a","archivedSessionIds":["s-shared"],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"s-shared","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        // Request targets active owner s-shared -> allowed (authorization happens in TS).
        assert!(check_delivery_in_dir(&request("s-shared"), &dir).is_ok());
        // Reply snapshot expected emp-a for source s-shared, but current owner is emp-b.
        std::fs::create_dir_all(dir.join("inbox-requests")).unwrap();
        std::fs::write(
            dir.join("inbox-requests").join("req-1.json"),
            r#"{"version":1,"messageId":"req-1","state":"awaiting_reply","targetOwner":{"employeeId":"emp-a","teamAgentId":"team-1","activeSessionId":"s-shared"},"callerOwner":{"employeeId":"emp-b","teamAgentId":"team-1","activeSessionId":"s-a"}}"#,
        )
        .unwrap();
        assert_eq!(
            check_delivery_in_dir(&reply("s-shared", "s-a", "req-1"), &dir),
            Err("SESSION_OWNERSHIP_CHANGED".to_string())
        );
        // Legacy reply without snapshot and dual ownership -> ambiguous.
        assert_eq!(
            check_delivery_in_dir(&reply("s-shared", "s-a", "missing"), &dir),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn write_sessions(dir: &Path, json: &str) {
        std::fs::write(dir.join("sessions.json"), json).expect("write sessions.json");
    }

    fn request_from(from_session_id: &str, to_session_id: &str) -> PendingInboxMessage {
        PendingInboxMessage::new_request(
            from_session_id.to_string(),
            "Caller".to_string(),
            to_session_id.to_string(),
            "hello".to_string(),
            true,
        )
    }

    fn write_request_record(
        dir: &Path,
        request_id: &str,
        target: &str,
        caller: &str,
    ) {
        std::fs::create_dir_all(dir.join("inbox-requests")).unwrap();
        std::fs::write(
            dir.join("inbox-requests").join(format!("{request_id}.json")),
            format!(
                r#"{{"version":1,"messageId":"{request_id}","state":"awaiting_reply","targetOwner":{target},"callerOwner":{caller}}}"#
            ),
        )
        .unwrap();
    }

    #[test]
    fn normal_metadata_without_agent_id_is_allowed_for_request_and_reply() {
        let dir = temp_dir("normal-meta");
        write_store(
            &dir,
            r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        // Normal persisted SessionMetadata carries agentDir + employeeId and no agentId.
        write_sessions(
            &dir,
            r#"[{"id":"sA","agentDir":"/workspace/shared","employeeId":"emp-a"},{"id":"sB","agentDir":"/workspace/shared","employeeId":"emp-b"}]"#,
        );
        let employees_before = std::fs::read(dir.join("employees.json")).unwrap();
        let sessions_before = std::fs::read(dir.join("sessions.json")).unwrap();
        assert!(check_delivery_in_dir(&request("sB"), &dir).is_ok());
        write_request_record(
            &dir,
            "req-normal",
            r#"{"employeeId":"emp-b","teamAgentId":"team-1","activeSessionId":"sB"}"#,
            r#"{"employeeId":"emp-a","teamAgentId":"team-1","activeSessionId":"sA"}"#,
        );
        assert!(check_delivery_in_dir(&reply("sB", "sA", "req-normal"), &dir).is_ok());

        // Raw tombstone wins over visible roster + valid metadata, and nothing is rewritten.
        write_store(
            &dir,
            r#"{"version":1,"employees":[{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":["sB"]}"#,
        );
        let tombstone_employees = std::fs::read(dir.join("employees.json")).unwrap();
        assert_eq!(
            check_delivery_in_dir(&request("sB"), &dir),
            Err("SESSION_DELETED".to_string())
        );
        assert_eq!(std::fs::read(dir.join("employees.json")).unwrap(), tombstone_employees);
        assert_ne!(employees_before, tombstone_employees);
        assert_eq!(std::fs::read(dir.join("sessions.json")).unwrap(), sessions_before);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn explicit_wrong_or_invalid_metadata_ids_reject_target_requests() {
        let templates = [
            ("wrong employee", r#"[{"id":"sB","agentDir":"/w","employeeId":"emp-old"}]"#),
            ("wrong agent", r#"[{"id":"sB","agentDir":"/w","employeeId":"emp-b","agentId":"team-old"}]"#),
            ("empty employee", r#"[{"id":"sB","agentDir":"/w","employeeId":""}]"#),
            ("numeric employee", r#"[{"id":"sB","agentDir":"/w","employeeId":42}]"#),
            ("null employee", r#"[{"id":"sB","agentDir":"/w","employeeId":null}]"#),
            ("empty agent", r#"[{"id":"sB","agentDir":"/w","employeeId":"emp-b","agentId":""}]"#),
            (
                "duplicate conflicting row",
                r#"[{"id":"sB","agentDir":"/w","employeeId":"emp-b"},{"id":"sB","agentDir":"/w","employeeId":"emp-old"}]"#,
            ),
        ];
        for (label, sessions_json) in templates {
            let dir = temp_dir("invalid-meta");
            write_store(
                &dir,
                r#"{"version":1,"employees":[{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
            );
            write_sessions(&dir, sessions_json);
            let before = std::fs::read(dir.join("sessions.json")).unwrap();
            assert_eq!(
                check_delivery_in_dir(&request("sB"), &dir),
                Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string()),
                "case: {label}"
            );
            assert_eq!(std::fs::read(dir.join("sessions.json")).unwrap(), before);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn reply_rejects_target_and_source_metadata_conflicts() {
        let base_store = r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#;
        let target_snap = r#"{"employeeId":"emp-b","teamAgentId":"team-1","activeSessionId":"sB"}"#;
        let caller_snap = r#"{"employeeId":"emp-a","teamAgentId":"team-1","activeSessionId":"sA"}"#;

        let target_dir = temp_dir("reply-target-meta");
        write_store(&target_dir, base_store);
        write_sessions(
            &target_dir,
            r#"[{"id":"sA","agentDir":"/w/a","employeeId":"emp-a","agentId":"team-old"},{"id":"sB","agentDir":"/w/b","employeeId":"emp-b"}]"#,
        );
        write_request_record(&target_dir, "req-target", target_snap, caller_snap);
        assert_eq!(
            check_delivery_in_dir(&reply("sB", "sA", "req-target"), &target_dir),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&target_dir);

        let source_dir = temp_dir("reply-source-meta");
        write_store(&source_dir, base_store);
        write_sessions(
            &source_dir,
            r#"[{"id":"sA","agentDir":"/w/a","employeeId":"emp-a"},{"id":"sB","agentDir":"/w/b","employeeId":"emp-old"}]"#,
        );
        write_request_record(&source_dir, "req-source", target_snap, caller_snap);
        assert_eq!(
            check_delivery_in_dir(&reply("sB", "sA", "req-source"), &source_dir),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&source_dir);
    }

    #[test]
    fn request_rejects_archived_deleted_dual_or_metadata_conflicting_source() {
        let base_store = r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"sA-new","archivedSessionIds":["sA-old"],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#;

        let archived = temp_dir("req-source-archived");
        write_store(&archived, base_store);
        assert_eq!(
            check_delivery_in_dir(&request_from("sA-old", "sB"), &archived),
            Err("SOURCE_SESSION_ARCHIVED".to_string())
        );
        // Unknown standalone source (no employee owner) remains allowed.
        assert!(check_delivery_in_dir(&request_from("unknown-source", "sB"), &archived).is_ok());
        let _ = std::fs::remove_dir_all(&archived);

        let deleted = temp_dir("req-source-deleted");
        write_store(
            &deleted,
            r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":["sA"]}"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request_from("sA", "sB"), &deleted),
            Err("SOURCE_SESSION_DELETED".to_string())
        );
        let _ = std::fs::remove_dir_all(&deleted);

        let dual = temp_dir("req-source-dual");
        write_store(
            &dual,
            r#"{"version":1,"employees":[{"id":"emp-a1","teamAgentId":"team-1","name":"A1","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-a2","teamAgentId":"team-1","name":"A2","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request_from("sA", "sB"), &dual),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&dual);

        let metadata = temp_dir("req-source-meta");
        write_store(
            &metadata,
            r#"{"version":1,"employees":[{"id":"emp-a","teamAgentId":"team-1","name":"A","activeSessionId":"sA","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        write_sessions(
            &metadata,
            r#"[{"id":"sA","agentDir":"/w/a","employeeId":"emp-old"},{"id":"sB","agentDir":"/w/b","employeeId":"emp-b"}]"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request_from("sA", "sB"), &metadata),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&metadata);

        let dual_target = temp_dir("req-target-dual");
        write_store(
            &dual_target,
            r#"{"version":1,"employees":[{"id":"emp-b","teamAgentId":"team-1","name":"B","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1},{"id":"emp-c","teamAgentId":"team-1","name":"C","activeSessionId":"sB","archivedSessionIds":[],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":[]}"#,
        );
        assert_eq!(
            check_delivery_in_dir(&request("sB"), &dual_target),
            Err("SESSION_OWNERSHIP_AMBIGUOUS".to_string())
        );
        let _ = std::fs::remove_dir_all(&dual_target);
    }
}
