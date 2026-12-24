use super::decision::{Outcome, Reason, Trace};
use super::*;

pub(super) const CANDIDATE_TTL_MS: i64 = 2 * 3_600_000;

/// The receipt behind a receipt turn. The host read it from its own record of
/// that turn, so it proves which earlier requests are being answered.
#[derive(Clone, Debug)]
pub(crate) struct Chain {
    /// The session that sent those requests and is now reading the answer.
    pub(crate) session: String,
    pub(crate) team: String,
    pub(crate) child: String,
    pub(crate) requests: Vec<String>,
}

impl Chain {
    fn links(&self, r: &MatterRecord) -> bool {
        r.team_id == self.team
            && r.source_anchor.session_id == self.session
            && r.host_trace.as_ref().is_some_and(|t| {
                !self.requests.is_empty()
                    && self.requests.iter().all(|id| {
                        let k = format!("reply:{id}");
                        t.finished.get(&k).or_else(|| t.pending.get(&k)) == Some(&self.child)
                    })
            })
    }
}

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
                && (a.turn_id == b.turn_id
                    || row
                        .host_trace
                        .as_ref()
                        .is_some_and(|t| t.source_turn_ids.contains(&a.turn_id))))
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
        if matches!(self.status, Status::Archived | Status::Delivered) {
            return Ok(false);
        }
        let trace = self.host_trace.get_or_insert_with(|| HostTrace {
            auto_title: auto,
            ..Default::default()
        });
        if trace.finished.contains_key(key) || trace.pending.contains_key(key) {
            return Ok(false);
        }
        if trace.ended.take().is_some() {
            trace.blocked = false;
        }
        trace.pending.insert(key.into(), target.into());
        self.expires_at_ms = None;
        Ok(true)
    }
}
impl MatterStore {
    #[cfg(test)]
    pub(super) fn host_start(
        &self,
        input: Value,
        key: &str,
        target: &str,
    ) -> Result<(Value, Outcome, Option<Reason>), String> {
        self.dispatch_with_keys(input, key, target, &mut ownership::Evidence::default())
    }
    pub(super) fn dispatch_with_keys(
        &self,
        input: Value,
        key: &str,
        target: &str,
        proof: &mut ownership::Evidence<'_>,
    ) -> Result<(Value, Outcome, Option<Reason>), String> {
        let mut state = self.lock()?;
        let before = state.snapshot.sequence;
        let row = self.create(
            &mut state,
            serde_json::from_value(input).map_err(err)?,
            None,
            Some((key, target, proof)),
        )?;
        let (outcome, reason) = if state.snapshot.sequence == before {
            (Outcome::Attached, Some(Reason::AlreadyLinked))
        } else if !proof.suggestions.is_empty() {
            (Outcome::Suggested, Some(Reason::AmbiguousMerge))
        } else if row["revision"] == 1 {
            (Outcome::Created, None)
        } else {
            (Outcome::Attached, None)
        };
        Ok((row, outcome, reason))
    }
    #[cfg(test)]
    pub(super) fn host_finish(
        &self,
        key: &str,
        target: &str,
        blocked: bool,
        at: i64,
    ) -> Result<bool, String> {
        self.finish_with_keys(key, target, blocked, at, &[])
    }
    pub(super) fn finish_with_keys(
        &self,
        key: &str,
        target: &str,
        blocked: bool,
        at: i64,
        keys: &[String],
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
        trace.register(keys, "");
        trace.pending.remove(key);
        if trace.completion_order.is_empty() {
            trace
                .completion_order
                .extend(trace.finished.keys().cloned());
        }
        trace.completion_order.push(key.into());
        while trace.completion_order.len() > 2048 {
            trace.finished.remove(&trace.completion_order.remove(0));
        }
        trace.finished.insert(key.into(), target.into());
        trace.blocked |= blocked;
        if trace.pending.is_empty() {
            if !key.starts_with("reply:") && trace.ended.is_none() {
                trace.ended = Some(at);
            }
            if row.confidence_tier == Confidence::Candidate {
                row.expires_at_ms = Some(at.saturating_add(CANDIDATE_TTL_MS));
            }
        }
        row.bump();
        state.save(&row)?;
        Ok(true)
    }
    #[cfg(test)]
    pub(super) fn host_continue(
        &self,
        chain: &Chain,
        key: &str,
        target: &str,
    ) -> Result<(Value, Outcome, Option<Reason>), String> {
        self.continue_with_keys(chain, key, target, &[], "")
    }
    pub(super) fn continue_with_keys(
        &self,
        chain: &Chain,
        key: &str,
        target: &str,
        keys: &[String],
        turn: &str,
    ) -> Result<(Value, Outcome, Option<Reason>), String> {
        let mut state = self.lock()?;
        let mut hits = state.snapshot.records.values().filter(|r| chain.links(r));
        let Some(mut row) = hits.next().cloned() else {
            for id in &state.snapshot.archived {
                if chain.links(&state.get(id)?) {
                    return Err("Source archived".into());
                }
            }
            return Err("Internal receipt".into());
        };
        if hits.next().is_some() || matches!(row.status, Status::Delivered | Status::Archived) {
            return Err("Internal receipt".into());
        }
        if !row.visible(None) {
            return Err("Matter not found".into());
        }
        let changed = row.track(key, target, false)?;
        if changed {
            if let Some(t) = row.host_trace.as_mut() {
                t.register(keys, turn);
            }
            row.bump();
            state.save(&row)?;
        }
        Ok((
            row.projection(&self.root)?,
            Outcome::Attached,
            (!changed).then_some(Reason::AlreadyLinked),
        ))
    }
    pub(super) fn host_settle(&self, chain: &Chain, at: i64) -> Result<bool, String> {
        let mut state = self.lock()?;
        let rows: Vec<_> = state
            .snapshot
            .records
            .values()
            .filter(|r| {
                chain.links(r)
                    && !matches!(r.status, Status::Delivered | Status::Archived)
                    && r.host_trace.as_ref().is_some_and(|t| {
                        t.pending.is_empty() && t.ended.is_none() && !t.finished.is_empty()
                    })
            })
            .cloned()
            .collect();
        let changed = !rows.is_empty();
        for mut row in rows {
            row.host_trace.as_mut().ok_or("Missing host proof")?.ended = Some(at);
            if row.confidence_tier == Confidence::Candidate {
                row.expires_at_ms = Some(at.saturating_add(CANDIDATE_TTL_MS));
            }
            row.bump();
            state.save(&row)?;
        }
        Ok(changed)
    }
}

