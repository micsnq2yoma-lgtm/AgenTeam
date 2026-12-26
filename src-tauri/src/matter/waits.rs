use super::*;

// Callbacks are conditional clears, never a new authority. The outer caller
// must still pass the live-turn check and the current matter revision fence.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Callback {
    team_id: String,
    workspace_id: String,
    matter_id: String,
    added_revision: u64,
    source_revision: u64,
    outcome: String,
}

impl MatterRecord {
    pub(super) fn mutate_wait(
        &mut self,
        action: &str,
        mut input: Value,
        caller: Option<&Caller>,
        root: &Path,
    ) -> Result<bool, String> {
        if matches!(self.status, Status::Archived | Status::Delivered) {
            return Err("Closed matter".into());
        }
        let revision = expected(&input)?;
        let fields = input.as_object_mut().ok_or("Expected object")?;
        fields.remove("id");
        fields.remove("expectedRevision");
        match action {
            "snooze" if caller.is_none() && (self.blocked() || self.awaiting_acceptance(root)) => {
                self.check_revision(revision)?;
                let until: Option<i64> = serde_json::from_value(
                    fields.remove("snoozedUntilMs").ok_or("Missing snooze")?,
                )
                .map_err(err)?;
                if !fields.is_empty()
                    || until.is_some_and(|t| t <= now() || t > 9_007_199_254_740_991)
                {
                    return Err("Invalid snooze".into());
                }
                let changed = self.snoozed_until_ms != until;
                self.snoozed_until_ms = until;
                Ok(changed)
            }
            "wait-set" => {
                let wait: WaitInput = serde_json::from_value(input).map_err(err)?;
                if wait.wait_key.is_empty()
                    || wait.wait_key.len() > 128
                    || !wait
                        .wait_key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    || wait.r#ref.trim().is_empty()
                    || wait.r#ref.len() > 1024
                    || wait.reason.trim().is_empty()
                    || wait.reason.len() > 1024
                {
                    return Err("Invalid business wait".into());
                }
                if let Some(active) = self
                    .external_waits
                    .iter()
                    .find(|a| a.input.wait_key == wait.wait_key)
                {
                    return if active.input == wait {
                        Ok(false)
                    } else {
                        Err("Clear existing wait before replacing it".into())
                    };
                }
                self.check_revision(revision)?;
                if self.external_waits.len() >= 64 {
                    return Err("Matter wait limit (64) reached".into());
                }
                let ts = now();
                if (wait.kind == WaitKind::Time && wait.not_before_ms.is_none())
                    || wait
                        .not_before_ms
                        .is_some_and(|t| t <= ts || t > 9_007_199_254_740_991)
                {
                    return Err("Expected future notBeforeMs".into());
                }
                self.external_waits.push(ExternalWait {
                    input: wait,
                    wait_id: uuid::Uuid::new_v4().to_string(),
                    added_revision: self.revision + 1,
                    since_ms: ts,
                    declared_by_session_id: caller.map_or_else(
                        || self.source_anchor.session_id.clone(),
                        |c| c.actor_session_id.clone(),
                    ),
                    declared_in_turn_id: caller.map_or_else(
                        || self.source_anchor.turn_id.clone(),
                        |c| c.actor_turn_id.clone(),
                    ),
                });
                Ok(true)
            }
            "wait-clear" => {
                let key = required(&input, "waitKey")?;
                let id = input
                    .get("waitId")
                    .map(|_| required(&input, "waitId"))
                    .transpose()?;
                let callback = input
                    .get("callback")
                    .map(|v| serde_json::from_value::<Callback>(v.clone()).map_err(err))
                    .transpose()?;
                if input
                    .as_object()
                    .unwrap()
                    .keys()
                    .any(|k| !matches!(k.as_str(), "waitKey" | "waitId" | "callback"))
                {
                    return Err("Unexpected clear field".into());
                }
                let Some(index) = self
                    .external_waits
                    .iter()
                    .position(|a| a.input.wait_key == key && id.is_none_or(|id| id == a.wait_id))
                else {
                    return Ok(false);
                };
                let active = &self.external_waits[index];
                if let Some(proof) = callback {
                    if proof.team_id != self.team_id
                        || proof.workspace_id != self.workspace_id
                        || proof.matter_id != self.id
                        || id != Some(active.wait_id.as_str())
                        || proof.added_revision != active.added_revision
                        || proof.source_revision != revision
                        || proof.source_revision < active.added_revision
                    {
                        return Err("Wait callback does not match this declaration".into());
                    }
                    if proof.outcome != "completed" {
                        return Err(
                            "External wait failed, expired or revoked; still blocking delivery"
                                .into(),
                        );
                    }
                    if active.input.not_before_ms.is_some_and(|at| at > now()) {
                        return Err("Wait is not due".into());
                    }
                }
                self.check_revision(revision)?;
                self.external_waits.remove(index);
                Ok(true)
            }
            _ => Err("Unsupported wait operation".into()),
        }
    }
}

