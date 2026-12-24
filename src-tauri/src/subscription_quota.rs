//! Subscription quota store: the single owner of the last good reading of each
//! subscription window (Claude 5-hour / weekly, Codex primary / secondary).
//!
//! Claude and Codex readings come from events vendors already send with a turn,
//! reported by the Session Sidecars through the management API; nothing here
//! polls those vendors. Antigravity has no event channel, so its readings are
//! pulled on demand from the local official `agy` CLI (version-gated, throttled,
//! never logging raw output). Sidecars are per-session and short-lived, so the
//! app process keeps the readings, persists them across restarts and pushes
//! changes to the renderer. Presentation policy (severity, ordering, staleness)
//! is the shared TypeScript module `src/shared/subscriptionQuota.ts`.
//! See specs/tech_docs/subscription_quota.md.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::mpsc;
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
/// agy returns `1970-01-01T00:00:00Z` when a bucket has no scheduled reset.
const ANTIGRAVITY_SENTINEL_RESET_MAX_MS: i64 = 86_400_000;
const ANTIGRAVITY_WARNING_REMAINING_FRACTION: f64 = 0.15;
/// Before agy 1.1.11, `/usage` in print mode spends a model turn.
const ANTIGRAVITY_MIN_USAGE_VERSION: AppVersion = AppVersion { major: 1, minor: 1, patch: 11 };
/// agy 1.5.22+ has a silent-auth `usage` subcommand; print mode can open a browser login.
const ANTIGRAVITY_USAGE_SUBCOMMAND_MIN_VERSION: AppVersion = AppVersion { major: 1, minor: 5, patch: 22 };
const ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS: &[&str] = &["usage", "--output-format", "json"];
/// Fallback for 1.1.11..1.5.21. Never add `--disable-slash-commands`: that bills `/usage` as a prompt.
const ANTIGRAVITY_USAGE_PRINT_ARGS: &[&str] = &[
    "-p",
    "/usage",
    "--output-format",
    "json",
    "--print-timeout",
    "20s",
];
const ANTIGRAVITY_VERSION_ARGS: &[&str] = &["--version"];
const ANTIGRAVITY_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const ANTIGRAVITY_USAGE_CLI_TIMEOUT: Duration = Duration::from_secs(30);
const ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES: usize = 512 * 1024;
const ANTIGRAVITY_REFRESH_MIN_INTERVAL: Duration = Duration::from_secs(15);
const ANTIGRAVITY_REFRESH_FAILURE_BACKOFF: Duration = Duration::from_secs(5);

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_using_overage: Option<bool>,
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
            is_using_overage: incoming.is_using_overage.or(current.is_using_overage),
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
        || merged.is_using_overage != current.is_using_overage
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

pub(crate) fn dispatch_readings() -> Vec<QuotaReading> {
    store().state().readings
}

