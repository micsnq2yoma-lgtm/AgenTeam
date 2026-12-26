pub(crate) mod capsules;
use super::*;
use std::sync::OnceLock;

static STORE: OnceLock<Result<MatterStore, String>> = OnceLock::new();
// Serializes cross-store link/close. Task control is always taken afterwards,
// with no std::sync guard held across an await.
pub(super) static CONTROL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn goal_waiting(session: &str, turn: &str) -> Result<bool, String> {
    store()?.goal_waiting(session, turn)
}

pub(crate) fn hierarchy_query(
    team_id: &str,
    matter_id: Option<&str>,
    caller_session_id: &str,
    caller_turn_id: Option<&str>,
) -> Result<Value, String> {
    store()?.hierarchy_query(team_id, matter_id, caller_session_id, caller_turn_id)
}

pub(crate) fn hierarchy_sync(
    team_id: &str,
    matter_id: &str,
    owner_employee_id: Option<String>,
    direct_bypass: Option<Value>,
    dispatch_stats: Option<Value>,
) -> Result<Value, String> {
    store()?.hierarchy_sync(
        team_id,
        matter_id,
        owner_employee_id,
        direct_bypass,
        dispatch_stats,
    )
}

pub(super) fn initialized() -> Option<&'static MatterStore> {
    STORE.get()?.as_ref().ok()
}

pub(super) fn store() -> Result<&'static MatterStore, String> {
    STORE
        .get_or_init(|| {
            let root = crate::app_dirs::agenteam_data_dir().ok_or("Missing app data directory")?;
            MatterStore::open(&root)
        })
        .as_ref()
        .map_err(Clone::clone)
}

/// Read-only. Never opens the store, and never repeats an error that may quote a path.
pub(super) fn status(team: &str) -> Value {
    let Some(opened) = STORE.get() else {
        return json!({"state":"not_opened"});
    };
    let Ok(state) = opened
        .as_ref()
        .map_err(Clone::clone)
        .and_then(MatterStore::lock)
    else {
        return json!({"state":"unavailable"});
    };
    let own = || {
        state
            .snapshot
            .records
            .values()
            .filter(|r| r.team_id == team && r.visible(None))
    };
    json!({
        "state": "ready",
        "sequence": state.snapshot.sequence,
        "matters": own().count(),
        "candidates": own().filter(|r| r.confidence_tier == Confidence::Candidate).count(),
    })
}

async fn drain_retirements() -> Result<(), String> {
    let matters = store()?;
    let pending = matters.lock()?.snapshot.retirements.clone();
    for (id, watchers) in pending {
        let tasks = crate::task::get_task_store().ok_or("Task store unavailable")?;
        let generations = watchers.into_iter().collect();
        tasks
            .retire_internal_watchers_for_matter(&id, &generations)
            .await?;
        matters.lock()?.commit(vec![Change::Retired(id)])?;
    }
    Ok(())
}

pub(crate) async fn recover() {
    if let Ok(store) = store() {
        tauri::async_runtime::spawn(async move {
            loop {
                if let Err(error) = waits::run(store).await {
                    crate::ulog_warn!("[matter] deadline failed: {}", error);
                    waits::on_change().await;
                }
            }
        });
    }
    let _control = CONTROL.lock().await;
    let before = store().and_then(|s| Ok(s.lock()?.snapshot.sequence)).ok();
    if let Err(e) = drain_retirements().await {
        crate::ulog_warn!("[matter] pending retirement recovery: {}", e);
    }
    let after = store().and_then(|s| Ok(s.lock()?.snapshot.sequence)).ok();
    drop(_control);
    if before != after {
        broadcast();
    }
}

pub(crate) async fn dispatch(
    action: String,
    input: Value,
    caller: Option<Caller>,
) -> Result<Value, String> {
    // Must answer even when the store cannot be opened.
    if action == "diagnose" {
        let caller = caller.ok_or("Matter not found")?;
        return Ok(decision::diagnose(&caller.team_id));
    }
    if action == "create" && caller.is_none() {
        crate::management_api::matter::verify_desktop(&input)
            .await
            .ok_or("Matter not found")?;
    }
    let _control = CONTROL.lock().await;
    let before = store()?.lock()?.snapshot.sequence;
    let close = matches!(action.as_str(), "deliver" | "archive");
    let result = tauri::async_runtime::spawn_blocking(move || {
        let store = store()?;
        match action.as_str() {
            "update" if input.get("hostInteraction").is_some() => interaction::report(
                store,
                caller.as_ref().ok_or("Host only")?,
                &input["hostInteraction"],
            ),
            "claim" if caller.is_none() => store.claim_decision(
                required(&input, "id")?,
                required(&input, "decisionId")?,
                expected(&input)?,
                required(&input, "actionId")?,
                required(&input, "answer")?,
            ),
            "receipt" if caller.is_none() => store.confirm_decision_delivery(
                required(&input, "id")?,
                required(&input, "decisionId")?,
                required(&input, "actionId")?,
            ),
            _ => store.execute(&action, input, caller.as_ref()),
        }
    })
    .await
    .map_err(err)?;
    if close {
        if let Err(e) = drain_retirements().await {
            crate::ulog_warn!("[matter] retirement remains in durable outbox: {}", e);
        }
    }
    let after = store()?.lock()?.snapshot.sequence;
    drop(_control);
    notify_commit(before, after, broadcast);
    let mut result = result?;
    waits::project(&mut result, &store()?.root).await;
    Ok(result)
}
pub(super) fn notify_commit(before: u64, after: u64, emit: impl FnOnce()) {
    if before != after {
        emit();
    }
}
pub(super) fn broadcast() {
    waits::reset();
    crate::session_goal::signal_change(None);
    {
        use tauri::Emitter;
        if let Some(app) = crate::logger::get_app_handle() {
            let _ = app.emit("matter:changed", ());
        }
    }
}