pub(crate) fn settle(chain: &Chain) {
    if let Some(store) = ipc::initialized() {
        match store.host_settle(chain, now()) {
            Ok(true) => ipc::broadcast(),
            Ok(false) => (),
            Err(_) => crate::ulog_warn!("[matter] turn settlement unavailable"),
        }
    }
}

pub(crate) fn start(input: Value, key: &str, target: &str, trace: &Trace, keys: &[String]) {
    let Ok(store) = ipc::store() else {
        trace.record(Outcome::Failed, Some(Reason::StoreUnavailable), None);
        return;
    };
    let mut proof = ownership::Evidence {
        keys,
        ..Default::default()
    };
    match store.dispatch_with_keys(input, key, target, &mut proof) {
        Ok((row, outcome, reason)) => {
            let mut trace = trace.clone();
            if let Some(k) = proof.matched {
                trace.merge_key = k;
            }
            trace.record(outcome, reason, row["id"].as_str());
            ipc::broadcast();
        }
        Err(error) => {
            let (outcome, reason) = refusal(&error);
            trace.record(outcome, Some(reason), None);
        }
    }
}

pub(crate) fn resume(chain: &Chain, key: &str, target: &str, trace: &Trace, keys: &[String]) {
    let Ok(store) = ipc::store() else {
        trace.record(Outcome::Failed, Some(Reason::StoreUnavailable), None);
        return;
    };
    match store.continue_with_keys(
        chain,
        key,
        target,
        keys,
        trace.turn_id.as_deref().unwrap_or_default(),
    ) {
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
    finish_reply(key, target, blocked, &[]);
}
pub(crate) fn finish_reply(key: &str, target: &str, blocked: bool, keys: &[String]) {
    let Some(store) = ipc::initialized() else {
        return;
    };
    match store.finish_with_keys(key, target, blocked, now(), keys) {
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
    task: Option<&str>,
) -> Result<(), String> {
    evidence::bind_input(data, "create", input, caller)?;
    if let Some(id) = goal {
        input["sourceAnchor"]["goalId"] = json!(id);
    }
    let quote = input["sourceAnchor"]["quote"]
        .as_str()
        .ok_or("No safe quote")?;
    let short_quote = quote.chars().filter(|c| !c.is_whitespace()).count() < 6;
    let fallback = task
        .filter(|_| short_quote)
        .and_then(evidence::safe_excerpt)
        .filter(|s| s.chars().count() >= 6);
    if short_quote && fallback.is_none() {
        return Err("Short confirmation without anchor".into());
    }
    input["title"] = json!(fallback.as_deref().unwrap_or(quote));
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
        || row.locked_fields.iter().any(|k| k == "title")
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
