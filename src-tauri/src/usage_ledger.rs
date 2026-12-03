//! Usage ledger and subscription quota store (single persistence owner).
//!
//! Facts owned here (see `specs/tech_docs/usage_and_quota.md`):
//!
//! - **Ledger**: one row per (successful turn, model). Rows are appended as
//!   JSON lines to `~/.agenteam/usage/ledger-YYYY-MM.jsonl` (UTC month of the
//!   turn's completion). Token fields are `Option<u64>`: `None` means the
//!   Runtime did not report the field, `Some(0)` means it explicitly reported
//!   zero — the two are never conflated.
//! - **Quota**: the last good reading per subscription Provider × window
//!   (`~/.agenteam/usage/quota.json`). Rolling updates may be sparse; a
//!   missing value never clears a previously observed one.
//!
//! Writers: Session Sidecars report through the existing Management API
//! (`POST /api/usage/turn`, `POST /api/usage/quota`) and authenticate with
//! their Session activity credential; Rust resolves the Product Session from
//! that credential, so a payload cannot choose its identity. Payloads are
//! strict (`deny_unknown_fields`) and carry only ids and numbers — no
//! credential can travel through them.
//!
//! Readers: the Renderer via `cmd_usage_ledger_rows` / `cmd_usage_quota_snapshot`
//! and the `usage:ledger-changed` / `usage:quota-changed` / `usage:quota-alert`
//! events. Prices are deliberately NOT stored: cost is derived at read time
//! from the current catalog / user prices, so a missing price shows no cost.
//!
//! Disk IO never runs under the `SidecarManager` lock: handlers resolve the
//! Session first, then call into this store, whose own file mutex only
//! serialises appends and quota snapshots.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const LEDGER_PREFIX: &str = "ledger-";
const LEDGER_SUFFIX: &str = ".jsonl";
const QUOTA_FILE: &str = "quota.json";
/// Upper bound on rows returned by one Renderer query (≈ months of heavy use).
const MAX_QUERY_ROWS: usize = 100_000;
/// Upper bound on models per turn report.
const MAX_MODELS_PER_TURN: usize = 32;
/// Upper bound on windows per quota report.
const MAX_WINDOWS_PER_REPORT: usize = 16;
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

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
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
}

