//! ISS-041 Wave 3A: Single-writer atomic file store & state machine for
//! `PeerReviewRun`.
//!
//! Layout under `<data_dir>/peer-reviews/`:
//! - `runs/<run_id>.json`: authoritative run state (atomic write via tmp + fsync + rename)
//! - `artifacts/<run_id>/<round>-<seat>-a<attempt>.md`: host-private draft storage

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::tally::compute_host_tally;
use super::types::*;

const PEER_REVIEWS_DIR: &str = "peer-reviews";
const RUNS_SUBDIR: &str = "runs";
const ARTIFACTS_SUBDIR: &str = "artifacts";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn validate_safe_id(id: &str, label: &str) -> Result<(), PeerReviewError> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed != id
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(PeerReviewError::bad_request(
            "invalid_id",
            format!("Invalid {label}: must match [A-Za-z0-9_-]{{1,128}}"),
        ));
    }
    Ok(())
}

fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), PeerReviewError> {
    let parent = path
        .parent()
        .ok_or_else(|| PeerReviewError::storage("Target path has no parent directory"))?;
    fs::create_dir_all(parent)
        .map_err(|e| PeerReviewError::storage(format!("Failed to create directory: {e}")))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("peer-review");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4().simple()));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(PeerReviewError::storage(format!(
            "Failed to write temporary file: {err}"
        )));
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(PeerReviewError::storage(format!(
            "Failed to atomically replace file: {err}"
        )));
    }
    Ok(())
}

struct StoreInner {
    runs_dir: PathBuf,
    artifacts_dir: PathBuf,
    runs: BTreeMap<String, PeerReviewRun>,
    idempotency_index: BTreeMap<(String, String), String>,
}

impl StoreInner {
    fn run_path(&self, run_id: &str) -> PathBuf {
        self.runs_dir.join(format!("{run_id}.json"))
    }

    fn persist_run(&self, run: &PeerReviewRun) -> Result<(), PeerReviewError> {
        let bytes = serde_json::to_vec_pretty(run)
            .map_err(|e| PeerReviewError::storage(format!("Failed to serialize run: {e}")))?;
        write_atomic_bytes(&self.run_path(&run.run_id), &bytes)
    }

    fn write_artifact(
        &self,
        run_id: &str,
        target: PeerReviewSinkTarget,
        seat_label: &str,
        attempt: u32,
        content: &str,
    ) -> Result<(String, String, u64), PeerReviewError> {
        let round_prefix = match target {
            PeerReviewSinkTarget::R1 => "r1",
            PeerReviewSinkTarget::R2 => "r2",
            PeerReviewSinkTarget::Synthesis => "synthesis",
        };
        let file_name = format!("{round_prefix}-{seat_label}-a{attempt}.md");
        let full_path = self.artifacts_dir.join(run_id).join(&file_name);
        let bytes = content.as_bytes();
        write_atomic_bytes(&full_path, bytes)?;
        let sha256 = format!("{:x}", Sha256::digest(bytes));
        let rel_path = format!("{PEER_REVIEWS_DIR}/{ARTIFACTS_SUBDIR}/{run_id}/{file_name}");
        Ok((rel_path, sha256, bytes.len() as u64))
    }
}

pub struct PeerReviewStore {
    inner: Mutex<StoreInner>,
}

impl PeerReviewStore {
    /// Open the single-writer store under `<data_dir>/peer-reviews/` and run
    /// startup recovery (`WaitForUser`, zero automatic LLM re-runs).
    pub fn open(data_dir: &Path) -> Result<Self, String> {
        let base_dir = data_dir.join(PEER_REVIEWS_DIR);
        let runs_dir = base_dir.join(RUNS_SUBDIR);
        let artifacts_dir = base_dir.join(ARTIFACTS_SUBDIR);
        fs::create_dir_all(&runs_dir)
            .map_err(|e| format!("Failed to create peer-review runs dir: {e}"))?;
        fs::create_dir_all(&artifacts_dir)
            .map_err(|e| format!("Failed to create peer-review artifacts dir: {e}"))?;

        let mut inner = StoreInner {
            runs_dir: runs_dir.clone(),
            artifacts_dir,
            runs: BTreeMap::new(),
            idempotency_index: BTreeMap::new(),
        };

        let entries = fs::read_dir(&runs_dir)
            .map_err(|e| format!("Failed to read peer-review runs dir: {e}"))?;
        let recovery_ts = now_ms();
        let mut recovered_count = 0usize;

        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read(&path) else {
                continue;
            };
            let Ok(mut run) = serde_json::from_slice::<PeerReviewRun>(&raw) else {
                crate::ulog_warn!("[peer_review] skipping unreadable run file during startup load");
                continue;
            };
            if validate_safe_id(&run.run_id, "runId").is_err() {
                continue;
            }
            if recover_in_flight_run(&mut run, recovery_ts) {
                if let Err(err) = inner.persist_run(&run) {
                    crate::ulog_warn!(
                        "[peer_review] failed to persist recovered run run_id={} code={}",
                        run.run_id,
                        err.code
                    );
                } else {
                    recovered_count += 1;
                }
            }
            inner.idempotency_index.insert(
                (run.caller_session_id.clone(), run.idempotency_key.clone()),
                run.run_id.clone(),
            );
            inner.runs.insert(run.run_id.clone(), run);
        }

        if recovered_count > 0 {
            crate::ulog_info!(
                "[peer_review] startup recovery converged {} in-flight run(s) to wait_for_user",
                recovered_count
            );
        }

