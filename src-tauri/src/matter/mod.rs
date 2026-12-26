//! One local writer for host IPC and internal, live-turn management calls.
mod artifact;
pub(crate) mod decision;
mod evidence;
mod interaction;
pub(crate) mod ipc;
pub(crate) mod lifecycle;
pub(crate) mod ownership;
mod storage;
#[cfg(test)]
mod tests;
mod types;
pub(crate) mod waits;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use storage::{Change, State};
use types::*;
pub(crate) use types::{Caller, WatcherGrant};

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| format!("Missing {key}"))
}
fn expected(value: &Value) -> Result<u64, String> {
    value["expectedRevision"]
        .as_u64()
        .ok_or_else(|| "Missing expectedRevision".into())
}

const EDITABLE: &[&str] = &[
    "title",
    "progressSummary",
    "ownerEmployeeId",
    "participantEmployeeIds",
    "initiativeId",
    "requireHumanAcceptance",
    "directBypasses",
    "dispatchStats",
];

impl MatterRecord {
    fn is_candidate_active(&self) -> bool {
        self.confidence_tier == Confidence::Candidate
            && self
                .host_trace
                .as_ref()
                .is_some_and(|t| !t.pending.is_empty())
    }

    fn is_stale_legacy_candidate(&self, ts: i64) -> bool {
        if self.confidence_tier != Confidence::Candidate {
            return false;
        }
        if self.expires_at_ms.is_some_and(|at| at <= ts) {
            return true;
        }
        if !self.is_candidate_active()
            && ts.saturating_sub(self.updated_at_ms) >= lifecycle::CANDIDATE_TTL_MS
        {
            return true;
        }
        evidence::has_wrapper_noise(&self.title)
            || evidence::has_wrapper_noise(&self.source_anchor.quote)
    }

    fn attribution_projection(&self) -> Value {
        let mut turns = std::collections::HashSet::new();
        if !self.source_anchor.turn_id.is_empty() {
            turns.insert(self.source_anchor.turn_id.as_str());
        }
        if let Some(trace) = &self.host_trace {
            for t in &trace.source_turn_ids {
                if !t.is_empty() {
                    turns.insert(t.as_str());
                }
            }
        }
        let mut total_input: u64 = 0;
        let mut total_output: u64 = 0;
        let mut total_cache_read: u64 = 0;
        let mut total_cache_write: u64 = 0;
        let mut reported_turns: u64 = 0;
        if !self.source_anchor.session_id.is_empty() && !turns.is_empty() {
            if let Some(ledger) = crate::usage_ledger::global() {
                let mut seen_turns = std::collections::HashSet::new();
                for row in ledger.rows_between(0, u64::MAX) {
                    if row.session_id == self.source_anchor.session_id
                        && turns.contains(row.turn_id.as_str())
                    {
                        seen_turns.insert(row.turn_id);
                        total_input = total_input.saturating_add(row.input_tokens.unwrap_or(0));
                        total_output = total_output.saturating_add(row.output_tokens.unwrap_or(0));
                        total_cache_read =
                            total_cache_read.saturating_add(row.cache_read_tokens.unwrap_or(0));
                        total_cache_write =
                            total_cache_write.saturating_add(row.cache_write_tokens.unwrap_or(0));
                    }
                }
                reported_turns = seen_turns.len() as u64;
            }
        }
        let resolved_decisions = self
            .decisions
            .iter()
            .filter(|d| matches!(d.status, DecisionStatus::Resolved | DecisionStatus::Dismissed))
            .count();
        let manual_edits = self
            .undo_history
            .iter()
            .filter(|u| u.manual && u.revision > 1)
            .count();
        let first_pass_accepted = if self.status == Status::Delivered {
            Some(
                !self
                    .undo_history
                    .iter()
                    .any(|u| u.before.contains_key("deliverables") || u.after.contains_key("deliverables")),
            )
        } else {
            None
        };
        json!({
            "matterId": self.id,
            "reportedTurns": reported_turns,
            "totalInputTokens": total_input,
            "totalOutputTokens": total_output,
            "totalCacheReadTokens": total_cache_read,
            "totalCacheWriteTokens": total_cache_write,
            "humanInterventions": resolved_decisions + manual_edits,
            "firstPassAccepted": first_pass_accepted,
        })
    }