// One host timer for the earliest live deadline. A changed row invalidates the
// snapshot even if the new declaration reuses its business key.
#[derive(PartialEq, Eq, Clone)]
pub(super) struct Deadline {
    team: String,
    workspace: String,
    id: String,
    revision: u64,
    at: i64,
    instance: Option<(String, u64)>,
}
impl MatterRecord {
    fn deadline(&self) -> Option<Deadline> {
        let times = self
            .external_waits
            .iter()
            .filter(|w| w.input.kind == WaitKind::Time)
            .filter_map(|w| {
                Some((
                    w.input.not_before_ms?,
                    Some((w.wait_id.clone(), w.added_revision)),
                ))
            });
        let (at, instance) = times
            .chain(self.snoozed_until_ms.map(|at| (at, None)))
            .min()?;
        Some(Deadline {
            team: self.team_id.clone(),
            workspace: self.workspace_id.clone(),
            id: self.id.clone(),
            revision: self.revision,
            at,
            instance,
        })
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct WaitContinuation {
    pub session_id: String,
    pub matter_id: String,
    pub matter_title: String,
    pub wait_key: String,
    pub wait_id: String,
    pub revision: u64,
}

impl WaitContinuation {
    pub(crate) fn to_inbox_message(&self) -> crate::inbox::types::PendingInboxMessage {
        crate::inbox::types::PendingInboxMessage {
            message_id: format!(
                "matter-wait-continue:{}:{}:{}",
                self.matter_id, self.wait_id, self.revision
            ),
            reply_to_request_message_id: None,
            from_session_id: None,
            source_kind: crate::inbox::types::InboxSourceKind::InternalSession,
            from_label: "Matter Wait Resolver".to_string(),
            to_session_id: self.session_id.clone(),
            text: format!(
                "[Matter Wait Cleared] External disk wait `{}` for confirmed matter \"{}\" ({}) is now satisfied. Continue the matter without waiting for manual confirmation.",
                self.wait_key, self.matter_title, self.matter_id
            ),
            attachments: None,
            reply_back: false,
            timestamp_ms: now(),
            kind: crate::inbox::types::InboxMessageKind::Event,
            in_reply_to: None,
            session_event: None,
            network_return: None,
        }
    }
}

pub(crate) struct WatcherDiskResolveResult {
    pub cleared: usize,
    pub continuations: Vec<WaitContinuation>,
}

impl MatterStore {
    pub(crate) fn resolve_watcher_disk_waits(
        &self,
        task_id: &str,
        lease_generation: u64,
        parent_ids: &[String],
        mut has_active_goal: impl FnMut(&str) -> bool,
    ) -> Result<WatcherDiskResolveResult, String> {
        let mut state = self.lock()?;
        let ts = now();
        let watcher_key = format!("watcher:{task_id}");
        let mut result = WatcherDiskResolveResult {
            cleared: 0,
            continuations: Vec::new(),
        };
        for parent_id in parent_ids {
            let Some(mut row) = state.snapshot.records.get(parent_id).cloned() else {
                continue;
            };
            // Strict safety boundary: Confirmed matters only (never auto-run Candidates),
            // matching lease generation, and strictly mutually exclusive with any active Goal.
            if row.confidence_tier != Confidence::Confirmed
                || matches!(row.status, Status::Archived | Status::Delivered)
                || row.watcher_generations.get(task_id) != Some(&lease_generation)
                || row
                    .host_trace
                    .as_ref()
                    .is_some_and(|t| t.pending.keys().any(|k| k.starts_with("goal:")))
                || has_active_goal(&row.source_anchor.session_id)
            {
                continue;
            }
            let Some(index) = row.external_waits.iter().position(|w| {
                w.input.kind == WaitKind::External
                    && w.added_revision <= row.revision
                    && w.input.not_before_ms.is_none_or(|at| at <= ts)
                    && (w.input.r#ref == task_id
                        || w.input.r#ref.starts_with("disk:")
                        || w.input.wait_key == watcher_key)
            }) else {
                continue;
            };
            let removed = row.external_waits.remove(index);
            let remaining = row.external_waits.len() as u64;
            row.bump();
            state.save(&row)?;
            result.cleared += 1;

            let mut trigger_input =
                crate::wake_policy::WakeInput::new(crate::wake_policy::Signal::Trigger, ts.max(0) as u64);
            trigger_input.remaining_waits = Some(remaining);
            if matches!(
                crate::wake_policy::evaluate(&trigger_input),
                crate::wake_policy::Decision::ResolveWait { emit_continue: true }
            ) && !row.blocked()
            {
                let mut cont_input = crate::wake_policy::WakeInput::new(
                    crate::wake_policy::Signal::Continue,
                    ts.max(0) as u64,
                );
                cont_input.blocked = Some(false);
                cont_input.busy = Some(false);
                if matches!(
                    crate::wake_policy::evaluate(&cont_input),
                    crate::wake_policy::Decision::Deliver
                ) && !row.source_anchor.session_id.is_empty()
                {
                    result.continuations.push(WaitContinuation {
                        session_id: row.source_anchor.session_id.clone(),
                        matter_id: row.id.clone(),
                        matter_title: row.title.clone(),
                        wait_key: removed.input.wait_key,
                        wait_id: removed.wait_id,
                        revision: row.revision,
                    });
                }
            }
        }
        Ok(result)
    }

    pub(super) fn goal_waiting(&self, session: &str, turn: &str) -> Result<bool, String> {
        Ok(self.lock()?.snapshot.records.values().any(|row| {
            !matches!(row.status, Status::Archived | Status::Delivered)
                && row
                    .external_waits
                    .iter()
                    .any(|w| w.declared_by_session_id == session && w.declared_in_turn_id == turn)
        }))
    }

    pub(super) fn next_deadline(&self) -> Result<Option<Deadline>, String> {
        Ok(self
            .lock()?
            .snapshot
            .records
            .values()
            .filter_map(MatterRecord::deadline)
            .min_by_key(|d| d.at))
    }
    pub(super) fn expire(&self, d: &Deadline, ts: i64) -> Result<bool, String> {
        let mut state = self.lock()?;
        let Some(mut row) = state.snapshot.records.get(&d.id).cloned() else {
            return Ok(false);
        };
        if ts < d.at || row.deadline().as_ref() != Some(d) {
            return Ok(false);
        }
        if let Some((id, rev)) = &d.instance {
            row.external_waits
                .retain(|w| w.wait_id != *id || w.added_revision != *rev);
        } else {
            row.snoozed_until_ms = None;
        }
        row.bump();
        state.save(&row)?;
        Ok(true)
    }
}

static RESET: tokio::sync::Notify = tokio::sync::Notify::const_new();
pub(super) async fn on_change() {
    RESET.notified().await;
}
pub(super) fn reset() {
    RESET.notify_one();
}

pub(crate) async fn resolve_and_deliver_watcher_disk_waits<F, Fut>(
    store: &MatterStore,
    task_id: &str,
    lease_generation: u64,
    parent_ids: &[String],
    active_goal_sessions: &std::collections::HashSet<String>,
    mut deliver: F,
) -> Result<WatcherDiskResolveResult, String>
where
    F: FnMut(crate::inbox::types::PendingInboxMessage) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let outcome = store.resolve_watcher_disk_waits(
        task_id,
        lease_generation,
        parent_ids,
        |sid| active_goal_sessions.contains(sid),
    )?;
    for cont in &outcome.continuations {
        deliver(cont.to_inbox_message()).await;
    }
    Ok(outcome)
}

/// Host-level zero-token disk wait clearance for authorized Confirmed matters.
/// Runs before task_scheduler reserves any model session or consumes tokens.
pub(crate) async fn try_resolve_disk_wait_from_watcher(
    task: &crate::task::Task,
    app_handle: &std::sync::Arc<tokio::sync::RwLock<Option<tauri::AppHandle>>>,
) -> Result<bool, String> {
    let Some(lease) = task.lease_policy.as_ref() else {
        return Ok(false);
    };
    if lease.parent_ids.is_empty() || !task.effective_trigger().is_command() {
        return Ok(false);
    }
    let Some(store) = ipc::initialized() else {
        return Ok(false);
    };
    let goal_manager = crate::session_goal::get_session_goal_manager();
    // Hold ipc::CONTROL across both the fail-closed Goal check and the atomic wait clear
    // to eliminate the concurrent Goal-start window, then drop before async inbox delivery.
    let outcome = {
        let _control = ipc::CONTROL.lock().await;
        let sessions: Vec<String> = {
            let state = store.lock()?;
            lease
                .parent_ids
                .iter()
                .filter_map(|id| state.snapshot.records.get(id))
                .map(|row| row.source_anchor.session_id.clone())
                .filter(|sid| !sid.is_empty())
                .collect()
        };
        let mut active_goal_sessions = std::collections::HashSet::new();
        for sid in sessions {
            if matches!(
                goal_manager.get_for_session(&sid, None, false).await,
                Ok(Some(_)) | Err(_)
            ) {
                active_goal_sessions.insert(sid);
            }
        }
        store.resolve_watcher_disk_waits(
            &task.id,
            lease.generation,
            &lease.parent_ids,
            |sid| active_goal_sessions.contains(sid),
        )?
    };
    if outcome.cleared > 0 {
        ipc::broadcast();
        if !outcome.continuations.is_empty() {
            let app = app_handle.read().await.clone();
            let manager = crate::management_api::get_sidecar_state();
            if let (Some(app), Some(manager)) = (app, manager) {
                for cont in &outcome.continuations {
                    let msg = cont.to_inbox_message();
                    let _ = crate::inbox::deliver::deliver_existing_session_with_resume(
                        &app, manager, msg, None,
                    )
                    .await;
                }
            }
        }
        return Ok(true);
    }
    Ok(false)
}
pub(super) async fn run(store: &'static MatterStore) -> Result<(), String> {
    loop {
        let Some(deadline) = store.next_deadline()? else {
            RESET.notified().await;
            continue;
        };
        let delay = std::time::Duration::from_millis((deadline.at - now()).max(0) as u64);
        tokio::select! {
            _ = RESET.notified() => continue,
            _ = tokio::time::sleep(delay) => {
                let control = ipc::CONTROL.lock().await;
                let changed = store.expire(&deadline, now())?;
                drop(control);
                if changed { ipc::broadcast(); }
            }
        }
    }
}

fn requests(root: &Path) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(root.join("inbox-requests")) else {
        return vec![];
    };
    entries
        .flatten()
        .filter_map(|file| {
            if !file.file_type().ok()?.is_file()
                || file.path().extension()? != "json"
                || file.metadata().ok()?.len() > 1024 * 1024
            {
                return None;
            }
            let v: Value = serde_json::from_slice(&std::fs::read(file.path()).ok()?).ok()?;
            (v["version"] == 1
                && v["replyBack"] == true
                && v["sourceKind"] == "internal-session"
                && matches!(
                    v["state"].as_str(),
                    Some("awaiting_reply" | "pending_dispatch")
                ))
            .then_some(v)
        })
        .collect()
}