        Ok(Self {
            inner: Mutex::new(inner),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, StoreInner>, PeerReviewError> {
        self.inner
            .lock()
            .map_err(|_| PeerReviewError::storage("PeerReviewStore mutex poisoned"))
    }

    pub fn create_or_get_run(
        &self,
        req: CreatePeerReviewRunRequest,
    ) -> Result<CreatePeerReviewRunResult, PeerReviewError> {
        let caller_session_id = req.caller_session_id.trim();
        let idempotency_key = req.idempotency_key.trim();
        if caller_session_id.is_empty() {
            return Err(PeerReviewError::bad_request(
                "invalid_caller_session",
                "callerSessionId must be non-empty",
            ));
        }
        if idempotency_key.is_empty() {
            return Err(PeerReviewError::bad_request(
                "invalid_idempotency_key",
                "idempotencyKey must be non-empty",
            ));
        }
        if req.seats.is_empty() {
            return Err(PeerReviewError::bad_request(
                "empty_seats",
                "At least one peer-review seat is required",
            ));
        }

        let mut seen_seats = BTreeSet::new();
        for seat in &req.seats {
            validate_safe_id(&seat.seat_id, "seatId")?;
            if seat.employee_id.trim().is_empty() {
                return Err(PeerReviewError::bad_request(
                    "missing_employee_id",
                    "Every peer-review seat must bind a non-empty employeeId",
                ));
            }
            if !seen_seats.insert(seat.seat_id.clone()) {
                return Err(PeerReviewError::bad_request(
                    "duplicate_seat_id",
                    format!("Duplicate seatId: {}", seat.seat_id),
                ));
            }
        }

        let mut guard = self.lock()?;
        let idem_key = (caller_session_id.to_owned(), idempotency_key.to_owned());
        if let Some(existing_id) = guard.idempotency_index.get(&idem_key).cloned() {
            if let Some(existing) = guard.runs.get(&existing_id) {
                return Ok(CreatePeerReviewRunResult {
                    created: false,
                    run: existing.clone(),
                });
            }
        }

        let run_id = match req.run_id {
            Some(id) => {
                validate_safe_id(&id, "runId")?;
                if guard.runs.contains_key(&id) {
                    return Err(PeerReviewError::bad_request(
                        "run_id_exists",
                        format!("runId already exists: {id}"),
                    ));
                }
                id
            }
            None => format!("pr-{}", Uuid::new_v4().simple()),
        };

        let ts = now_ms();
        let seats: Vec<PeerReviewSeatState> = req
            .seats
            .into_iter()
            .map(|spec| PeerReviewSeatState {
                spec,
                ballot_nonce: Uuid::new_v4().simple().to_string(),
                r1: PeerReviewSeatAttemptState::initial(ts),
                r2: None,
                ballots: Vec::new(),
            })
            .collect();

        let run = PeerReviewRun {
            schema_version: PEER_REVIEW_SCHEMA_VERSION,
            run_id: run_id.clone(),
            caller_session_id: caller_session_id.to_owned(),
            idempotency_key: idempotency_key.to_owned(),
            team_id: req.team_id,
            round_mode: req.round_mode,
            phase: PeerReviewPhase::Pending,
            interrupted_from: None,
            revision: 1,
            fence: 1,
            assembly_nonce: Uuid::new_v4().simple().to_string(),
            policy: req.policy.unwrap_or_default(),
            seats,
            synthesis: PeerReviewSeatAttemptState::initial(ts),
            host_tally: None,
            card_payload: None,
            decision_state: PeerReviewDecisionState::default(),
            decision_history: Vec::new(),
            outbox: Vec::new(),
            late_dropped_count: 0,
            cancel_reason: None,
            created_at_ms: ts,
            updated_at_ms: ts,
        };

        guard.persist_run(&run)?;
        guard.idempotency_index.insert(idem_key, run_id.clone());
        guard.runs.insert(run_id, run.clone());

        crate::ulog_info!(
            "[peer_review] run created run_id={} phase=pending revision=1 fence=1 seats={}",
            run.run_id,
            run.seats.len()
        );
        Ok(CreatePeerReviewRunResult { created: true, run })
    }

    pub fn get_run(&self, run_id: &str) -> Result<PeerReviewRun, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        let guard = self.lock()?;
        guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))
    }

    pub fn list_session_runs(
        &self,
        caller_session_id: &str,
    ) -> Result<Vec<PeerReviewRun>, PeerReviewError> {
        let trimmed = caller_session_id.trim();
        if trimmed.is_empty() {
            return Err(PeerReviewError::bad_request(
                "invalid_caller_session",
                "callerSessionId must be non-empty",
            ));
        }
        let guard = self.lock()?;
        let mut runs: Vec<PeerReviewRun> = guard
            .runs
            .values()
            .filter(|r| r.caller_session_id == trimmed)
            .cloned()
            .collect();
        runs.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
        Ok(runs)
    }

    pub fn update_seat_state(
        &self,
        run_id: &str,
        req: UpdateSeatStateRequest,
    ) -> Result<PeerReviewRun, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))?;

        if req.fence != run.fence {
            return Err(PeerReviewError::stale_fence(run.fence));
        }
        if run.phase.is_terminal() {
            return Err(PeerReviewError::bad_request(
                "terminal_phase",
                "Cannot update seat state on a terminal run",
            ));
        }

        let slot = find_attempt_slot_mut(&mut run, req.target, req.seat_id.as_deref())?;
        if req.attempt != slot.attempt {
            return Err(PeerReviewError::bad_request(
                "attempt_mismatch",
                format!(
                    "Expected attempt {}, got {}",
                    slot.attempt, req.attempt
                ),
            ));
        }

        let ts = now_ms();
        if let Some(session_id) = req.run_session_id {
            if !session_id.trim().is_empty() {
                slot.run_session_id = Some(session_id);
            }
        }
        if let Some(next_status) = req.status {
            match (slot.status, next_status) {
                (PeerReviewSeatAttemptStatus::Pending, PeerReviewSeatAttemptStatus::Dispatched)
                | (PeerReviewSeatAttemptStatus::Pending, PeerReviewSeatAttemptStatus::Running)
                | (PeerReviewSeatAttemptStatus::Dispatched, PeerReviewSeatAttemptStatus::Running)
                | (PeerReviewSeatAttemptStatus::Dispatched, PeerReviewSeatAttemptStatus::Dispatched)
                | (PeerReviewSeatAttemptStatus::Running, PeerReviewSeatAttemptStatus::Running) => {
                    slot.status = next_status;
                    if slot.started_at_ms.is_none() {
                        slot.started_at_ms = Some(ts);
                    }
                }
                _ => {
                    return Err(PeerReviewError::bad_request(
                        "invalid_seat_transition",
                        "Disallowed seat state transition (D3-A forbids implicit retry/reset)",
                    ));
                }
            }
        }
        if let Some(pv) = req.progress_version {
            if pv > slot.progress_version {
                slot.progress_version = pv;
            }
        }
        slot.last_activity_at_ms = ts;
        run.revision += 1;
        run.updated_at_ms = ts;

        guard.persist_run(&run)?;
        guard.runs.insert(run.run_id.clone(), run.clone());
        Ok(run)
    }

    pub fn advance_run(
        &self,
        run_id: &str,
        req: AdvanceRunRequest,
    ) -> Result<PeerReviewRun, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))?;

        if req.fence != run.fence {
            return Err(PeerReviewError::stale_fence(run.fence));
        }
        if run.phase.is_terminal() {
            return Err(PeerReviewError::bad_request(
                "terminal_phase",
                "Cannot advance a terminal run",
            ));
        }

        let ts = now_ms();

        // Explicit manual retry path (D3-A): only Failed / Interrupted slots may retry.
        if req.retry_seat_id.is_some() || req.retry_target == Some(PeerReviewSinkTarget::Synthesis)
        {
            let target = req.retry_target.unwrap_or(PeerReviewSinkTarget::R1);
            let slot = find_attempt_slot_mut(&mut run, target, req.retry_seat_id.as_deref())?;
            if !matches!(
                slot.status,
                PeerReviewSeatAttemptStatus::Failed | PeerReviewSeatAttemptStatus::Interrupted
            ) {
                return Err(PeerReviewError::bad_request(
                    "retry_not_allowed",
                    "Only failed or interrupted attempts may be manually retried",
                ));
            }
            if slot.error_code.as_deref() == Some("safety_filter") && !req.allow_same_payload {
                return Err(PeerReviewError::bad_request(
                    "safety_filter_retry_blocked",
                    "Safety-filtered attempt cannot be retried with the identical payload without explicit override",
                ));
            }
            slot.attempt += 1;
            slot.status = PeerReviewSeatAttemptStatus::Pending;
            slot.run_session_id = None;
            slot.progress_version = 0;
            slot.last_activity_at_ms = ts;
            slot.started_at_ms = None;
            slot.completed_at_ms = None;
            slot.draft_path = None;
            slot.draft_sha256 = None;
            slot.draft_bytes = None;
            slot.error_code = None;
            slot.error_message = None;
            slot.blind_suspect = false;
            slot.tool_audit_hits.clear();

            if let Some(seat_id) = req.retry_seat_id.as_deref() {
                if let Some(seat) = run.seats.iter_mut().find(|s| s.spec.seat_id == seat_id) {
                    seat.ballots.clear();
                }
            }

            run.phase = match target {
                PeerReviewSinkTarget::R1 => PeerReviewPhase::Round1Running,
                PeerReviewSinkTarget::R2 => PeerReviewPhase::Round2Running,
                PeerReviewSinkTarget::Synthesis => PeerReviewPhase::Synthesizing,
            };
            run.interrupted_from = None;
            run.revision += 1;
            run.updated_at_ms = ts;

            guard.persist_run(&run)?;
            guard.runs.insert(run.run_id.clone(), run.clone());
            return Ok(run);
        }

        let r1_succeeded = run
            .seats
            .iter()
            .filter(|s| s.r1.status == PeerReviewSeatAttemptStatus::Succeeded)
            .count();
        let any_succeeded = run.seats.iter().any(|s| {
            s.r1.status == PeerReviewSeatAttemptStatus::Succeeded
                || s.r2
                    .as_ref()
                    .is_some_and(|r2| r2.status == PeerReviewSeatAttemptStatus::Succeeded)
        });

        match (run.phase, req.target_phase) {
            (PeerReviewPhase::Pending, PeerReviewPhase::Round1Running) => {
                run.phase = PeerReviewPhase::Round1Running;
            }
            (PeerReviewPhase::Round1Running, PeerReviewPhase::Round2Running) => {
                if run.round_mode != PeerReviewRoundMode::TwoRound {
                    return Err(PeerReviewError::bad_request(
                        "round2_disabled",
                        "One-round review cannot enter round2_running",
                    ));
                }
                if r1_succeeded < 2 {
                    return Err(PeerReviewError::bad_request(
                        "round2_ineligible",
                        "At least 2 succeeded R1 seats are required to enter R2",
                    ));
                }
                for seat in &mut run.seats {
                    if seat.r1.status == PeerReviewSeatAttemptStatus::Succeeded && seat.r2.is_none()
                    {
                        seat.r2 = Some(PeerReviewSeatAttemptState::initial(ts));
                    }
                }
                run.phase = PeerReviewPhase::Round2Running;
            }
            (
                PeerReviewPhase::Round1Running
                | PeerReviewPhase::Round2Running
                | PeerReviewPhase::WaitForUser,
                PeerReviewPhase::Synthesizing,
            ) => {
                if !any_succeeded {
                    return Err(PeerReviewError::bad_request(
                        "no_valid_seats",
                        "Cannot synthesize without at least one succeeded seat draft",
                    ));
                }
                if matches!(
                    run.synthesis.status,
                    PeerReviewSeatAttemptStatus::Interrupted | PeerReviewSeatAttemptStatus::Failed
                ) {
                    run.synthesis.attempt += 1;
                    run.synthesis.status = PeerReviewSeatAttemptStatus::Pending;
                    run.synthesis.run_session_id = None;
                    run.synthesis.error_code = None;
                    run.synthesis.error_message = None;
                    run.synthesis.last_activity_at_ms = ts;
                }
                run.phase = PeerReviewPhase::Synthesizing;
                run.interrupted_from = None;
            }
            (
                PeerReviewPhase::Round1Running
                | PeerReviewPhase::Round2Running
                | PeerReviewPhase::Synthesizing,
                PeerReviewPhase::WaitForUser,
            ) => {
                let all_ballots = collect_all_ballots(&run.seats);
                let tally = compute_host_tally(&run.seats, &all_ballots);
                let draft_refs = collect_draft_refs(&run);
                let next_rev = run.revision + 1;
                run.card_payload = Some(PeerReviewCardPayload {
                    run_id: run.run_id.clone(),
                    revision: next_rev,
                    consensus_tier: tally.consensus_tier,
                    participating_seats: tally.participating_seats.clone(),
                    absent_seats: tally.absent_seats.clone(),
                    dimensions: tally.dimensions.clone(),
                    summary_markdown: None,
                    markdown_fallback: true,
                    structured_data: None,
                    draft_refs,
                });
                run.host_tally = Some(tally);
                run.phase = PeerReviewPhase::WaitForUser;
                run.interrupted_from = None;
            }
            (
                PeerReviewPhase::Pending
                | PeerReviewPhase::Round1Running
                | PeerReviewPhase::Round2Running
                | PeerReviewPhase::Synthesizing,
                PeerReviewPhase::Failed,
            ) => {
                run.phase = PeerReviewPhase::Failed;
            }
            _ => {
                return Err(PeerReviewError::bad_request(
                    "invalid_phase_transition",
                    format!(
                        "Cannot transition run from {:?} to {:?}",
                        run.phase, req.target_phase
                    ),
                ));
            }
        }

        run.revision += 1;
        run.updated_at_ms = ts;
        guard.persist_run(&run)?;
        guard.runs.insert(run.run_id.clone(), run.clone());
        Ok(run)
    }

    pub fn ingest_sink(
        &self,
        run_id: &str,
        req: PeerReviewSinkRequest,
    ) -> Result<PeerReviewSinkResult, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        if let Some(seat_id) = req.seat_id.as_deref() {
            validate_safe_id(seat_id, "seatId")?;
        }

        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))?;

        if run.phase != PeerReviewPhase::Decided {
            return Err(PeerReviewError::bad_request(
                "invalid_phase",
                "Outbox acknowledgement requires decided run",
            ));
        }

        let ts = now_ms();

        // Hard fence / terminal gate: reject stale or late receipts without mutating business state.
        if req.fence != run.fence {
            run.late_dropped_count += 1;
            run.updated_at_ms = ts;
            guard.persist_run(&run)?;
            guard.runs.insert(run.run_id.clone(), run.clone());
            crate::ulog_info!(
                "[peer_review] dropped late sink run_id={} reason=stale_fence fence={} current_fence={}",
                run.run_id,
                req.fence,
                run.fence
            );
            return Ok(PeerReviewSinkResult {
                accepted: false,
                reason: Some("stale_fence".to_owned()),
                current_fence: run.fence,
                revision: run.revision,
                run: None,
            });
        }
        if run.phase.is_terminal() {
            run.late_dropped_count += 1;
            run.updated_at_ms = ts;
            guard.persist_run(&run)?;
            guard.runs.insert(run.run_id.clone(), run.clone());
            return Ok(PeerReviewSinkResult {
                accepted: false,
                reason: Some("terminal_phase".to_owned()),
                current_fence: run.fence,
                revision: run.revision,
                run: None,
            });
        }

        // Validate target & attempt before writing any artifact to disk.
        let seat_label = match req.target {
            PeerReviewSinkTarget::Synthesis => "synthesis".to_owned(),
            PeerReviewSinkTarget::R1 | PeerReviewSinkTarget::R2 => {
                let Some(sid) = req.seat_id.as_deref() else {
                    return Ok(PeerReviewSinkResult {
                        accepted: false,
                        reason: Some("seat_not_found".to_owned()),
                        current_fence: run.fence,
                        revision: run.revision,
                        run: None,
                    });
                };
                sid.to_owned()
            }
        };

        let expected_attempt = match find_attempt_slot(&run, req.target, req.seat_id.as_deref()) {
            Ok(slot) => slot.attempt,
            Err(_) => {
                return Ok(PeerReviewSinkResult {
                    accepted: false,
                    reason: Some("seat_not_found".to_owned()),
                    current_fence: run.fence,
                    revision: run.revision,
                    run: None,
                });
            }
        };

        if req.attempt != expected_attempt {
            run.late_dropped_count += 1;
            run.updated_at_ms = ts;
            guard.persist_run(&run)?;
            guard.runs.insert(run.run_id.clone(), run.clone());
            crate::ulog_info!(
                "[peer_review] dropped late sink run_id={} reason=attempt_mismatch attempt={} expected={}",
                run.run_id,
                req.attempt,
                expected_attempt
            );
            return Ok(PeerReviewSinkResult {
                accepted: false,
                reason: Some("attempt_mismatch".to_owned()),
                current_fence: run.fence,
                revision: run.revision,
                run: None,
            });
        }

        let written_artifact = if let Some(raw_content) = req.raw_content.as_deref() {
            Some(guard.write_artifact(
                &run.run_id,
                req.target,
                &seat_label,
                req.attempt,
                raw_content,
            )?)
        } else {
            None
        };

        let mapped_status = match req.terminal_status {
            SinkTerminalStatus::Succeeded => PeerReviewSeatAttemptStatus::Succeeded,
            SinkTerminalStatus::Failed => PeerReviewSeatAttemptStatus::Failed,
            SinkTerminalStatus::Cancelled => PeerReviewSeatAttemptStatus::Cancelled,
        };

        {
            let slot = find_attempt_slot_mut(&mut run, req.target, req.seat_id.as_deref())?;
            slot.status = mapped_status;
            slot.last_activity_at_ms = ts;
            slot.completed_at_ms = Some(ts);
            slot.error_code = req.error_code.clone();
            slot.error_message = req.error_message.clone();
            slot.blind_suspect = req.blind_suspect;
            slot.tool_audit_hits = req.tool_audit_hits.clone();
            if let Some((path, sha256, bytes)) = written_artifact {
                slot.draft_path = Some(path);
                slot.draft_sha256 = Some(sha256);
                slot.draft_bytes = Some(bytes);
            }
        }

        if matches!(req.target, PeerReviewSinkTarget::R1 | PeerReviewSinkTarget::R2)
            && !req.ballots.is_empty()
        {
            if let Some(seat_id) = req.seat_id.as_deref() {
                if let Some(seat) = run.seats.iter_mut().find(|s| s.spec.seat_id == seat_id) {
                    // Enforce seat_id ownership on submitted ballots to prevent spoofing.
                    let normalized: Vec<PeerReviewBallot> = req
                        .ballots
                        .iter()
                        .map(|b| PeerReviewBallot {
                            seat_id: seat.spec.seat_id.clone(),
                            dimension_id: b.dimension_id.clone(),
                            choice: b.choice.clone(),
                            stance: b.stance,
                            rationale: b.rationale.clone(),
                        })
                        .collect();
                    seat.ballots = normalized;
                }
            }
        }

        let next_revision = run.revision + 1;

        if req.target == PeerReviewSinkTarget::Synthesis
            && req.terminal_status == SinkTerminalStatus::Succeeded
        {
            // Synthesis has no voting rights: compute host tally strictly from
            // seat-owned ballots only (blocks P1-1 synthesis ballot injection).
            let tally = compute_host_tally(&run.seats, &collect_all_ballots(&run.seats));
            let draft_refs = collect_draft_refs(&run);

            // Only JSON objects are accepted as structured card payloads; non-object
            // JSON falls back to `markdown_fallback = true`. Overwrite tally fields
            // unconditionally with authoritative host-computed values.
            let structured_data = req.card_payload.filter(Value::is_object).map(|mut val| {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("consensusTier".to_owned(), json!(tally.consensus_tier));
                    obj.insert(
                        "participatingSeats".to_owned(),
                        json!(tally.participating_seats),
                    );
                    obj.insert("absentSeats".to_owned(), json!(tally.absent_seats));
                    obj.insert("dimensions".to_owned(), json!(tally.dimensions));
                }
                val
            });

            let markdown_fallback = req.markdown_fallback || structured_data.is_none();
            let summary_markdown = req.markdown_report.or(req.raw_content);

            run.card_payload = Some(PeerReviewCardPayload {
                run_id: run.run_id.clone(),
                revision: next_revision,
                consensus_tier: tally.consensus_tier,
                participating_seats: tally.participating_seats.clone(),
                absent_seats: tally.absent_seats.clone(),
                dimensions: tally.dimensions.clone(),
                summary_markdown,
                markdown_fallback,
                structured_data,
                draft_refs,
            });
            run.host_tally = Some(tally);
            run.phase = PeerReviewPhase::WaitForUser;
            run.interrupted_from = None;
        }

        run.revision = next_revision;
        run.updated_at_ms = ts;
        guard.persist_run(&run)?;
        guard.runs.insert(run.run_id.clone(), run.clone());

        crate::ulog_info!(
            "[peer_review] sink accepted run_id={} phase={:?} revision={} fence={}",
            run.run_id,
            run.phase,
            run.revision,
            run.fence
        );
        Ok(PeerReviewSinkResult {
            accepted: true,
            reason: None,
            current_fence: run.fence,
            revision: run.revision,
            run: Some(run),
        })
    }

    pub fn cancel_run(
        &self,
        run_id: &str,
        reason: Option<String>,
    ) -> Result<CancelPeerReviewRunResult, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))?;

        let mut in_flight_sessions = BTreeSet::new();
        let ts = now_ms();

        if matches!(run.phase, PeerReviewPhase::Decided | PeerReviewPhase::Failed) {
            return Err(PeerReviewError::bad_request(
                "invalid_phase",
                "Terminal run cannot be cancelled",
            ));
        }

        if run.phase != PeerReviewPhase::Cancelled {
            for seat in &mut run.seats {
                if seat.r1.status.is_non_terminal() {
                    if let Some(sid) = seat.r1.run_session_id.as_ref() {
                        in_flight_sessions.insert(sid.clone());
                    }
                    seat.r1.status = PeerReviewSeatAttemptStatus::Cancelled;
                    seat.r1.completed_at_ms = Some(ts);
                }
                if let Some(r2) = &mut seat.r2 {
                    if r2.status.is_non_terminal() {
                        if let Some(sid) = r2.run_session_id.as_ref() {
                            in_flight_sessions.insert(sid.clone());
                        }
                        r2.status = PeerReviewSeatAttemptStatus::Cancelled;
                        r2.completed_at_ms = Some(ts);
                    }
                }
            }
            if run.synthesis.status.is_non_terminal() {
                if let Some(sid) = run.synthesis.run_session_id.as_ref() {
                    in_flight_sessions.insert(sid.clone());
                }
                run.synthesis.status = PeerReviewSeatAttemptStatus::Cancelled;
                run.synthesis.completed_at_ms = Some(ts);
            }

            run.phase = PeerReviewPhase::Cancelled;
            run.fence += 1;
            run.revision += 1;
            run.cancel_reason = reason;
            run.updated_at_ms = ts;
            guard.persist_run(&run)?;
            guard.runs.insert(run.run_id.clone(), run.clone());

            crate::ulog_info!(
                "[peer_review] run cancelled run_id={} revision={} fence={}",
                run.run_id,
                run.revision,
                run.fence
            );
        }

        Ok(CancelPeerReviewRunResult {
            run,
            in_flight_run_session_ids: in_flight_sessions.into_iter().collect(),
        })
    }

    pub fn submit_decision(
        &self,
        req: SubmitDecisionRequest,
    ) -> Result<PeerReviewRun, PeerReviewError> {
        validate_safe_id(&req.run_id, "runId")?;
        let submission_id = req.submission_id.trim();
        if submission_id.is_empty() || submission_id.len() > 128 {
            return Err(PeerReviewError::bad_request(
                "invalid_submission_id",
                "submissionId must be 1..=128 characters",
            ));
        }

        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(&req.run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {}", req.run_id)))?;

        // Idempotency takes precedence over CAS revision check so network/UI replays
        // of an already-applied submission return cleanly.
        if run
            .decision_history
            .iter()
            .any(|entry| entry.submission_id == submission_id)
        {
            return Ok(run);
        }

        if req.expected_revision != run.revision {
            return Err(PeerReviewError::revision_conflict(run.revision));
        }

        let ts = now_ms();
        let next_revision = run.revision + 1;

        match req.action {
            PeerReviewDecisionAction::Confirm => {
                if run.phase != PeerReviewPhase::WaitForUser {
                    return Err(PeerReviewError::bad_request(
                        "invalid_decision_phase",
                        "Confirm decision is only allowed when run is in wait_for_user phase",
                    ));
                }
                let has_split_dimensions = run
                    .host_tally
                    .as_ref()
                    .is_some_and(|t| t.dimensions.iter().any(|d| !d.unanimous));
                if req.selections.is_empty() && has_split_dimensions {
                    return Err(PeerReviewError::bad_request(
                        "selections_required",
                        "Selections are required when review dimensions are not unanimous",
                    ));
                }

                run.decision_state = PeerReviewDecisionState {
                    status: PeerReviewDecisionStatus::Decided,
                    consumed: false,
                    selections: req.selections.clone(),
                    custom_note: req.custom_note.clone(),
                    submission_id: Some(submission_id.to_owned()),
                    decided_at_ms: Some(ts),
                    dispatch_message_id: None,
                };
                run.decision_history.push(PeerReviewDecisionHistoryEntry {
                    submission_id: submission_id.to_owned(),
                    action: PeerReviewDecisionAction::Confirm,
                    selections: req.selections.clone(),
                    custom_note: req.custom_note.clone(),
                    revision: next_revision,
                    created_at_ms: ts,
                });
                run.outbox.push(PeerReviewDecisionOutboxEntry {
                    outbox_id: format!("ob-{}", Uuid::new_v4().simple()),
                    submission_id: submission_id.to_owned(),
                    action: PeerReviewDecisionAction::Confirm,
                    selections: req.selections,
                    custom_note: req.custom_note,
                    status: PeerReviewOutboxStatus::Pending,
                    dispatch_message_id: None,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                });
                run.phase = PeerReviewPhase::Decided;
            }
            PeerReviewDecisionAction::RevokeBeforeConsumption => {
                if run.phase != PeerReviewPhase::Decided {
                    return Err(PeerReviewError::bad_request(
                        "invalid_decision_phase",
                        "RevokeBeforeConsumption requires run to be in decided phase",
                    ));
                }
                if run.decision_state.consumed {
                    return Err(PeerReviewError::bad_request(
                        "decision_already_consumed",
                        "Decision has already been consumed by the main session; use amend_after_consumption instead",
                    ));
                }
                for entry in &mut run.outbox {
                    if matches!(
                        entry.status,
                        PeerReviewOutboxStatus::Pending | PeerReviewOutboxStatus::Delivered
                    ) {
                        entry.status = PeerReviewOutboxStatus::Superseded;
                        entry.updated_at_ms = ts;
                    }
                }
                run.decision_state.status = PeerReviewDecisionStatus::Pending;
                run.decision_state.submission_id = Some(submission_id.to_owned());
                run.decision_history.push(PeerReviewDecisionHistoryEntry {
                    submission_id: submission_id.to_owned(),
                    action: PeerReviewDecisionAction::RevokeBeforeConsumption,
                    selections: BTreeMap::new(),
                    custom_note: req.custom_note,
                    revision: next_revision,
                    created_at_ms: ts,
                });
                run.phase = PeerReviewPhase::WaitForUser;
            }
            PeerReviewDecisionAction::AmendAfterConsumption => {
                if run.phase != PeerReviewPhase::Decided || !run.decision_state.consumed {
                    return Err(PeerReviewError::bad_request(
                        "decision_not_consumed",
                        "AmendAfterConsumption is only allowed after the initial decision has been consumed",
                    ));
                }
                run.decision_state.selections = req.selections.clone();
                run.decision_state.custom_note = req.custom_note.clone();
                run.decision_state.submission_id = Some(submission_id.to_owned());
                run.decision_state.decided_at_ms = Some(ts);
                run.decision_history.push(PeerReviewDecisionHistoryEntry {
                    submission_id: submission_id.to_owned(),
                    action: PeerReviewDecisionAction::AmendAfterConsumption,
                    selections: req.selections.clone(),
                    custom_note: req.custom_note.clone(),
                    revision: next_revision,
                    created_at_ms: ts,
                });
                run.outbox.push(PeerReviewDecisionOutboxEntry {
                    outbox_id: format!("ob-{}", Uuid::new_v4().simple()),
                    submission_id: submission_id.to_owned(),
                    action: PeerReviewDecisionAction::AmendAfterConsumption,
                    selections: req.selections,
                    custom_note: req.custom_note,
                    status: PeerReviewOutboxStatus::Pending,
                    dispatch_message_id: None,
                    created_at_ms: ts,
                    updated_at_ms: ts,
                });
            }
        }

        run.revision = next_revision;
        run.updated_at_ms = ts;
        guard.persist_run(&run)?;
        guard.runs.insert(run.run_id.clone(), run.clone());

        crate::ulog_info!(
            "[peer_review] decision applied run_id={} action={:?} phase={:?} revision={}",
            run.run_id,
            req.action,
            run.phase,
            run.revision
        );
        Ok(run)
    }

    pub fn ack_outbox(
        &self,
        run_id: &str,
        req: OutboxAckRequest,
    ) -> Result<PeerReviewRun, PeerReviewError> {
        validate_safe_id(run_id, "runId")?;
        let mut guard = self.lock()?;
        let mut run = guard
            .runs
            .get(run_id)
            .cloned()
            .ok_or_else(|| PeerReviewError::not_found(format!("Run not found: {run_id}")))?;

        if run.phase != PeerReviewPhase::Decided {
            return Err(PeerReviewError::bad_request(
                "invalid_phase",
                "Outbox acknowledgement requires decided run",
            ));
        }

        let ts = now_ms();
        let entry = run
            .outbox
            .iter_mut()
            .find(|e| e.outbox_id == req.outbox_id)
            .ok_or_else(|| {
                PeerReviewError::bad_request(
                    "outbox_not_found",
                    format!("Outbox entry not found: {}", req.outbox_id),
                )
            })?;

        if entry.status == PeerReviewOutboxStatus::Superseded {
            return Err(PeerReviewError::bad_request(
                "outbox_superseded",
                "Outbox entry was already superseded",
            ));
        }

        if let Some(msg_id) = req.dispatch_message_id {
            if !msg_id.trim().is_empty() {
                entry.dispatch_message_id = Some(msg_id.clone());
                run.decision_state.dispatch_message_id = Some(msg_id);
            }
        }
        if req.mark_consumed {
            entry.status = PeerReviewOutboxStatus::Consumed;
            run.decision_state.consumed = true;
        } else if entry.status == PeerReviewOutboxStatus::Pending {
            entry.status = PeerReviewOutboxStatus::Delivered;
        }
        entry.updated_at_ms = ts;
        run.revision += 1;
        run.updated_at_ms = ts;

        guard.persist_run(&run)?;
        guard.runs.insert(run.run_id.clone(), run.clone());
        Ok(run)
    }
}

