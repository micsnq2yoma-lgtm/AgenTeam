//! Usage ledger (single persistence owner for per-turn token usage).
//!
//! Facts owned here (see `specs/tech_docs/usage_and_quota.md`):
//!
//! - **Ledger**: one row per (terminal turn, model). Rows are appended as
//!   JSON lines to `~/.agenteam/usage/ledger-YYYY-MM.jsonl` (UTC month of the
//!   turn's completion). Token fields are `Option<u64>`: `None` means the
//!   Runtime did not report the field, `Some(0)` means it explicitly reported
//!   zero — the two are never conflated.
//!
//! Subscription quota is NOT stored here: `subscription_quota.rs` owns it.
//!
//! Writers: Session Sidecars report through the existing Management API
//! (`POST /api/usage/turn`) and authenticate with
//! their Session activity credential; Rust resolves the Product Session from
//! that credential, so a payload cannot choose its identity. Payloads are
//! strict (`deny_unknown_fields`) and carry only ids and numbers — no
//! credential can travel through them.
//!
//! Readers: the Renderer via `cmd_usage_ledger_rows` and the
//! `usage:ledger-changed` event. Prices are deliberately NOT stored: cost is derived at read time
//! from the current catalog / user prices, so a missing price shows no cost.
//!
//! Disk IO never runs under the `SidecarManager` lock: handlers resolve the
//! Session first, then call into this store, whose own file mutex only
//! serialises appends.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const LEDGER_PREFIX: &str = "ledger-";
const LEDGER_SUFFIX: &str = ".jsonl";
/// Upper bound on rows returned by one Renderer query (≈ months of heavy use).
const MAX_QUERY_ROWS: usize = 100_000;
/// Upper bound on models per turn report.
const MAX_MODELS_PER_TURN: usize = 32;
const MAX_ID_LEN: usize = 256;
/// Reject a single ledger line above this size when reading (corrupt file).
const MAX_LINE_BYTES: usize = 16 * 1024;
/// Plausibility bound for one turn's token count.
const MAX_TOKENS: u64 = 1_000_000_000_000;

/// Process-wide store for the Management API handlers (set once at startup).
static GLOBAL_LEDGER: OnceLock<Arc<UsageLedger>> = OnceLock::new();

pub(crate) fn set_global(ledger: Arc<UsageLedger>) {
    let _ = GLOBAL_LEDGER.set(ledger);
}

pub(crate) fn global() -> Option<&'static Arc<UsageLedger>> {
    GLOBAL_LEDGER.get()
}

// ===== Wire types (Sidecar → Rust) =====

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelTokenReport {
    pub model: String,
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub cache_read_tokens: Option<u64>,
    #[serde(default)]
    pub cache_write_tokens: Option<u64>,
    /// Reasoning/thinking output reported separately by some Runtimes.
    #[serde(default)]
    pub thinking_tokens: Option<u64>,
}

/// Terminal classification of the turn that produced this report.
///
/// Older Sidecars and older JSONL rows have no `status`; serde's default keeps
/// them on `Completed`, so the on-disk format stays backward compatible.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UsageTurnStatus {
    #[default]
    Completed,
    Failed,
    Aborted,
    Compaction,
}

impl UsageTurnStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Aborted => "aborted",
            Self::Compaction => "compaction",
        }
    }
}

/// One terminal turn. Failed / aborted / compaction turns are recorded too so
/// consumed tokens are not silently dropped; `status` lets readers choose
/// whether they belong in the successful-turn totals.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TurnUsageReport {
    pub turn_id: String,
    pub runtime: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    pub completed_at_ms: u64,
    pub source: String,
    #[serde(default)]
    pub status: UsageTurnStatus,
    pub models: Vec<ModelTokenReport>,
}

// ===== Stored / projected types =====

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageRow {
    pub session_id: String,
    pub turn_id: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    pub model: String,
    pub runtime: String,
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub cache_read_tokens: Option<u64>,
    #[serde(default)]
    pub cache_write_tokens: Option<u64>,
    #[serde(default)]
    pub thinking_tokens: Option<u64>,
    #[serde(default)]
    pub status: UsageTurnStatus,
    pub completed_at_ms: u64,
    pub source: String,
}