#[tauri::command]
pub(crate) async fn cmd_matter_list(
    include_archived: Option<bool>,
    interactive_only: Option<bool>,
) -> Result<Value, String> {
    if interactive_only == Some(true) {
        return interaction::snapshot();
    }
    dispatch(
        "list".into(),
        json!({"includeArchived":include_archived}),
        None,
    )
    .await
}

#[tauri::command]
pub(crate) async fn cmd_matter_get(id: String) -> Result<Value, String> {
    dispatch("get".into(), json!({"id":id}), None).await
}

macro_rules! desktop_commands {
    ($($name:ident => $action:literal),+ $(,)?) => {
        $(
            #[tauri::command]
            pub(crate) async fn $name(input: Value) -> Result<Value,String> {
                dispatch($action.into(),input,None).await
            }
        )+
    }
}

desktop_commands! {
    cmd_matter_create => "create",
    cmd_matter_update => "update",
    cmd_matter_confirm_candidate => "confirm",
    cmd_matter_accept => "accept",
    cmd_matter_ask_decision => "ask-decision",
    cmd_matter_claim_decision => "claim",
    cmd_matter_dismiss_decision => "dismiss",
    cmd_matter_confirm_decision => "receipt",
    cmd_matter_add_deliverable => "add-deliverable",
    cmd_matter_mark_unavailable => "unavailable",
    cmd_matter_deliver => "deliver",
    cmd_matter_undo => "undo",
    cmd_matter_snooze => "snooze",
    cmd_matter_archive => "archive",
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Parent {
    id: String,
    expected_revision: u64,
}

/// Only the desktop host can mint a lease for a fresh Task. Never adopt a
/// pre-existing Task by ID. The new Task remains unscheduled until linked.
#[tauri::command]
pub(crate) async fn cmd_matter_create_watcher(
    parents: Vec<Parent>,
    input: crate::task::TaskCreateDirectInput,
) -> Result<crate::task::Task, String> {
    let _control = CONTROL.lock().await;
    let matters = store()?;
    let mut rows = BTreeMap::new();
    {
        let state = matters.lock()?;
        for parent in parents {
            let row = state.get(&parent.id)?;
            row.check_revision(parent.expected_revision)?;
            if !matches!(row.status, Status::InProgress | Status::NeedsMe)
                || row.confidence_tier != Confidence::Confirmed
                || row.workspace_id != input.workspace_id
                || rows.insert(parent.id, row).is_some()
            {
                return Err("Expected distinct active parents in this workspace".into());
            }
        }
    }
    let tasks = crate::task::get_task_store().ok_or("Task store unavailable")?;
    let task = tasks
        .create_matter_watcher(input, rows.keys().cloned().collect())
        .await?;
    let generation = task
        .lease_policy
        .as_ref()
        .ok_or("Missing watcher lease")?
        .generation;
    let changes = rows
        .into_values()
        .map(|mut row| {
            row.linked_watcher_task_ids.push(task.id.clone());
            row.watcher_generations.insert(task.id.clone(), generation);
            row.bump();
            Change::Save(Box::new(row))
        })
        .collect();
    matters.lock()?.commit(changes)?;
    drop(_control);
    broadcast();
    Ok(task)
}

#[tauri::command]
pub(crate) async fn cmd_matter_plan_source(session_id: String) -> Option<Value> {
    let proof = crate::management_api::matter::desktop_plan_source(&session_id)?;
    let turn = proof["turnId"].as_str()?;
    let state = initialized()?.lock().ok()?;
    if state
        .snapshot
        .suppressed_sources
        .contains(&(session_id, turn.into()))
    {
        return None;
    }
    Some(json!({"turnId":turn, "teamId":proof["teamId"]}))
}

/// Metadata only: never initialize MatterStore or read conversation bodies.
#[tauri::command]
pub(crate) async fn cmd_matter_evaluate_sessions(
    session_ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    let root = crate::app_dirs::agenteam_data_dir().ok_or("Missing app data directory")?;
    tauri::async_runtime::spawn_blocking(move || {
        crate::management_api::matter::evaluate_sessions(&root, &session_ids)
    })
    .await
    .map_err(|_| "Session admission unavailable".to_string())
}