fn recover_in_flight_run(run: &mut PeerReviewRun, now_ms: i64) -> bool {
    if !run.phase.is_in_flight() {
        return false;
    }
    let previous = run.phase;
    for seat in &mut run.seats {
        if seat.r1.status.is_non_terminal() {
            seat.r1.status = PeerReviewSeatAttemptStatus::Interrupted;
            seat.r1.error_code = Some("host_restarted".to_owned());
            seat.r1.error_message = Some("Host restarted while peer-review seat was in flight".to_owned());
            seat.r1.completed_at_ms = Some(now_ms);
        }
        if let Some(r2) = &mut seat.r2 {
            if r2.status.is_non_terminal() {
                r2.status = PeerReviewSeatAttemptStatus::Interrupted;
                r2.error_code = Some("host_restarted".to_owned());
                r2.error_message =
                    Some("Host restarted while peer-review R2 seat was in flight".to_owned());
                r2.completed_at_ms = Some(now_ms);
            }
        }
    }
    if run.synthesis.status.is_non_terminal() {
        run.synthesis.status = PeerReviewSeatAttemptStatus::Interrupted;
        run.synthesis.error_code = Some("host_restarted".to_owned());
        run.synthesis.error_message =
            Some("Host restarted while peer-review synthesis was in flight".to_owned());
        run.synthesis.completed_at_ms = Some(now_ms);
    }

    run.interrupted_from = Some(previous);
    run.phase = PeerReviewPhase::WaitForUser;
    run.fence += 1;
    run.revision += 1;
    run.updated_at_ms = now_ms;
    if run.host_tally.is_none() {
        let tally = compute_host_tally(&run.seats, &collect_all_ballots(&run.seats));
        if run.card_payload.is_none() {
            let draft_refs = collect_draft_refs(run);
            run.card_payload = Some(PeerReviewCardPayload {
                run_id: run.run_id.clone(),
                revision: run.revision,
                consensus_tier: tally.consensus_tier,
                participating_seats: tally.participating_seats.clone(),
                absent_seats: tally.absent_seats.clone(),
                dimensions: tally.dimensions.clone(),
                summary_markdown: None,
                markdown_fallback: true,
                structured_data: None,
                draft_refs,
            });
        }
        run.host_tally = Some(tally);
    }
    true
}