fn store() -> &'static QuotaStore {
    STORE.get_or_init(|| {
        QuotaStore::load(crate::app_dirs::agenteam_data_dir().map(|dir| {
            dir.join("usage")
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct AppVersion {
    major: u64,
    minor: u64,
    patch: u64,
}

fn parse_antigravity_version_text(text: &str) -> Option<AppVersion> {
    for raw in text.split_whitespace() {
        let token = raw.trim_matches(|c: char| !(c.is_ascii_digit() || c == '.'));
        if token.is_empty() {
            continue;
        }
        let mut parts = token.split('.');
        let Ok(major) = parts.next().unwrap_or_default().parse::<u64>() else {
            continue;
        };
        let Ok(minor) = parts.next().unwrap_or_default().parse::<u64>() else {
            continue;
        };
        let patch = parts.next().and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
        return Some(AppVersion {
            major,
            minor,
            patch,
        });
    }
    None
}

fn antigravity_usage_args_for_version(version: AppVersion) -> &'static [&'static str] {
    if version >= ANTIGRAVITY_USAGE_SUBCOMMAND_MIN_VERSION {
        ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS
    } else {
        ANTIGRAVITY_USAGE_PRINT_ARGS
    }
}

/// Parses one strict usage envelope. `None` means this JSON is not a valid usage reply
/// (wrong status/command, or groups that yielded no enabled bucket).
fn parse_antigravity_usage_value(
    root: &serde_json::Value,
    observed_at_ms: i64,
) -> Option<Vec<QuotaReading>> {
    let obj = root.as_object()?;
    let status = obj.get("status").and_then(|v| v.as_str())?;
    if !status.eq_ignore_ascii_case("SUCCESS") {
        return None;
    }
    let command = obj.get("command")?.as_object()?;
    // `/quota` aliases `/usage`; both answer as usage, proving this is a quota reply.
    if command.get("name").and_then(|v| v.as_str()) != Some("usage") {
        return None;
    }
    let groups = command
        .get("data")?
        .get("groups")?
        .as_array()?;
    if groups.is_empty() {
        return Some(Vec::new());
    }

    let mut readings = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    for group in groups {
        let Some(group_obj) = group.as_object() else {
            continue;
        };
        let group_named = group_obj
            .get("name")
            .and_then(|v| v.as_str())
            .is_some_and(|name| !name.trim().is_empty());
        if !group_named {
            continue;
        }
        let Some(buckets) = group_obj.get("buckets").and_then(|v| v.as_array()) else {
            continue;
        };
        for bucket in buckets {
            let Some(bucket_obj) = bucket.as_object() else {
                continue;
            };
            // Disabled means unmetered; drawing it as unused would invent headroom.
            if bucket_obj.get("disabled").and_then(|v| v.as_bool()) == Some(true) {
                continue;
            }
            let Some(window_key) = bucket_obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|id| !id.is_empty())
            else {
                continue;
            };
            if seen_keys.contains(window_key) {
                continue;
            }
            let Some(remaining) = bucket_obj
                .get("remaining_fraction")
                .and_then(|v| v.as_f64())
                .filter(|v| v.is_finite())
            else {
                continue;
            };
            let resets_at = parse_antigravity_reset_time_ms(
                bucket_obj.get("reset_time").and_then(|v| v.as_str()),
            );
            let utilization = ((1.0 - remaining) * 100.0).clamp(0.0, 100.0);
            let utilization = (utilization * 100.0).round() / 100.0;
            let reading = QuotaReading {
                provider: "antigravity".to_string(),
                window_key: window_key.to_string(),
                utilization: Some(utilization),
                resets_at,
                status: antigravity_status_from_remaining(Some(remaining)),
                window_minutes: antigravity_window_minutes(
                    bucket_obj.get("window").and_then(|v| v.as_str()),
                ),
                observed_at: observed_at_ms,
                is_using_overage: None,
                source: "antigravity-cli".to_string(),
            };
            let Some(clean) = sanitize(reading) else {
                continue;
            };
            seen_keys.insert(window_key.to_string());
            readings.push(clean);
        }
    }

    if readings.is_empty() {
        None
    } else {
        Some(readings)
    }
}

/// Parse a single official `agy usage` JSON envelope (kept for callers/tests).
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
    Ok(parse_antigravity_usage_value(&root, observed_at_ms).unwrap_or_default())
}

fn did_run_model_turn(value: &serde_json::Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("num_turns").and_then(|v| v.as_i64()).is_some_and(|n| n > 0) {
        return true;
    }
    if obj
        .get("denied_actions")
        .and_then(|v| v.as_array())
        .is_some_and(|actions| !actions.is_empty())
    {
        return true;
    }
    obj.get("conversation_id")
        .and_then(|v| v.as_str())
        .is_some_and(|id| !id.is_empty())
}

struct AgyStdoutAnalysis {
    readings: Option<Vec<QuotaReading>>,
    saw_model_turn: bool,
}

/// CLI log noise may wrap the JSON envelope; scan each JSON line instead of assuming
/// the entire stdout is one document.
fn analyze_antigravity_usage_stdout(raw: &str, observed_at_ms: i64) -> AgyStdoutAnalysis {
    let mut readings = None;
    let mut saw_model_turn = false;
    for line in raw.lines() {
        let trimmed = line.trim().trim_start_matches('\u{feff}');
        if !trimmed.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) else {
            continue;
        };
        if did_run_model_turn(&value) {
            saw_model_turn = true;
        }
        if readings.is_none() {
            if let Some(found) = parse_antigravity_usage_value(&value, observed_at_ms) {
                readings = Some(found);
                break;
            }
        }
    }
    AgyStdoutAnalysis {
        readings,
        saw_model_turn,
    }
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AntigravityFailure {
    NotFound,
    VersionUnsupported,
    Unauthenticated,
    Entitlement,
    RateLimited,
    Server,
    Proxy,
    NoQuota,
    UnsupportedCommand,
    Timeout,
    NonZeroExit,
    InvalidOutput,
    SpawnFailed,
}

impl AntigravityFailure {
    fn code(self) -> &'static str {
        match self {
            Self::NotFound => "cli_not_found",
            Self::VersionUnsupported => "version_unsupported",
            Self::Unauthenticated => "not_authenticated",
            Self::Entitlement => "not_entitled",
            Self::RateLimited => "rate_limited",
            Self::Server => "vendor_server_error",
            Self::Proxy => "proxy_auth_required",
            Self::NoQuota => "no_quota",
            Self::UnsupportedCommand => "usage_command_unsupported",
            Self::Timeout => "timeout",
            Self::NonZeroExit => "cli_exit_nonzero",
            Self::InvalidOutput => "invalid_output",
            Self::SpawnFailed => "spawn_failed",
        }
    }
}

fn structured_agy_error_failure(line: &str) -> Option<AntigravityFailure> {
    let index = line.find("AGY_ERROR:")?;
    let payload = line[index + "AGY_ERROR:".len()..].trim();
    if !payload.starts_with('{') {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let obj = value.as_object()?;
    let status = obj
        .get("status")
        .and_then(|v| v.as_str())
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_default();
    let code = obj.get("error_code").and_then(|v| v.as_i64());
    if status == "UNAUTHENTICATED" || code == Some(401) {
        return Some(AntigravityFailure::Unauthenticated);
    }
    if status == "PERMISSION_DENIED" || code == Some(403) {
        return Some(AntigravityFailure::Entitlement);
    }
    if status == "RESOURCE_EXHAUSTED" || code == Some(429) {
        return Some(AntigravityFailure::RateLimited);
    }
    if code.is_some_and(|code| (500..600).contains(&code)) {
        return Some(AntigravityFailure::Server);
    }
    None
}

const SIGNED_OUT_PHRASES: &[&str] = &[
    "not logged into antigravity",
    "not logged in",
    "not signed in",
    "not authenticated",
    "not-authenticated",
    "unauthenticated",
    "run agy login",
    "please sign in",
    "please log in",
    "sign in to antigravity",
    "no credentials",
    "authentication required",
];

/// Classifies CLI diagnostics without ever returning or logging their raw text.
fn classify_antigravity_failure(output: &str) -> AntigravityFailure {
    for line in output.lines() {
        if let Some(failure) = structured_agy_error_failure(line) {
            return failure;
        }
    }
    let lowered = output.to_ascii_lowercase();
    if lowered.contains("http 407")
        || lowered.contains("status 407")
        || lowered.contains("status code 407")
        || lowered.contains("proxy authentication required")
    {
        return AntigravityFailure::Proxy;
    }
    if lowered.contains("no quota summary is available for this account") {
        return AntigravityFailure::NoQuota;
    }
    if lowered.contains("please sign in to view account usage")
        || SIGNED_OUT_PHRASES
            .iter()
            .any(|phrase| lowered.contains(phrase))
    {
        return AntigravityFailure::Unauthenticated;
    }
    AntigravityFailure::InvalidOutput
}

enum AgyChild {
    Plain(std::process::Child),
    Tree(crate::process_cmd::ChildTree),
}

impl AgyChild {
    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        match self {
            Self::Plain(child) => child.try_wait(),
            Self::Tree(child) => child.try_wait(),
        }
    }

    fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        match self {
            Self::Plain(child) => child.wait(),
            Self::Tree(child) => child.wait(),
        }
    }

    fn kill_tree(&mut self) -> std::io::Result<()> {
        match self {
            Self::Plain(child) => child.kill(),
            Self::Tree(child) => child.kill(),
        }
    }

    fn take_stdout(&mut self) -> Option<std::process::ChildStdout> {
        match self {
            Self::Plain(child) => child.stdout.take(),
            Self::Tree(child) => child.stdout.take(),
        }
    }

    fn take_stderr(&mut self) -> Option<std::process::ChildStderr> {
        match self {
            Self::Plain(child) => child.stderr.take(),
            Self::Tree(child) => child.stderr.take(),
        }
    }
}