/// One successful turn. Only sent after the adapter's real terminal reports
/// success; Rust trusts that classification and only validates shape.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TurnUsageReport {
    pub turn_id: String,
    pub runtime: String,
    #[serde(default)]
    pub provider_id: Option<String>,
    pub completed_at_ms: u64,
    pub source: String,
    pub models: Vec<ModelTokenReport>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum QuotaStatus {
    Allowed,
    Warning,
    Rejected,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuotaWindowReport {
    pub window: String,
    /// Percent used, 0–100.
    #[serde(default)]
    pub utilization: Option<f64>,
    #[serde(default)]
    pub status: Option<QuotaStatus>,
    #[serde(default)]
    pub resets_at_ms: Option<u64>,
    #[serde(default)]
    pub window_minutes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QuotaReport {
    pub provider_id: String,
    pub source: String,
    #[serde(default)]
    pub plan_type: Option<String>,
    pub windows: Vec<QuotaWindowReport>,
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
    pub completed_at_ms: u64,
    pub source: String,
}

impl UsageRow {
    fn key(&self) -> String {
        format!(
            "{}\u{0}{}\u{0}{}",
            self.session_id, self.turn_id, self.model
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AlertLevel {
    Warning,
    Exhausted,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotaWindow {
    pub provider_id: String,
    pub window: String,
    #[serde(default)]
    pub utilization: Option<f64>,
    #[serde(default)]
    pub status: Option<QuotaStatus>,
    #[serde(default)]
    pub resets_at_ms: Option<u64>,
    #[serde(default)]
    pub window_minutes: Option<u64>,
    #[serde(default)]
    pub plan_type: Option<String>,
    pub source: String,
    pub observed_at_ms: u64,
    /// Highest alert already raised for the current reset period.
    #[serde(default)]
    pub alerted: Option<AlertLevel>,
    /// The reset instant `alerted` belongs to; a new period re-arms alerts.
    #[serde(default)]
    pub alerted_resets_at_ms: Option<u64>,
}

/// Renderer projection: a reading whose reset instant has passed is stale —
/// the window has rolled over since we last heard about it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotaWindowView {
    #[serde(flatten)]
    pub window: QuotaWindow,
    pub stale: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LedgerChanged {
    completed_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct QuotaChanged<'a> {
    provider_id: &'a str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QuotaAlert {
    pub provider_id: String,
    pub window: String,
    pub level: AlertLevel,
    #[serde(default)]
    pub utilization: Option<f64>,
    #[serde(default)]
    pub resets_at_ms: Option<u64>,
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
        ]
        .into_iter()
        .all(valid_tokens)
        {
            return invalid("token counts out of range");
        }
    }
    Ok(())
}

fn validate_quota(report: &QuotaReport) -> Result<(), ReportError> {
    let invalid = |m: &str| Err(ReportError::Invalid(m.to_string()));
    if !valid_id(&report.provider_id) || !valid_id(&report.source) {
        return invalid("providerId and source must be short ids");
    }
    if report.plan_type.as_deref().is_some_and(|p| !valid_id(p)) {
        return invalid("planType must be a short id");
    }
    if report.windows.is_empty() || report.windows.len() > MAX_WINDOWS_PER_REPORT {
        return invalid("windows must contain 1..=16 entries");
    }
    for window in &report.windows {
        if !valid_id(&window.window) {
            return invalid("window must be a short id");
        }
        if window
            .utilization
            .is_some_and(|u| !u.is_finite() || !(0.0..=100.0).contains(&u))
        {
            return invalid("utilization must be a percentage 0..=100");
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

fn read_quota_file(path: &Path) -> HashMap<String, QuotaWindow> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let windows: Vec<QuotaWindow> =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap_or_default();
    windows
        .into_iter()
        .map(|w| (quota_key(&w.provider_id, &w.window), w))
        .collect()
}

fn quota_key(provider_id: &str, window: &str) -> String {
    format!("{provider_id}\u{0}{window}")
}

fn alert_level_for(window: &QuotaWindow) -> Option<AlertLevel> {
    match window.status {
        Some(QuotaStatus::Rejected) => Some(AlertLevel::Exhausted),
        Some(QuotaStatus::Warning) => Some(AlertLevel::Warning),
        _ if window.utilization.is_some_and(|u| u >= 100.0) => Some(AlertLevel::Exhausted),
        _ => None,
    }
}

// ===== Store =====

#[derive(Default)]
struct LedgerState {
    /// Keys of rows already appended, per loaded month (dedupe on retry).
    seen: HashMap<String, HashSet<String>>,
    quota: HashMap<String, QuotaWindow>,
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
        let quota = read_quota_file(&dir.join(QUOTA_FILE));
        Self {
            dir,
            state: Mutex::new(LedgerState {
                seen: HashMap::new(),
                quota,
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

    /// Append one successful turn. Returns how many rows were newly written
    /// (0 when the same turn was already recorded).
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

    /// Merge a quota reading. Returns the alerts raised by this reading
    /// (each window alerts at most once per level and reset period).
    pub(crate) fn record_quota(
        &self,
        report: QuotaReport,
        now: u64,
    ) -> Result<Vec<QuotaAlert>, ReportError> {
        validate_quota(&report)?;
        let _write = self
            .write_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let mut alerts = Vec::new();
        let snapshot: Vec<QuotaWindow> = {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            for incoming in report.windows {
                // A reading with neither utilization nor status says nothing.
                if incoming.utilization.is_none() && incoming.status.is_none() {
                    continue;
                }
                let key = quota_key(&report.provider_id, &incoming.window);
                let entry = state.quota.entry(key).or_insert_with(|| QuotaWindow {
                    provider_id: report.provider_id.clone(),
                    window: incoming.window.clone(),
                    utilization: None,
                    status: None,
                    resets_at_ms: None,
                    window_minutes: None,
                    plan_type: None,
                    source: report.source.clone(),
                    observed_at_ms: now,
                    alerted: None,
                    alerted_resets_at_ms: None,
                });
                // Sparse merge: present values replace, absent ones persist.
                if incoming.utilization.is_some() {
                    entry.utilization = incoming.utilization;
                }
                if incoming.status.is_some() {
                    entry.status = incoming.status;
                }
                if incoming.resets_at_ms.is_some() {
                    entry.resets_at_ms = incoming.resets_at_ms;
                }
                if incoming.window_minutes.is_some() {
                    entry.window_minutes = incoming.window_minutes;
                }
                if report.plan_type.is_some() {
                    entry.plan_type = report.plan_type.clone();
                }
                entry.source = report.source.clone();
                entry.observed_at_ms = now;

                if entry.alerted_resets_at_ms != entry.resets_at_ms {
                    entry.alerted = None;
                }
                if let Some(level) = alert_level_for(entry) {
                    let escalates = match entry.alerted {
                        None => true,
                        Some(AlertLevel::Warning) => level == AlertLevel::Exhausted,
                        Some(AlertLevel::Exhausted) => false,
                    };
                    if escalates {
                        entry.alerted = Some(level);
                        entry.alerted_resets_at_ms = entry.resets_at_ms;
                        alerts.push(QuotaAlert {
                            provider_id: entry.provider_id.clone(),
                            window: entry.window.clone(),
                            level,
                            utilization: entry.utilization,
                            resets_at_ms: entry.resets_at_ms,
                        });
                    }
                }
            }
            let mut windows: Vec<QuotaWindow> = state.quota.values().cloned().collect();
            windows.sort_by(|a, b| (&a.provider_id, &a.window).cmp(&(&b.provider_id, &b.window)));
            windows
        };
        let json = serde_json::to_string(&snapshot).map_err(|e| ReportError::Io(e.to_string()))?;
        crate::task::write_atomic_text(&self.dir.join(QUOTA_FILE), &json)
            .map_err(ReportError::Io)?;

        self.emit(
            "usage:quota-changed",
            QuotaChanged {
                provider_id: &report.provider_id,
            },
        );
        for alert in &alerts {
            self.emit("usage:quota-alert", alert.clone());
        }
        Ok(alerts)
    }

    pub(crate) fn quota_snapshot(&self, now: u64) -> Vec<QuotaWindowView> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let mut windows: Vec<QuotaWindowView> = state
            .quota
            .values()
            .map(|w| QuotaWindowView {
                stale: w.resets_at_ms.is_some_and(|reset| reset <= now),
                window: w.clone(),
            })
            .collect();
        windows.sort_by(|a, b| {
            (&a.window.provider_id, &a.window.window)
                .cmp(&(&b.window.provider_id, &b.window.window))
        });
        windows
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

#[tauri::command]
pub(crate) fn cmd_usage_quota_snapshot(
    ledger: State<'_, Arc<UsageLedger>>,
) -> Vec<QuotaWindowView> {
    ledger.quota_snapshot(now_ms())
}

/// Management API helper: current time source for quota observations.
pub(crate) fn observation_now_ms() -> u64 {
    now_ms()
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
        }
    }

    fn window(
        name: &str,
        utilization: Option<f64>,
        status: Option<QuotaStatus>,
        resets: Option<u64>,
    ) -> QuotaWindowReport {
        QuotaWindowReport {
            window: name.into(),
            utilization,
            status,
            resets_at_ms: resets,
            window_minutes: None,
        }
    }

    fn quota(windows: Vec<QuotaWindowReport>) -> QuotaReport {
        QuotaReport {
            provider_id: "anthropic-sub".into(),
            source: "claude-rate-limit-event".into(),
            plan_type: None,
            windows,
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
    fn wire_payloads_reject_unknown_fields_so_no_credential_can_ride_along() {
        let with_secret = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","models":[{"model":"m"}],"apiKey":"sk-123"}"#;
        assert!(serde_json::from_str::<TurnUsageReport>(with_secret).is_err());
        let nested = r#"{"turnId":"t","runtime":"builtin","completedAtMs":1,"source":"x","models":[{"model":"m","authorization":"Bearer x"}]}"#;
        assert!(serde_json::from_str::<TurnUsageReport>(nested).is_err());
        let quota_secret = r#"{"providerId":"anthropic-sub","source":"x","windows":[{"window":"five_hour"}],"token":"t"}"#;
        assert!(serde_json::from_str::<QuotaReport>(quota_secret).is_err());
    }

    #[test]
    fn quota_keeps_last_good_reading_merges_sparse_updates_and_marks_stale() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = UsageLedger::open(dir.path().to_path_buf());
        ledger
            .record_quota(
                quota(vec![window(
                    "five_hour",
                    Some(42.0),
                    Some(QuotaStatus::Allowed),
                    Some(10_000),
                )]),
                1_000,
            )
            .unwrap();
        // Sparse update: status only — utilization and reset are kept.
        ledger
            .record_quota(
                quota(vec![window(
                    "five_hour",
                    None,
                    Some(QuotaStatus::Allowed),
                    None,
                )]),
                2_000,
            )
            .unwrap();
        // An empty reading says nothing and never clears the last good one.
        ledger
            .record_quota(quota(vec![window("five_hour", None, None, None)]), 3_000)
            .unwrap();

        let snapshot = ledger.quota_snapshot(5_000);
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].window.utilization, Some(42.0));
        assert_eq!(snapshot[0].window.resets_at_ms, Some(10_000));
        assert_eq!(snapshot[0].window.observed_at_ms, 2_000);
        assert!(!snapshot[0].stale);
        // After the reset instant the reading is flagged stale, not dropped.
        assert!(ledger.quota_snapshot(10_000)[0].stale);

        // Persisted across restart.
        let reopened = UsageLedger::open(dir.path().to_path_buf());
        assert_eq!(
            reopened.quota_snapshot(5_000)[0].window.utilization,
            Some(42.0)
        );

        assert!(matches!(
            ledger.record_quota(
                quota(vec![window("five_hour", Some(140.0), None, None)]),
                6_000
            ),
            Err(ReportError::Invalid(_))
        ));
    }

    #[test]
    fn quota_alerts_once_per_level_and_reset_period() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = UsageLedger::open(dir.path().to_path_buf());
        let warn = |resets| {
            quota(vec![window(
                "five_hour",
                Some(85.0),
                Some(QuotaStatus::Warning),
                Some(resets),
            )])
        };
        assert_eq!(ledger.record_quota(warn(10_000), 1).unwrap().len(), 1);
        assert!(ledger.record_quota(warn(10_000), 2).unwrap().is_empty());
        let rejected = ledger
            .record_quota(
                quota(vec![window(
                    "five_hour",
                    Some(100.0),
                    Some(QuotaStatus::Rejected),
                    Some(10_000),
                )]),
                3,
            )
            .unwrap();
        assert_eq!(rejected.len(), 1);
        assert_eq!(rejected[0].level, AlertLevel::Exhausted);
        // Alert state survives restart: no repeat for the same period.
        let reopened = UsageLedger::open(dir.path().to_path_buf());
        assert!(reopened.record_quota(warn(10_000), 4).unwrap().is_empty());
        // A new reset period re-arms the warning.
        assert_eq!(reopened.record_quota(warn(20_000), 5).unwrap().len(), 1);
    }
}