fn find_attempt_slot<'a>(
    run: &'a PeerReviewRun,
    target: PeerReviewSinkTarget,
    seat_id: Option<&str>,
) -> Result<&'a PeerReviewSeatAttemptState, PeerReviewError> {
    match target {
        PeerReviewSinkTarget::Synthesis => Ok(&run.synthesis),
        PeerReviewSinkTarget::R1 => {
            let sid = seat_id.ok_or_else(|| {
                PeerReviewError::bad_request("missing_seat_id", "seatId is required for r1 target")
            })?;
            run.seats
                .iter()
                .find(|s| s.spec.seat_id == sid)
                .map(|s| &s.r1)
                .ok_or_else(|| {
                    PeerReviewError::bad_request("seat_not_found", format!("Seat not found: {sid}"))
                })
        }
        PeerReviewSinkTarget::R2 => {
            let sid = seat_id.ok_or_else(|| {
                PeerReviewError::bad_request("missing_seat_id", "seatId is required for r2 target")
            })?;
            run.seats
                .iter()
                .find(|s| s.spec.seat_id == sid)
                .and_then(|s| s.r2.as_ref())
                .ok_or_else(|| {
                    PeerReviewError::bad_request(
                        "seat_not_found",
                        format!("R2 slot not found for seat: {sid}"),
                    )
                })
        }
    }
}