struct AgyProcessOutput {
    success: bool,
    timed_out: bool,
    truncated: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn spawn_limited_pipe_reader<R: Read + Send + 'static>(
    mut reader: R,
) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut collected = Vec::new();
        let mut truncated = false;
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    if collected.len() < ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES {
                        let remaining = ANTIGRAVITY_USAGE_MAX_OUTPUT_BYTES - collected.len();
                        let take = read.min(remaining);
                        collected.extend_from_slice(&chunk[..take]);
                        if take < read {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
            }
        }
        let _ = tx.send((collected, truncated));
    });
    rx
}

fn receive_pipe(receiver: mpsc::Receiver<(Vec<u8>, bool)>) -> (Vec<u8>, bool) {
    receiver
        .recv_timeout(Duration::from_millis(1_000))
        .unwrap_or_else(|_| (Vec::new(), true))
}

fn run_antigravity_process(
    path: &Path,
    args: &[&str],
    timeout: Duration,
    contain_tree: bool,
    apply_proxy: bool,
) -> Result<AgyProcessOutput, AntigravityFailure> {
    let mut cmd = crate::process_cmd::new(path);
    cmd.args(args)
        // Windows auto-update checks can steal focus; probes must not update the CLI either.
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("PATH", crate::system_binary::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if apply_proxy {
        crate::proxy_config::apply_to_subprocess(&mut cmd);
    }

    let mut child = if contain_tree {
        AgyChild::Tree(
            crate::process_cmd::spawn_tree(&mut cmd)
                .map_err(|_| AntigravityFailure::SpawnFailed)?,
        )
    } else {
        AgyChild::Plain(
            cmd.spawn()
                .map_err(|_| AntigravityFailure::SpawnFailed)?,
        )
    };

    let stdout_rx = child.take_stdout().map(spawn_limited_pipe_reader);
    let stderr_rx = child.take_stderr().map(spawn_limited_pipe_reader);

    let start = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    timed_out = true;
                    let _ = child.kill_tree();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill_tree();
                let _ = child.wait();
                return Err(AntigravityFailure::SpawnFailed);
            }
        }
    };

    let (stdout, stdout_truncated) = stdout_rx.map(receive_pipe).unwrap_or_default();
    let (stderr, stderr_truncated) = stderr_rx.map(receive_pipe).unwrap_or_default();

    Ok(AgyProcessOutput {
        success: !timed_out && status.is_some_and(|status| status.success()),
        timed_out,
        truncated: stdout_truncated || stderr_truncated,
        stdout,
        stderr,
    })
}

