//! Subscription quota store: the single owner of the last good reading of each
//! subscription window (Claude 5-hour / weekly, Codex primary / secondary).
//!
//! Readings come only from events vendors already send with a turn, reported by
//! the Session Sidecars through the management API; nothing here polls a
//! vendor. Sidecars are per-session and short-lived, so the app process keeps
//! the readings, persists them across restarts and pushes changes to the
//! renderer. Presentation policy (severity, ordering, staleness) is the shared
//! TypeScript module `src/shared/subscriptionQuota.ts`.
//! See specs/tech_docs/subscription_quota.md.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Emitter;

pub const CHANGED_EVENT: &str = "subscription-quota:changed";

const MAX_READINGS_PER_REPORT: usize = 16;
const MAX_KEY_CHARS: usize = 64;
/// Codex may report more than 100%; anything beyond this is not a reading.
const MAX_UTILIZATION: f64 = 1000.0;
/// Two readings whose `resets_at` timestamps are within 60s belong to the same reset window.
const SAME_RESET_WINDOW_TOLERANCE_MS: i64 = 60_000;
/// Minimum elapsed time before an unchanged reading refreshes `observed_at` on disk and in the UI.
const OBSERVED_AT_HEARTBEAT_MS: i64 = 60_000;
/// `agy usage --json` returns `1970-01-01T00:00:00Z` when a bucket is full/untouched.
const ANTIGRAVITY_SENTINEL_RESET_MAX_MS: i64 = 86_400_000;
const ANTIGRAVITY_WARNING_REMAINING_FRACTION: f64 = 0.15;
const ANTIGRAVITY_USAGE_CLI_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaReading {
    pub provider: String,
    pub window_key: String,
    pub utilization: Option<f64>,
    pub resets_at: Option<i64>,
    pub status: Option<String>,
    pub window_minutes: Option<i64>,
    pub observed_at: i64,
    pub source: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaState {
    pub readings: Vec<QuotaReading>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct QuotaFile {
    version: u32,
    readings: Vec<QuotaReading>,
}

fn valid_key(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= MAX_KEY_CHARS
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
}

/// Drops readings that are malformed or name an unknown provider, status or
/// source, so a bad report can never be shown or persisted.
fn sanitize(reading: QuotaReading) -> Option<QuotaReading> {
    let provider_ok = matches!(
        reading.provider.as_str(),
        "claude" | "codex" | "antigravity"
    );
    let source_ok = matches!(
        reading.source.as_str(),
        "claude-sdk" | "claude-code" | "codex" | "antigravity-cli"
    );
    let status_ok = reading
        .status
        .as_deref()
        .is_none_or(|status| matches!(status, "allowed" | "warning" | "rejected"));
    let utilization_ok = reading
        .utilization
        .is_none_or(|value| value.is_finite() && (0.0..=MAX_UTILIZATION).contains(&value));
    let times_ok = reading.observed_at > 0
        && reading.resets_at.is_none_or(|value| value > 0)
        && reading.window_minutes.is_none_or(|value| value > 0);
    (provider_ok
        && source_ok
        && status_ok
        && utilization_ok
        && times_ok
        && valid_key(&reading.window_key))
    .then_some(reading)
}

/// Merge an incoming reading into an existing one for the same `(provider, window_key)`.
///
/// Preserves valid fields (notably `utilization` and `resets_at`) when a passive
/// vendor event arrives within the same reset window without those fields (e.g.
/// Claude SDK `rate_limit_event` frequently omits `utilization` while `status == "allowed"`).
/// Returns `None` when the incoming reading is older or carries no meaningful change.
fn merge_reading(current: &QuotaReading, incoming: QuotaReading) -> Option<QuotaReading> {
    if incoming.observed_at < current.observed_at {
        return None;
    }

    let same_reset_window = match (current.resets_at, incoming.resets_at) {
        (Some(a), Some(b)) => a.abs_diff(b) <= SAME_RESET_WINDOW_TOLERANCE_MS as u64,
        (Some(_), None) | (None, None) => true,
        (None, Some(_)) => false,
    };
    let incoming_rejected_without_util =
        incoming.status.as_deref() == Some("rejected") && incoming.utilization.is_none();

    let merged = if same_reset_window && !incoming_rejected_without_util {
        QuotaReading {
            provider: incoming.provider,
            window_key: incoming.window_key,
            utilization: incoming.utilization.or(current.utilization),
            resets_at: current.resets_at.or(incoming.resets_at),
            status: incoming.status.or_else(|| {
                if incoming.utilization.is_none() {
                    current.status.clone()
                } else {
                    None
                }
            }),
            window_minutes: incoming.window_minutes.or(current.window_minutes),
            observed_at: incoming.observed_at,
            source: incoming.source,
        }
    } else {
        QuotaReading {
            window_minutes: incoming.window_minutes.or(current.window_minutes),
            ..incoming
        }
    };

    let content_changed = merged.utilization != current.utilization
        || merged.resets_at != current.resets_at
        || merged.status != current.status
        || merged.window_minutes != current.window_minutes
        || merged.source != current.source;
    let heartbeat_due =
        merged.observed_at.saturating_sub(current.observed_at) >= OBSERVED_AT_HEARTBEAT_MS;

    if content_changed || heartbeat_due {
        Some(merged)
    } else {
        None
    }
}

pub struct QuotaStore {
    path: Option<PathBuf>,
    readings: Mutex<BTreeMap<(String, String), QuotaReading>>,
}

impl QuotaStore {
    pub fn load(path: Option<PathBuf>) -> Self {
        let mut readings = BTreeMap::new();
        if let Some(file) = path.as_deref().and_then(read_file) {
            for reading in file.readings.into_iter().filter_map(sanitize) {
                readings.insert(
                    (reading.provider.clone(), reading.window_key.clone()),
                    reading,
                );
            }
        }
        Self {
            path,
            readings: Mutex::new(readings),
        }
    }

    pub fn state(&self) -> QuotaState {
        let readings = self.readings.lock().unwrap_or_else(|e| e.into_inner());
        QuotaState {
            readings: readings.values().cloned().collect(),
        }
    }

    /// Keeps each window's newest reading. Returns the new state when anything
    /// changed; an older or identical reading changes nothing.
    pub fn record(&self, incoming: Vec<QuotaReading>) -> Option<QuotaState> {
        let mut readings = self.readings.lock().unwrap_or_else(|e| e.into_inner());
        let mut changed = false;
        for reading in incoming
            .into_iter()
            .take(MAX_READINGS_PER_REPORT)
            .filter_map(sanitize)
        {
            let key = (reading.provider.clone(), reading.window_key.clone());
            let next = match readings.get(&key) {
                None => Some(reading),
                Some(current) => merge_reading(current, reading),
            };
            if let Some(updated) = next {
                readings.insert(key, updated);
                changed = true;
            }
        }
        if !changed {
            return None;
        }
        let state = QuotaState {
            readings: readings.values().cloned().collect(),
        };
        if let Some(path) = &self.path {
            let file = QuotaFile {
                version: 1,
                readings: state.readings.clone(),
            };
            match serde_json::to_string(&file) {
                Ok(json) => {
                    if let Err(error) = crate::task::write_atomic_text(path, &json) {
                        crate::ulog_warn!("[subscription-quota] save failed: {}", error);
                    }
                }
                Err(error) => crate::ulog_warn!("[subscription-quota] encode failed: {}", error),
            }
        }
        Some(state)
    }
}

fn read_file(path: &Path) -> Option<QuotaFile> {
    let text = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str::<QuotaFile>(&text) {
        Ok(file) => Some(file),
        Err(error) => {
            crate::ulog_warn!(
                "[subscription-quota] ignoring unreadable state file: {}",
                error
            );
            None
        }
    }
}

static STORE: OnceLock<QuotaStore> = OnceLock::new();

fn store() -> &'static QuotaStore {
    STORE.get_or_init(|| {
        QuotaStore::load(dirs::home_dir().map(|home| {
            home.join(".agenteam")
                .join("usage")
                .join("subscription-quota.json")
        }))
    })
}

/// Records readings reported by a Session Sidecar and notifies the renderer.
pub fn record_and_publish(readings: Vec<QuotaReading>) {
    if let Some(state) = store().record(readings) {
        if let Some(app) = crate::logger::get_app_handle() {
            let _ = app.emit(CHANGED_EVENT, state);
        }
    }
}

fn antigravity_window_minutes(window: Option<&str>) -> Option<i64> {
    match window.map(|w| w.trim().to_ascii_lowercase()).as_deref() {
        Some("5h") => Some(300),
        Some("weekly") => Some(10_080),
        _ => None,
    }
}

fn antigravity_status_from_remaining(remaining: Option<f64>) -> Option<String> {
    let rem = remaining?;
    let status = if rem <= 0.0 {
        "rejected"
    } else if rem <= ANTIGRAVITY_WARNING_REMAINING_FRACTION {
        "warning"
    } else {
        "allowed"
    };
    Some(status.to_string())
}

fn parse_antigravity_reset_time_ms(value: Option<&str>) -> Option<i64> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    let ms = chrono::DateTime::parse_from_rfc3339(raw)
        .ok()?
        .timestamp_millis();
    (ms > ANTIGRAVITY_SENTINEL_RESET_MAX_MS).then_some(ms)
}