fn find_attempt_slot_mut<'a>(
    run: &'a mut PeerReviewRun,
    target: PeerReviewSinkTarget,
    seat_id: Option<&str>,
) -> Result<&'a mut PeerReviewSeatAttemptState, PeerReviewError> {
    match target {
        PeerReviewSinkTarget::Synthesis => Ok(&mut run.synthesis),
        PeerReviewSinkTarget::R1 => {
            let sid = seat_id.ok_or_else(|| {
                PeerReviewError::bad_request("missing_seat_id", "seatId is required for r1 target")
            })?;
            run.seats
                .iter_mut()
                .find(|s| s.spec.seat_id == sid)
                .map(|s| &mut s.r1)
                .ok_or_else(|| {
                    PeerReviewError::bad_request("seat_not_found", format!("Seat not found: {sid}"))
                })
        }
        PeerReviewSinkTarget::R2 => {
            let sid = seat_id.ok_or_else(|| {
                PeerReviewError::bad_request("missing_seat_id", "seatId is required for r2 target")
            })?;
            run.seats
                .iter_mut()
                .find(|s| s.spec.seat_id == sid)
                .and_then(|s| s.r2.as_mut())
                .ok_or_else(|| {
                    PeerReviewError::bad_request(
                        "seat_not_found",
                        format!("R2 slot not found for seat: {sid}"),
                    )
                })
        }
    }
}