fn antigravity_binary_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let exe = if cfg!(target_os = "windows") {
        "agy.exe"
    } else {
        "agy"
    };
    if let Some(home) = crate::app_dirs::user_home_dir() {
        candidates.push(home.join(".local").join("bin").join(exe));
    }
    #[cfg(target_os = "windows")]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local)
                .join("agy")
                .join("bin")
                .join(exe),
        );
    }
    #[cfg(not(target_os = "windows"))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(exe));
        candidates.push(PathBuf::from("/usr/local/bin").join(exe));
    }
    candidates
}

fn find_antigravity_binary() -> Option<PathBuf> {
    if let Some(found) = crate::system_binary::find("agy") {
        return Some(found);
    }
    antigravity_binary_candidates()
        .into_iter()
        .find(|candidate| candidate.is_file())
}

#[derive(Clone)]
struct AgyVersionCacheEntry {
    path: PathBuf,
    modified_ns: u128,
    len: u64,
    version: AppVersion,
}

static AGY_VERSION_CACHE: OnceLock<Mutex<Option<AgyVersionCacheEntry>>> = OnceLock::new();

fn agy_binary_fingerprint(path: &Path) -> Option<(u128, u64)> {
    let metadata = std::fs::metadata(path).ok()?;
    let modified_ns = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some((modified_ns, metadata.len()))
}