impl UsageRow {
    fn key(&self) -> String {
        format!(
            "{}\u{0}{}\u{0}{}\u{0}{}",
            self.session_id,
            self.turn_id,
            self.model,
            self.status.as_str()
        )
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LedgerChanged {
    completed_at_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ReportError {
    Invalid(String),
    Io(String),
}

// ===== Validation =====

fn valid_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= MAX_ID_LEN && !value.chars().any(|c| c.is_control())
}

fn valid_tokens(value: Option<u64>) -> bool {
    value.is_none_or(|v| v <= MAX_TOKENS)
}

fn validate_turn(report: &TurnUsageReport) -> Result<(), ReportError> {
    let invalid = |m: &str| Err(ReportError::Invalid(m.to_string()));
    if !valid_id(&report.turn_id) || !valid_id(&report.runtime) || !valid_id(&report.source) {
        return invalid("turnId, runtime and source must be short non-empty ids");
    }
    if report.provider_id.as_deref().is_some_and(|p| !valid_id(p)) {
        return invalid("providerId must be a short id");
    }
    if report.models.is_empty() || report.models.len() > MAX_MODELS_PER_TURN {
        return invalid("models must contain 1..=32 entries");
    }
    for model in &report.models {
        if !valid_id(&model.model) {
            return invalid("model must be a short id");
        }
        if ![
            model.input_tokens,
            model.output_tokens,
            model.cache_read_tokens,
            model.cache_write_tokens,
            model.thinking_tokens,
        ]
        .into_iter()
        .all(valid_tokens)
        {
            return invalid("token counts out of range");
        }
    }
    Ok(())
}

// ===== Month partitioning =====

/// UTC `YYYY-MM` for a Unix-ms instant (civil-from-days, no chrono dependency).
fn month_key(ms: u64) -> String {
    let days = i64::try_from(ms / 86_400_000).unwrap_or(i64::MAX / 2);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}")
}

fn ledger_file(dir: &Path, month: &str) -> PathBuf {
    dir.join(format!("{LEDGER_PREFIX}{month}{LEDGER_SUFFIX}"))
}

/// Months (inclusive) covering `[from_ms, to_ms]`.
fn months_between(from_ms: u64, to_ms: u64) -> Vec<String> {
    let mut months = Vec::new();
    let mut cursor = from_ms;
    loop {
        let key = month_key(cursor);
        if months.last() != Some(&key) {
            months.push(key);
        }
        if cursor >= to_ms || months.len() > 1200 {
            break;
        }
        cursor = cursor.saturating_add(86_400_000).min(to_ms);
    }
    months
}

fn read_ledger_file(path: &Path) -> Vec<UsageRow> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for line in BufReader::new(file).split(b'\n') {
        let Ok(line) = line else { break };
        if line.is_empty() || line.len() > MAX_LINE_BYTES {
            continue;
        }
        // A torn final line (crash mid-append) is skipped, not fatal.
        if let Ok(row) = serde_json::from_slice::<UsageRow>(&line) {
            rows.push(row);
        }
    }
    rows
}

// ===== Store =====

#[derive(Default)]
struct LedgerState {
    /// Keys of rows already appended, per loaded month (dedupe on retry).
    seen: HashMap<String, HashSet<String>>,
}

pub(crate) struct UsageLedger {
    dir: PathBuf,
    state: Mutex<LedgerState>,
    /// Serialises file writes only; never held while the state lock is taken.
    write_lock: Mutex<()>,
    app: OnceLock<AppHandle>,
}

impl UsageLedger {
    pub(crate) fn open(dir: PathBuf) -> Self {
        Self {
            dir,
            state: Mutex::new(LedgerState {
                seen: HashMap::new(),
            }),
            write_lock: Mutex::new(()),
            app: OnceLock::new(),
        }
    }

    pub(crate) fn set_app_handle(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) {
        if let Some(app) = self.app.get() {
            if let Err(error) = app.emit(event, payload) {
                crate::ulog_warn!("[usage-ledger] Failed to emit {event}: {error}");
            }
        }
    }

    fn ensure_month_loaded(&self, month: &str) {
        let loaded = self
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .seen
            .contains_key(month);
        if loaded {
            return;
        }
        let keys: HashSet<String> = read_ledger_file(&ledger_file(&self.dir, month))
            .iter()
            .map(UsageRow::key)
            .collect();
        self.state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .seen
            .entry(month.to_string())
            .or_insert(keys);
    }