fn compose(
    row: &mut Value,
    requests: &[Value],
    watches: &[Value],
    owners: &BTreeMap<(String, String), String>,
) {
    let owner = (
        row["teamId"].as_str().unwrap_or_default().to_owned(),
        row["ownerEmployeeId"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    );
    let trusted = row
        .as_object_mut()
        .and_then(|obj| obj.remove("hostRequests"));
    let Some(session) = trusted
        .as_ref()
        .and_then(|_| row["sourceAnchor"]["sessionId"].as_str())
        .or_else(|| owners.get(&owner).map(String::as_str))
        .or_else(|| row["sourceAnchor"]["sessionId"].as_str())
    else {
        return;
    };
    let mut waits = row["externalWaits"].as_array().cloned().unwrap_or_default();
    for d in row["decisions"].as_array().into_iter().flatten() {
        if matches!(d["status"].as_str(), Some("pending" | "confirming")) {
            waits.push(json!({"kind":"user","decisionId":d["decisionId"],"ref":d["requestId"],"reason":d["prompt"]}));
        }
    }
    if matches!(row["status"].as_str(), Some("in_progress" | "needs_me")) {
        let mut agents = BTreeMap::new();
        for r in requests.iter().filter(|r| {
            r["fromSessionId"] == session
                && (r["callerOwner"].is_null() || r["callerOwner"]["teamAgentId"] == row["teamId"])
        }) {
            if let (Some(target), Some(id)) = (r["toSessionId"].as_str(), r["messageId"].as_str()) {
                if trusted
                    .as_ref()
                    .is_some_and(|requests| requests[id] != target)
                {
                    continue;
                }
                agents.insert(
                    (target, id),
                    json!({"kind":"agent","targetSessionId":target,"requestEventId":id,"ref":id,"sinceMs":r["createdAtMs"],"reason":"reply"}),
                );
            }
        }
        for w in watches
            .iter()
            .filter(|w| trusted.is_none() && w["watcherSessionId"] == session)
        {
            let Some(target) = w["targetSessionId"].as_str() else {
                continue;
            };
            if w["requestEventIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .any(|id| agents.contains_key(&(target, id)))
            {
                continue;
            }
            waits.push(json!({"kind":"agent","targetSessionId":target,"watchId":w["watchId"],"ref":w["watchId"],"reason":"watch"}));
        }
        waits.extend(agents.into_values());
    }
    row["waitingOn"] = Value::Array(waits);
}
pub(super) async fn project(result: &mut Value, root: &Path) {
    project_with_owners(result, root).await;
}

pub(super) async fn project_with_owners(
    result: &mut Value,
    root: &Path,
) -> BTreeMap<(String, String), String> {
    let rows = match result {
        Value::Array(rows) => rows.as_mut_slice(),
        row => std::slice::from_mut(row),
    };
    if !rows.iter().any(|row| row.get("sourceAnchor").is_some()) {
        return BTreeMap::new();
    }
    let root = root.to_owned();
    let pending = tauri::async_runtime::spawn_blocking(move || {
        let owners = crate::employee_store::read_employees_snapshot_in_dir(&root)
            .into_iter()
            .filter(|e| !e.active_session_id.is_empty())
            .map(|e| ((e.team_agent_id, e.id), e.active_session_id))
            .collect::<BTreeMap<_, _>>();
        (requests(&root), owners)
    });
    let watches = crate::management_api::matter::watch_index().await;
    let (pending, owners) = pending.await.unwrap_or_default();
    for row in rows {
        compose(row, &pending, &watches, &owners);
    }
    owners
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_requests_and_exact_watch_overlap() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("inbox-requests");
        std::fs::create_dir(&path).unwrap();
        let write = |id: &str, reply: bool, state: &str| {
            std::fs::write(path.join(format!("{id}.json")),json!({"version":1,"messageId":id,"fromSessionId":"parent","toSessionId":"child","state":state,"replyBack":reply,"sourceKind":"internal-session"}).to_string()).unwrap()
        };
        write("A", true, "awaiting_reply");
        write("B", true, "pending_dispatch");
        write("C", false, "pending_dispatch");
        let count = |w: &[Value]| {
            let mut row = json!({"sourceAnchor":{"sessionId":"parent"},"status":"in_progress"});
            compose(&mut row, &requests(dir.path()), w, &BTreeMap::new());
            row["waitingOn"].as_array().unwrap().len()
        };
        assert_eq!(
            count(&[
                json!({"watcherSessionId":"parent","targetSessionId":"child","watchId":"w","requestEventIds":["A"]})
            ]),
            2
        );
        assert_eq!(
            count(&[
                json!({"watcherSessionId":"parent","targetSessionId":"child","watchId":"unrelated"})
            ]),
            3
        );
        assert_eq!(count(&[]), 2);
        write("A", true, "replied");
        assert_eq!(count(&[]), 1);
        write("B", true, "replied");
        assert_eq!(count(&[]), 0);
    }
}