fn collect_all_ballots(seats: &[PeerReviewSeatState]) -> Vec<PeerReviewBallot> {
    let mut out = Vec::new();
    for seat in seats {
        out.extend(seat.ballots.iter().cloned());
    }
    out
}

fn collect_draft_refs(run: &PeerReviewRun) -> Vec<PeerReviewDraftRef> {
    let mut refs = Vec::new();
    for seat in &run.seats {
        if let (Some(path), Some(sha256), Some(bytes)) = (
            seat.r1.draft_path.as_ref(),
            seat.r1.draft_sha256.as_ref(),
            seat.r1.draft_bytes,
        ) {
            refs.push(PeerReviewDraftRef {
                seat_id: seat.spec.seat_id.clone(),
                round: PeerReviewSinkTarget::R1,
                draft_path: path.clone(),
                sha256: sha256.clone(),
                bytes,
            });
        }
        if let Some(r2) = &seat.r2 {
            if let (Some(path), Some(sha256), Some(bytes)) = (
                r2.draft_path.as_ref(),
                r2.draft_sha256.as_ref(),
                r2.draft_bytes,
            ) {
                refs.push(PeerReviewDraftRef {
                    seat_id: seat.spec.seat_id.clone(),
                    round: PeerReviewSinkTarget::R2,
                    draft_path: path.clone(),
                    sha256: sha256.clone(),
                    bytes,
                });
            }
        }
    }
    if let (Some(path), Some(sha256), Some(bytes)) = (
        run.synthesis.draft_path.as_ref(),
        run.synthesis.draft_sha256.as_ref(),
        run.synthesis.draft_bytes,
    ) {
        refs.push(PeerReviewDraftRef {
            seat_id: "synthesis".to_owned(),
            round: PeerReviewSinkTarget::Synthesis,
            draft_path: path.clone(),
            sha256: sha256.clone(),
            bytes,
        });
    }
    refs
}