    /// Append one terminal turn (completed/failed/aborted/compaction).
    /// Returns how many rows were newly written (0 when the same
    /// turn+model+status was already recorded).
    pub(crate) fn record_turn(
        &self,
        session_id: &str,
        report: TurnUsageReport,
    ) -> Result<usize, ReportError> {
        validate_turn(&report)?;
        if !valid_id(session_id) {
            return Err(ReportError::Invalid("session id".into()));
        }
        let month = month_key(report.completed_at_ms);
        let _write = self
            .write_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        self.ensure_month_loaded(&month);

        let mut fresh = Vec::new();
        {
            let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let seen = state.seen.get(&month);
            for model in report.models {
                let row = UsageRow {
                    session_id: session_id.to_string(),
                    turn_id: report.turn_id.clone(),
                    provider_id: report.provider_id.clone(),
                    model: model.model,
                    runtime: report.runtime.clone(),
                    input_tokens: model.input_tokens,
                    output_tokens: model.output_tokens,
                    cache_read_tokens: model.cache_read_tokens,
                    cache_write_tokens: model.cache_write_tokens,
                    thinking_tokens: model.thinking_tokens,
                    status: report.status,
                    completed_at_ms: report.completed_at_ms,
                    source: report.source.clone(),
                };
                let key = row.key();
                if seen.is_some_and(|s| s.contains(&key))
                    || fresh.iter().any(|r: &UsageRow| r.key() == key)
                {
                    continue;
                }
                fresh.push(row);
            }
        }
        if fresh.is_empty() {
            return Ok(0);
        }

        let mut buffer = String::new();
        for row in &fresh {
            let line = serde_json::to_string(row).map_err(|e| ReportError::Io(e.to_string()))?;
            buffer.push_str(&line);
            buffer.push('\n');
        }
        fs::create_dir_all(&self.dir).map_err(|e| ReportError::Io(e.to_string()))?;
        let path = ledger_file(&self.dir, &month);
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .map_err(|e| ReportError::Io(e.to_string()))?;
        file.write_all(buffer.as_bytes())
            .map_err(|e| ReportError::Io(e.to_string()))?;
        file.flush().map_err(|e| ReportError::Io(e.to_string()))?;

        {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            let seen = state.seen.entry(month).or_default();
            for row in &fresh {
                seen.insert(row.key());
            }
        }
        self.emit(
            "usage:ledger-changed",
            LedgerChanged {
                completed_at_ms: report.completed_at_ms,
            },
        );
        Ok(fresh.len())
    }

    /// Rows whose completion falls in `[from_ms, to_ms]`, oldest first.
    pub(crate) fn rows_between(&self, from_ms: u64, to_ms: u64) -> Vec<UsageRow> {
        if from_ms > to_ms {
            return Vec::new();
        }
        let mut rows: Vec<UsageRow> = months_between(from_ms, to_ms)
            .into_iter()
            .flat_map(|month| read_ledger_file(&ledger_file(&self.dir, &month)))
            .filter(|row| row.completed_at_ms >= from_ms && row.completed_at_ms <= to_ms)
            .collect();
        rows.sort_by_key(|row| row.completed_at_ms);
        // Keep the newest rows when a range is pathologically large.
        if rows.len() > MAX_QUERY_ROWS {
            rows.drain(..rows.len() - MAX_QUERY_ROWS);
        }
        rows
    }
}

// ===== Tauri commands =====

