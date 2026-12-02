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
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;

pub const CHANGED_EVENT: &str = "subscription-quota:changed";

const MAX_READINGS_PER_REPORT: usize = 16;
const MAX_KEY_CHARS: usize = 64;
/// Codex may report more than 100%; anything beyond this is not a reading.
const MAX_UTILIZATION: f64 = 1000.0;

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
    let provider_ok = matches!(reading.provider.as_str(), "claude" | "codex");
    let source_ok = matches!(
        reading.source.as_str(),
        "claude-sdk" | "claude-code" | "codex"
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
            let newer = readings.get(&key).is_none_or(|current| {
                reading.observed_at >= current.observed_at && *current != reading
            });
            if newer {
                readings.insert(key, reading);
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
}