fn probe_antigravity_version(path: &Path) -> Result<AppVersion, AntigravityFailure> {
    let fingerprint = agy_binary_fingerprint(path);
    if let Some((modified_ns, len)) = fingerprint {
        let guard = AGY_VERSION_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.as_ref() {
            if entry.path == path && entry.modified_ns == modified_ns && entry.len == len {
                return Ok(entry.version);
            }
        }
    }

    let output = run_antigravity_process(
        path,
        ANTIGRAVITY_VERSION_ARGS,
        ANTIGRAVITY_VERSION_TIMEOUT,
        false,
        false,
    )?;
    if output.timed_out || !output.success || output.truncated {
        return Err(AntigravityFailure::VersionUnsupported);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let text = if stdout.trim().is_empty() {
        stderr.as_ref()
    } else {
        stdout.as_ref()
    };
    let version =
        parse_antigravity_version_text(text).ok_or(AntigravityFailure::VersionUnsupported)?;

    if let Some((modified_ns, len)) = fingerprint {
        let mut guard = AGY_VERSION_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(AgyVersionCacheEntry {
            path: path.to_path_buf(),
            modified_ns,
            len,
            version,
        });
    }
    Ok(version)
}

fn read_antigravity_usage_from_cli_inner() -> Result<Vec<QuotaReading>, AntigravityFailure> {
    let path = find_antigravity_binary().ok_or(AntigravityFailure::NotFound)?;
    let version = probe_antigravity_version(&path)?;
    if version < ANTIGRAVITY_MIN_USAGE_VERSION {
        return Err(AntigravityFailure::VersionUnsupported);
    }
    let args = antigravity_usage_args_for_version(version);
    // `usage` may leave stdio MCP children behind; contain them. Print-mode `/usage`
    // may open a browser for sign-in, so do not put it in a kill-on-close job.
    let contain_tree = args.first().copied() == Some("usage");
    let output = run_antigravity_process(
        &path,
        args,
        ANTIGRAVITY_USAGE_CLI_TIMEOUT,
        contain_tree,
        true,
    )?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let analysis = analyze_antigravity_usage_stdout(&stdout, now_millis());

    if analysis.readings.is_none() && analysis.saw_model_turn {
        return Err(AntigravityFailure::UnsupportedCommand);
    }
    if output.timed_out {
        return Err(AntigravityFailure::Timeout);
    }
    if let Some(readings) = analysis.readings {
        if output.truncated {
            return Err(AntigravityFailure::InvalidOutput);
        }
        return if readings.is_empty() {
            Err(AntigravityFailure::NoQuota)
        } else {
            Ok(readings)
        };
    }
    if output.truncated {
        return Err(AntigravityFailure::InvalidOutput);
    }

    let combined = format!("{}\n{}", stdout, stderr);
    let failure = classify_antigravity_failure(&combined);
    if failure != AntigravityFailure::InvalidOutput {
        return Err(failure);
    }
    if output.success {
        Err(AntigravityFailure::InvalidOutput)
    } else {
        Err(AntigravityFailure::NonZeroExit)
    }
}

/// Invoke the official `agy` CLI for quota buckets. Never returns or logs raw output.
pub fn read_antigravity_usage_from_cli() -> Result<Vec<QuotaReading>, String> {
    read_antigravity_usage_from_cli_inner().map_err(|failure| failure.code().to_string())
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityRefreshResult {
    pub status: String,
    pub refreshed_at: Option<i64>,
}

#[derive(Default)]
struct AntigravityRefreshGate {
    in_flight: bool,
    last_attempt_at: Option<Instant>,
    last_status: Option<String>,
    last_refreshed_at: Option<i64>,
    unsupported_usage_command: bool,
}

impl AntigravityRefreshGate {
    fn begin(&mut self, now: Instant) -> Option<AntigravityRefreshResult> {
        let previous_failed = self.last_status.as_deref() == Some("failed");
        if self.in_flight {
            return Some(AntigravityRefreshResult {
                status: if previous_failed { "failed" } else { "throttled" }.to_string(),
                refreshed_at: self.last_refreshed_at,
            });
        }
        if let Some(last) = self.last_attempt_at {
            let cooldown = if previous_failed {
                ANTIGRAVITY_REFRESH_FAILURE_BACKOFF
            } else {
                ANTIGRAVITY_REFRESH_MIN_INTERVAL
            };
            if now.saturating_duration_since(last) < cooldown {
                return Some(AntigravityRefreshResult {
                    status: if previous_failed { "failed" } else { "throttled" }.to_string(),
                    refreshed_at: self.last_refreshed_at,
                });
            }
        }
        self.in_flight = true;
        self.last_attempt_at = Some(now);
        None
    }

    fn finish(
        &mut self,
        status: &str,
        refreshed_at: Option<i64>,
        latch_unsupported: bool,
    ) -> AntigravityRefreshResult {
        self.in_flight = false;
        self.last_status = Some(status.to_string());
        if refreshed_at.is_some() {
            self.last_refreshed_at = refreshed_at;
        }
        if latch_unsupported {
            self.unsupported_usage_command = true;
        }
        AntigravityRefreshResult {
            status: status.to_string(),
            refreshed_at: self.last_refreshed_at,
        }
    }
}

static AGY_REFRESH_GATE: OnceLock<Mutex<AntigravityRefreshGate>> = OnceLock::new();

fn agy_refresh_gate() -> &'static Mutex<AntigravityRefreshGate> {
    AGY_REFRESH_GATE.get_or_init(|| Mutex::new(AntigravityRefreshGate::default()))
}

/// On-demand Antigravity read: at most one CLI probe in flight, 15s success cache
/// and 5s failure backoff. Expected CLI failures return `failed` without exposing output.
pub fn refresh_antigravity_quota_on_demand() -> AntigravityRefreshResult {
    let begin = {
        let mut gate = agy_refresh_gate()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        gate.begin(Instant::now())
    };
    if let Some(result) = begin {
        return result;
    }

    let latched = {
        let gate = agy_refresh_gate()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        gate.unsupported_usage_command
    };
    let outcome = if latched {
        Err(AntigravityFailure::UnsupportedCommand)
    } else {
        read_antigravity_usage_from_cli_inner()
    };

    let (status, refreshed_at, latch_unsupported) = match outcome {
        Ok(readings) if !readings.is_empty() => {
            record_and_publish(readings);
            ("refreshed".to_string(), Some(now_millis()), false)
        }
        Ok(_) => {
            crate::ulog_warn!("[subscription-quota] antigravity usage has no quota buckets");
            ("failed".to_string(), None, false)
        }
        Err(failure) => {
            if failure == AntigravityFailure::UnsupportedCommand {
                crate::ulog_warn!(
                    "[subscription-quota] antigravity /usage acted like a prompt; pausing probes"
                );
            } else {
                crate::ulog_warn!(
                    "[subscription-quota] antigravity usage refresh failed: {}",
                    failure.code()
                );
            }
            (
                "failed".to_string(),
                None,
                failure == AntigravityFailure::UnsupportedCommand,
            )
        }
    };

    let mut gate = agy_refresh_gate()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    gate.finish(&status, refreshed_at, latch_unsupported)
}

/// Read `agy usage` on demand, persist into the quota store, and emit update.
pub fn refresh_antigravity_quota_blocking() -> Result<QuotaState, String> {
    let result = refresh_antigravity_quota_on_demand();
    if result.status == "failed" {
        Err("antigravity quota refresh failed".to_string())
    } else {
        Ok(store().state())
    }
}

#[tauri::command]
pub async fn cmd_subscription_quota_state() -> Result<QuotaState, String> {
    Ok(store().state())
}

#[tauri::command]
pub async fn cmd_refresh_antigravity_quota() -> Result<AntigravityRefreshResult, String> {
    tauri::async_runtime::spawn_blocking(refresh_antigravity_quota_on_demand)
        .await
        .map_err(|_| "antigravity quota refresh failed".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overage_changes_survive_wire_and_merge() {
        let current = reading("claude", "five_hour", 100.0, 1000);
        let mut wire = serde_json::to_value(&current).unwrap();
        for flag in [true, false] {
            wire["isUsingOverage"] = serde_json::json!(flag);
            let incoming = serde_json::from_value(wire.clone()).unwrap();
            let merged = merge_reading(&current, incoming).unwrap();
            assert_eq!(serde_json::to_value(merged).unwrap()["isUsingOverage"], flag);
        }
    }

    fn reading(provider: &str, key: &str, used: f64, observed_at: i64) -> QuotaReading {
        QuotaReading {
            provider: provider.into(),
            window_key: key.into(),
            utilization: Some(used),
            resets_at: Some(1_900_000_000_000),
            status: Some("allowed".into()),
            window_minutes: Some(300),
            observed_at,
            is_using_overage: None,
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
                    "name": "usage",
                    "data": {
                        "groups": [{
                            "name": "Gemini Models",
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
                is_using_overage: None,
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
                is_using_overage: None,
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
                is_using_overage: None,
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
                is_using_overage: None,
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
                is_using_overage: None,
                source: "claude-sdk".into(),
            }])
            .unwrap();
        assert_eq!(next_window.readings[0].utilization, None);
        assert_eq!(next_window.readings[0].status.as_deref(), Some("allowed"));
    }

    #[test]
    fn antigravity_version_parsing_args_and_gate_match_cli_contract() {
        assert_eq!(
            parse_antigravity_version_text("1.6.1"),
            Some(AppVersion { major: 1, minor: 6, patch: 1 })
        );
        assert_eq!(
            parse_antigravity_version_text("agy version 1.2.11-beta (build 7)"),
            Some(AppVersion { major: 1, minor: 2, patch: 11 })
        );
        assert_eq!(parse_antigravity_version_text("no version here"), None);

        let old = AppVersion { major: 1, minor: 1, patch: 10 };
        let print = AppVersion { major: 1, minor: 5, patch: 21 };
        let subcommand = AppVersion { major: 1, minor: 5, patch: 22 };
        assert!(old < ANTIGRAVITY_MIN_USAGE_VERSION);
        assert!(print >= ANTIGRAVITY_MIN_USAGE_VERSION);
        assert_eq!(
            antigravity_usage_args_for_version(subcommand),
            &["usage", "--output-format", "json"][..]
        );
        assert_eq!(
            antigravity_usage_args_for_version(print),
            &[
                "-p",
                "/usage",
                "--output-format",
                "json",
                "--print-timeout",
                "20s"
            ][..]
        );
        assert!(!antigravity_usage_args_for_version(print).contains(&"--disable-slash-commands"));
    }

    #[test]
    fn antigravity_stdout_scanner_skips_disabled_buckets_and_noisy_lines() {
        let stdout = concat!(
            "noise: starting agy\n",
            r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.8,"reset_time":"2026-12-25T03:21:51Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0,"reset_time":"2026-12-23T02:32:27Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"disabled":true}]}]}}}"#,
            "\nnoise: done\n"
        );
        let analysis = analyze_antigravity_usage_stdout(stdout, 1_800_000_000_000);
        let readings = analysis.readings.expect("valid usage envelope");
        let keys: Vec<&str> = readings.iter().map(|r| r.window_key.as_str()).collect();
        assert_eq!(keys, vec!["gemini-weekly", "gemini-5h", "3p-weekly"]);
        assert!(!analysis.saw_model_turn);

        let wrong_command = r#"{"status":"SUCCESS","command":{"name":"chat","data":{"groups":[{"name":"x","buckets":[{"id":"a","remaining_fraction":0.5}]}]}}}"#;
        assert!(analyze_antigravity_usage_stdout(wrong_command, 1).readings.is_none());

        let all_disabled = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"x","buckets":[{"id":"a","remaining_fraction":0.5,"disabled":true}]}]}}}"#;
        assert!(analyze_antigravity_usage_stdout(all_disabled, 1).readings.is_none());

        let model_turn = r#"{"conversation_id":"abc","num_turns":1}"#;
        let turn = analyze_antigravity_usage_stdout(model_turn, 1);
        assert!(turn.readings.is_none());
        assert!(turn.saw_model_turn);
    }

    #[test]
    fn antigravity_failure_classification_never_echoes_raw_output() {
        assert_eq!(
            classify_antigravity_failure(
                r#"AGY_ERROR:{"status":"UNAUTHENTICATED","error_code":401}"#
            ),
            AntigravityFailure::Unauthenticated
        );
        assert_eq!(
            classify_antigravity_failure(
                r#"AGY_ERROR:{"status":"PERMISSION_DENIED","error_code":403}"#
            ),
            AntigravityFailure::Entitlement
        );
        assert_eq!(
            classify_antigravity_failure(
                r#"AGY_ERROR:{"status":"RESOURCE_EXHAUSTED","error_code":429}"#
            ),
            AntigravityFailure::RateLimited
        );
        assert_eq!(
            classify_antigravity_failure(
                r#"AGY_ERROR:{"status":"INTERNAL","error_code":503}"#
            ),
            AntigravityFailure::Server
        );
        assert_eq!(
            classify_antigravity_failure("HTTP 407 proxy authentication required"),
            AntigravityFailure::Proxy
        );
        assert_eq!(
            classify_antigravity_failure("please sign in to view account usage"),
            AntigravityFailure::Unauthenticated
        );
        assert_eq!(
            classify_antigravity_failure("no quota summary is available for this account"),
            AntigravityFailure::NoQuota
        );
        assert_eq!(
            classify_antigravity_failure("totally unknown diagnostic"),
            AntigravityFailure::InvalidOutput
        );
        let raw_secret = "scope=SECRET_TOKEN_123 user=private@example.com";
        let failure = classify_antigravity_failure(raw_secret);
        assert_eq!(failure.code(), "invalid_output");
        assert!(!failure.code().contains("SECRET"));
        assert!(!failure.code().contains("private"));
    }

    #[test]
    fn antigravity_refresh_gate_throttles_success_and_backs_off_failure() {
        let start = Instant::now();
        let mut gate = AntigravityRefreshGate::default();
        assert!(gate.begin(start).is_none());
        let in_flight = gate.begin(start + Duration::from_millis(10)).unwrap();
        assert_eq!(in_flight.status, "throttled");
        let done = gate.finish("refreshed", Some(1_234), false);
        assert_eq!(done.status, "refreshed");
        assert_eq!(done.refreshed_at, Some(1_234));
        // Within the 15s success TTL no second CLI probe starts.
        let cached = gate.begin(start + Duration::from_secs(10)).unwrap();
        assert_eq!(cached.status, "throttled");
        assert_eq!(cached.refreshed_at, Some(1_234));

        let mut fresh = AntigravityRefreshGate::default();
        assert!(fresh.begin(start).is_none());
        fresh.finish("refreshed", Some(1_234), false);
        assert!(fresh.begin(start + Duration::from_secs(16)).is_none());
        assert_eq!(
            fresh.begin(start + Duration::from_secs(16)).unwrap().status,
            "throttled"
        );

        let mut failing = AntigravityRefreshGate::default();
        assert!(failing.begin(start).is_none());
        failing.finish("failed", None, false);
        let backed_off = failing.begin(start + Duration::from_secs(3)).unwrap();
        assert_eq!(backed_off.status, "failed");
        assert!(failing.begin(start + Duration::from_secs(5)).is_none());
        let retried = failing.finish("failed", None, true);
        assert_eq!(retried.status, "failed");
        assert!(failing.unsupported_usage_command);
    }

}