/// Parse official `agy usage --json` output into normalized `QuotaReading` rows
/// (matching Phase 0 PoC-5 schema and `src/shared/subscriptionQuota.ts`).
pub fn parse_antigravity_usage_json(
    raw_json: &str,
    observed_at_ms: i64,
) -> Result<Vec<QuotaReading>, String> {
    let root: serde_json::Value = serde_json::from_str(raw_json.trim_start_matches('\u{feff}'))
        .map_err(|_| "invalid antigravity usage JSON".to_string())?;
    let Some(obj) = root.as_object() else {
        return Ok(Vec::new());
    };
    if let Some(status) = obj.get("status").and_then(|v| v.as_str()) {
        if !status.eq_ignore_ascii_case("SUCCESS") {
            return Ok(Vec::new());
        }
    }
    let Some(groups) = obj
        .get("command")
        .and_then(|v| v.get("data"))
        .and_then(|v| v.get("groups"))
        .and_then(|v| v.as_array())
    else {
        return Ok(Vec::new());
    };

    let mut readings = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    for group in groups {
        let Some(buckets) = group.get("buckets").and_then(|v| v.as_array()) else {
            continue;
        };
        for bucket in buckets {
            let Some(window_key) = bucket
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            if !seen_keys.insert(window_key.to_string()) {
                continue;
            }

            let remaining = bucket
                .get("remaining_fraction")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite());
            let resets_at = parse_antigravity_reset_time_ms(
                bucket.get("reset_time").and_then(|v| v.as_str()),
            );
            if remaining.is_none() && resets_at.is_none() {
                continue;
            }

            let utilization = remaining.map(|rem| {
                let pct = ((1.0 - rem) * 100.0).clamp(0.0, 100.0);
                (pct * 100.0).round() / 100.0
            });
            let reading = QuotaReading {
                provider: "antigravity".to_string(),
                window_key: window_key.to_string(),
                utilization,
                resets_at,
                status: antigravity_status_from_remaining(remaining),
                window_minutes: antigravity_window_minutes(
                    bucket.get("window").and_then(|v| v.as_str()),
                ),
                observed_at: observed_at_ms,
                source: "antigravity-cli".to_string(),
            };
            if let Some(clean) = sanitize(reading) {
                readings.push(clean);
            }
        }
    }

    Ok(readings)
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(1)
}