    fn visible(&self, caller: Option<&Caller>) -> bool {
        !self.is_stale_legacy_candidate(now())
            && self.expires_at_ms.is_none_or(|at| at > now())
            && caller.is_none_or(|c| {
                if self.team_id != c.team_id || self.source_anchor.channel_kind == "im_group" {
                    return false;
                }
                if (!c.bound_only || c.delegated)
                    && self.source_anchor.session_id == c.session_id
                    && self.source_anchor.channel_kind == c.channel_kind
                {
                    return true;
                }
                if self.confidence_tier != Confidence::Confirmed {
                    return false;
                }
                if let Some(w) = &c.watcher {
                    return self.workspace_id == w.workspace
                        && w.parents.contains(&self.id)
                        && self.watcher_generations.get(&w.task_id) == Some(&w.generation);
                }
                c.bound_only
                    && (c.actor_session_id == self.source_anchor.session_id
                        || c.employee_ids.iter().any(|id| {
                            id == &self.owner_employee_id
                                || self.participant_employee_ids.contains(id)
                        }))
            })
    }

    fn check_revision(&self, revision: u64) -> Result<(), String> {
        if self.revision == revision {
            return Ok(());
        }
        let fields: Vec<_> = self
            .undo_history
            .iter()
            .filter(|s| s.revision > revision)
            .flat_map(|s| s.after.keys())
            .collect();
        Err(format!(
            "Revision conflict: current {}, changed {fields:?}",
            self.revision
        ))
    }

    fn blocked(&self) -> bool {
        self.decisions.iter().any(|d| {
            matches!(
                d.status,
                DecisionStatus::Pending | DecisionStatus::Confirming
            )
        })
    }

    fn update_status(&mut self) {
        if !matches!(self.status, Status::Archived | Status::Delivered) {
            self.status = if self.confidence_tier == Confidence::Confirmed && self.blocked() {
                Status::NeedsMe
            } else {
                Status::InProgress
            };
        }
    }

    fn bump(&mut self) {
        self.revision += 1;
        self.updated_at_ms = now();
        self.update_status();
    }

    fn awaiting_acceptance(&self, root: &Path) -> bool {
        self.status == Status::InProgress
            && self.confidence_tier == Confidence::Confirmed
            && self.require_human_acceptance
            && self.accepted_at_ms.is_none()
            && !self.blocked()
            && self.clone().preflight(root).is_ok()
    }

    fn projection(&self, root: &Path) -> Result<Value, String> {
        let mut out = serde_json::to_value(self).map_err(err)?;
        out.as_object_mut().unwrap().remove("watcherGenerations");
        out["awaitingAcceptance"] = json!(self.awaiting_acceptance(root));
        out["candidateActive"] = json!(self.is_candidate_active());
        out["attribution"] = self.attribution_projection();
        if let Some(trace) = &self.host_trace {
            if !trace.suggested_merge_matter_ids.is_empty() {
                out["suggestedMergeMatterIds"] = json!(trace.suggested_merge_matter_ids);
            }
            out["hostRequests"] = json!(trace
                .pending
                .iter()
                .filter_map(|(k, v)| k.strip_prefix("reply:").map(|id| (id, v)))
                .collect::<BTreeMap<_, _>>());
            out["hostAutoTitle"] = json!(trace.auto_title);
            out["hostGoalActive"] = json!(trace.pending.keys().any(|key| key.starts_with("goal:")));
            out["hostBlocked"] = json!(trace.blocked);
            out["pendingDelegations"] = json!(trace
                .pending
                .keys()
                .filter(|k| k.starts_with("reply:"))
                .count());
        }
        out.as_object_mut().unwrap().remove("hostTrace");
        out["undoHistory"] = Value::Array(self.undo_history.iter().map(|step|
            json!({"revision":step.revision,"fields":step.before.keys().collect::<Vec<_>>()})
        ).collect());
        if matches!(self.status, Status::Delivered | Status::Archived) {
            for (i, item) in self.deliverables.iter().enumerate() {
                if item.verification_status == Verification::Verified
                    && item
                        .clone()
                        .verify(root, &self.source_anchor.session_id)
                        .is_err()
                {
                    out["deliverables"][i]["verificationStatus"] = json!("unavailable");
                }
            }
        }
        Ok(out)
    }