#[tauri::command]
pub(crate) async fn cmd_usage_ledger_rows(
    ledger: State<'_, Arc<UsageLedger>>,
    from_ms: u64,
    to_ms: u64,
) -> Result<Vec<UsageRow>, String> {
    let ledger = Arc::clone(&ledger);
    tauri::async_runtime::spawn_blocking(move || ledger.rows_between(from_ms, to_ms))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(turn_id: &str, models: Vec<ModelTokenReport>) -> TurnUsageReport {
        TurnUsageReport {
            turn_id: turn_id.into(),
            runtime: "builtin".into(),
            provider_id: Some("anthropic-sub".into()),
            completed_at_ms: 1_764_633_600_000, // 2025-12-02
            source: "builtin-sdk-result".into(),
            status: UsageTurnStatus::Completed,
            models,
        }
    }

    fn model(name: &str, input: Option<u64>, cache_read: Option<u64>) -> ModelTokenReport {
        ModelTokenReport {
            model: name.into(),
            input_tokens: input,
            output_tokens: Some(10),
            cache_read_tokens: cache_read,
            cache_write_tokens: None,
            thinking_tokens: None,
        }
    }

    #[test]
    fn month_key_is_utc_civil_month() {
        assert_eq!(month_key(0), "1970-01");
        assert_eq!(month_key(1_764_633_600_000), "2025-12");
        assert_eq!(month_key(1_709_164_800_000), "2024-02"); // 2024-02-29
        assert_eq!(month_key(1_709_251_200_000), "2024-03");
        assert_eq!(
            months_between(1_706_745_600_000, 1_709_251_200_000),
            vec!["2024-02", "2024-03"]
        );
    }

    #[test]
    fn records_explicit_zero_as_zero_and_missing_as_none_and_dedupes_retries() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = UsageLedger::open(dir.path().to_path_buf());
        let report = turn(
            "t1",
            vec![
                model("claude-x", Some(0), None),
                model("claude-haiku", Some(5), Some(0)),
            ],
        );
        assert_eq!(ledger.record_turn("s1", report.clone()), Ok(2));
        // A retried report of the same turn writes nothing.
        assert_eq!(ledger.record_turn("s1", report), Ok(0));

        let rows = ledger.rows_between(0, u64::MAX / 2);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].input_tokens, Some(0));
        assert_eq!(rows[0].cache_read_tokens, None);
        assert_eq!(rows[1].cache_read_tokens, Some(0));
        assert_eq!(rows[0].session_id, "s1");

        // Dedupe survives a restart (keys reloaded from disk).
        let reopened = UsageLedger::open(dir.path().to_path_buf());
        assert_eq!(
            reopened.record_turn("s1", turn("t1", vec![model("claude-x", Some(0), None)])),
            Ok(0)
        );
        assert_eq!(
            reopened.record_turn("s1", turn("t2", vec![model("claude-x", Some(1), None)])),
            Ok(1)
        );
        assert_eq!(reopened.rows_between(0, u64::MAX / 2).len(), 3);
    }

    #[test]
    fn rejects_malformed_reports_and_skips_torn_lines() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = UsageLedger::open(dir.path().to_path_buf());
        assert!(matches!(
            ledger.record_turn("s1", turn("t", vec![])),
            Err(ReportError::Invalid(_))
        ));
        assert!(matches!(
            ledger.record_turn("s1", turn("t", vec![model("", Some(1), None)])),
            Err(ReportError::Invalid(_))
        ));
        assert!(matches!(
            ledger.record_turn(
                "s1",
                turn("t", vec![model("m", Some(MAX_TOKENS + 1), None)])
            ),
            Err(ReportError::Invalid(_))
        ));
        ledger
            .record_turn("s1", turn("ok", vec![model("m", Some(1), None)]))
            .unwrap();
        let path = ledger_file(dir.path(), "2025-12");
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"{\"sessionId\":\"s1\",\"turn").unwrap();
        assert_eq!(
            UsageLedger::open(dir.path().to_path_buf())
                .rows_between(0, u64::MAX / 2)
                .len(),
            1
        );
    }

    #[test]
    fn legacy_jsonl_rows_default_to_completed_without_thinking() {
        let legacy = r#"{"sessionId":"s1","turnId":"t1","model":"m1","runtime":"builtin","inputTokens":12,"completedAtMs":1764633600000,"source":"builtin-sdk-result"}"#;
        let row: UsageRow = serde_json::from_str(legacy).expect("legacy row must still parse");
        assert_eq!(row.status, UsageTurnStatus::Completed);
        assert_eq!(row.thinking_tokens, None);
        assert_eq!(row.input_tokens, Some(12));
    }

    #[test]
    fn records_thinking_tokens_and_keeps_failed_and_completed_attempts_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = UsageLedger::open(dir.path().to_path_buf());

        let mut failed = turn(
            "t-failed",
            vec![ModelTokenReport {
                model: "claude-x".into(),
                input_tokens: Some(20),
                output_tokens: Some(4),
                cache_read_tokens: Some(8),
                cache_write_tokens: None,
                thinking_tokens: Some(7),
            }],
        );
        failed.status = UsageTurnStatus::Failed;
        assert_eq!(ledger.record_turn("s1", failed), Ok(1));

        let mut completed = turn("t-failed", vec![model("claude-x", Some(3), None)]);
        completed.status = UsageTurnStatus::Completed;
        assert_eq!(ledger.record_turn("s1", completed), Ok(1));

        let rows = ledger.rows_between(0, u64::MAX / 2);
        assert_eq!(rows.len(), 2);
        let failed_row = rows
            .iter()
            .find(|row| row.status == UsageTurnStatus::Failed)
            .unwrap();
        assert_eq!(failed_row.thinking_tokens, Some(7));
        assert_eq!(failed_row.input_tokens, Some(20));
        assert!(rows
            .iter()
            .any(|row| row.status == UsageTurnStatus::Completed));
    }

    #[test]
    fn wire_status_parses_and_missing_status_defaults_to_completed() {
        let with_status = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","status":"aborted","models":[{"model":"m"}]}"#;
        let report: TurnUsageReport = serde_json::from_str(with_status).unwrap();
        assert_eq!(report.status, UsageTurnStatus::Aborted);

        let legacy = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","models":[{"model":"m"}]}"#;
        let report: TurnUsageReport = serde_json::from_str(legacy).unwrap();
        assert_eq!(report.status, UsageTurnStatus::Completed);
    }

    #[test]
    fn wire_payloads_reject_unknown_fields_so_no_credential_can_ride_along() {
        let with_secret = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","models":[{"model":"m"}],"apiKey":"sk-123"}"#;
        assert!(serde_json::from_str::<TurnUsageReport>(with_secret).is_err());
        let nested = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","models":[{"model":"m","authorization":"Bearer x"}]}"#;
        assert!(serde_json::from_str::<TurnUsageReport>(nested).is_err());
    }
}