/// Invoke the local official `agy usage --json` command and parse quota buckets.
/// Never logs stdout/stderr or touches `~/.gemini/antigravity-cli`.
pub fn read_antigravity_usage_from_cli() -> Result<Vec<QuotaReading>, String> {
    let Some(path) = crate::system_binary::find("agy") else {
        return Err("agy binary not found".to_string());
    };
    let mut cmd = crate::process_cmd::new(&path);
    cmd.args(["usage", "--json"])
        .env("PATH", crate::system_binary::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::proxy_config::apply_to_subprocess(&mut cmd);

    let start = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|_| "failed to spawn agy usage".to_string())?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child
                    .wait_with_output()
                    .map_err(|_| "failed to collect agy usage output".to_string())?;
                if !status.success() {
                    return Err("agy usage exited with non-zero status".to_string());
                }
                let stdout = String::from_utf8(output.stdout)
                    .map_err(|_| "agy usage output is not valid UTF-8".to_string())?;
                return parse_antigravity_usage_json(&stdout, now_millis());
            }
            Ok(None) => {
                if start.elapsed() >= ANTIGRAVITY_USAGE_CLI_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("agy usage timed out".to_string());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return Err("failed to poll agy usage process".to_string()),
        }
    }
}

/// Read `agy usage --json` on demand, persist into the quota store, and emit update.
pub fn refresh_antigravity_quota_blocking() -> Result<QuotaState, String> {
    let readings = read_antigravity_usage_from_cli()?;
    if !readings.is_empty() {
        record_and_publish(readings);
    }
    Ok(store().state())
}