    fn patch(&mut self, patch: BTreeMap<String, Value>, manual: bool) -> Result<(), String> {
        if patch.is_empty() {
            return Err("Empty patch".into());
        }
        let mut value = serde_json::to_value(&*self).map_err(err)?;
        for (field, v) in &patch {
            if !EDITABLE.contains(&field.as_str())
                || (!manual
                    && (self.locked_fields.contains(field) || field == "requireHumanAcceptance"))
            {
                return Err(format!("Locked or protected field: {field}"));
            }
            value[field.as_str()] = v.clone();
        }
        required(&value, "title")?;
        required(&value, "ownerEmployeeId")?;
        *self = serde_json::from_value(value).map_err(err)?;
        self.accepted_at_ms = None;
        if manual {
            for field in patch.into_keys() {
                if !self.locked_fields.contains(&field) {
                    self.locked_fields.push(field);
                }
            }
        }
        Ok(())
    }

    fn remember(&mut self, prior: &Self, manual: bool) -> Result<(), String> {
        let before = serde_json::to_value(prior).map_err(err)?;
        let after = serde_json::to_value(&*self).map_err(err)?;
        let mut step = UndoStep {
            revision: self.revision,
            manual,
            before: BTreeMap::new(),
            after: BTreeMap::new(),
        };
        for field in EDITABLE
            .iter()
            .copied()
            .chain(["deliverables", "decisions"])
        {
            if before[field] != after[field] {
                step.before.insert(field.into(), before[field].clone());
                step.after.insert(field.into(), after[field].clone());
            }
        }
        if !step.before.is_empty() {
            self.undo_history.push(step);
            if self.undo_history.len() > 5 {
                self.undo_history.remove(0);
            }
        }
        Ok(())
    }

    fn compensate(&mut self, target: u64, manual: bool) -> Result<(), String> {
        let pos = self
            .undo_history
            .iter()
            .position(|s| s.revision == target)
            .ok_or("Undo version unavailable")?;
        let step = &self.undo_history[pos];
        if step.after.contains_key("deliverables")
            && self.deliverables.iter().any(|d| d.sha256.is_some())
        {
            return Err("Versioned evidence cannot be rewound".into());
        }
        if !manual && step.manual {
            return Err("Cannot undo a manual change".into());
        }
        let mut value = serde_json::to_value(&*self).map_err(err)?;
        for (field, v) in &step.after {
            if value[field.as_str()] != *v
                || (!manual && self.locked_fields.contains(field))
                || self.undo_history[pos + 1..]
                    .iter()
                    .any(|later| later.after.contains_key(field))
            {
                return Err(format!(
                    "Undo conflict: {field} currently {}",
                    value[field.as_str()]
                ));
            }
            value[field.as_str()] = step.before[field].clone();
        }
        *self = serde_json::from_value(value).map_err(err)?;
        self.undo_history.remove(pos);
        self.accepted_at_ms = None;
        Ok(())
    }
}

pub(crate) struct MatterStore {
    root: PathBuf,
    state: Mutex<State>,
}

