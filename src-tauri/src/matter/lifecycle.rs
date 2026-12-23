use super::decision::{Outcome, Reason, Trace};
use super::*;

const WEEK: i64 = 7 * 86_400_000;

pub(super) fn find(state: &State, input: &Create) -> Result<Option<MatterRecord>, String> {
    let a = &input.source_anchor;
    if a.source_kind == SourceKind::Manual {
        return Ok(None);
    }
    let matches = |row: &MatterRecord| {
        let b = &row.source_anchor;
        row.revision_of_matter_id.is_none()
            && row.team_id == input.team_id
            && row.workspace_id == input.workspace_id
            && ((a.source_kind == SourceKind::Chat
                && b.source_kind == SourceKind::Chat
                && a.session_id == b.session_id
                && a.turn_id == b.turn_id)
                || (a.goal_id.is_some() && a.goal_id == b.goal_id && a.session_id == b.session_id)
                || (a.legacy_id.is_some() && a.legacy_id == b.legacy_id))
    };
    if let Some(row) = state.snapshot.records.values().find(|r| matches(r)) {
        return Ok(Some(row.clone()));
    }
    for id in &state.snapshot.archived {
        let row = state.get(id)?;
        if matches(&row) {
            return Err("Source archived".into());
        }
    }
    Ok(None)
}

impl MatterRecord {
    pub(super) fn track(&mut self, key: &str, target: &str, auto: bool) -> Result<bool, String> {
        if self.confidence_tier != Confidence::Candidate
            || matches!(self.status, Status::Archived | Status::Delivered)
        {
            return Ok(false);
        }
        let trace = self.host_trace.get_or_insert_with(|| HostTrace {
            auto_title: auto,
            ..Default::default()
        });
        if trace.ended.is_some()
            || trace.finished.contains_key(key)
            || trace.pending.contains_key(key)
        {
            return Ok(false);
        }
        trace.pending.insert(key.into(), target.into());
        self.expires_at_ms = None;
        Ok(true)
    }
}
impl MatterStore {
    pub(super) fn host_start(
        &self,
        input: Value,
        key: &str,
        target: &str,
    ) -> Result<(Value, Outcome, Option<Reason>), String> {
        let mut state = self.lock()?;
        let before = state.snapshot.sequence;
        let row = self.create(
            &mut state,
            serde_json::from_value(input).map_err(err)?,
            None,
            Some((key, target)),
        )?;
        let (outcome, reason) = if state.snapshot.sequence == before {
            (Outcome::Attached, Some(Reason::AlreadyLinked))
        } else if row["revision"] == 1 {
            (Outcome::Created, None)
        } else {
            (Outcome::Attached, None)
        };
        Ok((row, outcome, reason))
    }
    pub(super) fn host_finish(
        &self,
        key: &str,
        target: &str,
        blocked: bool,
        at: i64,
    ) -> Result<bool, String> {
        let mut state = self.lock()?;
        let Some(mut row) = state
            .snapshot
            .records
            .values()
            .find(|r| {
                r.host_trace
                    .as_ref()
                    .is_some_and(|t| t.pending.get(key).is_some_and(|s| s == target))
            })
            .cloned()
        else {
            return Ok(false);
        };
        if matches!(row.status, Status::Archived | Status::Delivered) {
            return Ok(false);
        }
        let trace = row.host_trace.as_mut().ok_or("Missing host proof")?;
        trace.pending.remove(key);
        trace.finished.insert(key.into(), target.into());
        trace.blocked |= blocked;
        if trace.pending.is_empty() && trace.ended.is_none() {
            trace.ended = Some(at);
            if row.confidence_tier == Confidence::Candidate {
                row.expires_at_ms = Some(at.saturating_add(WEEK));
            }
        }
        row.bump();
        state.save(&row)?;
        Ok(true)
    }
}

pub(crate) fn start(input: Value, key: &str, target: &str, trace: &Trace) {
    let Ok(store) = ipc::store() else {
        trace.record(Outcome::Failed, Some(Reason::StoreUnavailable), None);
        return;
    };
    match store.host_start(input, key, target) {
        Ok((row, outcome, reason)) => {
            trace.record(outcome, reason, row["id"].as_str());
            ipc::broadcast();
        }
        Err(error) => {
            let (outcome, reason) = refusal(&error);
            trace.record(outcome, Some(reason), None);
        }
    }
}

pub(super) fn refusal(error: &str) -> (Outcome, Reason) {
    let reason = Reason::from_error(error, Reason::StoreError);
    let outcome = match reason {
        Reason::StoreError => Outcome::Failed,
        Reason::SourceSuppressed => Outcome::Suppressed,
        _ => Outcome::Rejected,
    };
    (outcome, reason)
}
pub(crate) fn finish(key: &str, target: &str, blocked: bool) {
    let Some(store) = ipc::initialized() else {
        return;
    };
    match store.host_finish(key, target, blocked, now()) {
        Ok(true) => ipc::broadcast(),
        Ok(false) => (),
        Err(_) => crate::ulog_warn!("[matter] candidate settlement unavailable"),
    }
}

pub(crate) fn bind_create(data: &Path, caller: &Caller, input: &mut Value) -> Result<(), String> {
    evidence::bind_input(data, "create", input, caller)
}

pub(crate) fn prepare(
    data: &Path,
    caller: &Caller,
    input: &mut Value,
    goal: Option<&str>,
) -> Result<(), String> {
    evidence::bind_input(data, "create", input, caller)?;
    if let Some(id) = goal {
        input["sourceAnchor"]["goalId"] = json!(id);
    }
    input["title"] = input["sourceAnchor"]["quote"].clone();
    Ok(())
}

pub(crate) fn mature_title(session: &str, title: &str) {
    let Some(title) = evidence::safe_excerpt(title) else {
        return;
    };
    let Some(store) = ipc::initialized() else {
        return;
    };
    let Ok(mut state) = store.lock() else { return };
    let mut matches = state
        .snapshot
        .records
        .values()
        .filter(|r| r.source_anchor.session_id == session);
    let Some(mut row) = matches.next().cloned() else {
        return;
    };
    if matches.next().is_some()
        || row.confidence_tier != Confidence::Candidate
        || !row.visible(None)
        || !row.host_trace.as_ref().is_some_and(|t| t.auto_title)
        || row.title == title
        || state.snapshot.archived.iter().any(|id| {
            state
                .get(id)
                .map_or(true, |r| r.source_anchor.session_id == session)
        })
    {
        return;
    }
    row.title = title;
    row.bump();
    if state.save(&row).is_ok() {
        drop(state);
        ipc::broadcast();
    }
}