#[tauri::command]
pub async fn cmd_subscription_quota_state() -> Result<QuotaState, String> {
    Ok(store().state())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reading(provider: &str, key: &str, used: f64, observed_at: i64) -> QuotaReading {
        QuotaReading {
            provider: provider.into(),
            window_key: key.into(),
            utilization: Some(used),
            resets_at: Some(1_900_000_000_000),
            status: Some("allowed".into()),
            window_minutes: Some(300),
            observed_at,
            source: if provider == "claude" {
                "claude-sdk".into()
            } else {
                "codex".into()
            },
        }
    }

    #[test]
    fn keeps_the_newest_reading_per_window_and_ignores_older_or_identical_ones() {
        let store = QuotaStore::load(None);
        assert!(store
            .record(vec![reading("claude", "five_hour", 40.0, 10)])
            .is_some());
        // An out-of-order older reading never overwrites a newer one.
        assert!(store
            .record(vec![reading("claude", "five_hour", 30.0, 5)])
            .is_none());
        // Repeating the same reading is not a change (no event, no write).
        assert!(store
            .record(vec![reading("claude", "five_hour", 40.0, 10)])
            .is_none());
        let state = store
            .record(vec![
                reading("claude", "five_hour", 62.0, 20),
                reading("codex", "codex:primary", 12.0, 20),
            ])
            .unwrap();
        assert_eq!(state.readings.len(), 2);
        let claude = state
            .readings
            .iter()
            .find(|r| r.provider == "claude")
            .unwrap();
        assert_eq!(claude.utilization, Some(62.0));
    }

    #[test]
    fn malformed_or_unknown_readings_are_dropped() {
        let store = QuotaStore::load(None);
        let mut bad_provider = reading("gemini", "five_hour", 10.0, 1);
        bad_provider.source = "codex".into();
        let mut bad_status = reading("claude", "five_hour", 10.0, 1);
        bad_status.status = Some("maybe".into());
        let bad_key = reading("claude", "../five hour", 10.0, 1);
        let bad_used = reading("claude", "seven_day", f64::NAN, 1);
        let negative = reading("claude", "seven_day", -1.0, 1);
        assert!(store
            .record(vec![bad_provider, bad_status, bad_key, bad_used, negative])
            .is_none());
        assert!(store.state().readings.is_empty());
    }

    #[test]
    fn readings_survive_a_restart_and_a_corrupt_file_starts_empty() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage").join("subscription-quota.json");
        let store = QuotaStore::load(Some(path.clone()));
        store.record(vec![reading("codex", "codex:secondary", 71.0, 7)]);
        let reloaded = QuotaStore::load(Some(path.clone()));
        assert_eq!(reloaded.state(), store.state());

        std::fs::write(&path, "{not json").unwrap();
        assert!(QuotaStore::load(Some(path)).state().readings.is_empty());
    }

    #[test]
    fn parses_antigravity_usage_json_with_inverted_fraction_and_sentinel_reset_filter() {
        let payload = r#"{
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {
                    "groups": [
                        {
                            "name": "Gemini Models",
                            "buckets": [
                                {
                                    "id": "gemini-weekly",
                                    "window": "weekly",
                                    "remaining_fraction": 0.8,
                                    "reset_time": "2026-12-12T00:00:00Z"
                                },
                                {
                                    "id": "gemini-5h",
                                    "window": "5h",
                                    "remaining_fraction": 1.0,
                                    "reset_time": "1970-01-01T00:00:00Z"
                                }
                            ]
                        },
                        {
                            "name": "Claude and GPT models",
                            "buckets": [
                                {
                                    "id": "3p-weekly",
                                    "window": "weekly",
                                    "remaining_fraction": 0.15,
                                    "reset_time": "2026-12-10T12:00:00Z"
                                },
                                {
                                    "id": "3p-5h",
                                    "window": "5h",
                                    "remaining_fraction": 0.0,
                                    "reset_time": "2026-12-06T15:00:00Z"
                                }
                            ]
                        }
                    ]
                }
            }
        }"#;

        let observed_at = 1_800_000_000_000;
        let readings = parse_antigravity_usage_json(payload, observed_at).unwrap();
        assert_eq!(readings.len(), 4);

        assert_eq!(readings[0].provider, "antigravity");
        assert_eq!(readings[0].source, "antigravity-cli");
        assert_eq!(readings[0].window_key, "gemini-weekly");
        assert_eq!(readings[0].utilization, Some(20.0));
        assert_eq!(readings[0].window_minutes, Some(10_080));
        assert_eq!(readings[0].status.as_deref(), Some("allowed"));
        assert!(readings[0].resets_at.is_some());

        assert_eq!(readings[1].window_key, "gemini-5h");
        assert_eq!(readings[1].utilization, Some(0.0));
        assert_eq!(readings[1].resets_at, None);
        assert_eq!(readings[1].window_minutes, Some(300));
        assert_eq!(readings[1].status.as_deref(), Some("allowed"));

        assert_eq!(readings[2].window_key, "3p-weekly");
        assert_eq!(readings[2].utilization, Some(85.0));
        assert_eq!(readings[2].status.as_deref(), Some("warning"));

        assert_eq!(readings[3].window_key, "3p-5h");
        assert_eq!(readings[3].utilization, Some(100.0));
        assert_eq!(readings[3].status.as_deref(), Some("rejected"));

        // Store persists and reloads antigravity readings cleanly.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("usage").join("subscription-quota.json");
        let store = QuotaStore::load(Some(path.clone()));
        assert!(store.record(readings).is_some());
        let reloaded = QuotaStore::load(Some(path));
        assert_eq!(reloaded.state().readings.len(), 4);
    }

    #[test]
    fn antigravity_usage_parser_clamps_bounds_and_rejects_non_success() {
        let clamped = parse_antigravity_usage_json(
            r#"{
                "status": "SUCCESS",
                "command": {
                    "data": {
                        "groups": [{
                            "buckets": [
                                {"id": "over", "window": "5h", "remaining_fraction": 1.4, "reset_time": "1970-01-02T00:00:00Z"},
                                {"id": "under", "window": "weekly", "remaining_fraction": -0.3, "reset_time": "2026-12-09T00:00:00Z"}
                            ]
                        }]
                    }
                }
            }"#,
            1_800_000_000_000,
        )
        .unwrap();
        assert_eq!(clamped.len(), 2);
        assert_eq!(clamped[0].utilization, Some(0.0));
        assert_eq!(clamped[0].resets_at, None);
        assert_eq!(clamped[0].status.as_deref(), Some("allowed"));
        assert_eq!(clamped[1].utilization, Some(100.0));
        assert_eq!(clamped[1].status.as_deref(), Some("rejected"));

        let err_status = parse_antigravity_usage_json(
            r#"{"status":"ERROR","command":{"data":{"groups":[]}}}"#,
            1_800_000_000_000,
        )
        .unwrap();
        assert!(err_status.is_empty());
        assert!(parse_antigravity_usage_json("{bad json", 1).is_err());
    }

    #[test]
    fn preserves_valid_utilization_across_partial_events_in_same_window() {
        let store = QuotaStore::load(None);
        let reset_t1 = 1_900_000_000_000_i64;
        // 1. Live get_usage reports 62% for five_hour
        assert!(store
            .record(vec![QuotaReading {
                provider: "claude".into(),
                window_key: "five_hour".into(),
                utilization: Some(62.0),
                resets_at: Some(reset_t1),
                status: Some("allowed".into()),
                window_minutes: Some(300),
                observed_at: 1_000_000,
                source: "claude-sdk".into(),
            }])
            .is_some());

        // 2. Passive rate_limit_event arrives in the SAME window with utilization: None
        //    -> must NOT wipe out 62.0 to None, and short duplicate emits no churn
        assert!(store
            .record(vec![QuotaReading {
                provider: "claude".into(),
                window_key: "five_hour".into(),
                utilization: None,
                resets_at: Some(reset_t1 + 500),
                status: Some("allowed".into()),
                window_minutes: Some(300),
                observed_at: 1_005_000,
                source: "claude-sdk".into(),
            }])
            .is_none());
        let saved = store.state().readings.into_iter().next().unwrap();
        assert_eq!(saved.utilization, Some(62.0));

        // 3. After heartbeat interval (>= 60s), unchanged reading refreshes observed_at while keeping 62.0
        let refreshed = store
            .record(vec![QuotaReading {
                provider: "claude".into(),
                window_key: "five_hour".into(),
                utilization: None,
                resets_at: Some(reset_t1),
                status: Some("allowed".into()),
                window_minutes: Some(300),
                observed_at: 1_065_000,
                source: "claude-sdk".into(),
            }])
            .unwrap();
        assert_eq!(refreshed.readings[0].utilization, Some(62.0));
        assert_eq!(refreshed.readings[0].observed_at, 1_065_000);

        // 4. Rejected event without utilization does NOT inherit the old 62% figure
        let rejected = store
            .record(vec![QuotaReading {
                provider: "claude".into(),
                window_key: "five_hour".into(),
                utilization: None,
                resets_at: Some(reset_t1),
                status: Some("rejected".into()),
                window_minutes: Some(300),
                observed_at: 1_070_000,
                source: "claude-sdk".into(),
            }])
            .unwrap();
        assert_eq!(rejected.readings[0].status.as_deref(), Some("rejected"));
        assert_eq!(rejected.readings[0].utilization, None);

        // 5. New reset window without utilization does NOT carry over old window utilization
        let next_window = store
            .record(vec![QuotaReading {
                provider: "claude".into(),
                window_key: "five_hour".into(),
                utilization: None,
                resets_at: Some(reset_t1 + 18_000_000),
                status: Some("allowed".into()),
                window_minutes: Some(300),
                observed_at: 1_080_000,
                source: "claude-sdk".into(),
            }])
            .unwrap();
        assert_eq!(next_window.readings[0].utilization, None);
        assert_eq!(next_window.readings[0].status.as_deref(), Some("allowed"));
    }
}