impl MatterStore {
    fn open(root: &Path) -> Result<Self, String> {
        Ok(Self {
            root: root.into(),
            state: Mutex::new(State::open(root)?),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>, String> {
        self.state
            .lock()
            .map_err(|_| "Matter store unavailable".into())
    }

    fn create(
        &self,
        state: &mut State,
        mut input: Create,
        caller: Option<&Caller>,
        mut host: Option<(&str, &str, &mut ownership::Evidence<'_>)>,
    ) -> Result<Value, String> {
        let a = &mut input.source_anchor;
        if a.source_kind != SourceKind::Chat {
            if caller.is_some()
                || host.is_some()
                || !a.quote.is_empty()
                || !a.message_id.is_empty()
                || !a.turn_id.is_empty()
            {
                return Err("Matter not found".into());
            }
            a.channel_kind = "desktop".into();
            match a.source_kind {
                SourceKind::Manual if a.goal_id.is_none() && a.legacy_id.is_none() => (),
                SourceKind::LegacyMigration
                    if a.goal_id.is_none()
                        && a.legacy_id.as_deref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    ()
                }
                SourceKind::Goal
                    if a.legacy_id.is_none()
                        && !a.session_id.is_empty()
                        && a.goal_id.as_deref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    ()
                }
                _ => return Err("Invalid desktop source".into()),
            }
        } else {
            if a.legacy_id.is_some()
                || (host.is_none() && a.goal_id.is_some())
                || a.channel_kind == "im_group"
            {
                return Err("Matter not found".into());
            }
            if state
                .snapshot
                .suppressed_sources
                .contains(&(a.session_id.clone(), a.turn_id.clone()))
            {
                return Err("Source suppressed by undo".into());
            }
            evidence::check_anchor(&self.root, a, caller.is_some() || host.is_some())?;
        }
        let a = &input.source_anchor;
        if a.goal_id.as_ref().is_some_and(|id| {
            state
                .snapshot
                .suppressed_goals
                .contains(&(a.session_id.clone(), id.clone()))
        }) {
            return Err("Source suppressed by undo".into());
        }
        if input.expected_revision != 0
            || [
                &input.title,
                &input.team_id,
                &input.workspace_id,
                &input.owner_employee_id,
            ]
            .iter()
            .any(|s| s.trim().is_empty())
        {
            return Err("Invalid new matter".into());
        }
        if let Some(c) = caller {
            if c.session_id != a.session_id
                || c.turn_id != a.turn_id
                || c.team_id != input.team_id
                || c.channel_kind != a.channel_kind
            {
                return Err("Source is outside this turn".into());
            }
        }
        let existing =
            lifecycle::find(state, &input)?.or_else(|| host.as_mut()?.2.resolve(state, &input));
        if let Some(mut existing) = existing {
            if !existing.visible(caller) || existing.status == Status::Archived {
                return Err("Matter not found".into());
            }
            if let Some((key, target, proof)) = host {
                if existing.track(key, target, false)? {
                    if a.goal_id.is_some() {
                        existing.source_anchor.goal_id = a.goal_id.clone();
                    }
                    if let Some(t) = existing.host_trace.as_mut() {
                        t.register(proof.keys, &a.turn_id);
                    }
                    existing.bump();
                    state.save(&existing)?;
                }
            }
            return existing.projection(&self.root);
        }
        let candidate = caller.is_some() || host.is_some();
        let ts = now();
        let mut row = MatterRecord {
            id: uuid::Uuid::new_v4().to_string(),
            revision: 1,
            created_at_ms: ts,
            updated_at_ms: ts,
            title: input.title,
            progress_summary: input.progress_summary,
            status: Status::InProgress,
            team_id: input.team_id,
            workspace_id: input.workspace_id,
            owner_employee_id: input.owner_employee_id,
            participant_employee_ids: input.participant_employee_ids,
            initiative_id: input.initiative_id,
            source_anchor: input.source_anchor,
            require_human_acceptance: input.require_human_acceptance,
            accepted_at_ms: None,
            locked_fields: vec![],
            decisions: vec![],
            deliverables: vec![],
            review_gate: Default::default(),
            direct_bypasses: vec![],
            dispatch_stats: None,
            host_trace: None,
            revision_of_matter_id: None,
            linked_watcher_task_ids: vec![],
            external_waits: vec![],
            snoozed_until_ms: None,
            watcher_generations: BTreeMap::new(),
            confidence_tier: if candidate {
                Confidence::Candidate
            } else {
                Confidence::Confirmed
            },
            expires_at_ms: caller.map(|_| ts.saturating_add(lifecycle::CANDIDATE_TTL_MS)),
            undo_history: vec![UndoStep {
                revision: 1,
                manual: !candidate,
                before: BTreeMap::new(),
                after: BTreeMap::new(),
            }],
        };
        if let Some((key, target, proof)) = host {
            row.track(key, target, true)?;
            if let Some(t) = row.host_trace.as_mut() {
                t.register(proof.keys, &row.source_anchor.turn_id);
                t.suggested_merge_matter_ids = proof.suggestions.clone();
            }
        }
        state.save(&row)?;
        row.projection(&self.root)
    }

    fn execute(
        &self,
        action: &str,
        mut input: Value,
        caller: Option<&Caller>,
    ) -> Result<Value, String> {
        if caller.is_some()
            && input["sourceAnchor"]
                .get("sourceKind")
                .is_some_and(|k| k != "chat")
        {
            return Err("Matter not found".into());
        }
        if let Some(actor) = caller {
            evidence::bind_input(&self.root, action, &mut input, actor)?;
        }
        let mut state = self.lock()?;
        let manual = caller.is_none();
        if action == "create" && caller.is_some_and(|c| c.bound_only) {
            return Err("Matter not found".into());
        }
        if action == "list" {
            let mut rows = Vec::new();
            for row in state
                .snapshot
                .records
                .values()
                .filter(|r| r.visible(caller))
            {
                rows.push(row.projection(&self.root)?);
            }
            if input["includeArchived"] == true {
                for id in &state.snapshot.archived {
                    let row = state.get(id)?;
                    if row.visible(caller) {
                        rows.push(row.projection(&self.root)?);
                    }
                }
            }
            return Ok(Value::Array(rows));
        }
        if action == "create" {
            return self.create(
                &mut state,
                serde_json::from_value(input).map_err(err)?,
                caller,
                None,
            );
        }
        let mut row = state.get(required(&input, "id")?)?;
        if !row.visible(caller) {
            return Err("Matter not found".into());
        }
        if matches!(action, "get" | "deliver" | "accept")
            && !matches!(row.status, Status::Delivered | Status::Archived)
            && row.invalidate()
        {
            row.bump();
            state.save(&row)?;
        }
        if action == "update" && input.get("artifact").is_some() {
            row.check_revision(expected(&input)?)?;
            return self.artifact(&mut state, row, &input["artifact"], caller);
        }
        if action == "get" {
            // Report drift without modifying sealed evidence or reviving any watchers.
            let mut out = row.projection(&self.root)?;
            for (i, d) in row.deliverables.iter().enumerate() {
                if d.sha256.is_some()
                    && (matches!(row.status, Status::Delivered | Status::Archived)
                        || !Path::new(&d.input.path_or_url).is_file())
                    && !d.current()
                {
                    out["deliverables"][i]["stale"] = json!(true);
                }
            }
            return Ok(out);
        }
        if matches!(action, "wait-set" | "wait-clear" | "snooze") {
            if !manual {
                evidence::check_anchor(&self.root, &row.source_anchor, true)?;
            }
            if row.mutate_wait(action, input, caller, &self.root)? {
                row.bump();
                state.save(&row)?;
            }
            drop(state);
            return row.projection(&self.root);
        }
        let req: Mutation = serde_json::from_value(input).map_err(err)?;
        row.check_revision(req.expected_revision)?;
        if req.id != row.id || row.status == Status::Archived {
            return Err("Read-only matter".into());
        }
        if !manual {
            evidence::check_anchor(&self.root, &row.source_anchor, true)?;
        }
        if row.status == Status::Delivered && !matches!(action, "archive" | "unavailable") {
            return Err("Delivered matter is sealed".into());
        }
        let prior = row.clone();
        match action {
            "update" => row.patch(req.patch.ok_or("Missing patch")?, manual)?,
            "confirm" if manual => {
                row.confidence_tier = Confidence::Confirmed;
                row.expires_at_ms = None;
            }
            "accept" if manual => {
                if row.blocked() {
                    return Err("Outstanding decision".into());
                }
                row.preflight(&self.root)?;
                row.accepted_at_ms = Some(now());
                row.snoozed_until_ms = None;
            }
            "dismiss" if manual => {
                let id = req.decision_id.ok_or("Missing decisionId")?;
                let decision = row
                    .decisions
                    .iter_mut()
                    .find(|d| d.input.decision_id == id && d.status == DecisionStatus::Pending)
                    .ok_or("Expected an unclaimed decision")?;
                decision.status = DecisionStatus::Dismissed;
                decision.resolved_at_ms = Some(now());
            }
            "ask-decision" => {
                let mut d = req.decision.ok_or("Missing decision")?;
                d.request_kind = interaction::bound_kind(&d);
                if [
                    &d.decision_id,
                    &d.request_id,
                    &d.prompt,
                    &d.source_turn_id,
                    &d.source_session_id,
                ]
                .iter()
                .any(|s| s.trim().is_empty())
                    || d.source_generation == 0
                    || row.decisions.iter().any(|q| {
                        q.input.decision_id == d.decision_id
                            || (q.input.request_id == d.request_id
                                && q.input.source_session_id == d.source_session_id
                                && q.input.source_generation == d.source_generation
                                && q.input.source_turn_id == d.source_turn_id
                                && q.input.request_kind == d.request_kind)
                    })
                    || (d.request_kind.is_some()
                        && state.snapshot.records.values().any(|other| {
                            other.id != row.id
                                && other.decisions.iter().any(|q| {
                                    q.input.request_id == d.request_id
                                        && q.input.source_session_id == d.source_session_id
                                        && q.input.source_generation == d.source_generation
                                        && q.input.source_turn_id == d.source_turn_id
                                        && q.input.request_kind == d.request_kind
                                })
                        }))
                    || d.expires_at_ms.is_some_and(|t| t <= now())
                {
                    return Err("Invalid or duplicate decision identity".into());
                }
                row.decisions.push(MatterDecision {
                    input: d,
                    status: DecisionStatus::Pending,
                    claimed_action_id: None,
                    claimed_revision: None,
                    answer: None,
                    resolved_at_ms: None,
                });
                row.accepted_at_ms = None;
            }
            "add-deliverable" => {
                let item = req.deliverable.ok_or("Missing deliverable")?;
                let field = format!("deliverables.{}", item.id);
                if !manual && row.locked_fields.contains(&field) {
                    return Err(format!("Locked field: {field}"));
                }
                let producer = caller.map_or_else(
                    || row.source_anchor.session_id.clone(),
                    |c| c.actor_session_id.clone(),
                );
                let captured = matches!(item.kind, Kind::LocalFile | Kind::Image);
                row.attach(&self.root, item, &producer)?;
                if captured && row.host_trace.is_none() {
                    if let Some(c) = caller.filter(|c| {
                        !c.bound_only
                            && c.session_id == row.source_anchor.session_id
                            && c.turn_id == row.source_anchor.turn_id
                    }) {
                        row.track(&format!("file:{}", c.turn_id), &producer, false)?;
                    }
                }
                if manual && !row.locked_fields.contains(&field) {
                    row.locked_fields.push(field);
                }
            }
            "deliver" if !row.external_waits.is_empty() => {
                return Err("Clear outstanding waits before delivery".into())
            }
            "deliver" => row.verify_delivery(&self.root)?,
            "unavailable" if manual && row.status == Status::Delivered => {
                let id = req.deliverable_id.ok_or("Missing deliverableId")?;
                let d = row
                    .deliverables
                    .iter_mut()
                    .find(|d| d.input.id == id)
                    .ok_or("Unknown deliverable")?;
                d.verification_status = Verification::Unavailable;
            }
            "archive" if manual && !row.blocked() => {
                row.external_waits.clear();
                row.status = Status::Archived;
                row.expires_at_ms = None;
            }
            "undo" => {
                let target = req.target_revision.ok_or("Missing targetRevision")?;
                if target == 1 {
                    if row.revision != 1 || (!manual && row.undo_history[0].manual) {
                        return Err("Undo conflict: matter has changed or is manually owned".into());
                    }
                    state.commit(vec![Change::Suppress(
                        row.id.clone(),
                        row.source_anchor.session_id,
                        row.source_anchor.turn_id,
                    )])?;
                    return Ok(json!({"removed":row.id}));
                }
                row.compensate(target, manual)?;
            }
            _ => return Err("Unsupported matter operation".into()),
        }
        if matches!(
            action,
            "ask-decision" | "add-deliverable" | "archive" | "deliver" | "dismiss"
        ) || prior.owner_employee_id != row.owner_employee_id
            || (action == "undo"
                && (!row.blocked()
                    || prior
                        .deliverables
                        .iter()
                        .map(|d| (&d.input.id, d.input.version))
                        .ne(row
                            .deliverables
                            .iter()
                            .map(|d| (&d.input.id, d.input.version)))))
        {
            row.snoozed_until_ms = None;
        }
        if manual && (row.title != prior.title || row.locked_fields.iter().any(|k| k == "title")) {
            if let Some(t) = row.host_trace.as_mut() {
                t.auto_title = false;
            }
        }
        row.bump();
        if matches!(action, "update" | "ask-decision")
            || (action == "add-deliverable" && row.deliverables.iter().all(|d| d.sha256.is_none()))
        {
            row.remember(&prior, manual)?;
        }
        state.save(&row)?;
        row.projection(&self.root)
    }

    fn claim_decision(
        &self,
        id: &str,
        decision_id: &str,
        revision: u64,
        action_id: &str,
        answer: &str,
    ) -> Result<Value, String> {
        let mut state = self.lock()?;
        let mut row = state.get(id)?;
        let d = row
            .decisions
            .iter()
            .find(|d| d.input.decision_id == decision_id)
            .ok_or("Unknown decision")?;
        // Return the original claim receipt even if confirmation arrived
        // between attempts. Consumers refetch the card for its live state.
        let receipt = |claimed_revision: u64| {
            json!({
                "id": id, "decisionId": decision_id, "actionId": action_id,
                "answer": answer, "revision": claimed_revision,
            })
        };
        if d.claimed_action_id.as_deref() == Some(action_id) && d.answer.as_deref() == Some(answer)
        {
            return Ok(receipt(d.claimed_revision.ok_or("Missing claim receipt")?));
        }
        row.check_revision(revision)?;
        if d.status != DecisionStatus::Pending
            || d.input.expires_at_ms.is_some_and(|at| at <= now())
            || action_id.trim().is_empty()
            || answer.trim().is_empty()
            || row.status != Status::NeedsMe
            || row
                .decisions
                .iter()
                .any(|other| other.claimed_action_id.as_deref() == Some(action_id))
        {
            return Err("Decision unavailable or already claimed".into());
        }
        let decision = row
            .decisions
            .iter_mut()
            .find(|d| d.input.decision_id == decision_id)
            .unwrap();
        decision.status = DecisionStatus::Confirming;
        decision.claimed_action_id = Some(action_id.into());
        decision.answer = Some(answer.into());
        decision.claimed_revision = Some(revision + 1);
        row.bump();
        state.save(&row)?;
        Ok(receipt(row.revision))
    }

    fn confirm_decision_delivery(
        &self,
        id: &str,
        decision_id: &str,
        action_id: &str,
    ) -> Result<Value, String> {
        let mut state = self.lock()?;
        let mut row = state.get(id)?;
        let d = row
            .decisions
            .iter_mut()
            .find(|d| {
                d.input.decision_id == decision_id
                    && d.claimed_action_id.as_deref() == Some(action_id)
            })
            .ok_or("Claim mismatch")?;
        if d.status == DecisionStatus::Resolved {
            return row.projection(&self.root);
        }
        if d.status != DecisionStatus::Confirming {
            return Err("No pending receipt".into());
        }
        row.snoozed_until_ms = None;
        d.status = DecisionStatus::Resolved;
        d.resolved_at_ms = Some(now());
        row.bump();
        state.save(&row)?;
        row.projection(&self.root)
    }

    /// ISS-045 Wave 2: Read-only lookup of an active team Matter by explicit
    /// `matter_id` or by live `(caller_session_id, caller_turn_id)` binding.
    pub(crate) fn hierarchy_query(
        &self,
        team_id: &str,
        matter_id: Option<&str>,
        caller_session_id: &str,
        caller_turn_id: Option<&str>,
    ) -> Result<Value, String> {
        let state = self.lock()?;
        let is_active = |row: &MatterRecord| {
            row.team_id == team_id
                && !matches!(row.status, Status::Archived | Status::Delivered)
                && row.visible(None)
        };
        let found = if let Some(id) = matter_id.map(str::trim).filter(|s| !s.is_empty()) {
            state.snapshot.records.get(id).filter(|row| is_active(row))
        } else {
            let turn = caller_turn_id.map(str::trim).filter(|s| !s.is_empty());
            state
                .snapshot
                .records
                .values()
                .filter(|row| {
                    if !is_active(row) {
                        return false;
                    }
                    let matches_turn = turn.is_some_and(|t| {
                        row.source_anchor.session_id == caller_session_id
                            && (row.source_anchor.turn_id == t
                                || row
                                    .host_trace
                                    .as_ref()
                                    .is_some_and(|ht| ht.source_turn_ids.iter().any(|x| x == t)))
                    });
                    let matches_pending = row
                        .host_trace
                        .as_ref()
                        .is_some_and(|ht| ht.pending.values().any(|sid| sid == caller_session_id));
                    matches_turn || matches_pending
                })
                .max_by_key(|row| row.updated_at_ms)
        };
        match found {
            Some(row) => Ok(json!({
                "found": true,
                "matterId": row.id,
                "teamId": row.team_id,
                "status": row.status,
                "ownerEmployeeId": row.owner_employee_id,
                "directBypasses": row.direct_bypasses,
                "dispatchStats": row.dispatch_stats,
            })),
            None => Ok(json!({ "found": false })),
        }
    }

    /// ISS-045 Wave 2: Single-writer atomic update of Matter `ownerEmployeeId`,
    /// 0-Token `directBypasses` audit mirror, and `dispatchStats`.
    pub(crate) fn hierarchy_sync(
        &self,
        team_id: &str,
        matter_id: &str,
        owner_employee_id: Option<String>,
        direct_bypass: Option<Value>,
        dispatch_stats: Option<Value>,
    ) -> Result<Value, String> {
        let mut state = self.lock()?;
        let mut row = state
            .snapshot
            .records
            .get(matter_id)
            .filter(|r| r.team_id == team_id)
            .cloned()
            .ok_or_else(|| "Matter not found".to_string())?;
        if let Some(owner) = owner_employee_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
        {
            row.owner_employee_id = owner;
        }
        if let Some(bypass_val) = direct_bypass {
            let bypass: MatterDirectBypass = serde_json::from_value(bypass_val).map_err(err)?;
            row.direct_bypasses.push(bypass);
        }
        if let Some(stats_val) = dispatch_stats {
            let stats: MatterDispatchStats = serde_json::from_value(stats_val).map_err(err)?;
            row.dispatch_stats = Some(stats);
        }
        row.bump();
        state.save(&row)?;
        Ok(json!({
            "ok": true,
            "matterId": row.id,
            "revision": row.revision,
            "ownerEmployeeId": row.owner_employee_id,
            "directBypassCount": row.direct_bypasses.len(),
            "dispatchStats": row.dispatch_stats,
        }))
    }
}

/// Runs one host input against a store of its own, for tests of the callers.
#[cfg(test)]
pub(crate) fn admits(root: &Path, input: Value) -> Result<Value, String> {
    MatterStore::open(root)?
        .host_start(input, "reply:test", "child")
        .map(|(row, ..)| row)
}
