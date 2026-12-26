//! Persistent Employee roster store (`~/.agenteam/employees.json`) for ISS-005.
//!
//! Responsibilities:
//! - Atomic JSON persistence with in-process RwLock and corrupt-file recovery.
//! - Idempotent 1:1 promotion of existing active non-automation sessions from
//!   `sessions.json` into `EmployeeRecord`s (inheriting `session.id` as `employee.id`).
//! - CRUD + "reset turn" (`cmd_reset_employee_turn`) that archives the old
//!   `activeSessionId` and switches to a new one without losing employee identity
//!   or IM channel bindings.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::durable_fs::sync_directory;
use crate::utils::bom::strip_bom;
use crate::utils::file_lock::{with_file_lock_blocking, FileLockError, FileLockOptions};
use crate::{ulog_info, ulog_warn};

const STORE_VERSION: u32 = 1;
const EMPLOYEES_FILENAME: &str = "employees.json";
const DEFAULT_EMPLOYEE_NAME: &str = "未命名智能体";
const FRESH_SETUP_SESSION_GRACE_SECS: i64 = 5;
const FRESH_EXPLICIT_EMPLOYEE_BINDING_GRACE_SECS: i64 = 60;

fn is_fresh_setup_session(session: &Value, now: DateTime<Utc>) -> bool {
    let is_agent_setup = session
        .get("origin")
        .and_then(|v| v.get("surface"))
        .and_then(Value::as_str)
        .map(str::trim)
        == Some("agent_setup");
    if !is_agent_setup {
        return false;
    }
    let Some(created_at) = session
        .get("createdAt")
        .and_then(Value::as_str)
        .and_then(|raw| DateTime::parse_from_rfc3339(raw.trim()).ok())
    else {
        return false;
    };
    let age_secs = now
        .signed_duration_since(created_at.with_timezone(&Utc))
        .num_seconds();
    age_secs < FRESH_SETUP_SESSION_GRACE_SECS
}

fn is_fresh_explicit_employee_session(
    session: &Value,
    session_id: &str,
    bound_emp_id: &str,
    now: DateTime<Utc>,
) -> bool {
    if bound_emp_id == session_id {
        return false;
    }
    let Some(created_at) = session
        .get("createdAt")
        .and_then(Value::as_str)
        .and_then(|raw| DateTime::parse_from_rfc3339(raw.trim()).ok())
    else {
        return false;
    };
    let age_secs = now
        .signed_duration_since(created_at.with_timezone(&Utc))
        .num_seconds();
    (0..FRESH_EXPLICIT_EMPLOYEE_BINDING_GRACE_SECS).contains(&age_secs)
}

/// Normalize an employee display name for per-team uniqueness comparison:
/// trim outer whitespace, collapse internal whitespace runs to a single space,
/// and fold ASCII/Unicode case to lowercase.
pub fn normalize_employee_name_key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn duplicate_name_error(name: &str) -> String {
    format!("当前团队已存在同名智能体「{}」", name.trim())
}

fn has_duplicate_name_in_team(
    employees: &[EmployeeRecord],
    team_agent_id: &str,
    candidate_name: &str,
    exclude_employee_id: Option<&str>,
) -> bool {
    let target_key = normalize_employee_name_key(candidate_name);
    if target_key.is_empty() {
        return false;
    }
    employees.iter().any(|emp| {
        emp.team_agent_id == team_agent_id
            && exclude_employee_id != Some(emp.id.as_str())
            && normalize_employee_name_key(&emp.name) == target_key
    })
}

fn allocate_unique_employee_name(base_name: &str, used_keys: &mut HashSet<String>) -> String {
    let trimmed = base_name.trim();
    let base = if trimmed.is_empty() {
        DEFAULT_EMPLOYEE_NAME
    } else {
        trimmed
    };
    let base_key = normalize_employee_name_key(base);
    if !used_keys.contains(&base_key) {
        used_keys.insert(base_key);
        return base.to_string();
    }
    let mut suffix: usize = 2;
    loop {
        let candidate = format!("{base} ({suffix})");
        let candidate_key = normalize_employee_name_key(&candidate);
        if !used_keys.contains(&candidate_key) {
            used_keys.insert(candidate_key);
            return candidate;
        }
        suffix += 1;
    }
}

fn parse_timestamp_millis(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw.trim())
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(i64::MIN)
}

/// Idempotently deduplicate duplicate employee names within each team.
/// Keeps the most recently active record (`updated_at` DESC, tie-broken by
/// `created_at` DESC, then original order) with the original name, and
/// renames older duplicates to `原名 (2)`, `原名 (3)`, ...
/// Returns `(active_session_id, new_name)` pairs for renamed records.
fn deduplicate_team_employee_names(employees: &mut [EmployeeRecord]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    let mut disputed = HashSet::new();
    for item in employees.iter() {
        if !seen.insert(&item.active_session_id) {
            disputed.insert(item.active_session_id.clone());
        }
    }
    let mut team_indices: HashMap<String, Vec<usize>> = HashMap::new();
    for (idx, emp) in employees.iter().enumerate() {
        team_indices
            .entry(emp.team_agent_id.clone())
            .or_default()
            .push(idx);
    }

    let mut renames: Vec<(String, String)> = Vec::new();
    for indices in team_indices.values() {
        let mut by_key: HashMap<String, Vec<usize>> = HashMap::new();
        for &idx in indices {
            let key = normalize_employee_name_key(&employees[idx].name);
            by_key.entry(key).or_default().push(idx);
        }
        if by_key.values().all(|group| group.len() <= 1) {
            continue;
        }

        let mut used_keys: HashSet<String> = by_key.keys().cloned().collect();
        let mut duplicate_groups: Vec<Vec<usize>> = by_key
            .into_values()
            .filter(|group| group.len() > 1)
            .collect();
        // Deterministic processing order across duplicate groups.
        duplicate_groups.sort_by_key(|group| group[0]);

        for mut group in duplicate_groups {
            if group.iter().any(|&i| disputed.contains(&employees[i].active_session_id)) {
                continue;
            }
            group.sort_by(|&a, &b| {
                let updated_cmp = parse_timestamp_millis(&employees[b].updated_at)
                    .cmp(&parse_timestamp_millis(&employees[a].updated_at));
                if updated_cmp != std::cmp::Ordering::Equal {
                    return updated_cmp;
                }
                let created_cmp = parse_timestamp_millis(&employees[b].created_at)
                    .cmp(&parse_timestamp_millis(&employees[a].created_at));
                if created_cmp != std::cmp::Ordering::Equal {
                    return created_cmp;
                }
                a.cmp(&b)
            });

            // Keep group[0] (most recently active) with its original name.
            for &idx in group.iter().skip(1) {
                let base_name = employees[idx].name.clone();
                let next_name = allocate_unique_employee_name(&base_name, &mut used_keys);
                employees[idx].name = next_name.clone();
                let active_sid = employees[idx].active_session_id.trim().to_string();
                if !active_sid.is_empty() {
                    renames.push((active_sid, next_name));
                }
            }
        }
    }

    renames
}

fn sync_renamed_session_titles_unlocked(data_dir: &Path, renames: &[(String, String)]) {
    if renames.is_empty() {
        return;
    }
    let sessions_path = data_dir.join("sessions.json");
    let Ok(content) = fs::read_to_string(&sessions_path) else {
        return;
    };
    let Ok(mut root) = serde_json::from_str::<Value>(strip_bom(&content)) else {
        return;
    };
    let Some(items) = root.as_array_mut() else {
        return;
    };

    let rename_map: HashMap<&str, &str> = renames
        .iter()
        .map(|(sid, title)| (sid.as_str(), title.as_str()))
        .collect();
    let mut changed = false;
    for item in items.iter_mut() {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        let Some(sid) = obj.get("id").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        let Some(&next_title) = rename_map.get(sid) else {
            continue;
        };
        let current_title = obj.get("title").and_then(Value::as_str).unwrap_or("");
        if current_title != next_title {
            obj.insert("title".to_string(), Value::String(next_title.to_string()));
            changed = true;
        }
    }
    if !changed {
        return;
    }

    let Ok(serialized) = serde_json::to_string_pretty(&root) else {
        return;
    };
    let tmp_path = data_dir.join(format!("sessions.json.tmp.{}", uuid::Uuid::new_v4()));
    let write_ok = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp_path)
        .and_then(|mut file| {
            file.write_all(serialized.as_bytes())?;
            file.sync_all()
        })
        .is_ok();
    if !write_ok {
        let _ = fs::remove_file(&tmp_path);
        return;
    }
    if fs::rename(&tmp_path, &sessions_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
    } else {
        let _ = sync_directory(data_dir);
    }
}

static STORE_LOCK: OnceLock<RwLock<()>> = OnceLock::new();

fn store_lock() -> &'static RwLock<()> {
    STORE_LOCK.get_or_init(|| RwLock::new(()))
}

fn employees_store_lock_path(data_dir: &Path) -> PathBuf {
    data_dir.join(format!("{EMPLOYEES_FILENAME}.lock"))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeDefaultTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_source: Option<String>,
    /// Unknown keys owned by other writers (TS / forward schema) preserved verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoordinatorGuardrails {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub forbid_direct_code_writes: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_wait_dispatch: bool,
}

impl CoordinatorGuardrails {
    fn enabled(&self) -> bool {
        self.forbid_direct_code_writes || self.no_wait_dispatch
    }
}

fn deserialize_guardrails<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<CoordinatorGuardrails>, D::Error> {
    Ok(Option::<CoordinatorGuardrails>::deserialize(deserializer)?
        .filter(CoordinatorGuardrails::enabled))
}

fn deserialize_guardrails_patch<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<CoordinatorGuardrails>>, D::Error> {
    deserialize_guardrails(deserializer).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EmployeeRecord {
    pub id: String,
    #[serde(default)]
    pub team_agent_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_target: Option<EmployeeDefaultTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(rename = "coordinatorGuardrails", default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_guardrails")]
    pub coordinator_guardrails: Option<CoordinatorGuardrails>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workdir_id: Option<String>,
    pub active_session_id: String,
    #[serde(default)]
    pub archived_session_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Unknown keys owned by other writers (TS / forward schema) preserved verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEmployeeInput {
    #[serde(default)]
    pub id: Option<String>,
    pub team_agent_id: String,
    pub name: String,
    #[serde(default)]
    pub role_title: Option<String>,
    #[serde(default)]
    pub default_target: Option<EmployeeDefaultTarget>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(rename = "coordinatorGuardrails", default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_guardrails")]
    pub coordinator_guardrails: Option<CoordinatorGuardrails>,
    #[serde(default)]
    pub workdir_id: Option<String>,
    #[serde(default)]
    pub active_session_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateEmployeePatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub role_title: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_nullable_target")]
    pub default_target: Option<Option<EmployeeDefaultTarget>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub permission_mode: Option<Option<String>>,
    #[serde(rename = "coordinatorGuardrails", default, skip_serializing_if = "Option::is_none", deserialize_with = "deserialize_guardrails_patch")]
    pub coordinator_guardrails: Option<Option<CoordinatorGuardrails>>,
    #[serde(default, deserialize_with = "deserialize_nullable_string")]
    pub workdir_id: Option<Option<String>>,
    #[serde(default)]
    pub active_session_id: Option<String>,
}

fn deserialize_nullable_string<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

fn deserialize_nullable_target<'de, D>(
    deserializer: D,
) -> Result<Option<Option<EmployeeDefaultTarget>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<EmployeeDefaultTarget>::deserialize(deserializer).map(Some)
}

fn push_unique_id(list: &mut Vec<String>, id: &str) {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return;
    }
    if !list.iter().any(|existing| existing == trimmed) {
        list.push(trimmed.to_string());
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmployeeStoreFile {
    // Keep `version` and legacy `schemaVersion` as separate optional fields instead of
    // `#[serde(alias = "schemaVersion")]`: serde rejects JSON containing BOTH keys
    // with `duplicate field 'version'`, which previously caused cross-process Node writes
    // to be misclassified as corrupt and wipe the entire roster.
    #[serde(default = "default_store_version_opt")]
    version: Option<u32>,
    #[serde(default, skip_serializing)]
    schema_version: Option<u32>,
    #[serde(default)]
    employees: Vec<EmployeeRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    deleted_employee_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    deleted_session_ids: Vec<String>,
    /// Unknown top-level keys owned by other writers (TS / forward schema) preserved verbatim.
    #[serde(flatten)]
    extra: Map<String, Value>,
}

fn default_store_version_opt() -> Option<u32> {
    Some(STORE_VERSION)
}

impl Default for EmployeeStoreFile {
    fn default() -> Self {
        Self {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: Vec::new(),
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        }
    }
}

fn default_data_dir() -> Result<PathBuf, String> {
    crate::app_dirs::agenteam_data_dir().ok_or_else(|| "无法定位 AgenTeam 数据目录".to_string())
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339()
}

fn normalize_opt_string(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn runtime_from_executor(executor: &str) -> Option<&'static str> {
    match executor {
        "claude-sdk" => Some("builtin"),
        "agy-acp" => Some("antigravity"),
        "claude-code" => Some("claude-code"),
        "system-codex" | "managed-codex" => Some("codex"),
        _ => None,
    }
}

fn normalize_target(target: Option<EmployeeDefaultTarget>) -> Option<EmployeeDefaultTarget> {
    let target = target?;
    let executor = normalize_opt_string(target.executor);
    let runtime = normalize_opt_string(target.runtime)
        .or_else(|| executor.as_deref().and_then(runtime_from_executor).map(str::to_string));
    let model_id = normalize_opt_string(target.model_id);
    let model = normalize_opt_string(target.model).or_else(|| model_id.clone());
    let normalized = EmployeeDefaultTarget {
        runtime,
        executor,
        provider_id: normalize_opt_string(target.provider_id),
        model,
        model_id,
        reasoning_effort: normalize_opt_string(target.reasoning_effort),
        runtime_source: normalize_opt_string(target.runtime_source),
        extra: target.extra,
    };
    if normalized.runtime.is_none()
        && normalized.executor.is_none()
        && normalized.provider_id.is_none()
        && normalized.model.is_none()
        && normalized.model_id.is_none()
        && normalized.reasoning_effort.is_none()
        && normalized.runtime_source.is_none()
        && normalized.extra.is_empty()
    {
        None
    } else {
        Some(normalized)
    }
}

fn read_file_with_retry(path: &Path) -> Result<String, std::io::Error> {
    let mut last_err = None;
    for delay_ms in [0u64, 15, 30, 60] {
        if delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
        match fs::read_to_string(path) {
            Ok(content) => return Ok(content),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err(err),
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied
                        | std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                last_err = Some(err);
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("read retry exhausted")))
}

fn parse_store_file_lenient(trimmed: &str) -> Option<EmployeeStoreFile> {
    if let Ok(mut file) = serde_json::from_str::<EmployeeStoreFile>(trimmed) {
        if file.version.is_none() {
            file.version = file.schema_version.or(Some(STORE_VERSION));
        }
        for emp in &mut file.employees {
            emp.default_target = normalize_target(emp.default_target.take());
        }
        return Some(file);
    }
    if let Ok(mut employees) = serde_json::from_str::<Vec<EmployeeRecord>>(trimmed) {
        for emp in &mut employees {
            emp.default_target = normalize_target(emp.default_target.take());
        }
        return Some(EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees,
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        });
    }

    // Fallback: valid JSON document with one or more malformed entries. Recover
    // every valid EmployeeRecord instead of wiping the entire roster.
    let value: Value = serde_json::from_str(trimmed).ok()?;
    let (raw_employees, deleted_employee_ids, deleted_session_ids, version, extra) = match value {
        Value::Array(items) => (items, Vec::new(), Vec::new(), STORE_VERSION, Map::new()),
        Value::Object(ref map) => {
            let items = map
                .get("employees")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let extract_ids = |key: &str| -> Vec<String> {
                map.get(key)
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let ver = map
                .get("version")
                .or_else(|| map.get("schemaVersion"))
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(STORE_VERSION);
            let mut extra = Map::new();
            for (key, val) in map {
                if !matches!(
                    key.as_str(),
                    "version"
                        | "schemaVersion"
                        | "employees"
                        | "deletedEmployeeIds"
                        | "deletedSessionIds"
                ) {
                    extra.insert(key.clone(), val.clone());
                }
            }
            (
                items,
                extract_ids("deletedEmployeeIds"),
                extract_ids("deletedSessionIds"),
                ver,
                extra,
            )
        }
        _ => return None,
    };

    let mut employees = Vec::new();
    let mut skipped = 0usize;
    for item in raw_employees {
        match serde_json::from_value::<EmployeeRecord>(item) {
            Ok(mut record) => {
                record.default_target = normalize_target(record.default_target.take());
                employees.push(record);
            }
            Err(_) => {
                skipped += 1;
            }
        }
    }
    if skipped > 0 {
        ulog_warn!(
            "[employee-store] Recovered {} valid EmployeeRecord(s) and skipped {} malformed record(s)",
            employees.len(),
            skipped
        );
    }
    Some(EmployeeStoreFile {
        version: Some(version),
        schema_version: None,
        employees,
        deleted_employee_ids,
        deleted_session_ids,
        extra,
    })
}

fn read_store_file_unlocked(data_dir: &Path) -> EmployeeStoreFile {
    let path = data_dir.join(EMPLOYEES_FILENAME);
    let content = match read_file_with_retry(&path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return EmployeeStoreFile::default();
        }
        Err(err) => {
            ulog_warn!(
                "[employee-store] Failed to read {}: {}; falling back to empty roster",
                path.display(),
                err
            );
            return EmployeeStoreFile::default();
        }
    };

    let trimmed = strip_bom(&content).trim();
    if trimmed.is_empty() {
        return EmployeeStoreFile::default();
    }

    if let Some(parsed) = parse_store_file_lenient(trimmed) {
        return parsed;
    }

    // Retry once after a brief pause in case a cross-process writer was mid-replace.
    std::thread::sleep(std::time::Duration::from_millis(25));
    if let Ok(retry_content) = read_file_with_retry(&path) {
        let retry_trimmed = strip_bom(&retry_content).trim();
        if let Some(parsed) = (!retry_trimmed.is_empty())
            .then(|| parse_store_file_lenient(retry_trimmed))
            .flatten()
        {
            return parsed;
        }
    }

    // Corrupt file recovery: preserve a backup copy and fall back cleanly.
    let corrupt_backup = data_dir.join(format!("{EMPLOYEES_FILENAME}.corrupt"));
    let _ = fs::copy(&path, &corrupt_backup);
    ulog_warn!(
        "[employee-store] Corrupt {} backed up to {}; resetting to empty roster",
        path.display(),
        corrupt_backup.display()
    );
    EmployeeStoreFile::default()
}

#[cfg(test)]
thread_local! {
    static FAIL_TURN_WRITE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

fn write_store_file_unlocked(data_dir: &Path, store: &EmployeeStoreFile) -> Result<(), String> {
    #[cfg(test)]
    if let Some(on_failure) = FAIL_TURN_WRITE.with(|slot| slot.take()) {
        on_failure();
        return Err("[employee-store] injected write failure".into());
    }
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("[employee-store] Failed to create data dir: {e}"))?;

    let target_path = data_dir.join(EMPLOYEES_FILENAME);
    let tmp_path = data_dir.join(format!(
        "{EMPLOYEES_FILENAME}.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    let content = serde_json::to_string_pretty(store)
        .map_err(|e| format!("[employee-store] Failed to serialize employees.json: {e}"))?;

    {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)
            .map_err(|e| format!("[employee-store] Failed to open temp file: {e}"))?;
        if let Err(e) = file.write_all(content.as_bytes()) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("[employee-store] Failed to write temp file: {e}"));
        }
        if let Err(e) = file.sync_all() {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("[employee-store] Failed to fsync temp file: {e}"));
        }
    }

    fs::rename(&tmp_path, &target_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("[employee-store] Failed to publish employees.json: {e}")
    })?;
    let _ = sync_directory(data_dir);
    Ok(())
}

fn read_store_snapshot(data_dir: &Path) -> Result<Option<String>, String> {
    let path = data_dir.join(EMPLOYEES_FILENAME);
    match fs::read_to_string(&path) {
        Ok(content) => Ok(Some(strip_bom(&content).to_string())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "[employee-store] Failed to read store snapshot: {err}"
        )),
    }
}

fn ensure_store_snapshot_unchanged(
    data_dir: &Path,
    snapshot_before: &Option<String>,
) -> Result<(), String> {
    let snapshot_now = read_store_snapshot(data_dir)?;
    if &snapshot_now != snapshot_before {
        return Err(
            "employee_conflict: employees.json changed concurrently during update; retry"
                .to_string(),
        );
    }
    Ok(())
}

/// Acquire the cross-process `<employees.json>.lock` shared with the Node
/// sidecar (`withFileLock` / `withEmployeesStoreLockSync`). All Rust store
/// writers must enter through this lock so no writer can race or clobber
/// another writer's snapshot. Lock order is strictly `file_lock -> store_lock`.
fn with_employees_file_lock<T, F>(data_dir: &Path, op: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    let lock_path = employees_store_lock_path(data_dir);
    let locked: Result<Result<T, String>, FileLockError> =
        with_file_lock_blocking(&lock_path, FileLockOptions::default(), || Ok(op()));
    match locked {
        Ok(result) => result,
        Err(FileLockError::Busy { .. }) => Err(
            "employee_conflict: employees.json is locked by another writer; retry".to_string(),
        ),
        Err(err) => Err(format!(
            "[employee-store] Failed to acquire employees.json lock: {err}"
        )),
    }
}

/// Single-writer read-modify-CAS-write helper for callers that already hold the
/// cross-process `<employees.json>.lock` via [`with_employees_file_lock`].
fn modify_employees_store_locked<T, F>(data_dir: &Path, mutate: F) -> Result<T, String>
where
    F: FnOnce(&mut EmployeeStoreFile) -> Result<(T, bool), String>,
{
    let _guard = store_lock()
        .write()
        .map_err(|_| "[employee-store] Lock poisoned".to_string())?;
    let snapshot_before = read_store_snapshot(data_dir)?;
    let mut store = read_store_file_unlocked(data_dir);
    let (result, dirty) = mutate(&mut store)?;
    if dirty {
        ensure_store_snapshot_unchanged(data_dir, &snapshot_before)?;
        write_store_file_unlocked(data_dir, &store)?;
    }
    Ok(result)
}

/// Acquire `<employees.json>.lock` and run a snapshot-CAS guarded mutation.
fn modify_employees_store<T, F>(data_dir: &Path, mutate: F) -> Result<T, String>
where
    F: FnOnce(&mut EmployeeStoreFile) -> Result<(T, bool), String>,
{
    with_employees_file_lock(data_dir, || modify_employees_store_locked(data_dir, mutate))
}

fn read_workspace_to_agent_map(
    data_dir: &Path,
) -> (HashMap<String, String>, HashSet<String>, HashSet<String>, bool) {
    let mut map = HashMap::new();
    let mut hidden_agent_ids = HashSet::new();
    let mut live_agent_ids = HashSet::new();
    let projects_path = data_dir.join("projects.json");
    let Ok(content) = fs::read_to_string(&projects_path) else {
        return (map, hidden_agent_ids, live_agent_ids, false);
    };
    let Ok(Value::Array(projects)) = serde_json::from_str::<Value>(strip_bom(&content)) else {
        return (map, hidden_agent_ids, live_agent_ids, false);
    };
    for project in projects {
        let is_internal_or_hidden = project.get("internal").and_then(Value::as_bool) == Some(true)
            || project.get("hidden").and_then(Value::as_bool) == Some(true);
        let agent_id = project
            .get("agentId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                project
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        if let Some(agent_id) = agent_id {
            live_agent_ids.insert(agent_id.to_string());
        }
        if let Some(project_id) = project
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            live_agent_ids.insert(project_id.to_string());
        }
        if is_internal_or_hidden {
            if let Some(agent_id) = agent_id {
                hidden_agent_ids.insert(agent_id.to_string());
            }
            continue;
        }
        let Some(path) = project
            .get("path")
            .and_then(Value::as_str)
            .map(crate::cron_task::normalize_path)
            .filter(|p| !p.is_empty())
        else {
            continue;
        };
        if let Some(agent_id) = agent_id {
            map.entry(path).or_insert_with(|| agent_id.to_string());
        }
    }
    (map, hidden_agent_ids, live_agent_ids, true)
}

fn read_sessions_array(data_dir: &Path) -> Vec<Value> {
    let sessions_path = data_dir.join("sessions.json");
    let Ok(content) = fs::read_to_string(&sessions_path) else {
        return Vec::new();
    };
    match serde_json::from_str::<Value>(strip_bom(&content)) {
        Ok(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

/// Snapshot surviving EmployeeRecords without running migration promotion.
pub(crate) fn read_employees_snapshot_in_dir(data_dir: &Path) -> Vec<EmployeeRecord> {
    let Ok(_guard) = store_lock().read() else {
        return Vec::new();
    };
    read_store_file_unlocked(data_dir).employees
}

/// Remove every EmployeeRecord owned by one of `dead_team_ids`, or an orphaned
/// dead-team record whose bound sessions live under the managed target path.
/// Tombstones only the removed employee records; bound session tombstones are
/// decided by the caller after protecting sessions owned by surviving employees
/// and explicit live teams (a shared/cross-bound session must survive).
pub(crate) struct PurgedTeamEmployees {
    pub(crate) removed_count: usize,
    pub(crate) removed_team_ids: Vec<String>,
    pub(crate) bound_session_ids: Vec<String>,
}

fn should_purge_dead_team_employee(
    emp: &EmployeeRecord,
    dead_team_ids: &HashSet<String>,
    live_team_ids: &HashSet<String>,
    target_session_ids: &HashSet<String>,
) -> bool {
    let team = emp.team_agent_id.trim();
    let team_dead = !team.is_empty() && dead_team_ids.contains(team);
    // Legacy incomplete records without a teamAgentId are never treated as
    // dead here; only an explicit dead team or an explicit orphan binding
    // at the managed target may remove an employee.
    let is_target_bound = target_session_ids.contains(emp.id.trim())
        || target_session_ids.contains(emp.active_session_id.trim())
        || emp
            .archived_session_ids
            .iter()
            .any(|sid| target_session_ids.contains(sid.trim()));
    let orphan_at_target =
        !team.is_empty() && !live_team_ids.contains(team) && is_target_bound;
    team_dead || orphan_at_target
}

fn collect_dead_team_employee_purge_plan<'a, I>(
    employees: I,
    dead_team_ids: &HashSet<String>,
    live_team_ids: &HashSet<String>,
    target_session_ids: &HashSet<String>,
) -> PurgedTeamEmployees
where
    I: IntoIterator<Item = &'a EmployeeRecord>,
{
    let mut removed_count = 0usize;
    let mut removed_team_ids: Vec<String> = Vec::new();
    let mut bound_session_ids: Vec<String> = Vec::new();
    for emp in employees {
        if !should_purge_dead_team_employee(emp, dead_team_ids, live_team_ids, target_session_ids) {
            continue;
        }
        removed_count += 1;
        push_unique_id(&mut removed_team_ids, &emp.team_agent_id);
        if !emp.active_session_id.trim().is_empty() {
            push_unique_id(&mut bound_session_ids, &emp.active_session_id);
        } else if !emp.id.trim().is_empty() {
            push_unique_id(&mut bound_session_ids, &emp.id);
        }
        for sid in &emp.archived_session_ids {
            push_unique_id(&mut bound_session_ids, sid);
        }
    }
    PurgedTeamEmployees {
        removed_count,
        removed_team_ids,
        bound_session_ids,
    }
}

/// Read-only planning view of the employee purge for task/identity planning
/// before any destructive cleanup commits.
pub(crate) fn plan_dead_team_employee_purge_in_dir(
    data_dir: &Path,
    dead_team_ids: &HashSet<String>,
    live_team_ids: &HashSet<String>,
    target_session_ids: &HashSet<String>,
) -> Result<PurgedTeamEmployees, String> {
    let _guard = store_lock()
        .read()
        .map_err(|_| "[employee-store] Lock poisoned".to_string())?;
    let store = read_store_file_unlocked(data_dir);
    Ok(collect_dead_team_employee_purge_plan(
        store.employees.iter(),
        dead_team_ids,
        live_team_ids,
        target_session_ids,
    ))
}

pub(crate) fn purge_dead_team_employees_in_dir(
    data_dir: &Path,
    dead_team_ids: &HashSet<String>,
    live_team_ids: &HashSet<String>,
    target_session_ids: &HashSet<String>,
) -> Result<PurgedTeamEmployees, String> {
    modify_employees_store(data_dir, |store| {
        let plan = collect_dead_team_employee_purge_plan(
            store.employees.iter(),
            dead_team_ids,
            live_team_ids,
            target_session_ids,
        );
        let mut kept = Vec::with_capacity(store.employees.len());
        for emp in store.employees.drain(..) {
            if should_purge_dead_team_employee(
                &emp,
                dead_team_ids,
                live_team_ids,
                target_session_ids,
            ) {
                push_unique_id(&mut store.deleted_employee_ids, &emp.id);
            } else {
                kept.push(emp);
            }
        }
        store.employees = kept;
        let dirty = plan.removed_count > 0;
        Ok((plan, dirty))
    })
}

/// Append session tombstones without removing unrelated employee records.
pub(crate) fn tombstone_sessions_in_dir(
    data_dir: &Path,
    session_ids: &[String],
) -> Result<usize, String> {
    if session_ids.is_empty() {
        return Ok(0);
    }
    modify_employees_store(data_dir, |store| {
        let before = store.deleted_session_ids.len();
        for sid in session_ids {
            push_unique_id(&mut store.deleted_session_ids, sid);
        }
        let added = store.deleted_session_ids.len().saturating_sub(before);
        Ok((added, added > 0))
    })
}

/// Channel peers own transcripts, never the employee's private session.
/// Older births only have channel_message, so consult durable peer membership.
/// Do not classify a manual desktop session just because it was later rebound.
pub(crate) fn group_peer_ids(data_dir: &Path, sessions: &[Value]) -> HashSet<String> {
    let mut groups = HashSet::new();
    let mut unknown = HashSet::new();
    for row in sessions {
        let Some(id) = row["id"].as_str() else { continue };
        let origin = &row["origin"];
        if origin["kind"] != "agent-channel" || origin["surface"] != "channel_message"
            || row["employeeId"].as_str().is_some_and(|s| !s.trim().is_empty())
        {
            continue;
        }
        let source = row["source"].as_str().unwrap_or_default();
        if origin["imGroup"] == false { continue; }
        if origin["imGroup"] == true || source.ends_with("_group") {
            groups.insert(id.to_owned());
        } else if !source.ends_with("_private") {
            unknown.insert(id);
        }
    }
    if groups.is_empty() && unknown.is_empty() {
        return groups;
    }
    let mut protected = HashSet::new();
    let channels = crate::im::config_store::read_channel_discovery_configs(&data_dir.join("config.json"))
        .unwrap_or_default();
    for channel in channels {
        protected.extend(channel.bound_employee_id);
        protected.extend(channel.default_session_id);
        if unknown.is_empty() { continue; }
        let Some(team) = channel.agent_id else { continue };
        if [&team, &channel.id].iter().any(|s| s.is_empty() || s.contains("..") || s.contains(['/', '\\', ':']) || *s == ".") {
            continue;
        }
        let path = data_dir.join("agents").join(team).join("channels").join(channel.id).join("state.json");
        let Some(state) = fs::read_to_string(path).ok()
            .and_then(|raw| serde_json::from_str::<Value>(strip_bom(&raw)).ok()) else { continue };
        for key in ["activeSessions", "peerSessionHistory"] {
            for peer in state[key].as_array().into_iter().flatten() {
                if peer["sourceType"] != "group" { continue; }
                for id in peer["sessionId"].as_str().into_iter().chain(
                    peer["sessionIds"].as_array().into_iter().flatten().filter_map(Value::as_str)
                ) {
                    if unknown.contains(id) { groups.insert(id.to_owned()); }
                }
            }
        }
    }
    groups.retain(|id| !protected.contains(id));
    groups
}

pub(crate) fn is_hidden_or_unmigratable_session(session: &Value) -> bool {
    if session
        .get("materializationState")
        .and_then(Value::as_str)
        == Some("prepared")
    {
        return true;
    }
    if crate::session_visibility::is_hidden_or_ephemeral(session)
        || crate::session_visibility::is_peer_review_session(session)
    {
        return true;
    }
    if matches!(
        session.get("sessionKind").and_then(Value::as_str),
        Some("meeting") | Some("assistant")
    ) {
        return true;
    }
    if crate::im::session_commands::is_automation_or_maintenance_session(session) {
        return true;
    }
    false
}

fn session_continuation_predecessor(session: &Value) -> Option<&str> {
    let self_id = session
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    session
        .get("continuationOf")
        .and_then(|v| v.get("sessionId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|pred| !pred.is_empty() && *pred != self_id)
}

fn is_auto_suffixed_duplicate_name(base_name: &str, candidate_name: &str) -> bool {
    let base = base_name.trim();
    let cand = candidate_name.trim();
    if base.is_empty() || cand.len() <= base.len() + 3 {
        return false;
    }
    let Some(rest) = cand.strip_prefix(base) else {
        return false;
    };
    let Some(inner) = rest.strip_prefix(" (").and_then(|s| s.strip_suffix(')')) else {
        return false;
    };
    !inner.is_empty() && inner.chars().all(|c| c.is_ascii_digit())
}

fn collect_continuation_predecessors(
    sessions_by_id: &HashMap<&str, &Value>,
    tail_id: &str,
) -> Vec<String> {
    let mut predecessors = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    seen.insert(tail_id);
    let mut current = sessions_by_id
        .get(tail_id)
        .and_then(|s| session_continuation_predecessor(s));
    while let Some(pred_id) = current {
        if !seen.insert(pred_id) {
            break;
        }
        predecessors.push(pred_id.to_string());
        current = sessions_by_id
            .get(pred_id)
            .and_then(|s| session_continuation_predecessor(s));
    }
    predecessors
}

/// Rebind existing `EmployeeRecord`s along cross-Runtime continuation chains so
/// the chain tail inherits the original employee (same id, name, persona, IM
/// bindings) instead of being promoted into a duplicate `Name (2)` employee.
/// Also self-heals legacy data where a continuation tail was previously promoted.
fn rebind_continuation_employees<'a>(
    store: &mut EmployeeStoreFile,
    sessions: impl Iterator<Item = &'a Value>,
    sessions_by_id: &HashMap<&str, &Value>,
    continued_ids: &HashSet<&str>,
    deleted_emp_set: &HashSet<String>,
    deleted_sess_set: &HashSet<String>,
    session_title_renames: &mut Vec<(String, String)>,
) -> usize {
    let mut repaired = 0usize;

    for session in sessions {
        let Some(tail_id) = session
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        // Only process chain tails (sessions with a predecessor that are not
        // themselves continued by a newer session).
        if continued_ids.contains(tail_id) || session_continuation_predecessor(session).is_none() {
            continue;
        }
        if deleted_sess_set.contains(tail_id) || is_hidden_or_unmigratable_session(session) {
            continue;
        }

        let predecessors = collect_continuation_predecessors(sessions_by_id, tail_id);
        if predecessors.is_empty() {
            continue;
        }

        // Walk oldest -> newest to locate the original surviving employee owner
        // bound to any predecessor in the chain.
        let owner_idx = predecessors
            .iter()
            .rev()
            .find_map(|pred| {
                store.employees.iter().position(|emp| {
                    !deleted_emp_set.contains(&emp.id)
                        && emp.id != tail_id
                        && (emp.active_session_id == *pred || emp.id == *pred)
                })
            })
            .or_else(|| {
                store.employees.iter().position(|emp| {
                    !deleted_emp_set.contains(&emp.id)
                        && predecessors
                            .iter()
                            .any(|pred| emp.archived_session_ids.iter().any(|a| a == pred))
                })
            });

        let Some(owner_idx) = owner_idx else {
            continue;
        };

        if store.employees.iter().any(|candidate| {
            (candidate.active_session_id == tail_id || predecessors.contains(&candidate.active_session_id))
                && store.employees.iter().any(|other| other.id != candidate.id
                    && other.active_session_id == candidate.active_session_id)
        }) {
            continue;
        }
        let owner_id = store.employees[owner_idx].id.clone();
        let owner_team_id = store.employees[owner_idx].team_agent_id.clone();
        let orig_name = store.employees[owner_idx].name.clone();
        let tail_already_archived = store.employees[owner_idx]
            .archived_session_ids
            .iter()
            .any(|a| a == tail_id);
        let active_matches_chain = store.employees[owner_idx].active_session_id == tail_id
            || predecessors
                .iter()
                .any(|pred| pred == &store.employees[owner_idx].active_session_id);
        let can_advance_active = !tail_already_archived && active_matches_chain;

        // Collect any legacy promotion-shaped duplicate records (`D.id == D.active_session_id`)
        // created for this chain's tail or intermediate nodes.
        if store.employees.iter().any(|e| e.id != owner_id && e.id == e.active_session_id
            && (e.id == tail_id || predecessors.iter().any(|pred| pred == &e.id))
            && (has_desk_data(e) || e.team_agent_id != owner_team_id)) {
            continue;
        }
        let mut dup_ids: HashSet<String> = HashSet::new();
        let mut tail_dup_name: Option<String> = None;
        let mut extra_archived: Vec<String> = Vec::new();
        for emp in &store.employees {
            if emp.id == owner_id || emp.id != emp.active_session_id {
                continue;
            }
            let is_tail = emp.id == tail_id;
            let is_chain_node = is_tail || predecessors.iter().any(|pred| pred == &emp.id);
            if is_chain_node {
                if is_tail {
                    tail_dup_name = Some(emp.name.clone());
                }
                extra_archived.extend(emp.archived_session_ids.iter().cloned());
                dup_ids.insert(emp.id.clone());
            }
        }

        let mut changed = false;
        if !dup_ids.is_empty() {
            // Never record tombstones for merged duplicates: `deleted_employee_ids`
            // shares the same ID space as `tail_id` and would hide the chain tail.
            store.employees.retain(|emp| !dup_ids.contains(&emp.id));
            changed = true;
        }

        // Decide whether the owner keeps its original name or adopts a user-edited
        // tail name (when the duplicate was renamed to something other than `orig (N)`).
        // Only applies when advancing along the currently active continuation chain.
        let mut next_owner_name: Option<String> = None;
        if can_advance_active {
            if let Some(dup_name) = tail_dup_name.as_deref() {
                if is_auto_suffixed_duplicate_name(&orig_name, dup_name) {
                    let tail_title = session
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("");
                    if tail_title == dup_name {
                        session_title_renames.push((tail_id.to_string(), orig_name.clone()));
                        changed = true;
                    }
                } else {
                    let trimmed_dup = dup_name.trim();
                    if !trimmed_dup.is_empty()
                        && trimmed_dup != orig_name
                        && !has_duplicate_name_in_team(
                            &store.employees,
                            &owner_team_id,
                            trimmed_dup,
                            Some(&owner_id),
                        )
                    {
                        next_owner_name = Some(trimmed_dup.to_string());
                    }
                }
            }
        }

        let Some(owner) = store.employees.iter_mut().find(|e| e.id == owner_id) else {
            continue;
        };

        if can_advance_active {
            if let Some(next_name) = next_owner_name.filter(|name| name != &owner.name) {
                owner.name = next_name;
                changed = true;
            }

            if owner.active_session_id != tail_id {
                let old_active = owner.active_session_id.clone();
                if !old_active.is_empty()
                    && old_active != tail_id
                    && !owner.archived_session_ids.contains(&old_active)
                {
                    owner.archived_session_ids.push(old_active);
                }
                owner.active_session_id = tail_id.to_string();
                changed = true;
            }

            for pred in &predecessors {
                if !pred.is_empty() && pred != tail_id && !owner.archived_session_ids.contains(pred)
                {
                    owner.archived_session_ids.push(pred.clone());
                    changed = true;
                }
            }
            for archived in &extra_archived {
                if !archived.is_empty()
                    && archived != tail_id
                    && !owner.archived_session_ids.contains(archived)
                {
                    owner.archived_session_ids.push(archived.clone());
                    changed = true;
                }
            }

            let before_archive_len = owner.archived_session_ids.len();
            owner.archived_session_ids.retain(|id| id != tail_id);
            if owner.archived_session_ids.len() != before_archive_len {
                changed = true;
            }
        } else {
            // Historical archived continuation chain (or chain whose predecessors
            // only match archived turns after an employee reset): never resurrect
            // `tail_id` or displace the fresh `owner.active_session_id`. Only
            // archive the historical chain nodes (excluding current active turn)
            // so subsequent migration passes converge with changed=false.
            let current_active = owner.active_session_id.clone();
            if !tail_id.is_empty()
                && tail_id != current_active
                && !owner.archived_session_ids.iter().any(|id| id == tail_id)
            {
                owner.archived_session_ids.push(tail_id.to_string());
                changed = true;
            }
            for pred in &predecessors {
                if !pred.is_empty()
                    && pred != &current_active
                    && !owner.archived_session_ids.contains(pred)
                {
                    owner.archived_session_ids.push(pred.clone());
                    changed = true;
                }
            }
            for archived in &extra_archived {
                if !archived.is_empty()
                    && archived != &current_active
                    && !owner.archived_session_ids.contains(archived)
                {
                    owner.archived_session_ids.push(archived.clone());
                    changed = true;
                }
            }
        }

        if changed {
            owner.updated_at = now_rfc3339();
            repaired += 1;
        }
    }

    repaired
}

/// Idempotently promote eligible active sessions in `sessions.json` into
/// `EmployeeRecord`s (1:1, inheriting `session.id` as `employee.id`), and
/// deduplicate any existing same-team name collisions without losing data.
/// Never overwrites existing employee records or re-promotes archived turns.
pub fn ensure_migrated_in_dir(data_dir: &Path) -> Result<usize, String> {
    ensure_migrated_in_dir_excluding(data_dir, None)
}

fn ensure_migrated_in_dir_excluding(
    data_dir: &Path,
    skip_session_ids: Option<&HashSet<&str>>,
) -> Result<usize, String> {
    if !data_dir.exists() {
        return Ok(0);
    }
    with_employees_file_lock(data_dir, || {
        ensure_migrated_in_dir_excluding_locked(data_dir, skip_session_ids)
    })
}

fn employee_record_semantically_eq(a: &EmployeeRecord, b: &EmployeeRecord) -> bool {
    a.id == b.id
        && a.team_agent_id == b.team_agent_id
        && a.name == b.name
        && a.role_title == b.role_title
        && a.default_target == b.default_target
        && a.permission_mode == b.permission_mode
        && a.coordinator_guardrails == b.coordinator_guardrails
        && a.workdir_id == b.workdir_id
        && a.active_session_id == b.active_session_id
        && a.archived_session_ids == b.archived_session_ids
        && a.created_at == b.created_at
        && a.extra == b.extra
}

fn store_semantically_eq(before: &EmployeeStoreFile, after: &EmployeeStoreFile) -> bool {
    before.deleted_employee_ids == after.deleted_employee_ids
        && before.deleted_session_ids == after.deleted_session_ids
        && before.extra == after.extra
        && before.employees.len() == after.employees.len()
        && before
            .employees
            .iter()
            .zip(after.employees.iter())
            .all(|(a, b)| employee_record_semantically_eq(a, b))
}

/// Migration runner for callers that already hold `<employees.json>.lock`.
fn ensure_migrated_in_dir_excluding_locked(
    data_dir: &Path,
    skip_session_ids: Option<&HashSet<&str>>,
) -> Result<usize, String> {
    let _guard = store_lock()
        .write()
        .map_err(|_| "[employee-store] Lock poisoned".to_string())?;
    let snapshot_before = read_store_snapshot(data_dir)?;
    let mut store = read_store_file_unlocked(data_dir);
    let store_before = store.clone();
    let deleted_emp_set: HashSet<String> = store.deleted_employee_ids.iter().cloned().collect();
    let deleted_sess_set: HashSet<String> = store.deleted_session_ids.iter().cloned().collect();
    // A missing/ambiguous session or project snapshot is not evidence that
    // the desk itself was deleted. Exclude it from migration, not from disk.
    let mut unresolved = Vec::new();
    let before_prune = store.employees.len();
    if !deleted_emp_set.is_empty() || !deleted_sess_set.is_empty() {
        let protected = reassigned_desks(data_dir, &store);
        store.employees.retain(|emp| {
            if deleted_emp_set.contains(&emp.id) {
                return false;
            }
            if deleted_sess_set.contains(&emp.active_session_id) && !protected.contains(&emp.id) {
                unresolved.push(emp.clone());
                return false;
            }
            true
        });
    }
    let pruned = before_prune.saturating_sub(store.employees.len() + unresolved.len());

    let sessions = read_sessions_array(data_dir);

    let group_ids = group_peer_ids(data_dir, &sessions);
    let mut healed = 0usize;
    let mut repaired = 0usize;
    let mut promoted = 0usize;
    let mut session_title_renames: Vec<(String, String)> = Vec::new();

    if !sessions.is_empty() {
        let (workspace_to_agent, hidden_agent_ids, live_team_ids, projects_loaded) =
            read_workspace_to_agent_map(data_dir);
        // Defense in depth: legacy sessions that only inherit ownership from a
        // dead employee (or name a dead explicit agentId) must never be laundered
        // into a live team merely because the folder path was reused.
        let mut dead_employee_session_ids: HashSet<String> = HashSet::new();
        if projects_loaded {
            for emp in &store.employees {
                let team = emp.team_agent_id.trim();
                if team.is_empty() || live_team_ids.contains(team) {
                    continue;
                }
                dead_employee_session_ids.insert(emp.id.clone());
                if !emp.active_session_id.trim().is_empty() {
                    dead_employee_session_ids.insert(emp.active_session_id.trim().to_string());
                }
                for sid in &emp.archived_session_ids {
                    if !sid.trim().is_empty() {
                        dead_employee_session_ids.insert(sid.trim().to_string());
                    }
                }
            }
        }
        let mut sessions_by_id: HashMap<&str, &Value> = HashMap::new();
        for session in &sessions {
            if let Some(session_id) = session
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sessions_by_id.insert(session_id, session);
            }
        }

        // Heal legacy drift (v0.8.0–v0.8.3) where renaming a session updated
        // `sessions.json` (`titleSource: "user"`) without syncing the bound
        // EmployeeRecord's `name`. Only heals when the employee record has not
        // been edited more recently than the session's `lastActiveAt`, and
        // never introduces a duplicate name within the same team.
        let mut pending_heals: Vec<(usize, String)> = Vec::new();
        let mut seen = HashSet::new();
        let ambiguous: HashSet<_> = store.employees.iter().filter_map(|e| {
            let sid = e.active_session_id.as_str();
            (!seen.insert(sid)).then_some(sid)
        }).collect();
        for (idx, emp) in store.employees.iter().enumerate() {
            if ambiguous.contains(emp.active_session_id.as_str()) {
                continue;
            }
            let Some(session) = sessions_by_id.get(emp.active_session_id.as_str()) else {
                continue;
            };
            if session.get("titleSource").and_then(Value::as_str) != Some("user") {
                continue;
            }
            let Some(session_title) = session
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if emp.name == session_title {
                continue;
            }
            let Ok(emp_updated) = DateTime::parse_from_rfc3339(emp.updated_at.trim()) else {
                continue;
            };
            let Some(session_active) = session
                .get("lastActiveAt")
                .and_then(Value::as_str)
                .and_then(|raw| DateTime::parse_from_rfc3339(raw.trim()).ok())
            else {
                continue;
            };
            if emp_updated <= session_active {
                pending_heals.push((idx, session_title.to_string()));
            }
        }
        for (idx, session_title) in pending_heals {
            let team_id = store.employees[idx].team_agent_id.clone();
            let emp_id = store.employees[idx].id.clone();
            if !has_duplicate_name_in_team(&store.employees, &team_id, &session_title, Some(&emp_id))
            {
                store.employees[idx].name = session_title;
                store.employees[idx].updated_at = now_rfc3339();
                healed += 1;
            }
        }

        let mut continued_ids: HashSet<&str> = HashSet::new();
        for session in &sessions {
            if let Some(pred_id) = session_continuation_predecessor(session) {
                continued_ids.insert(pred_id);
            }
        }

        repaired = rebind_continuation_employees(
            &mut store,
            sessions.iter().filter(|s| !s["id"].as_str().is_some_and(|id| group_ids.contains(id))),
            &sessions_by_id,
            &continued_ids,
            &deleted_emp_set,
            &deleted_sess_set,
            &mut session_title_renames,
        );

        let mut known_employee_ids: HashSet<String> = deleted_emp_set;
        known_employee_ids.extend(unresolved.iter().map(|emp| emp.id.clone()));
        let mut known_session_ids: HashSet<String> = deleted_sess_set;
        known_session_ids.extend(unresolved.iter().flat_map(|emp| emp.archived_session_ids.iter().cloned()));
        for ((dir, _), target) in pending_turns().read().map_err(|e|e.to_string())?.iter() {
            if dir == data_dir { known_session_ids.insert(target.clone()); }
        }
        let mut team_used_names: HashMap<String, HashSet<String>> = HashMap::new();
        for emp in &store.employees {
            known_employee_ids.insert(emp.id.clone());
            known_session_ids.insert(emp.active_session_id.clone());
            for archived in &emp.archived_session_ids {
                known_session_ids.insert(archived.clone());
            }
            team_used_names
                .entry(emp.team_agent_id.clone())
                .or_default()
                .insert(normalize_employee_name_key(&emp.name));
        }

        let now_utc = Utc::now();
        let fallback_now = now_utc.to_rfc3339();

        for session in &sessions {
            let Some(session_id) = session
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };

            if skip_session_ids.is_some_and(|skip| skip.contains(session_id)) {
                continue;
            }

            if group_ids.contains(session_id) || is_hidden_or_unmigratable_session(session) {
                continue;
            }

            if is_fresh_setup_session(session, now_utc) {
                continue;
            }

            if continued_ids.contains(session_id) {
                continue;
            }

            if known_employee_ids.contains(session_id) || known_session_ids.contains(session_id) {
                continue;
            }

            if projects_loaded && dead_employee_session_ids.contains(session_id) {
                continue;
            }

            if projects_loaded {
                if let Some(explicit_agent_id) = session
                    .get("agentId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    if !live_team_ids.contains(explicit_agent_id) {
                        continue;
                    }
                }
            }

            // Never split a session that already belongs to an existing (or tombstoned)
            // employee, nor race ahead of an in-flight `employee hire --prompt` /
            // `employee reset` whose explicit `emp-*` record has not yet landed in
            // `employees.json` while the external runtime is still booting.
            if let Some(bound_emp_id) = session
                .get("employeeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if known_employee_ids.contains(bound_emp_id)
                    || is_fresh_explicit_employee_session(session, session_id, bound_emp_id, now_utc)
                {
                    continue;
                }
            }

            let team_agent_id = session
                .get("agentId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| {
                    session
                        .get("agentDir")
                        .and_then(Value::as_str)
                        .map(crate::cron_task::normalize_path)
                        .and_then(|norm| workspace_to_agent.get(&norm).cloned())
                });

            let Some(team_agent_id) = team_agent_id else {
                continue;
            };
            if hidden_agent_ids.contains(&team_agent_id) {
                continue;
            }

            let raw_name = session
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_EMPLOYEE_NAME)
                .to_string();
            let used_keys = team_used_names.entry(team_agent_id.clone()).or_default();
            let name = allocate_unique_employee_name(&raw_name, used_keys);
            if name != raw_name {
                session_title_renames.push((session_id.to_string(), name.clone()));
            }

            let created_at = session
                .get("createdAt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| fallback_now.clone());

            let updated_at = session
                .get("lastActiveAt")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| created_at.clone());

            store.employees.push(EmployeeRecord {
                id: session_id.to_string(),
                team_agent_id,
                name,
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: session_id.to_string(),
                archived_session_ids: Vec::new(),
                created_at,
                updated_at,
                extra: Map::new(),
            });
            known_employee_ids.insert(session_id.to_string());
            known_session_ids.insert(session_id.to_string());
            promoted += 1;
        }
    }

    let dedup_renames = deduplicate_team_employee_names(&mut store.employees);
    let deduplicated = dedup_renames.len();
    session_title_renames.extend(dedup_renames);

    if promoted > 0
        || healed > 0
        || repaired > 0
        || deduplicated > 0
        || pruned > 0
    {
        store.employees.extend(unresolved);
        let has_semantic_change =
            !store_semantically_eq(&store_before, &store) || !session_title_renames.is_empty();
        if has_semantic_change {
            ensure_store_snapshot_unchanged(data_dir, &snapshot_before)?;
            write_store_file_unlocked(data_dir, &store)?;
            sync_renamed_session_titles_unlocked(data_dir, &session_title_renames);
            if promoted > 0 {
                ulog_info!(
                    "[employee-store] Promoted {} existing session(s) into EmployeeRecord(s)",
                    promoted
                );
            }
            if healed > 0 {
                ulog_info!(
                    "[employee-store] Synced {} existing EmployeeRecord name(s) from user-renamed session titles",
                    healed
                );
            }
            if repaired > 0 {
                ulog_info!(
                    "[employee-store] Rebound {} continuation chain EmployeeRecord(s)",
                    repaired
                );
            }
            if deduplicated > 0 {
                ulog_info!(
                    "[employee-store] Deduplicated {} legacy same-team EmployeeRecord name(s)",
                    deduplicated
                );
            }
            if pruned > 0 {
                ulog_info!(
                    "[employee-store] Pruned {} deleted ghost EmployeeRecord(s)",
                    pruned
                );
            }
        }
    }

    Ok(promoted)
}

pub fn ensure_migrated() -> Result<usize, String> {
    let dir = default_data_dir()?;
    ensure_migrated_in_dir(&dir)
}

// Older releases tombstoned A's entire archive, including sessions reassigned
// to B. Keep the marker intact. Only a unique, independently corroborated
// active assignment can override it for the roster, never a stale copy of A.
fn reassigned_desks(data_dir: &Path, store: &EmployeeStoreFile) -> HashSet<String> {
    let mut result = HashSet::new();
    if store.deleted_employee_ids.is_empty() || store.deleted_session_ids.is_empty() {
        return result;
    }
    let candidates: Vec<_> = store.employees.iter().filter(|emp| {
        !store.deleted_employee_ids.contains(&emp.id)
            && store.deleted_session_ids.contains(&emp.active_session_id)
    }).collect();
    if candidates.is_empty() {
        return result;
    }
    let Ok(raw) = fs::read_to_string(data_dir.join("projects.json")) else {
        return result;
    };
    let Ok(projects) = serde_json::from_str::<Vec<Value>>(strip_bom(&raw)) else {
        return result;
    };
    let sessions = read_sessions_array(data_dir);
    for emp in &candidates {
        let sid = &emp.active_session_id;
        if sid.is_empty() || candidates.iter().filter(|other| other.active_session_id == *sid).count() != 1 {
            continue;
        }
        let mut matches = sessions.iter().filter(|s| s["id"].as_str() == Some(sid.as_str()));
        let Some(session) = matches.next() else { continue };
        let (Some(old), Some(path)) = (
            session["employeeId"].as_str(), session["agentDir"].as_str(),
        ) else { continue };
        if matches.next().is_some() || old.trim().is_empty() || old == emp.id
            || !store.deleted_employee_ids.iter().any(|id| id == old)
            || path.trim().is_empty() || emp.team_agent_id.trim().is_empty()
        {
            continue;
        }
        let key = crate::cron_task::normalize_path(path);
        let mut roots = projects.iter().filter(|p| {
            p["path"].as_str().is_some_and(|root| crate::cron_task::normalize_path(root) == key)
        });
        let Some(project) = roots.next() else { continue };
        let ids = [project["id"].as_str(), project["agentId"].as_str()];
        if roots.next().is_some() || !ids.contains(&Some(emp.team_agent_id.as_str())) {
            continue;
        }
        // Legacy sessions normally carry only agentDir. An explicit team is
        // additional evidence and must agree, even when the path matches.
        if session.get("agentId").is_none_or(|value| {
            value.as_str().is_some_and(|team| !team.trim().is_empty() && ids.contains(&Some(team)))
        }) {
            result.insert(emp.id.clone());
        }
    }
    result
}

pub fn list_employees_in_dir(
    data_dir: &Path,
    team_agent_id: Option<&str>,
) -> Result<Vec<EmployeeRecord>, String> {
    ensure_migrated_in_dir(data_dir)?;
    let _guard = store_lock()
        .read()
        .map_err(|_| "[employee-store] Lock poisoned".to_string())?;
    let store = read_store_file_unlocked(data_dir);
    let deleted_emp_set: HashSet<&str> = store
        .deleted_employee_ids
        .iter()
        .map(String::as_str)
        .collect();
    let deleted_sess_set: HashSet<&str> = store
        .deleted_session_ids
        .iter()
        .map(String::as_str)
        .collect();
    let protected = reassigned_desks(data_dir, &store);
    let groups = group_peer_ids(data_dir, &read_sessions_array(data_dir));
    let filter = team_agent_id.map(str::trim).filter(|s| !s.is_empty());
    Ok(store
        .employees
        .into_iter()
        .filter(|emp| {
            !deleted_emp_set.contains(emp.id.as_str())
                && (!deleted_sess_set.contains(emp.active_session_id.as_str()) || protected.contains(&emp.id))
        })
        .filter(|emp| match filter {
            Some(target_team) => emp.team_agent_id == target_team,
            None => true,
        })
        // Read projection only. Preserve the raw store and any intentional employee.
        .filter(|emp| !(groups.contains(&emp.id) && emp.id == emp.active_session_id
            && emp.archived_session_ids.is_empty() && emp.role_title.is_none()
            && emp.default_target.is_none() && emp.permission_mode.is_none()
            && emp.coordinator_guardrails.is_none() && emp.workdir_id.is_none()))
        .collect())
}

pub fn create_employee_in_dir(
    data_dir: &Path,
    input: CreateEmployeeInput,
) -> Result<EmployeeRecord, String> {
    let team_agent_id = input.team_agent_id.trim().to_string();
    if team_agent_id.is_empty() {
        return Err("teamAgentId 不能为空".to_string());
    }
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("智能体名称不能为空".to_string());
    }
    let has_explicit_active_session = !input.active_session_id.trim().is_empty();
    let active_session_id = if !has_explicit_active_session {
        uuid::Uuid::new_v4().to_string()
    } else {
        input.active_session_id.trim().to_string()
    };
    let explicit_id = normalize_opt_string(input.id);
    let id = explicit_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    with_employees_file_lock(data_dir, || {
        {
            let mut skip_sessions: HashSet<&str> = HashSet::new();
            if has_explicit_active_session {
                skip_sessions.insert(active_session_id.as_str());
            }
            ensure_migrated_in_dir_excluding_locked(
                data_dir,
                if skip_sessions.is_empty() {
                    None
                } else {
                    Some(&skip_sessions)
                },
            )?;
        }

        modify_employees_store_locked(data_dir, |store| {
            // Concurrency fallback: if another caller (e.g. sidebar `list_employees`)
            // already auto-promoted this freshly created session into a ghost
            // `EmployeeRecord` (`emp.id == active_session_id`), upgrade that record in
            // place with all explicit fields while still rejecting duplicates against
            // any other real employee in the same team.
            if has_explicit_active_session {
                if let Some(existing_idx) = store.employees.iter().position(|emp| {
                    emp.id == active_session_id
                        && emp.active_session_id == active_session_id
                        && emp.team_agent_id == team_agent_id
                }) {
                    let existing_id = store.employees[existing_idx].id.clone();
                    let resolved_id = match explicit_id {
                        Some(req_id) => {
                            if req_id != existing_id
                                && store.employees.iter().any(|emp| emp.id == req_id)
                            {
                                return Err(format!("智能体 ID '{req_id}' 已存在"));
                            }
                            req_id
                        }
                        None => existing_id.clone(),
                    };
                    if has_duplicate_name_in_team(
                        &store.employees,
                        &team_agent_id,
                        &name,
                        Some(&existing_id),
                    ) {
                        return Err(duplicate_name_error(&name));
                    }
                    let now = now_rfc3339();
                    let emp = &mut store.employees[existing_idx];
                    emp.id = resolved_id;
                    emp.name = name;
                    emp.role_title = normalize_opt_string(input.role_title);
                    emp.default_target = normalize_target(input.default_target);
                    emp.permission_mode = normalize_opt_string(input.permission_mode);
                    emp.coordinator_guardrails =
                        input.coordinator_guardrails.filter(CoordinatorGuardrails::enabled);
                    emp.workdir_id = normalize_opt_string(input.workdir_id);
                    emp.updated_at = now;
                    let upgraded = emp.clone();
                    return Ok((upgraded, true));
                }
            }

            if store.employees.iter().any(|emp| emp.id == id) {
                return Err(format!("智能体 ID '{id}' 已存在"));
            }
            if has_duplicate_name_in_team(&store.employees, &team_agent_id, &name, None) {
                return Err(duplicate_name_error(&name));
            }

            let now = now_rfc3339();
            let record = EmployeeRecord {
                id,
                team_agent_id,
                name,
                role_title: normalize_opt_string(input.role_title),
                default_target: normalize_target(input.default_target),
                permission_mode: normalize_opt_string(input.permission_mode),
                coordinator_guardrails: input
                    .coordinator_guardrails
                    .filter(CoordinatorGuardrails::enabled),
                workdir_id: normalize_opt_string(input.workdir_id),
                active_session_id,
                archived_session_ids: Vec::new(),
                created_at: now.clone(),
                updated_at: now,
                extra: Map::new(),
            };

            store.employees.push(record.clone());
            Ok((record, true))
        })
    })
}

pub fn update_employee_in_dir(
    data_dir: &Path,
    employee_id: &str,
    patch: UpdateEmployeePatch,
) -> Result<EmployeeRecord, String> {
    let employee_id = employee_id.trim();
    if employee_id.is_empty() {
        return Err("employeeId 不能为空".to_string());
    }

    with_employees_file_lock(data_dir, || {
        ensure_migrated_in_dir_excluding_locked(data_dir, None)?;
        modify_employees_store_locked(data_dir, |store| {
            let Some(target_team_id) = store
                .employees
                .iter()
                .find(|e| e.id == employee_id)
                .map(|e| e.team_agent_id.clone())
            else {
                return Err(format!("未找到智能体 '{employee_id}'"));
            };

            if let Some(ref name) = patch.name {
                let target = store
                    .employees
                    .iter()
                    .find(|item| item.id == employee_id)
                    .ok_or_else(|| "Employee not found".to_owned())?;
                if store
                    .employees
                    .iter()
                    .any(|item| item.id != target.id && item.active_session_id == target.active_session_id)
                {
                    return Err("Conflicting active session owners".into());
                }
                let trimmed = name.trim();
                if trimmed.is_empty() {
                    return Err("智能体名称不能为空".to_string());
                }
                if has_duplicate_name_in_team(
                    &store.employees,
                    &target_team_id,
                    trimmed,
                    Some(employee_id),
                ) {
                    return Err(duplicate_name_error(trimmed));
                }
            }

            let active_patch = if let Some(active_session_id) = patch.active_session_id.as_deref() {
                let trimmed = active_session_id.trim();
                if trimmed.is_empty() {
                    return Err("activeSessionId 不能为空".to_string());
                }
                if store.deleted_session_ids.iter().any(|id| id == trimmed) {
                    return Err("Session is deleted".into());
                }
                if store
                    .employees
                    .iter()
                    .find(|item| item.id == employee_id)
                    .is_some_and(|current| {
                        current
                            .archived_session_ids
                            .iter()
                            .any(|id| id == trimmed)
                    })
                {
                    return Err("Session already archived".into());
                }
                if store.employees.iter().any(|item| {
                    item.id != employee_id
                        && !store.deleted_employee_ids.contains(&item.id)
                        && !store.deleted_session_ids.contains(&item.active_session_id)
                        && (item.active_session_id.trim() == trimmed
                            || item.id.trim() == trimmed
                            || item.archived_session_ids.iter().any(|id| id == trimmed))
                }) {
                    return Err("Conflicting active session owners".into());
                }
                Some(trimmed.to_string())
            } else {
                None
            };

            let Some(emp) = store.employees.iter_mut().find(|e| e.id == employee_id) else {
                return Err(format!("未找到智能体 '{employee_id}'"));
            };

            if let Some(name) = patch.name {
                let trimmed = name.trim();
                emp.name = trimmed.to_string();
            }
            if let Some(role_title) = patch.role_title {
                emp.role_title = normalize_opt_string(role_title);
            }
            if let Some(default_target) = patch.default_target {
                emp.default_target = normalize_target(default_target);
            }
            if let Some(permission_mode) = patch.permission_mode {
                emp.permission_mode = normalize_opt_string(permission_mode);
            }
            if let Some(policy) = patch.coordinator_guardrails {
                emp.coordinator_guardrails = policy.filter(CoordinatorGuardrails::enabled);
            }
            if let Some(workdir_id) = patch.workdir_id {
                emp.workdir_id = normalize_opt_string(workdir_id);
            }
            if let Some(trimmed) = active_patch {
                emp.active_session_id = trimmed;
            }
            emp.updated_at = now_rfc3339();
            let updated = emp.clone();
            Ok((updated, true))
        })
    })
}

fn is_active_on_another_desk(remaining: &[EmployeeRecord], session_id: &str) -> bool {
    remaining
        .iter()
        .any(|employee| employee.active_session_id.trim() == session_id.trim())
}

pub fn delete_employee_with_sessions_in_dir(
    data_dir: &Path,
    employee_id: &str,
) -> Result<Vec<String>, String> {
    let employee_id = employee_id.trim();
    if employee_id.is_empty() {
        return Err("employeeId 不能为空".to_string());
    }

    with_employees_file_lock(data_dir, || {
        ensure_migrated_in_dir_excluding_locked(data_dir, None)?;
        modify_employees_store_locked(data_dir, |store| {
            let Some(pos) = store.employees.iter().position(|e| e.id == employee_id) else {
                return Err(format!("未找到智能体 '{employee_id}'"));
            };
            let removed = store.employees.remove(pos);
            let mut removed_sessions: Vec<String> = Vec::new();
            push_unique_id(&mut removed_sessions, &removed.active_session_id);
            for sid in &removed.archived_session_ids {
                push_unique_id(&mut removed_sessions, sid);
            }

            removed_sessions.retain(|sid| !is_active_on_another_desk(&store.employees, sid));
            push_unique_id(&mut store.deleted_employee_ids, &removed.id);
            for sid in &removed_sessions {
                push_unique_id(&mut store.deleted_session_ids, sid);
            }

            Ok((removed_sessions, true))
        })
    })
}

pub fn delete_employee_in_dir(data_dir: &Path, employee_id: &str) -> Result<(), String> {
    delete_employee_with_sessions_in_dir(data_dir, employee_id).map(|_| ())
}

/// Record a session deletion tombstone in `employees.json`.
/// If an employee's `activeSessionId` (or `id`) matches `session_id`, removes
/// that employee and tombstones its `id`, `activeSessionId`, and all
/// `archivedSessionIds` so it can never be resurrected by migration or inbox.
pub fn tombstone_session_in_dir(data_dir: &Path, session_id: &str) -> Result<bool, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Ok(false);
    }

    modify_employees_store(data_dir, |store| {
        push_unique_id(&mut store.deleted_session_ids, session_id);

        let mut removed_employee = false;
        let mut kept = Vec::with_capacity(store.employees.len());
        for mut emp in store.employees.drain(..) {
            if emp.active_session_id == session_id || emp.id == session_id {
                removed_employee = true;
                push_unique_id(&mut store.deleted_employee_ids, &emp.id);
                push_unique_id(&mut store.deleted_session_ids, &emp.active_session_id);
                for sid in &emp.archived_session_ids {
                    push_unique_id(&mut store.deleted_session_ids, sid);
                }
            } else {
                emp.archived_session_ids.retain(|sid| sid != session_id);
                kept.push(emp);
            }
        }
        store.employees = kept;

        Ok((removed_employee, true))
    })
}

pub fn tombstone_session(session_id: &str) -> Result<bool, String> {
    let dir = default_data_dir()?;
    tombstone_session_in_dir(&dir, session_id)
}

pub fn is_session_deleted_in_dir(data_dir: &Path, session_id: &str) -> bool {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return false;
    }
    let Ok(_guard) = store_lock().read() else {
        return false;
    };
    let store = read_store_file_unlocked(data_dir);
    store
        .deleted_session_ids
        .iter()
        .any(|id| id == session_id)
}

pub fn is_session_deleted(session_id: &str) -> bool {
    let Ok(dir) = default_data_dir() else {
        return false;
    };
    is_session_deleted_in_dir(&dir, session_id)
}

pub fn is_employee_deleted_in_dir(data_dir: &Path, employee_id: &str) -> bool {
    let employee_id = employee_id.trim();
    if employee_id.is_empty() {
        return false;
    }
    let Ok(_guard) = store_lock().read() else {
        return false;
    };
    let store = read_store_file_unlocked(data_dir);
    store
        .deleted_employee_ids
        .iter()
        .any(|id| id == employee_id)
}

pub fn is_employee_deleted(employee_id: &str) -> bool {
    let Ok(dir) = default_data_dir() else {
        return false;
    };
    is_employee_deleted_in_dir(&dir, employee_id)
}

// In-process admission only. No provisional employee binding reaches the roster.
type PublishedTurns = HashMap<(PathBuf, String), String>;
fn pending_turns() -> &'static RwLock<PublishedTurns> {
    static PENDING: OnceLock<RwLock<PublishedTurns>> = OnceLock::new();
    PENDING.get_or_init(RwLock::default)
}

pub(crate) struct PublishedTurn {
    dir: PathBuf,
    employee: String,
    source: String,
    target: String,
}

const PUBLISHED_TURN_COMMIT_RETRIES: usize = 4;

impl PublishedTurn {
    #[cfg(test)]
    pub(crate) fn reserve_for_transition_test(dir: PathBuf) -> Self {
        Self::reserve_in(dir, "desk".into(), "pending-tab", "target").unwrap()
    }

    #[cfg(test)]
    pub(crate) fn fail_both_publications_for_test() {
        FAIL_TURN_WRITE.with(|slot| {
            slot.replace(Some(Box::new(|| {
                FAIL_TURN_WRITE.with(|next| {
                    next.replace(Some(Box::new(|| {})));
                });
            })));
        });
    }

    pub(crate) fn reserve(employee: String, source: &str, target: &str) -> Result<Self, String> {
        Self::reserve_in(default_data_dir()?, employee, source, target)
    }

    fn reserve_in(
        dir: PathBuf,
        employee: String,
        source: &str,
        target: &str,
    ) -> Result<Self, String> {
        let _guard = store_lock().read().map_err(|e| e.to_string())?;
        let store = read_store_file_unlocked(&dir);
        let mut claims = store
            .employees
            .iter()
            .filter(|item| item.active_session_id == source);
        if claims.next().map(|item| &item.id) != Some(&employee)
            || claims.next().is_some()
            || store.deleted_employee_ids.contains(&employee)
            || store
                .deleted_session_ids
                .iter()
                .any(|s| s == source || s == target)
        {
            return Err("Employee session ownership changed".into());
        }
        let mut pending = pending_turns().write().map_err(|e| e.to_string())?;
        if pending
            .iter()
            .any(|((root, id), sid)| root == &dir && (id == &employee || sid == target))
        {
            return Err("Employee turn already in progress".into());
        }
        pending.insert((dir.clone(), employee.clone()), target.to_owned());
        Ok(Self {
            dir,
            employee,
            source: source.to_owned(),
            target: target.to_owned(),
        })
    }

    pub(crate) fn commit(&self, target: &str) -> Result<(), String> {
        if target != self.target {
            return Err("Unexpected employee turn target".into());
        }
        commit_turn(
            &self.dir,
            &self.employee,
            target,
            Some(&self.source),
            PUBLISHED_TURN_COMMIT_RETRIES,
        )
        .map(|_| ())
    }
}

impl Drop for PublishedTurn {
    fn drop(&mut self) {
        if let Ok(mut pending) = pending_turns().write() {
            pending.remove(&(self.dir.clone(), self.employee.clone()));
        }
    }
}

fn has_desk_data(emp: &EmployeeRecord) -> bool {
    emp.role_title.is_some()
        || emp.default_target.is_some()
        || emp.permission_mode.is_some()
        || emp.coordinator_guardrails.is_some()
        || emp.workdir_id.is_some()
        || !emp.archived_session_ids.is_empty()
}

fn is_placeholder_employee_name(name: &str) -> bool {
    matches!(
        name.trim(),
        "New Chat" | "New Tab" | "新对话" | "未命名智能体"
    )
}

fn is_shadow_shell_employee(emp: &EmployeeRecord) -> bool {
    let id = emp.id.trim();
    let active = emp.active_session_id.trim();
    !id.is_empty()
        && id == active
        && is_placeholder_employee_name(&emp.name)
        && !has_desk_data(emp)
        && emp.extra.is_empty()
}

fn is_formal_employee_record(emp: &EmployeeRecord) -> bool {
    !is_shadow_shell_employee(emp)
        && (emp.id.trim().starts_with("emp-")
            || !is_placeholder_employee_name(&emp.name)
            || has_desk_data(emp)
            || !emp.extra.is_empty())
}

fn shadow_path_segment_is_safe(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && !id.chars().any(|ch| ch == '/' || ch == '\\' || ch == '\0')
}

fn collect_channel_binding_ids(value: &Value, ids: &mut HashSet<String>) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_channel_binding_ids(item, ids);
            }
        }
        Value::Object(map) => {
            if let Some(id) = map.get("boundEmployeeId").and_then(Value::as_str) {
                let trimmed = id.trim();
                if !trimmed.is_empty() {
                    ids.insert(trimmed.to_string());
                }
            }
            for key in ["channels", "agents", "imBotConfig", "imBotConfigs"] {
                if let Some(child) = map.get(key) {
                    collect_channel_binding_ids(child, ids);
                }
            }
        }
        _ => {}
    }
}

/// Any channel binding, including a malformed/unreadable config, protects a
/// shadow id from being treated as disposable.
fn read_channel_binding_ids(data_dir: &Path) -> (HashSet<String>, bool) {
    let config_path = data_dir.join("config.json");
    if !path_blocks_shadow_removal(&config_path) {
        return (HashSet::new(), false);
    }
    let raw = match fs::read_to_string(&config_path) {
        Ok(raw) => raw,
        Err(_) => return (HashSet::new(), true),
    };
    let value: Value = match serde_json::from_str(strip_bom(&raw).trim()) {
        Ok(value) => value,
        Err(_) => return (HashSet::new(), true),
    };
    let mut ids = HashSet::new();
    collect_channel_binding_ids(&value, &mut ids);
    (ids, false)
}

/// `symlink_metadata` treats a dangling symlink as present, and any inspection
/// error other than NotFound is conservatively treated as "persona may exist".
fn path_blocks_shadow_removal(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

struct ShadowHealContext {
    data_dir: PathBuf,
    channel_bound_ids: HashSet<String>,
    channel_config_uncertain: bool,
    session_owners: HashMap<String, String>,
    workspace_roots: Vec<PathBuf>,
}

impl ShadowHealContext {
    fn load(data_dir: &Path) -> Self {
        let (channel_bound_ids, channel_config_uncertain) = read_channel_binding_ids(data_dir);
        let mut session_owners = HashMap::new();
        for session in read_sessions_array(data_dir) {
            let Some(id) = session
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            let Some(owner) = session
                .get("employeeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            else {
                continue;
            };
            session_owners.insert(id.to_string(), owner.to_string());
        }
        let mut workspace_roots = vec![data_dir.join("workspace")];
        let projects_path = data_dir.join("projects.json");
        if let Ok(raw) = fs::read_to_string(&projects_path) {
            if let Ok(value) = serde_json::from_str::<Value>(strip_bom(&raw).trim()) {
                if let Some(items) = value.as_array() {
                    for item in items {
                        let Some(path) = item
                            .get("path")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|value| !value.is_empty())
                        else {
                            continue;
                        };
                        let root = PathBuf::from(path);
                        if !workspace_roots.contains(&root) {
                            workspace_roots.push(root);
                        }
                    }
                }
            }
        }
        Self {
            data_dir: data_dir.to_path_buf(),
            channel_bound_ids,
            channel_config_uncertain,
            session_owners,
            workspace_roots,
        }
    }

    fn session_owner(&self, session_id: &str) -> Option<&str> {
        self.session_owners.get(session_id).map(String::as_str)
    }

    fn protects_shadow_id(&self, shadow_id: &str) -> bool {
        if self.channel_config_uncertain || self.channel_bound_ids.contains(shadow_id) {
            return true;
        }
        if !shadow_path_segment_is_safe(shadow_id) {
            return true;
        }
        for root in &self.workspace_roots {
            if path_blocks_shadow_removal(&root.join("employees").join(shadow_id)) {
                return true;
            }
        }
        path_blocks_shadow_removal(
            &self
                .data_dir
                .join("sessions-v2")
                .join(format!("{shadow_id}.persona.md")),
        )
    }
}

fn archived_by_other_employee(
    store: &EmployeeStoreFile,
    session_id: &str,
    exempt_ids: &HashSet<String>,
) -> bool {
    store.employees.iter().any(|employee| {
        !exempt_ids.contains(&employee.id)
            && !store.deleted_employee_ids.contains(&employee.id)
            && employee
                .archived_session_ids
                .iter()
                .any(|id| id == session_id)
    })
}

/// Scoped, idempotent repair for a single target employee's current active
/// session conflict. Only exactly one formal employee (the target) plus bare
/// same-team shadow shells sharing that active session may be healed, and only
/// when explicit session ownership, channel bindings, on-disk persona state and
/// third-party archives do not contradict the repair. The shadow id is
/// tombstoned in `deleted_employee_ids`; sessions stay untouched.
fn heal_shadow_conflicts_for_active_session(
    store: &mut EmployeeStoreFile,
    active: &str,
    expected_formal_id: &str,
    context: &ShadowHealContext,
) -> Vec<String> {
    let active = active.trim();
    let expected_formal_id = expected_formal_id.trim();
    if active.is_empty() || expected_formal_id.is_empty() {
        return Vec::new();
    }
    let deleted_emp: HashSet<String> = store.deleted_employee_ids.iter().cloned().collect();
    let deleted_sess: HashSet<String> = store.deleted_session_ids.iter().cloned().collect();
    if deleted_sess.contains(active) {
        return Vec::new();
    }
    let indices: Vec<usize> = store
        .employees
        .iter()
        .enumerate()
        .filter(|(_, emp)| {
            !deleted_emp.contains(&emp.id)
                && !deleted_sess.contains(&emp.active_session_id)
                && emp.active_session_id.trim() == active
        })
        .map(|(idx, _)| idx)
        .collect();
    if indices.len() < 2 {
        return Vec::new();
    }
    let team = store.employees[indices[0]].team_agent_id.trim();
    if team.is_empty()
        || indices
            .iter()
            .any(|&idx| store.employees[idx].team_agent_id.trim() != team)
    {
        return Vec::new();
    }
    let Some(&formal_idx) = indices
        .iter()
        .find(|&&idx| store.employees[idx].id == expected_formal_id)
    else {
        return Vec::new();
    };
    if !is_formal_employee_record(&store.employees[formal_idx]) {
        return Vec::new();
    }
    if indices
        .iter()
        .filter(|&&idx| is_formal_employee_record(&store.employees[idx]))
        .count()
        != 1
    {
        return Vec::new();
    }
    let shadow_ids: Vec<String> = indices
        .iter()
        .map(|&idx| &store.employees[idx])
        .filter(|emp| is_shadow_shell_employee(emp))
        .map(|emp| emp.id.clone())
        .collect();
    if shadow_ids.len() != indices.len() - 1 {
        return Vec::new();
    }
    if shadow_ids.iter().any(|id| deleted_sess.contains(id)) {
        return Vec::new();
    }
    if context
        .session_owner(active)
        .is_some_and(|owner| owner != expected_formal_id)
    {
        return Vec::new();
    }
    if shadow_ids.iter().any(|id| context.protects_shadow_id(id)) {
        return Vec::new();
    }
    let shadow_set: HashSet<String> = shadow_ids.iter().cloned().collect();
    if archived_by_other_employee(store, active, &shadow_set)
        || shadow_ids
            .iter()
            .any(|id| archived_by_other_employee(store, id, &shadow_set))
    {
        return Vec::new();
    }
    store.employees.retain(|emp| !shadow_set.contains(&emp.id));
    let mut removed = shadow_ids;
    removed.sort();
    for id in &removed {
        if !store.deleted_employee_ids.contains(id) {
            store.deleted_employee_ids.push(id.clone());
        }
    }
    removed
}

fn is_safe_target_shadow_to_evict(
    store: &EmployeeStoreFile,
    blocker: &EmployeeRecord,
    target: &str,
    source_team: &str,
    requester_active: &str,
    context: &ShadowHealContext,
) -> bool {
    if source_team.is_empty()
        || target.is_empty()
        || requester_active == target
        || !is_shadow_shell_employee(blocker)
        || blocker.active_session_id.trim() != target
        || blocker.team_agent_id.trim() != source_team
        || store.deleted_session_ids.contains(&blocker.id)
    {
        return false;
    }
    if context.session_owner(target).is_some() {
        return false;
    }
    if context.protects_shadow_id(&blocker.id) {
        return false;
    }
    let exempt: HashSet<String> = HashSet::from([blocker.id.clone()]);
    !archived_by_other_employee(store, target, &exempt)
        && !archived_by_other_employee(store, &blocker.id, &exempt)
}

// An employeeId on the session cannot prove that another desk is disposable.
pub fn reset_employee_turn_in_dir(
    data_dir: &Path,
    employee_id: &str,
    new_session_id: &str,
) -> Result<EmployeeRecord, String> {
    let employee_id = employee_id.trim();
    if employee_id.is_empty() {
        return Err("employeeId 不能为空".to_string());
    }
    let new_session_id = new_session_id.trim();
    if new_session_id.is_empty() {
        return Err("newSessionId 不能为空".to_string());
    }

    commit_turn(data_dir, employee_id, new_session_id, None, 0)
}

fn commit_turn(
    data_dir: &Path,
    employee_id: &str,
    new_session_id: &str,
    expected: Option<&str>,
    remaining_retries: usize,
) -> Result<EmployeeRecord, String> {
    let attempt: Result<Result<EmployeeRecord, String>, String> =
        modify_employees_store(data_dir, |store| {
            let mut dirty = false;
            let sessions = read_sessions_array(data_dir);
            if store
                .deleted_session_ids
                .iter()
                .any(|id| id == new_session_id)
                || store
                    .deleted_employee_ids
                    .iter()
                    .any(|id| id == employee_id)
                || sessions.iter().any(|s| {
                    s["id"] == new_session_id
                        && s["employeeId"].as_str().is_some_and(|id| id != employee_id)
                })
                || (expected.is_none()
                    && pending_turns()
                        .read()
                        .map_err(|e| e.to_string())?
                        .iter()
                        .any(|((root, id), sid)| {
                            root == data_dir && (id == employee_id || sid == new_session_id)
                        }))
            {
                return Ok((Err("Employee turn ownership changed".into()), dirty));
            }
            let requester = store
                .employees
                .iter()
                .find(|item| {
                    item.id == employee_id && !store.deleted_employee_ids.contains(&item.id)
                })
                .cloned();
            let source_team = requester
                .as_ref()
                .map(|item| item.team_agent_id.trim().to_string())
                .unwrap_or_default();
            let requester_active = requester
                .as_ref()
                .map(|item| item.active_session_id.trim().to_string())
                .unwrap_or_default();
            let context = ShadowHealContext::load(data_dir);
            if requester
                .as_ref()
                .is_some_and(|item| item.active_session_id.trim() != new_session_id)
            {
                let requester_session = requester
                    .as_ref()
                    .map(|item| item.active_session_id.trim())
                    .unwrap_or_default();
                let removed = heal_shadow_conflicts_for_active_session(
                    store,
                    requester_session,
                    employee_id,
                    &context,
                );
                if !removed.is_empty() {
                    ulog_info!(
                        "[employee-store] Removed {} auto-promoted shadow EmployeeRecord(s)",
                        removed.len()
                    );
                    dirty = true;
                }
            }
            if !source_team.is_empty()
                && !store.deleted_employee_ids.iter().any(|id| id == new_session_id)
                && !store.deleted_session_ids.iter().any(|id| id == new_session_id)
            {
                let blockers: Vec<&EmployeeRecord> = store
                    .employees
                    .iter()
                    .filter(|item| {
                        item.id != employee_id
                            && !store.deleted_employee_ids.contains(&item.id)
                            && (item.active_session_id.trim() == new_session_id
                                || item.id.trim() == new_session_id
                                || item.archived_session_ids.iter().any(|id| id == new_session_id))
                    })
                    .collect();
                if !blockers.is_empty() {
                    let safe = blockers.len() == 1
                        && blockers.iter().all(|item| {
                            is_safe_target_shadow_to_evict(
                                store,
                                item,
                                new_session_id,
                                &source_team,
                                &requester_active,
                                &context,
                            )
                        });
                    if !safe {
                        return Ok((Err("Employee session already bound".into()), dirty));
                    }
                    let evicted: HashSet<String> =
                        blockers.iter().map(|item| item.id.clone()).collect();
                    store.employees.retain(|item| !evicted.contains(&item.id));
                    for id in evicted {
                        if !store.deleted_employee_ids.contains(&id) {
                            store.deleted_employee_ids.push(id);
                        }
                    }
                    dirty = true;
                }
            }
            let source = store
                .employees
                .iter()
                .find(|item| item.id == employee_id)
                .map(|item| item.active_session_id.as_str());
            if store.employees.iter().any(|item| {
                (item.id != employee_id
                    && (item.active_session_id == new_session_id
                        || source == Some(item.active_session_id.as_str())))
                    || item
                        .archived_session_ids
                        .iter()
                        .any(|id| id == new_session_id)
            }) {
                return Ok((Err("Employee session already bound".into()), dirty));
            }
            let Some(emp) = store.employees.iter_mut().find(|e| e.id == employee_id) else {
                return Ok((Err(format!("未找到智能体 '{employee_id}'")), dirty));
            };

            if expected.is_some_and(|source| source != emp.active_session_id) {
                return Ok((Err("Employee turn superseded".into()), dirty));
            }
            if emp.active_session_id != new_session_id {
                let old_session_id = emp.active_session_id.clone();
                if !old_session_id.is_empty() && !emp.archived_session_ids.contains(&old_session_id)
                {
                    emp.archived_session_ids.push(old_session_id);
                }
                emp.active_session_id = new_session_id.to_string();
                emp.updated_at = now_rfc3339();
            }
            let updated = emp.clone();
            Ok((Ok(updated), true))
        });
    match attempt {
        Ok(outcome) => outcome,
        Err(error) => {
            if remaining_retries == 0 {
                return Err(error);
            }
            // The runtime already transitioned. Keep the reservation, release the
            // lock across a brief backoff, then reacquire the roster and revalidate
            // all ownership claims before retrying a failed write.
            std::thread::sleep(std::time::Duration::from_millis(10));
            commit_turn(
                data_dir,
                employee_id,
                new_session_id,
                expected,
                remaining_retries - 1,
            )
        }
    }
}

pub(crate) const AMBIGUOUS_SESSION: &str = "SESSION_OWNERSHIP_AMBIGUOUS";

/// Check only explicit live claims, without promoting sessions or repairing the roster.
pub(crate) fn has_multiple_active_owners(data_dir: &Path, session_id: &str) -> bool {
    let sid = session_id.trim();
    if sid.is_empty() {
        return false;
    }
    let Ok(_guard) = store_lock().read() else { return false };
    let Ok(raw) = read_file_with_retry(&data_dir.join(EMPLOYEES_FILENAME)) else { return false };
    let Some(store) = parse_store_file_lenient(strip_bom(&raw).trim()) else { return false };
    if store.deleted_session_ids.iter().any(|id| id == sid) {
        return false;
    }
    let mut owners = store.employees.iter().filter(|row| {
        row.active_session_id.trim() == sid
            && !row.id.trim().is_empty()
            && !store.deleted_employee_ids.contains(&row.id)
    });
    let Some(first) = owners.next() else { return false };
    owners.any(|row| row.id != first.id)
}

/// Missing bindings may use a historical fallback. Conflicts must stop dispatch.
pub(crate) fn checked_employee_session(
    data_dir: &Path,
    employee_id: &str,
) -> Result<Option<String>, String> {
    let employee_id = employee_id.trim();
    if employee_id.is_empty() {
        return Ok(None);
    }
    // Reject a pre-existing conflict before migration can perform incidental repairs.
    {
        let _guard = store_lock().read().map_err(|e| e.to_string())?;
        let store = read_store_file_unlocked(data_dir);
        let live = |row: &&EmployeeRecord| {
            !store.deleted_employee_ids.contains(&row.id)
                && !store.deleted_session_ids.contains(&row.active_session_id)
        };
        if let Some(owner) = store
            .employees
            .iter()
            .filter(live)
            .find(|row| row.id == employee_id)
        {
            if store.employees.iter().filter(live).any(|other| {
                other.id != owner.id
                    && other.active_session_id.trim() == owner.active_session_id.trim()
            }) {
                return Err(AMBIGUOUS_SESSION.into());
            }
        }
    }
    let rows = list_employees_in_dir(data_dir, None)?;
    let Some(employee) = rows.iter().find(|item| item.id == employee_id) else {
        return Ok(None);
    };
    let sid = employee.active_session_id.trim();
    if sid.is_empty() {
        return Ok(None);
    }
    if rows
        .iter()
        .filter(|row| row.active_session_id.trim() == sid)
        .nth(1)
        .is_some()
    {
        return Err(AMBIGUOUS_SESSION.into());
    }
    Ok(Some(sid.to_owned()))
}

/// Display-only callers have no fallback. Routing must use checked_employee_session.
pub fn resolve_employee_active_session_in_dir(
    data_dir: &Path,
    employee_id: &str,
) -> Option<String> {
    checked_employee_session(data_dir, employee_id)
        .ok()
        .flatten()
}

pub fn resolve_employee_active_session_id(employee_id: &str) -> Option<String> {
    let dir = default_data_dir().ok()?;
    resolve_employee_active_session_in_dir(&dir, employee_id)
}

// Unlike the migration reader, a projection must never repair or back up files.
fn deleted_employee_sessions_in_dir(data_dir: &Path) -> Result<Vec<String>, String> {
    let _guard = store_lock()
        .read()
        .map_err(|_| "[employee-store] Lock poisoned".to_string())?;
    let content = match read_file_with_retry(&data_dir.join(EMPLOYEES_FILENAME)) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    parse_store_file_lenient(strip_bom(&content).trim())
        .map(|store| store.deleted_session_ids)
        .ok_or_else(|| "[employee-store] Invalid roster".to_string())
}

#[tauri::command]
pub fn cmd_list_deleted_employee_sessions() -> Result<Vec<String>, String> {
    deleted_employee_sessions_in_dir(&default_data_dir()?)
}

#[tauri::command]
pub fn cmd_list_employees(team_agent_id: Option<String>) -> Result<Vec<EmployeeRecord>, String> {
    let dir = default_data_dir()?;
    list_employees_in_dir(&dir, team_agent_id.as_deref())
}

#[tauri::command]
pub fn cmd_create_employee(input: CreateEmployeeInput) -> Result<EmployeeRecord, String> {
    let dir = default_data_dir()?;
    create_employee_in_dir(&dir, input)
}

#[tauri::command]
pub fn cmd_update_employee(
    employee_id: String,
    patch: UpdateEmployeePatch,
) -> Result<EmployeeRecord, String> {
    let dir = default_data_dir()?;
    update_employee_in_dir(&dir, &employee_id, patch)
}

#[tauri::command]
pub async fn cmd_delete_employee(
    state: tauri::State<'_, crate::sidecar::ManagedSidecarManager>,
    employee_id: String,
) -> Result<(), String> {
    let dir = default_data_dir()?;
    let sidecars = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let removed_sessions = delete_employee_with_sessions_in_dir(&dir, &employee_id)?;
        for sid in removed_sessions {
            crate::sidecar::session_lifecycle::retire_session_writer_best_effort(&sidecars, &sid);
        }
        Ok(())
    })
    .await
    .map_err(|error| format!("Delete employee task failed: {error:?}"))?
}

#[tauri::command]
pub fn cmd_reset_employee_turn(
    employee_id: String,
    new_session_id: String,
) -> Result<EmployeeRecord, String> {
    let dir = default_data_dir()?;
    reset_employee_turn_in_dir(&dir, &employee_id, &new_session_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn published_turn_recovers_one_write_failure_without_overwriting_successor() {
        for successor in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path();
            let file = dir.join("employees.json");
            let mut roster = json!({"version":1,"employees":[{
                "id":"a","name":"desk","activeSessionId":"old","teamAgentId":"team",
                "createdAt":"a","updatedAt":"a"
            }]});
            fs::write(&file, roster.to_string()).unwrap();
            let turn = PublishedTurn::reserve_in(dir.to_owned(), "a".into(), "old", "next").unwrap();
            fs::write(dir.join("sessions.json"), json!([
                {"id":"old","agentDir":dir,"employeeId":"a"},
                {"id":"next","agentDir":dir,"employeeId":"a"}
            ]).to_string()).unwrap();
            if successor {
                roster["employees"][0]["activeSessionId"] = json!("later");
                fs::write(&file, roster.to_string()).unwrap();
                assert!(turn.commit("next").is_err());
                assert_eq!(fs::read_to_string(&file).unwrap(), roster.to_string());
            } else {
                FAIL_TURN_WRITE.with(|slot| slot.replace(Some(Box::new(|| {}))));
                turn.commit("next").unwrap();
                drop(turn);
                let rows = read_store_file_unlocked(dir).employees;
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].active_session_id, "next");
                assert_eq!(rows[0].archived_session_ids, ["old"]);
            }
        }
    }

    #[test]
    fn published_turn_rechecks_successor_after_failed_write() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let file = dir.join("employees.json");
        let mut roster = json!({"version":1,"employees":[{
            "id":"a","name":"desk","activeSessionId":"old","teamAgentId":"team",
            "createdAt":"a","updatedAt":"a"
        }]});
        fs::write(&file, roster.to_string()).unwrap();
        let turn = PublishedTurn::reserve_in(dir.to_owned(), "a".into(), "old", "next").unwrap();
        roster["employees"][0]["activeSessionId"] = json!("later");
        roster["employees"][0]["name"] = json!("changed");
        let path = file.clone();
        let successor = roster.to_string();
        FAIL_TURN_WRITE.with(|slot| {
            slot.replace(Some(Box::new(move || fs::write(path, successor).unwrap())));
        });
        assert_eq!(turn.commit("next").unwrap_err(), "Employee turn superseded");
        assert_eq!(fs::read_to_string(&file).unwrap(), roster.to_string());
    }

    #[test]
    fn published_turn_fences_scans_and_commits_only_the_reserved_target() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let roster = json!({"version":1,"employees":[{
            "id":"a","name":"desk","activeSessionId":"old","teamAgentId":"team",
            "createdAt":"a","updatedAt":"a"
        }]});
        fs::write(dir.join("employees.json"), roster.to_string()).unwrap();
        let reserve = || PublishedTurn::reserve_in(dir.to_owned(), "a".into(), "old", "next");
        let pending = reserve().unwrap();
        assert!(reserve().is_err());
        assert!(pending.commit("different").is_err());
        drop(pending);
        let pending = reserve().unwrap();
        fs::write(
            dir.join("projects.json"),
            json!([{"id":"team","agentId":"team","path":dir}]).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("sessions.json"),
            json!([
                {"id":"old","agentDir":dir,"employeeId":"a"},
                {"id":"next","agentDir":dir,"title":"New Chat"}
            ])
            .to_string(),
        )
        .unwrap();
        assert_eq!(ensure_migrated_in_dir(dir).unwrap(), 0);
        let before = std::thread::scope(|scope| {
            let reader = scope.spawn(|| list_employees_in_dir(dir, None).unwrap());
            assert!(reserve().is_err());
            reader.join().unwrap()
        });
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].active_session_id, "old");
        pending.commit("next").unwrap();
        drop(pending);
        let after = list_employees_in_dir(dir, None).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].active_session_id, "next");
        assert_eq!(after[0].archived_session_ids, ["old"]);
        let patch = UpdateEmployeePatch {
            name: Some("manual".into()),
            ..Default::default()
        };
        update_employee_in_dir(dir, "a", patch).unwrap();
        for _ in 0..2 {
            let fresh = list_employees_in_dir(dir, None).unwrap();
            assert_eq!(fresh.len(), 1);
            assert_eq!(fresh[0].id, "a");
            assert_eq!(fresh[0].name, "manual");
            assert_eq!(fresh[0].archived_session_ids, ["old"]);
            assert_eq!(
                resolve_employee_active_session_in_dir(dir, "a").as_deref(),
                Some("next")
            );
            assert_eq!(resolve_employee_active_session_in_dir(dir, "next"), None);
        }
    }

    #[test]
    fn coordinator_guardrails_are_optional_and_canonical() {
        let mut value = json!({"id":"e","teamAgentId":"team","name":"Lead","activeSessionId":"s","createdAt":"x","updatedAt":"x"});
        for input in [None, Some(json!({"noWaitDispatch":false})), Some(json!({"forbidDirectCodeWrites":true}))] {
            if let Some(policy) = input { value["coordinatorGuardrails"] = policy; }
            let employee: EmployeeRecord = serde_json::from_value(value.clone()).unwrap();
            let saved = serde_json::to_value(employee).unwrap();
            assert!(saved.get("coordinator_guardrails").is_none());
            if value["coordinatorGuardrails"]["forbidDirectCodeWrites"] == true {
                assert_eq!(saved["coordinatorGuardrails"], json!({"forbidDirectCodeWrites":true}));
            } else {
                assert!(saved.get("coordinatorGuardrails").is_none());
            }
        }
    }

    #[test]
    fn crud_and_reset_turn_preserve_identity_and_archive_chain() {
        let dir = tempfile::tempdir().unwrap();
        let created = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-1".to_string()),
                team_agent_id: "team-alpha".to_string(),
                name: "员工一号".to_string(),
                role_title: Some("前端开发".to_string()),
                default_target: Some(EmployeeDefaultTarget {
                    runtime: Some("antigravity".to_string()),
                    provider_id: Some("antigravity-cli".to_string()),
                    model: Some("gemini-4-neon".to_string()),
                    reasoning_effort: Some("medium".to_string()),
                    ..Default::default()
                }),
                permission_mode: Some("auto".to_string()),
                coordinator_guardrails: Some(CoordinatorGuardrails { forbid_direct_code_writes: true, no_wait_dispatch: false }),
                workdir_id: Some("repo-main".to_string()),
                active_session_id: "sess-turn-1".to_string(),
            },
        )
        .unwrap();

        assert_eq!(created.id, "emp-1");
        assert_eq!(created.active_session_id, "sess-turn-1");
        assert!(created.archived_session_ids.is_empty());

        let updated = update_employee_in_dir(
            dir.path(),
            "emp-1",
            UpdateEmployeePatch {
                name: Some("员工一号（资深）".to_string()),
                role_title: Some(Some("全栈工程师".to_string())),
                default_target: None,
                permission_mode: Some(Some("fullAgency".to_string())),
                coordinator_guardrails: None,
                workdir_id: Some(Some("repo-hub".to_string())),
                active_session_id: None,
            },
        )
        .unwrap();
        assert_eq!(updated.name, "员工一号（资深）");
        assert_eq!(updated.role_title.as_deref(), Some("全栈工程师"));
        assert_eq!(updated.permission_mode.as_deref(), Some("fullAgency"));
        assert_eq!(updated.workdir_id.as_deref(), Some("repo-hub"));
        assert!(updated.coordinator_guardrails.unwrap().forbid_direct_code_writes);
        let cleared = update_employee_in_dir(
            dir.path(), "emp-1",
            serde_json::from_value(json!({"coordinatorGuardrails":{"forbidDirectCodeWrites":false}})).unwrap(),
        ).unwrap();
        assert!(cleared.coordinator_guardrails.is_none());
        assert_eq!(
            updated
                .default_target
                .as_ref()
                .and_then(|t| t.model.as_deref()),
            Some("gemini-4-neon")
        );

        let reset1 = reset_employee_turn_in_dir(dir.path(), "emp-1", "sess-turn-2").unwrap();
        assert_eq!(reset1.id, "emp-1");
        assert_eq!(reset1.name, "员工一号（资深）");
        assert_eq!(reset1.role_title.as_deref(), Some("全栈工程师"));
        assert_eq!(reset1.permission_mode.as_deref(), Some("fullAgency"));
        assert_eq!(reset1.active_session_id, "sess-turn-2");
        assert_eq!(reset1.archived_session_ids, vec!["sess-turn-1"]);

        let reset2 = reset_employee_turn_in_dir(dir.path(), "emp-1", "sess-turn-3").unwrap();
        assert_eq!(reset2.active_session_id, "sess-turn-3");
        assert_eq!(
            reset2.archived_session_ids,
            vec!["sess-turn-1", "sess-turn-2"]
        );

        let listed = list_employees_in_dir(dir.path(), Some("team-alpha")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "emp-1");

        delete_employee_in_dir(dir.path(), "emp-1").unwrap();
        assert!(list_employees_in_dir(dir.path(), None).unwrap().is_empty());
    }

    #[test]
    fn restored_group_does_not_follow_private_employee_reset() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let channel = root.join("agents/t/channels/ch1");
        fs::create_dir_all(&channel).unwrap();
        fs::write(root.join("config.json"), json!({"agents":[{"id":"t","channels":[{
            "id":"ch1","platform":"openclaw:wecom-openclaw-plugin","enabled":true,
            "boundEmployeeId":"leader","defaultSessionId":"old"
        }]}]}).to_string()).unwrap();
        fs::write(channel.join("state.json"), json!({"activeSessions":[
            {"sourceType":"private","sessionId":"current","sessionKey":"agent:t:openclaw:wecom:private:p"},
            {"sourceType":"group","sessionId":"g","sessionKey":"agent:t:openclaw:wecom:group:a"}
        ]}).to_string()).unwrap();
        let origin = json!({"kind":"agent-channel","surface":"channel_message"});
        fs::write(root.join("sessions.json"), json!([
            {"id":"current","agentId":"t","origin":origin},
            {"id":"g","agentId":"t","origin":origin}
        ]).to_string()).unwrap();
        let raw = json!({"version":1,"employees":[
            {"id":"leader","teamAgentId":"t","name":"Lead","activeSessionId":"current",
             "archivedSessionIds":["old"],"createdAt":"a","updatedAt":"b"},
            {"id":"g","teamAgentId":"t","name":"Chat","activeSessionId":"g",
             "archivedSessionIds":[],"createdAt":"a","updatedAt":"b"}
        ]}).to_string();
        fs::write(root.join("employees.json"), &raw).unwrap();
        for _ in 0..2 {
            let roster = list_employees_in_dir(root, None).unwrap();
            assert_eq!(roster.len(), 1);
            assert_eq!(roster[0].id, "leader");
            let label = crate::im::agent_channel::group_employee_label_in_dir(root, "t", "ch1").unwrap();
            assert_eq!(serde_json::from_str::<Value>(&label).unwrap(), json!({"name":"Lead","role":null}));
            assert!(crate::im::agent_channel::group_employee_label_in_dir(root, "other", "ch1").is_none());
            assert_eq!(crate::im::config_store::resolve_channel_target_session_id_with_store(
                root, Some("leader"), Some("old")).as_deref(), Some("current"));
            assert_eq!(fs::read_to_string(root.join("employees.json")).unwrap(), raw);
        }
    }

    #[test]
    fn im_group_history_is_not_an_employee() {
        let dir = tempfile::tempdir().unwrap();
        let origin = json!({"kind":"agent-channel","surface":"channel_message"});
        let sessions = json!([
            {"id":"dm","agentId":"t","source":"wecom_private","origin":origin},
            {"id":"g","agentId":"t","source":"wecom_group","origin":origin},
            {"id":"g2","agentId":"t","origin":{"kind":"agent-channel","surface":"channel_message","imGroup":true}}
        ]);
        fs::write(dir.path().join("sessions.json"), sessions.to_string()).unwrap();
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 1);
        let employees = list_employees_in_dir(dir.path(), None).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "dm");
        assert_eq!(read_sessions_array(dir.path()), sessions.as_array().unwrap().clone());
    }

    #[test]
    fn ensure_migrated_promotes_active_sessions_idempotently_and_skips_automation() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-1",
                    "agentId": "agent-team-1",
                    "name": "AgenTeam",
                    "path": "/work/agenteam"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-lead",
                    "agentDir": "/work/agenteam",
                    "title": "项目负责人",
                    "createdAt": "2026-12-01T10:00:00Z",
                    "lastActiveAt": "2026-12-06T09:00:00Z"
                },
                {
                    "id": "sess-cron-run",
                    "agentDir": "/work/agenteam",
                    "title": "定时巡检",
                    "cronTaskId": "cron-123",
                    "createdAt": "2026-12-06T08:00:00Z"
                },
                {
                    "id": "sess-maint",
                    "agentDir": "/work/agenteam",
                    "title": "记忆更新",
                    "systemMaintenanceKind": "memory_auto_update",
                    "createdAt": "2026-12-06T08:30:00Z"
                },
                {
                    "id": "sess-hidden",
                    "agentDir": "/work/agenteam",
                    "title": "隐藏会话",
                    "hidden": true
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let first = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(first, 1);

        let employees = list_employees_in_dir(dir.path(), Some("agent-team-1")).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "sess-lead");
        assert_eq!(employees[0].active_session_id, "sess-lead");
        assert_eq!(employees[0].name, "项目负责人");
        assert_eq!(employees[0].created_at, "2026-12-01T10:00:00Z");

        // Customize promoted employee and reset turn — re-running migration must NOT overwrite or re-promote old turn.
        update_employee_in_dir(
            dir.path(),
            "sess-lead",
            UpdateEmployeePatch {
                name: Some("总控负责人".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        reset_employee_turn_in_dir(dir.path(), "sess-lead", "sess-lead-v2").unwrap();

        let second = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(second, 0);

        let after = list_employees_in_dir(dir.path(), Some("agent-team-1")).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].name, "总控负责人");
        assert_eq!(after[0].active_session_id, "sess-lead-v2");
        assert_eq!(after[0].archived_session_ids, vec!["sess-lead"]);
    }

    #[test]
    fn im_bound_employee_resolves_new_active_session_after_turn_reset() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-im".to_string()),
                team_agent_id: "agent-team-1".to_string(),
                name: "微信值守员工".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-im-1".to_string(),
            },
        )
        .unwrap();

        assert_eq!(
            crate::im::config_store::resolve_channel_target_session_id_with_store(
                dir.path(),
                Some("emp-im"),
                Some("sess-fallback"),
            )
            .as_deref(),
            Some("sess-im-1")
        );

        reset_employee_turn_in_dir(dir.path(), "emp-im", "sess-im-2").unwrap();

        assert_eq!(
            crate::im::config_store::resolve_channel_target_session_id_with_store(
                dir.path(),
                Some("emp-im"),
                Some("sess-fallback"),
            )
            .as_deref(),
            Some("sess-im-2")
        );

        // Without boundEmployeeId, falls back seamlessly to defaultSessionId.
        assert_eq!(
            crate::im::config_store::resolve_channel_target_session_id_with_store(
                dir.path(),
                None,
                Some("sess-fallback"),
            )
            .as_deref(),
            Some("sess-fallback")
        );
    }

    #[test]
    fn corrupt_employees_json_recovers_safely() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(EMPLOYEES_FILENAME), "{corrupt-json").unwrap();
        let list = list_employees_in_dir(dir.path(), None).unwrap();
        assert!(list.is_empty());
        assert!(dir.path().join("employees.json.corrupt").exists());
    }

    #[test]
    fn ensure_migrated_promotes_ordinary_sessions_with_crontaskid_and_backfills_existing_store() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string(&serde_json::json!([
                {
                    "id": "proj-1",
                    "agentId": "agent-team-1",
                    "name": "AgenTeam",
                    "path": "/work/agenteam"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // Pre-seed an existing employees.json (simulating a machine that already migrated on v0.8.0
        // before this fix, where the two sessions with attached cronTaskId were previously skipped).
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("sess-existing".to_string()),
                team_agent_id: "agent-team-1".to_string(),
                name: "已有员工".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-existing".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string(&serde_json::json!([
                {
                    "id": "sess-existing",
                    "agentDir": "/work/agenteam",
                    "title": "已有员工",
                    "origin": { "kind": "desktop", "surface": "new_chat_button" }
                },
                {
                    "id": "sess-im-lead",
                    "agentDir": "/work/agenteam",
                    "title": "项目负责人",
                    "origin": { "kind": "agent-channel", "surface": "channel_message" },
                    "source": "openclaw-weixin_private",
                    "cronTaskId": "e2c78b00-attached"
                },
                {
                    "id": "sess-desktop-emp6",
                    "agentDir": "/work/agenteam",
                    "title": "Gemini 员工六号",
                    "origin": { "kind": "desktop", "surface": "launcher_input" },
                    "cronTaskId": "41e89bf6-attached"
                },
                {
                    "id": "sess-true-auto",
                    "agentDir": "/work/agenteam",
                    "title": "真正自动化任务",
                    "origin": { "kind": "automation", "surface": "task_run" },
                    "cronTaskId": "auto-task-1"
                },
                {
                    "id": "sess-legacy-cron",
                    "agentDir": "/work/agenteam",
                    "title": "旧版定时任务",
                    "cronTaskId": "legacy-task-1"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 2);

        let employees = list_employees_in_dir(dir.path(), Some("agent-team-1")).unwrap();
        let ids: HashSet<&str> = employees.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(employees.len(), 3);
        assert!(ids.contains("sess-existing"));
        assert!(ids.contains("sess-im-lead"));
        assert!(ids.contains("sess-desktop-emp6"));
        assert!(!ids.contains("sess-true-auto"));
        assert!(!ids.contains("sess-legacy-cron"));

        // Second run is idempotent.
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
    }

    #[test]
    fn create_employee_generates_session_id_when_omitted_and_persists_antigravity_target() {
        let dir = tempfile::tempdir().unwrap();
        let input: CreateEmployeeInput = serde_json::from_value(json!({
            "teamAgentId": "team-agy",
            "name": "项目负责人",
            "roleTitle": "负责人",
            "defaultTarget": {
                "runtime": "antigravity",
                "providerId": "antigravity-cli",
                "model": "gemini-4-neon",
                "reasoningEffort": "medium"
            },
            "permissionMode": "auto"
        }))
        .unwrap();

        let created = create_employee_in_dir(dir.path(), input).unwrap();
        assert!(!created.active_session_id.is_empty());
        assert_eq!(
            created.default_target.as_ref().and_then(|t| t.runtime.as_deref()),
            Some("antigravity")
        );
        assert_eq!(
            created.default_target.as_ref().and_then(|t| t.provider_id.as_deref()),
            Some("antigravity-cli")
        );
        assert_eq!(
            created.default_target.as_ref().and_then(|t| t.model.as_deref()),
            Some("gemini-4-neon")
        );
    }

    #[test]
    fn ensure_migrated_heals_stale_employee_name_from_user_renamed_session_without_rolling_back_newer_roster_edits() {
        let dir = tempfile::tempdir().unwrap();
        // Seed an employee whose name drifted behind a user-renamed session (v0.8.3 bug),
        // and another employee whose name was explicitly updated in the roster more recently.
        let seeded = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![
                EmployeeRecord {
                    id: "sess-butler".to_string(),
                    team_agent_id: "team-1".to_string(),
                    name: "邮箱管家身份确认与报到".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-butler".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-08T10:45:13.194Z".to_string(),
                    updated_at: "2026-12-08T10:45:23.511Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "sess-roster".to_string(),
                    team_agent_id: "team-1".to_string(),
                    name: "名册最新命名".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-roster".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-08T08:00:00.000Z".to_string(),
                    updated_at: "2026-12-08T12:00:00.000Z".to_string(),
                    extra: Map::new(),
                },
            ],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&seeded).unwrap(),
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string(&serde_json::json!([
                {
                    "id": "sess-butler",
                    "agentDir": "/work/butlers",
                    "title": "邮箱管家",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-08T10:45:23.511Z"
                },
                {
                    "id": "sess-roster",
                    "agentDir": "/work/butlers",
                    "title": "旧会话标题",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-08T09:00:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let list = list_employees_in_dir(dir.path(), Some("team-1")).unwrap();
        let butler = list.iter().find(|e| e.id == "sess-butler").unwrap();
        let roster = list.iter().find(|e| e.id == "sess-roster").unwrap();
        assert_eq!(butler.name, "邮箱管家");
        assert_eq!(roster.name, "名册最新命名");
    }

    #[test]
    fn create_and_update_reject_duplicate_name_within_same_team_but_allow_cross_team() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-a".to_string()),
                team_agent_id: "team-1".to_string(),
                name: "Claude 顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-a".to_string(),
            },
        )
        .unwrap();

        // Same team, normalized duplicate (extra spaces + lowercase) must fail.
        let dup_err = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-b".to_string()),
                team_agent_id: "team-1".to_string(),
                name: "  claude   顾问 ".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-b".to_string(),
            },
        )
        .unwrap_err();
        assert!(dup_err.contains("当前团队已存在同名智能体"));

        // Different team with identical name is allowed.
        let cross_team = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-other-team".to_string()),
                team_agent_id: "team-2".to_string(),
                name: "Claude 顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-other".to_string(),
            },
        )
        .unwrap();
        assert_eq!(cross_team.name, "Claude 顾问");

        // Second distinct employee in team-1 cannot be renamed to collide with emp-a.
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-c".to_string()),
                team_agent_id: "team-1".to_string(),
                name: "GPT 顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-c".to_string(),
            },
        )
        .unwrap();
        let rename_err = update_employee_in_dir(
            dir.path(),
            "emp-c",
            UpdateEmployeePatch {
                name: Some("CLAUDE 顾问".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(rename_err.contains("当前团队已存在同名智能体"));

        // Renaming self (case/spacing tweak) succeeds.
        let self_rename = update_employee_in_dir(
            dir.path(),
            "emp-a",
            UpdateEmployeePatch {
                name: Some("claude 顾问".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(self_rename.name, "claude 顾问");
    }

    #[test]
    fn read_store_accepts_ts_schema_version_format_without_corrupt_reset() {
        let dir = tempfile::tempdir().unwrap();
        // Simulate file written by legacy TS employee-store (`schemaVersion: 1`, no `version`).
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&json!({
                "schemaVersion": 1,
                "employees": [
                    {
                        "id": "emp-gemini-2",
                        "teamAgentId": "team-1",
                        "name": "Gemini 员工二号",
                        "activeSessionId": "sess-new",
                        "archivedSessionIds": ["sess-old"],
                        "createdAt": "2026-12-10T00:00:00Z",
                        "updatedAt": "2026-12-12T00:00:00Z"
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-old",
                    "agentId": "team-1",
                    "title": "Gemini 员工二号",
                    "employeeId": "emp-gemini-2"
                },
                {
                    "id": "sess-new",
                    "agentId": "team-1",
                    "title": "Gemini 员工二号",
                    "employeeId": "emp-gemini-2"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let listed = list_employees_in_dir(dir.path(), Some("team-1")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "emp-gemini-2");
        assert_eq!(listed[0].active_session_id, "sess-new");
        assert_eq!(listed[0].archived_session_ids, vec!["sess-old"]);
        assert!(!dir.path().join("employees.json.corrupt").exists());
    }

    #[test]
    fn ensure_migrated_disambiguates_duplicate_promoted_session_titles_and_skips_bound_sessions() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-1".to_string()),
                team_agent_id: "team-1".to_string(),
                name: "新对话".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-1",
                    "agentId": "team-1",
                    "title": "新对话",
                    "employeeId": "emp-1"
                },
                {
                    "id": "sess-1-rotated-untracked",
                    "agentId": "team-1",
                    "title": "新对话",
                    "employeeId": "emp-1"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-1",
                    "title": "新对话"
                },
                {
                    "id": "sess-3",
                    "agentId": "team-1",
                    "title": "新对话"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 2);

        let listed = list_employees_in_dir(dir.path(), Some("team-1")).unwrap();
        assert_eq!(listed.len(), 3);
        let names: Vec<&str> = listed.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["新对话", "新对话 (2)", "新对话 (3)"]);
        assert!(!listed.iter().any(|e| e.id == "sess-1-rotated-untracked"));
    }

    #[test]
    fn ensure_migrated_deduplicates_legacy_duplicate_names_idempotently_keeping_most_recent() {
        let dir = tempfile::tempdir().unwrap();
        let seeded = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![
                EmployeeRecord {
                    id: "emp-older".to_string(),
                    team_agent_id: "team-1".to_string(),
                    name: "Claude 顾问".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-older".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-08T08:00:00Z".to_string(),
                    updated_at: "2026-12-08T09:00:00Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "emp-newest".to_string(),
                    team_agent_id: "team-1".to_string(),
                    name: "Claude 顾问".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-newest".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-09T08:00:00Z".to_string(),
                    updated_at: "2026-12-12T10:00:00Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "emp-oldest".to_string(),
                    team_agent_id: "team-1".to_string(),
                    name: "claude   顾问".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-oldest".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-07T08:00:00Z".to_string(),
                    updated_at: "2026-12-08T09:00:00Z".to_string(),
                    extra: Map::new(),
                },
            ],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&seeded).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                { "id": "sess-older", "agentId": "team-1", "title": "Claude 顾问" },
                { "id": "sess-newest", "agentId": "team-1", "title": "Claude 顾问" },
                { "id": "sess-oldest", "agentId": "team-1", "title": "claude   顾问" }
            ]))
            .unwrap(),
        )
        .unwrap();

        let listed = list_employees_in_dir(dir.path(), Some("team-1")).unwrap();
        assert_eq!(listed.len(), 3);
        let by_id: HashMap<&str, &str> = listed
            .iter()
            .map(|e| (e.id.as_str(), e.name.as_str()))
            .collect();
        assert_eq!(by_id.get("emp-newest"), Some(&"Claude 顾问"));
        assert_eq!(by_id.get("emp-older"), Some(&"Claude 顾问 (2)"));
        assert_eq!(by_id.get("emp-oldest"), Some(&"claude   顾问 (3)"));

        // Verify sessions.json titles were synced too.
        let sessions_after = read_sessions_array(dir.path());
        let sess_older_title = sessions_after
            .iter()
            .find(|s| s.get("id").and_then(Value::as_str) == Some("sess-older"))
            .and_then(|s| s.get("title").and_then(Value::as_str));
        assert_eq!(sess_older_title, Some("Claude 顾问 (2)"));

        // Second pass must be strictly idempotent (zero extra writes).
        let raw_before = fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap();
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
        let raw_after = fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap();
        assert_eq!(raw_before, raw_after);
    }

    #[test]
    fn tombstone_session_removes_bound_employee_and_blocks_migration_resurrection() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string(&json!([
                {
                    "id": "sess-ghost",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "旧 Claude 顾问",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-keep",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "新 Claude 顾问",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let before = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(before.len(), 2);

        let removed_emp = tombstone_session_in_dir(dir.path(), "sess-ghost").unwrap();
        assert!(removed_emp);
        assert!(is_session_deleted_in_dir(dir.path(), "sess-ghost"));
        assert!(is_employee_deleted_in_dir(dir.path(), "sess-ghost"));
        assert!(resolve_employee_active_session_in_dir(dir.path(), "sess-ghost").is_none());

        // Even if sessions.json still contains the stale row, migration must never resurrect it.
        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 0);
        let after = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "sess-keep");
    }

    #[test]
    fn reassigned_without_agent_id_survives_two_migrations() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let project = json!({"id":"project","agentId":"team","path":"/work"});
        let other = json!({"id":"other","agentId":"different","path":"/work/"});
        let session = json!({"id":"shared","employeeId":"a","agentDir":"/work/","title":"B"});
        let raw = json!({"employees":[{"id":"b","teamAgentId":"team","name":"B",
            "activeSessionId":"shared","createdAt":"t","updatedAt":"t"}],
            "deletedSessionIds":["shared"],"deletedEmployeeIds":["a"]});
        std::fs::write(root.join(EMPLOYEES_FILENAME), raw.to_string()).unwrap();
        let read = |projects: Value, sessions: Value| {
            std::fs::write(root.join("projects.json"), projects.to_string()).unwrap();
            std::fs::write(root.join("sessions.json"), sessions.to_string()).unwrap();
            list_employees_in_dir(root, None).unwrap()
        };
        for _ in 0..2 {
            assert_eq!(read(json!([project]), json!([session]))[0].id, "b");
            assert_eq!(read_store_file_unlocked(root).employees[0].id, "b");
        }
        let mut explicit = session.clone();
        explicit["agentId"] = json!("project");
        assert_eq!(read(json!([project]), json!([explicit]))[0].id, "b");
        assert!(read(json!([project, other]), json!([explicit])).is_empty());
        assert!(read(json!([project, other]), json!([session])).is_empty());
        assert!(read(json!([other]), json!([session])).is_empty());
        assert!(read(json!([project]), json!([session, session])).is_empty());
        for value in [json!(null), json!(""), json!(1), json!("different")] {
            let mut invalid = session.clone();
            invalid["agentId"] = value;
            assert!(read(json!([project]), json!([invalid])).is_empty());
        }
        let disk = read_store_file_unlocked(root);
        assert_eq!(disk.employees[0].id, "b");
        assert_eq!(disk.deleted_session_ids, vec!["shared"]);
    }

    #[test]
    fn existing_marker_requires_proof_of_another_deleted_owner() {
        let dir = tempfile::tempdir().unwrap();
        let cases = ["shared", "direct", "foreign", "unknown", "retired"];
        let employees: Vec<_> = cases.iter().map(|id| json!({
            "id":format!("desk-{id}"),"teamAgentId":"project","name":id,
            "activeSessionId":id,"createdAt":"t","updatedAt":"t"
        })).collect();
        let sessions: Vec<_> = cases.iter().map(|id| json!({
            "id":id,"agentDir":"/work","agentId":if *id=="foreign" {"other"} else {"team"},
            "employeeId":match *id {"direct"=>"desk-direct","unknown"=>"",_=>"old"}
        })).collect();
        for (file, value) in [
            ("projects.json", json!([{"id":"project","agentId":"team","path":"/work"}])),
            ("sessions.json", json!(sessions)),
            (EMPLOYEES_FILENAME, json!({"employees":employees, "deletedSessionIds":cases,
                "deletedEmployeeIds":["old","desk-retired"]})),
        ] {
            std::fs::write(dir.path().join(file), value.to_string()).unwrap();
        }
        for _ in 0..2 {
            let visible = list_employees_in_dir(dir.path(), None).unwrap();
            assert_eq!(visible.len(), 1);
            assert_eq!(visible[0].id, "desk-shared");
        }
        assert_eq!(deleted_employee_sessions_in_dir(dir.path()).unwrap().len(), 5);
    }

    #[test]
    fn deleted_sessions_projection_is_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(EMPLOYEES_FILENAME);
        assert!(deleted_employee_sessions_in_dir(dir.path()).unwrap().is_empty());
        assert!(!file.exists());
        let raw = r#"{"employees":[],"deletedSessionIds":["old"],"deletedEmployeeIds":["desk"]}"#;
        std::fs::write(&file, raw).unwrap();
        assert_eq!(deleted_employee_sessions_in_dir(dir.path()).unwrap(), vec!["old"]);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), raw);
        std::fs::write(&file, "{").unwrap();
        assert!(deleted_employee_sessions_in_dir(dir.path()).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn deleting_desk_preserves_another_active_session() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = read_store_file_unlocked(dir.path());
        store.employees = serde_json::from_value(json!([
            {"id":"a","teamAgentId":"team","name":"A","activeSessionId":"old",
             "archivedSessionIds":["shared","past"],"createdAt":"t","updatedAt":"t"},
            {"id":"b","teamAgentId":"team","name":"B","activeSessionId":"shared",
             "archivedSessionIds":[],"createdAt":"t","updatedAt":"t"}
        ])).unwrap();
        write_store_file_unlocked(dir.path(), &store).unwrap();
        let removed = delete_employee_with_sessions_in_dir(dir.path(), "a").unwrap();
        assert_eq!(removed, vec!["old", "past"]);
        assert_eq!(read_store_file_unlocked(dir.path()).deleted_session_ids, removed);
    }

    #[test]
    fn delete_employee_records_tombstones_for_active_and_archived_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let created = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-del".to_string()),
                team_agent_id: "team-alpha".to_string(),
                name: "临时顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();
        reset_employee_turn_in_dir(dir.path(), &created.id, "sess-2").unwrap();

        let removed_sessions = delete_employee_with_sessions_in_dir(dir.path(), "emp-del").unwrap();
        assert_eq!(removed_sessions, vec!["sess-2".to_string(), "sess-1".to_string()]);
        assert!(is_employee_deleted_in_dir(dir.path(), "emp-del"));
        assert!(is_session_deleted_in_dir(dir.path(), "sess-1"));
        assert!(is_session_deleted_in_dir(dir.path(), "sess-2"));
        assert!(list_employees_in_dir(dir.path(), Some("team-alpha")).unwrap().is_empty());
    }

    #[test]
    fn tombstone_archived_session_keeps_active_employee_intact() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-keep".to_string()),
                team_agent_id: "team-alpha".to_string(),
                name: "常驻顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-old".to_string(),
            },
        )
        .unwrap();
        reset_employee_turn_in_dir(dir.path(), "emp-keep", "sess-new").unwrap();

        let removed_emp = tombstone_session_in_dir(dir.path(), "sess-old").unwrap();
        assert!(!removed_emp);
        assert!(is_session_deleted_in_dir(dir.path(), "sess-old"));
        assert!(!is_employee_deleted_in_dir(dir.path(), "emp-keep"));
        let remaining = list_employees_in_dir(dir.path(), Some("team-alpha")).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].active_session_id, "sess-new");
        assert!(remaining[0].archived_session_ids.is_empty());
    }

    #[test]
    fn continuation_rebinds_bound_employee_instead_of_promoting() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-gpt".to_string()),
                team_agent_id: "team-advisory".to_string(),
                name: "GPT 高级顾问".to_string(),
                role_title: Some("首席架构顾问".to_string()),
                default_target: Some(
                    serde_json::from_value(serde_json::json!({"runtime":"codex","model":"pinned"}))
                        .unwrap(),
                ),
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "GPT 高级顾问",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "runtime": "antigravity", "model": "temporary",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "GPT 高级顾问",
                    "titleSource": "user",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 0);

        let employees = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(employees.len(), 1);
        let target = employees[0].default_target.as_ref().unwrap();
        assert_eq!(target.model.as_deref(), Some("pinned"));
        assert_eq!(target.runtime.as_deref(), Some("codex"));
        assert_eq!(employees[0].id, "emp-gpt");
        assert_eq!(employees[0].name, "GPT 高级顾问");
        assert_eq!(employees[0].role_title.as_deref(), Some("首席架构顾问"));
        assert_eq!(employees[0].active_session_id, "sess-2");
        assert_eq!(employees[0].archived_session_ids, vec!["sess-1".to_string()]);
        assert!(!is_employee_deleted_in_dir(dir.path(), "sess-2"));
        assert!(!is_session_deleted_in_dir(dir.path(), "sess-2"));

        let sessions: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("sessions.json")).unwrap())
                .unwrap();
        assert_eq!(sessions[1]["title"].as_str(), Some("GPT 高级顾问"));
    }

    #[test]
    fn repairs_already_promoted_continuation_duplicate() {
        let dir = tempfile::tempdir().unwrap();
        let corrupt_store = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![
                EmployeeRecord {
                    id: "emp-1".to_string(),
                    team_agent_id: "team-advisory".to_string(),
                    name: "GPT 高级顾问".to_string(),
                    role_title: Some("战略顾问".to_string()),
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-1".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-12T09:00:00.000Z".to_string(),
                    updated_at: "2026-12-12T09:00:00.000Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "sess-2".to_string(),
                    team_agent_id: "team-advisory".to_string(),
                    name: "GPT 高级顾问 (2)".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-2".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-12T10:05:00.000Z".to_string(),
                    updated_at: "2026-12-12T10:05:00.000Z".to_string(),
                    extra: Map::new(),
                },
            ],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&corrupt_store).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "GPT 高级顾问",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "GPT 高级顾问 (2)",
                    "titleSource": "user",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let employees = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "emp-1");
        assert_eq!(employees[0].name, "GPT 高级顾问");
        assert_eq!(employees[0].role_title.as_deref(), Some("战略顾问"));
        assert_eq!(employees[0].active_session_id, "sess-2");
        assert_eq!(employees[0].archived_session_ids, vec!["sess-1".to_string()]);
        // Critical: no tombstone may be written for the removed duplicate `sess-2`.
        assert!(!is_employee_deleted_in_dir(dir.path(), "sess-2"));
        assert!(!is_session_deleted_in_dir(dir.path(), "sess-2"));

        let sessions: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("sessions.json")).unwrap())
                .unwrap();
        assert_eq!(sessions[1]["title"].as_str(), Some("GPT 高级顾问"));
    }

    #[test]
    fn continuation_of_unbound_session_is_promoted_normally() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-orphan-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "独立会话",
                    "titleSource": "auto",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-orphan-2",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "独立会话",
                    "titleSource": "auto",
                    "continuationOf": {
                        "sessionId": "sess-orphan-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 1);

        let employees = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "sess-orphan-2");
        assert_eq!(employees[0].active_session_id, "sess-orphan-2");
        assert_eq!(employees[0].name, "独立会话");
    }

    #[test]
    fn continuation_chain_multi_hop_rebinds_only_the_tail_owner() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-chain".to_string()),
                team_agent_id: "team-advisory".to_string(),
                name: "多段顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "多段顾问",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "多段顾问",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                },
                {
                    "id": "sess-3",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "多段顾问",
                    "continuationOf": {
                        "sessionId": "sess-2",
                        "at": "2026-12-12T10:10:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:10:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let employees = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "emp-chain");
        assert_eq!(employees[0].name, "多段顾问");
        assert_eq!(employees[0].active_session_id, "sess-3");
        assert!(employees[0].archived_session_ids.contains(&"sess-1".to_string()));
        assert!(employees[0].archived_session_ids.contains(&"sess-2".to_string()));
        assert!(!employees[0].archived_session_ids.contains(&"sess-3".to_string()));
    }

    #[test]
    fn continuation_migration_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-idem".to_string()),
                team_agent_id: "team-advisory".to_string(),
                name: "幂等顾问".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "幂等顾问",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "幂等顾问",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        ensure_migrated_in_dir(dir.path()).unwrap();
        let after_first = fs::read(dir.path().join(EMPLOYEES_FILENAME)).unwrap();

        let promoted_second = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted_second, 0);
        let after_second = fs::read(dir.path().join(EMPLOYEES_FILENAME)).unwrap();
        assert_eq!(after_first, after_second);
    }

    #[test]
    fn user_renamed_tail_name_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let corrupt_store = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![
                EmployeeRecord {
                    id: "emp-1".to_string(),
                    team_agent_id: "team-advisory".to_string(),
                    name: "GPT 高级顾问".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-1".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-12T09:00:00.000Z".to_string(),
                    updated_at: "2026-12-12T09:00:00.000Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "sess-2".to_string(),
                    team_agent_id: "team-advisory".to_string(),
                    name: "Codex 专项专家".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-2".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-12T10:05:00.000Z".to_string(),
                    updated_at: "2026-12-12T10:05:00.000Z".to_string(),
                    extra: Map::new(),
                },
            ],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&corrupt_store).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-1",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "GPT 高级顾问",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-advisory",
                    "agentDir": "/work/advisory",
                    "title": "Codex 专项专家",
                    "titleSource": "user",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-12T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-12T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let employees = list_employees_in_dir(dir.path(), Some("team-advisory")).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "emp-1");
        assert_eq!(employees[0].name, "Codex 专项专家");
        assert_eq!(employees[0].active_session_id, "sess-2");

        let sessions: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("sessions.json")).unwrap())
                .unwrap();
        assert_eq!(sessions[1]["title"].as_str(), Some("Codex 专项专家"));
    }

    #[test]
    fn does_not_promote_internal_workspace_or_assistant_sessions() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "proj-internal",
                    "agentId": "agent-internal",
                    "path": "/home/user/.agenteam",
                    "internal": true
                },
                {
                    "id": "proj-visible",
                    "agentId": "team-visible",
                    "path": "/work/team-a"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&serde_json::json!([
                {
                    "id": "sess-atm-by-dir",
                    "agentDir": "/home/user/.agenteam",
                    "title": "ATM Assistant",
                    "lastActiveAt": "2026-12-12T10:00:00.000Z"
                },
                {
                    "id": "sess-atm-by-agent",
                    "agentId": "agent-internal",
                    "agentDir": "/home/user/.agenteam",
                    "title": "ATM Assistant 2",
                    "lastActiveAt": "2026-12-12T10:01:00.000Z"
                },
                {
                    "id": "sess-ephemeral",
                    "agentId": "team-visible",
                    "agentDir": "/work/team-a",
                    "sessionKind": "ephemeral",
                    "title": "Temporary desk"
                },
                {
                    "id": "sess-assistant-kind",
                    "agentId": "team-visible",
                    "agentDir": "/work/team-a",
                    "sessionKind": "assistant",
                    "title": "Hidden assistant",
                    "lastActiveAt": "2026-12-12T10:02:00.000Z"
                },
                {
                    "id": "sess-normal",
                    "agentId": "team-visible",
                    "agentDir": "/work/team-a",
                    "title": "Normal Agent",
                    "lastActiveAt": "2026-12-12T10:03:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 1);

        let all = list_employees_in_dir(dir.path(), None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].id, "sess-normal");
        assert_eq!(all[0].team_agent_id, "team-visible");
    }

    #[test]
    fn deserializes_shared_node_written_employees_fixture_without_corrupting() {
        let dir = tempfile::tempdir().unwrap();
        // Shared golden fixture asserted byte-for-byte against Node `writeEmployeesStore`
        // in `src/server/employees/employees.unit.test.ts`.
        let fixture = include_str!("../../src/server/employees/__fixtures__/node_written_employees.json");
        fs::write(dir.path().join(EMPLOYEES_FILENAME), fixture).unwrap();

        let listed =
            list_employees_in_dir(dir.path(), Some("e78afa18-03a5-460b-9925-792f011d2b06")).unwrap();
        assert!(!dir.path().join("employees.json.corrupt").exists());
        assert_eq!(listed.len(), 2);

        assert_eq!(listed[0].id, "emp-c40eb81f");
        assert_eq!(listed[0].name, "音视频管家");
        assert_eq!(listed[0].role_title.as_deref(), Some("音视频下载与语音转写"));
        assert_eq!(listed[0].permission_mode.as_deref(), Some("smartAuto"));
        let t0 = listed[0].default_target.as_ref().expect("default_target must be preserved");
        assert_eq!(t0.runtime.as_deref(), Some("builtin"));
        assert_eq!(t0.executor.as_deref(), Some("claude-sdk"));
        assert_eq!(t0.provider_id.as_deref(), Some("deepseek"));
        assert_eq!(t0.model.as_deref(), Some("deepseek-flash"));
        assert_eq!(t0.model_id.as_deref(), Some("deepseek-flash"));
        assert_eq!(t0.reasoning_effort.as_deref(), Some("medium"));

        assert_eq!(listed[1].id, "emp-a91fd302");
        assert_eq!(listed[1].permission_mode.as_deref(), Some("dangerously-skip-permissions"));
        assert_eq!(
            listed[1].archived_session_ids,
            vec!["1b33a100-0000-4000-8000-000000000001".to_string()]
        );
        let t1 = listed[1].default_target.as_ref().expect("antigravity default_target must be preserved");
        assert_eq!(t1.runtime.as_deref(), Some("antigravity"));
        assert_eq!(t1.executor.as_deref(), Some("agy-acp"));
        assert_eq!(t1.model.as_deref(), Some("gemini-3-pro"));
        assert_eq!(t1.reasoning_effort.as_deref(), Some("high"));
    }

    #[test]
    fn deserializes_node_written_employees_json_with_both_version_and_schema_version_and_execution_target() {
        let dir = tempfile::tempdir().unwrap();
        // Exact JSON shape emitted by Node `employee/hire` that previously caused serde
        // `duplicate field 'version'` and wiped the entire roster to `.corrupt`.
        let node_payload = serde_json::json!({
            "version": 1,
            "schemaVersion": 1,
            "employees": [
                {
                    "id": "emp-c40eb81f",
                    "teamAgentId": "e78afa18-03a5-460b-9925-792f011d2b06",
                    "name": "音视频管家",
                    "roleTitle": "音视频下载与语音转写",
                    "defaultTarget": {
                        "executor": "claude-sdk",
                        "providerId": "deepseek",
                        "modelId": "deepseek-flash",
                        "reasoningEffort": "medium"
                    },
                    "permissionMode": "fullAgency",
                    "activeSessionId": "5a44deef-1c81-4075-b096-74131fc67199",
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-12T16:53:05.130Z",
                    "updatedAt": "2026-12-12T16:53:05.130Z"
                }
            ]
        });
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&node_payload).unwrap(),
        )
        .unwrap();

        let listed =
            list_employees_in_dir(dir.path(), Some("e78afa18-03a5-460b-9925-792f011d2b06")).unwrap();
        assert!(!dir.path().join("employees.json.corrupt").exists());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "emp-c40eb81f");
        assert_eq!(listed[0].name, "音视频管家");
        assert_eq!(listed[0].role_title.as_deref(), Some("音视频下载与语音转写"));
        assert_eq!(listed[0].permission_mode.as_deref(), Some("fullAgency"));
        let target = listed[0].default_target.as_ref().expect("default_target must be preserved");
        assert_eq!(target.runtime.as_deref(), Some("builtin"));
        assert_eq!(target.executor.as_deref(), Some("claude-sdk"));
        assert_eq!(target.provider_id.as_deref(), Some("deepseek"));
        assert_eq!(target.model.as_deref(), Some("deepseek-flash"));
        assert_eq!(target.model_id.as_deref(), Some("deepseek-flash"));
        assert_eq!(target.reasoning_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn recovers_valid_employees_when_one_record_is_malformed_without_wiping_roster() {
        let dir = tempfile::tempdir().unwrap();
        let mixed_payload = serde_json::json!({
            "version": 1,
            "employees": [
                {
                    "id": "emp-valid",
                    "teamAgentId": "team-safe",
                    "name": "正常智能体",
                    "roleTitle": "核心研发",
                    "activeSessionId": "sess-valid",
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-12T10:00:00Z",
                    "updatedAt": "2026-12-12T10:00:00Z"
                },
                {
                    "id": 12345,
                    "broken": true
                }
            ]
        });
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&mixed_payload).unwrap(),
        )
        .unwrap();

        let listed = list_employees_in_dir(dir.path(), Some("team-safe")).unwrap();
        assert!(!dir.path().join("employees.json.corrupt").exists());
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "emp-valid");
        assert_eq!(listed[0].role_title.as_deref(), Some("核心研发"));
    }

    #[test]
    fn create_employee_does_not_self_collide_with_freshly_persisted_session() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-tpl-1",
                    "agentId": "agent-tpl-1",
                    "name": "项目执行团队",
                    "path": "/work/template-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-lead-new",
                    "agentDir": "/work/template-team",
                    "title": "项目负责人",
                    "titleSource": "user",
                    "createdAt": "2026-12-01T10:00:00Z",
                    "lastActiveAt": "2026-12-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let created = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: None,
                team_agent_id: "agent-tpl-1".to_string(),
                name: "项目负责人".to_string(),
                role_title: Some("负责人".to_string()),
                default_target: Some(EmployeeDefaultTarget {
                    runtime: Some("antigravity".to_string()),
                    executor: None,
                    provider_id: Some("antigravity-cli".to_string()),
                    model: Some("gemini-4-neon".to_string()),
                    model_id: None,
                    reasoning_effort: Some("high".to_string()),
                    runtime_source: None,
                    extra: Map::new(),
                }),
                permission_mode: Some("fullAgency".to_string()),
                coordinator_guardrails: None,
                workdir_id: Some("wd-1".to_string()),
                active_session_id: "sess-lead-new".to_string(),
            },
        )
        .expect("create_employee_in_dir must not self-collide with the session it is binding");

        assert_eq!(created.name, "项目负责人");
        assert_eq!(created.active_session_id, "sess-lead-new");
        assert_eq!(created.role_title.as_deref(), Some("负责人"));
        assert_eq!(created.permission_mode.as_deref(), Some("fullAgency"));
        assert_eq!(created.workdir_id.as_deref(), Some("wd-1"));
        assert_eq!(
            created.default_target.as_ref().and_then(|t| t.model.as_deref()),
            Some("gemini-4-neon")
        );

        let listed = list_employees_in_dir(dir.path(), Some("agent-tpl-1")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].active_session_id, "sess-lead-new");
    }

    #[test]
    fn create_employee_upgrades_concurrently_auto_promoted_record_in_place() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-race",
                    "agentId": "agent-race",
                    "name": "竞态测试团队",
                    "path": "/work/race-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-race-1",
                    "agentDir": "/work/race-team",
                    "title": "项目负责人",
                    "titleSource": "user",
                    "createdAt": "2026-12-01T10:00:00Z",
                    "lastActiveAt": "2026-12-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // Simulate a concurrent sidebar `list_employees` racing ahead and auto-promoting
        // the freshly written session into a bare ghost EmployeeRecord (`id == session.id`).
        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 1);

        let upgraded = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: None,
                team_agent_id: "agent-race".to_string(),
                name: "项目负责人".to_string(),
                role_title: Some("总控负责人".to_string()),
                default_target: Some(EmployeeDefaultTarget {
                    runtime: Some("builtin".to_string()),
                    executor: None,
                    provider_id: Some("deepseek".to_string()),
                    model: Some("deepseek-flash".to_string()),
                    model_id: None,
                    reasoning_effort: Some("medium".to_string()),
                    runtime_source: None,
                    extra: Map::new(),
                }),
                permission_mode: Some("auto".to_string()),
                coordinator_guardrails: None,
                workdir_id: Some("wd-race".to_string()),
                active_session_id: "sess-race-1".to_string(),
            },
        )
        .expect("create_employee_in_dir must upgrade the concurrently promoted ghost record in place");

        assert_eq!(upgraded.id, "sess-race-1");
        assert_eq!(upgraded.active_session_id, "sess-race-1");
        assert_eq!(upgraded.name, "项目负责人");
        assert_eq!(upgraded.role_title.as_deref(), Some("总控负责人"));
        assert_eq!(upgraded.permission_mode.as_deref(), Some("auto"));
        assert_eq!(upgraded.workdir_id.as_deref(), Some("wd-race"));
        assert_eq!(
            upgraded.default_target.as_ref().and_then(|t| t.model.as_deref()),
            Some("deepseek-flash")
        );

        let listed = list_employees_in_dir(dir.path(), Some("agent-race")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "sess-race-1");
        assert_eq!(listed[0].role_title.as_deref(), Some("总控负责人"));
    }

    #[test]
    fn create_employee_still_rejects_duplicate_name_against_other_employee() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-dup",
                    "agentId": "agent-dup",
                    "name": "重名校验团队",
                    "path": "/work/dup-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-existing-lead".to_string()),
                team_agent_id: "agent-dup".to_string(),
                name: "项目负责人".to_string(),
                role_title: Some("负责人".to_string()),
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-existing-lead".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-other-candidate",
                    "agentDir": "/work/dup-team",
                    "title": "项目负责人",
                    "titleSource": "user",
                    "createdAt": "2026-12-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // Direct creation with a different session must still fail duplicate check.
        let direct_err = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: None,
                team_agent_id: "agent-dup".to_string(),
                name: "项目负责人".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-other-candidate".to_string(),
            },
        )
        .expect_err("duplicate employee name against another real employee must be rejected");
        assert!(direct_err.contains("当前团队已存在同名智能体「项目负责人」"));

        // Even if concurrent migration promoted `sess-other-candidate`, upgrading it to the
        // existing employee's name must still be rejected.
        let _ = ensure_migrated_in_dir(dir.path()).unwrap();
        let upgrade_err = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: None,
                team_agent_id: "agent-dup".to_string(),
                name: "项目负责人".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-other-candidate".to_string(),
            },
        )
        .expect_err("upgrading a promoted ghost record must still reject collision with another employee");
        assert!(upgrade_err.contains("当前团队已存在同名智能体「项目负责人」"));
    }

    #[test]
    fn ensure_migrated_skips_fresh_agent_setup_session_but_promotes_legacy_sessions() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-grace",
                    "agentId": "agent-grace",
                    "name": "宽限期团队",
                    "path": "/work/grace-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        let fresh_ts = now_rfc3339();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-fresh-setup",
                    "agentDir": "/work/grace-team",
                    "title": "项目负责人",
                    "origin": { "kind": "desktop", "surface": "agent_setup" },
                    "createdAt": fresh_ts,
                    "lastActiveAt": fresh_ts
                },
                {
                    "id": "sess-legacy",
                    "agentDir": "/work/grace-team",
                    "title": "历史智能体",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 1);
        let listed = list_employees_in_dir(dir.path(), Some("agent-grace")).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].active_session_id, "sess-legacy");
    }

    #[test]
    fn ensure_migrated_skips_fresh_explicit_employee_hire_session_and_respects_deleted_tombstone_while_recovering_stale_orphans() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-hire-race",
                    "agentId": "agent-hire-race",
                    "name": "入职防抢跑团队",
                    "path": "/work/hire-race-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        // Pre-record a deleted tombstone for `emp-deleted-01` so even a stale session
        // carrying that bound employeeId can never be resurrected.
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "employees": [],
                "deletedEmployeeIds": ["emp-deleted-01"]
            }))
            .unwrap(),
        )
        .unwrap();

        let fresh_ts = now_rfc3339();
        let future_ts = (Utc::now() + chrono::Duration::seconds(120)).to_rfc3339();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-inflight-hire",
                    "agentDir": "/work/hire-race-team",
                    "title": "验收助理",
                    "employeeId": "emp-inflight-01",
                    "createdAt": fresh_ts,
                    "lastActiveAt": fresh_ts
                },
                {
                    "id": "sess-future-skew",
                    "agentDir": "/work/hire-race-team",
                    "title": "时钟超前孤儿",
                    "employeeId": "emp-future-skew",
                    "createdAt": future_ts,
                    "lastActiveAt": future_ts
                },
                {
                    "id": "sess-deleted-emp",
                    "agentDir": "/work/hire-race-team",
                    "title": "已删员工",
                    "employeeId": "emp-deleted-01",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                },
                {
                    "id": "sess-stale-orphan",
                    "agentDir": "/work/hire-race-team",
                    "title": "历史孤儿智能体",
                    "employeeId": "emp-crashed-legacy",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 2);
        let listed = list_employees_in_dir(dir.path(), Some("agent-hire-race")).unwrap();
        assert_eq!(listed.len(), 2);
        let promoted_sessions: HashSet<&str> = listed
            .iter()
            .map(|e| e.active_session_id.as_str())
            .collect();
        assert!(promoted_sessions.contains("sess-stale-orphan"));
        assert!(promoted_sessions.contains("sess-future-skew"));
        assert!(!promoted_sessions.contains("sess-inflight-hire"));
        assert!(!promoted_sessions.contains("sess-deleted-emp"));
    }

    #[test]
    fn ensure_migrated_never_promotes_sessions_naming_a_dead_team_agent() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("projects.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "proj-live",
                    "agentId": "agent-live",
                    "name": "Live Team",
                    "path": "/work/live-team"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-dead-explicit",
                    "agentId": "team-dead",
                    "agentDir": "/work/live-team",
                    "title": "旧团队负责人",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                },
                {
                    "id": "sess-live-legacy",
                    "agentDir": "/work/live-team",
                    "title": "在线历史",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                },
                {
                    "id": "sess-live-explicit",
                    "agentId": "agent-live",
                    "agentDir": "/work/live-team",
                    "title": "在线明确",
                    "createdAt": "2026-11-01T10:00:00Z",
                    "lastActiveAt": "2026-11-01T10:00:00Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 2);
        let all = list_employees_in_dir(dir.path(), None).unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|emp| emp.team_agent_id == "agent-live"));
        assert!(all.iter().all(|emp| emp.id != "sess-dead-explicit"));
    }

    #[test]
    fn write_operations_use_and_release_cross_process_employees_lock() {
        let dir = tempfile::tempdir().unwrap();
        let lock_path = employees_store_lock_path(dir.path());

        // Plant a confirmed-dead Node lock owner to verify Rust writers honor
        // the exact same cross-process lock directory and reclaim dead owners.
        fs::create_dir_all(&lock_path).unwrap();
        fs::write(lock_path.join("owner"), "node:2147483000:1\n").unwrap();

        let created = create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-lock-1".to_string()),
                team_agent_id: "team-lock".to_string(),
                name: "锁测试".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-lock-1".to_string(),
            },
        )
        .unwrap();
        assert_eq!(created.id, "emp-lock-1");
        assert!(
            !lock_path.exists(),
            "cross-process employees.json.lock must be released after create"
        );

        let updated = update_employee_in_dir(
            dir.path(),
            "emp-lock-1",
            UpdateEmployeePatch {
                name: Some("锁测试改名".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(updated.name, "锁测试改名");
        assert!(
            !lock_path.exists(),
            "cross-process employees.json.lock must be released after update"
        );
    }

    #[test]
    fn rust_update_preserves_ts_default_target_runtime_source_and_avoids_duplicate_version_alias() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&json!({
                "version": 1,
                "unknownTopSentinel": { "keep": "top-level-sentinel-05" },
                "employees": [
                    {
                        "id": "emp-001",
                        "teamAgentId": "team-alpha",
                        "name": "Synthetic Engineer",
                        "defaultTarget": {
                            "executor": "agy-acp",
                            "runtime": "antigravity",
                            "providerId": "antigravity-cli",
                            "model": "gemini-4-neon",
                            "modelId": "gemini-4-neon",
                            "reasoningEffort": "high",
                            "runtimeSource": "system-cli",
                            "unknownTargetSentinel": "keep-default-target-05"
                        },
                        "permissionMode": "dangerously-skip-permissions",
                        "activeSessionId": "sess-s0",
                        "archivedSessionIds": ["sess-h0"],
                        "createdAt": "2026-12-10T00:00:00.000Z",
                        "updatedAt": "2026-12-10T01:00:00.000Z",
                        "unknownEmployeeSentinel": { "tag": "emp-sentinel-05" }
                    }
                ],
                "deletedEmployeeIds": ["emp-deleted-999"],
                "deletedSessionIds": ["sess-deleted-999"]
            }))
            .unwrap(),
        )
        .unwrap();

        let updated = update_employee_in_dir(
            dir.path(),
            "emp-001",
            UpdateEmployeePatch {
                role_title: Some(Some("Staff Engineer".to_string())),
                ..Default::default()
            },
        )
        .unwrap();

        let target = updated.default_target.expect("defaultTarget must survive round-trip");
        assert_eq!(target.executor.as_deref(), Some("agy-acp"));
        assert_eq!(target.runtime.as_deref(), Some("antigravity"));
        assert_eq!(target.provider_id.as_deref(), Some("antigravity-cli"));
        assert_eq!(target.model.as_deref(), Some("gemini-4-neon"));
        assert_eq!(target.model_id.as_deref(), Some("gemini-4-neon"));
        assert_eq!(target.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(target.runtime_source.as_deref(), Some("system-cli"));
        assert_eq!(
            target.extra.get("unknownTargetSentinel"),
            Some(&json!("keep-default-target-05"))
        );

        let raw_json: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
        )
        .unwrap();
        assert_eq!(raw_json.get("version"), Some(&json!(1)));
        assert!(raw_json.get("schemaVersion").is_none());
        assert_eq!(raw_json["employees"][0]["defaultTarget"]["runtimeSource"], json!("system-cli"));
        assert_eq!(
            raw_json["unknownTopSentinel"],
            json!({ "keep": "top-level-sentinel-05" })
        );
        assert_eq!(
            raw_json["employees"][0]["unknownEmployeeSentinel"],
            json!({ "tag": "emp-sentinel-05" })
        );
        assert_eq!(
            raw_json["employees"][0]["defaultTarget"]["unknownTargetSentinel"],
            json!("keep-default-target-05")
        );
    }

    #[test]
    fn rust_update_snapshot_guard_detects_concurrent_external_modification() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join(EMPLOYEES_FILENAME);
        fs::write(&store_path, "{\"version\":1,\"employees\":[]}").unwrap();

        let snapshot = read_store_snapshot(dir.path()).unwrap();
        assert!(ensure_store_snapshot_unchanged(dir.path(), &snapshot).is_ok());

        // Simulate a non-cooperating writer replacing the store after our read.
        fs::write(
            &store_path,
            "{\"version\":1,\"employees\":[{\"id\":\"emp-external\"}]}",
        )
        .unwrap();
        let error = ensure_store_snapshot_unchanged(dir.path(), &snapshot)
            .expect_err("snapshot mismatch must fail closed");
        assert!(
            error.starts_with("employee_conflict:"),
            "unexpected conflict error: {error}"
        );
    }

    #[test]
    fn rust_modify_employees_store_fails_closed_on_external_snapshot_change_without_tmp_leak() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join(EMPLOYEES_FILENAME);
        let initial_content = serde_json::to_string_pretty(&json!({
            "version": 1,
            "employees": [{
                "id": "emp-001",
                "teamAgentId": "team-alpha",
                "name": "Alpha Worker",
                "activeSessionId": "sess-1",
                "archivedSessionIds": [],
                "createdAt": "2026-12-10T00:00:00.000Z",
                "updatedAt": "2026-12-10T01:00:00.000Z"
            }]
        }))
        .unwrap();
        fs::write(&store_path, &initial_content).unwrap();

        let external_bytes = serde_json::to_string_pretty(&json!({
            "version": 1,
            "employees": [{
                "id": "emp-001",
                "teamAgentId": "team-alpha",
                "name": "External Winner",
                "activeSessionId": "sess-external",
                "archivedSessionIds": [],
                "createdAt": "2026-12-10T00:00:00.000Z",
                "updatedAt": "2026-12-10T02:00:00.000Z"
            }]
        }))
        .unwrap();

        let err = modify_employees_store(dir.path(), |store| {
            store.employees[0].active_session_id = "sess-stale-reset".to_string();
            // Simulate a non-cooperating external writer replacing employees.json
            // before commit; CAS guard must refuse to clobber external_bytes.
            fs::write(&store_path, &external_bytes).unwrap();
            Ok(((), true))
        })
        .expect_err("concurrent external overwrite must trigger employee_conflict");

        assert!(
            err.starts_with("employee_conflict:"),
            "unexpected conflict error: {err}"
        );
        assert_eq!(fs::read_to_string(&store_path).unwrap(), external_bytes);
        assert!(!dir.path().join(format!("{EMPLOYEES_FILENAME}.lock")).exists());
        let has_tmp = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().contains(".tmp"));
        assert!(!has_tmp, "no .tmp files should remain after conflict");
    }

    #[test]
    fn rust_reset_and_create_serialize_through_shared_employees_file_lock() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-lock-1".to_string()),
                team_agent_id: "team-alpha".to_string(),
                name: "Lock Worker".to_string(),
                role_title: None,
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-turn-1".to_string(),
            },
        )
        .unwrap();

        let lock_path = employees_store_lock_path(dir.path());
        fs::create_dir(&lock_path).unwrap();
        let owner_token = format!("rust:{}:0\n", std::process::id());
        fs::write(lock_path.join("owner"), &owner_token).unwrap();

        let release_path = lock_path.clone();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(120));
            let _ = fs::remove_dir_all(&release_path);
        });

        let reset = reset_employee_turn_in_dir(dir.path(), "emp-lock-1", "sess-turn-2").unwrap();
        releaser.join().unwrap();

        assert_eq!(reset.active_session_id, "sess-turn-2");
        assert_eq!(reset.archived_session_ids, vec!["sess-turn-1".to_string()]);
        assert!(!lock_path.exists(), "lock dir must be released after reset");
    }

    fn write_ownership_store_fixture(
        dir: &Path,
        employees: Value,
        deleted_employee_ids: Value,
        deleted_session_ids: Value,
    ) -> String {
        let raw = serde_json::to_string_pretty(&json!({
            "version": 1,
            "employees": employees,
            "deletedEmployeeIds": deleted_employee_ids,
            "deletedSessionIds": deleted_session_ids,
        }))
        .unwrap();
        fs::write(dir.join(EMPLOYEES_FILENAME), &raw).unwrap();
        raw
    }

    #[test]
    fn ownership_reset_heals_formal_conflict_with_placeholder_shadow_and_moves_to_fresh_session() {
        let dir = tempfile::tempdir().unwrap();
        let target = "bc0226b8-7cda-4d7e-90c7-c0242a717799";
        let old = "b3078acd-old";
        let formal_id = "emp-f9fdf4cf";
        let raw = write_ownership_store_fixture(
            dir.path(),
            json!([
                {
                    "id": formal_id,
                    "teamAgentId": "team-invoice",
                    "name": "发票管家",
                    "roleTitle": "财务助理",
                    "activeSessionId": target,
                    "archivedSessionIds": [old],
                    "createdAt": "2026-12-17T10:00:00.000Z",
                    "updatedAt": "2026-12-17T11:00:00.000Z"
                },
                {
                    "id": target,
                    "teamAgentId": "team-invoice",
                    "name": "New Chat",
                    "activeSessionId": target,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:30:00.000Z",
                    "updatedAt": "2026-12-17T10:30:00.000Z"
                }
            ]),
            json!(["past"]),
            json!(["retired"]),
        );
        let sessions_raw = serde_json::to_string_pretty(&json!([
            {
                "id": target,
                "agentId": "team-invoice",
                "agentDir": "/work/invoice",
                "title": "New Chat",
                "titleSource": "auto",
                "createdAt": "2026-12-17T10:30:00.000Z",
                "lastActiveAt": "2026-12-17T10:30:00.000Z"
            }
        ]))
        .unwrap();
        fs::write(dir.path().join("sessions.json"), &sessions_raw).unwrap();

        // Cold reads/migration must stay lossless and keep the conflict visible.
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            raw
        );
        assert_eq!(list_employees_in_dir(dir.path(), None).unwrap().len(), 2);
        assert_eq!(
            checked_employee_session(dir.path(), formal_id)
                .expect_err("conflict must stay visible before an explicit write"),
            AMBIGUOUS_SESSION
        );
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            raw
        );

        // An explicit reset away from the conflicted session heals only this
        // employee's conflict, tombstones the shadow id as an employee only, and
        // leaves sessions.json untouched.
        let reset = reset_employee_turn_in_dir(dir.path(), formal_id, "new-chat-1").unwrap();
        assert_eq!(reset.id, formal_id);
        assert_eq!(reset.active_session_id, "new-chat-1");
        assert_eq!(
            reset.archived_session_ids,
            vec![old.to_string(), target.to_string()]
        );
        let employees = list_employees_in_dir(dir.path(), None).unwrap();
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, formal_id);
        assert_eq!(employees[0].name, "发票管家");
        assert!(is_employee_deleted_in_dir(dir.path(), target));
        assert!(is_employee_deleted_in_dir(dir.path(), "past"));
        assert!(!is_session_deleted_in_dir(dir.path(), target));
        assert!(is_session_deleted_in_dir(dir.path(), "retired"));
        assert_eq!(
            fs::read_to_string(dir.path().join("sessions.json")).unwrap(),
            sessions_raw
        );
        assert_eq!(
            checked_employee_session(dir.path(), formal_id)
                .unwrap()
                .as_deref(),
            Some("new-chat-1")
        );

        let healed_raw = fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap();
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            healed_raw,
            "second migration pass must be a no-op"
        );
    }

    #[test]
    fn ownership_update_allows_tombstoned_employee_id_as_live_session() {
        let dir = tempfile::tempdir().unwrap();
        write_ownership_store_fixture(
            dir.path(),
            json!([{
                "id": "emp-live",
                "teamAgentId": "team-a",
                "name": "发票管家",
                "activeSessionId": "old-session",
                "archivedSessionIds": [],
                "createdAt": "2026-12-17T10:00:00.000Z",
                "updatedAt": "2026-12-17T10:00:00.000Z"
            }]),
            json!(["healed-shadow-id"]),
            json!(["retired"]),
        );
        fs::write(dir.path().join("sessions.json"), "[]").unwrap();
        let updated = update_employee_in_dir(
            dir.path(),
            "emp-live",
            UpdateEmployeePatch {
                active_session_id: Some("healed-shadow-id".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(updated.active_session_id, "healed-shadow-id");
    }

    #[test]
    fn ownership_reset_refuses_shadow_heal_when_external_evidence_protects_shadow() {
        let target = "bc0226b8-7cda-4d7e-90c7-c0242a717799";
        let old = "b3078acd-old";
        let formal_id = "emp-f9fdf4cf";
        let fresh = "new-chat-1";
        let write_fixture = |dir: &Path| -> String {
            let raw = write_ownership_store_fixture(
                dir,
                json!([
                    {
                        "id": formal_id,
                        "teamAgentId": "team-invoice",
                        "name": "发票管家",
                        "roleTitle": "财务助理",
                        "activeSessionId": target,
                        "archivedSessionIds": [old],
                        "createdAt": "2026-12-17T10:00:00.000Z",
                        "updatedAt": "2026-12-17T11:00:00.000Z"
                    },
                    {
                        "id": target,
                        "teamAgentId": "team-invoice",
                        "name": "New Chat",
                        "activeSessionId": target,
                        "archivedSessionIds": [],
                        "createdAt": "2026-12-17T10:30:00.000Z",
                        "updatedAt": "2026-12-17T10:30:00.000Z"
                    }
                ]),
                json!([]),
                json!([]),
            );
            fs::write(
                dir.join("sessions.json"),
                serde_json::to_string_pretty(&json!([{
                    "id": target,
                    "agentId": "team-invoice",
                    "agentDir": "/work/invoice",
                    "title": "New Chat",
                    "titleSource": "auto",
                    "createdAt": "2026-12-17T10:30:00.000Z",
                    "lastActiveAt": "2026-12-17T10:30:00.000Z"
                }]))
                .unwrap(),
            )
            .unwrap();
            raw
        };

        // Channel boundEmployeeId protects the shadow.
        let dir = tempfile::tempdir().unwrap();
        let before = write_fixture(dir.path());
        fs::write(
            dir.path().join("config.json"),
            r#"{"agents":[{"id":"team-invoice","channels":[{"id":"channel","boundEmployeeId":"bc0226b8-7cda-4d7e-90c7-c0242a717799"}]}]}"#,
        )
        .unwrap();
        assert!(reset_employee_turn_in_dir(dir.path(), formal_id, fresh).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            before
        );

        // Explicit session owner contradicting the formal employee protects it.
        let dir = tempfile::tempdir().unwrap();
        let before = write_fixture(dir.path());
        let mut sessions: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("sessions.json")).unwrap())
                .unwrap();
        sessions[0]["employeeId"] = json!("someone-else");
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&sessions).unwrap(),
        )
        .unwrap();
        assert!(reset_employee_turn_in_dir(dir.path(), formal_id, fresh).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            before
        );

        // A third employee archiving the target session protects it.
        let dir = tempfile::tempdir().unwrap();
        let before = write_fixture(dir.path());
        let mut raw: Value = serde_json::from_str(&before).unwrap();
        raw["employees"].as_array_mut().unwrap().push(json!({
            "id": "emp-third",
            "teamAgentId": "team-invoice",
            "name": "第三方员工",
            "activeSessionId": "third-session",
            "archivedSessionIds": [target],
            "createdAt": "2026-12-17T10:00:00.000Z",
            "updatedAt": "2026-12-17T10:00:00.000Z"
        }));
        fs::write(
            dir.path().join(EMPLOYEES_FILENAME),
            serde_json::to_string_pretty(&raw).unwrap(),
        )
        .unwrap();
        let with_third = fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap();
        assert!(reset_employee_turn_in_dir(dir.path(), formal_id, fresh).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            with_third
        );

        // A persona directory or session persona file protects the shadow.
        let dir = tempfile::tempdir().unwrap();
        let before = write_fixture(dir.path());
        fs::create_dir_all(dir.path().join("workspace").join("employees").join(target)).unwrap();
        assert!(reset_employee_turn_in_dir(dir.path(), formal_id, fresh).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            before
        );

        let dir = tempfile::tempdir().unwrap();
        let before = write_fixture(dir.path());
        fs::create_dir_all(dir.path().join("sessions-v2")).unwrap();
        fs::write(
            dir.path().join("sessions-v2").join(format!("{target}.persona.md")),
            "persona",
        )
        .unwrap();
        assert!(reset_employee_turn_in_dir(dir.path(), formal_id, fresh).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            before
        );

        // Explicit session owner matching the formal employee allows the repair.
        let dir = tempfile::tempdir().unwrap();
        write_fixture(dir.path());
        let mut sessions: Value =
            serde_json::from_str(&fs::read_to_string(dir.path().join("sessions.json")).unwrap())
                .unwrap();
        sessions[0]["employeeId"] = json!(formal_id);
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&sessions).unwrap(),
        )
        .unwrap();
        let reset = reset_employee_turn_in_dir(dir.path(), formal_id, fresh).unwrap();
        assert_eq!(reset.active_session_id, fresh);
        assert_eq!(list_employees_in_dir(dir.path(), None).unwrap().len(), 1);
    }

    #[test]
    fn ownership_shadow_heal_never_touches_ambiguous_or_customized_records() {
        let target = "shared-session-id";
        let diy_shadow = |name: &str, extra: Value, team: &str| {
            let mut row = json!({
                "id": target,
                "teamAgentId": team,
                "name": name,
                "activeSessionId": target,
                "archivedSessionIds": [],
                "createdAt": "2026-12-17T10:30:00.000Z",
                "updatedAt": "2026-12-17T10:30:00.000Z"
            });
            if let (Some(dst), Some(src)) = (row.as_object_mut(), extra.as_object()) {
                for (key, value) in src {
                    dst.insert(key.clone(), value.clone());
                }
            }
            row
        };
        let formal = |id: &str, name: &str, team: &str| {
            json!({
                "id": id,
                "teamAgentId": team,
                "name": name,
                "activeSessionId": target,
                "archivedSessionIds": [],
                "createdAt": "2026-12-17T10:00:00.000Z",
                "updatedAt": "2026-12-17T11:00:00.000Z"
            })
        };
        let cases: Vec<(&str, Value, &str)> = vec![
            (
                "two formal employees",
                json!([
                    formal("emp-formal", "发票管家", "team-a"),
                    formal("emp-other", "报销专员", "team-a")
                ]),
                "emp-formal",
            ),
            (
                "shadow carries roleTitle",
                json!([
                    formal("emp-formal", "发票管家", "team-a"),
                    diy_shadow("New Chat", json!({"roleTitle": "财务助理"}), "team-a")
                ]),
                "emp-formal",
            ),
            (
                "shadow renamed by user",
                json!([
                    formal("emp-formal", "发票管家", "team-a"),
                    diy_shadow("我的常用会话", json!({}), "team-a")
                ]),
                "emp-formal",
            ),
            (
                "shadow belongs to another team",
                json!([
                    formal("emp-formal", "发票管家", "team-a"),
                    diy_shadow("New Chat", json!({}), "team-b")
                ]),
                "emp-formal",
            ),
            (
                "shadow archived a turn",
                json!([
                    formal("emp-formal", "发票管家", "team-a"),
                    diy_shadow("New Chat", json!({"archivedSessionIds": ["older"]}), "team-a")
                ]),
                "emp-formal",
            ),
            (
                "two placeholder shadows",
                json!([
                    diy_shadow("New Chat", json!({}), "team-a"),
                    {
                        "id": "target-shadow",
                        "teamAgentId": "team-a",
                        "name": "新对话",
                        "activeSessionId": target,
                        "archivedSessionIds": [],
                        "createdAt": "2026-12-17T10:30:00.000Z",
                        "updatedAt": "2026-12-17T10:30:00.000Z"
                    }
                ]),
                target,
            ),
        ];
        for (label, employees, query_id) in cases {
            let dir = tempfile::tempdir().unwrap();
            let raw = write_ownership_store_fixture(
                dir.path(),
                employees,
                json!([]),
                json!([]),
            );
            fs::write(
                dir.path().join("sessions.json"),
                serde_json::to_string_pretty(&json!([
                    {
                        "id": target,
                        "agentId": "team-a",
                        "agentDir": "/work/team-a",
                        "title": "New Chat",
                        "titleSource": "auto",
                        "createdAt": "2026-12-17T10:30:00.000Z",
                        "lastActiveAt": "2026-12-17T10:30:00.000Z"
                    }
                ]))
                .unwrap(),
            )
            .unwrap();
            assert_eq!(
                ensure_migrated_in_dir(dir.path()).unwrap(),
                0,
                "{label}: migration must not promote or heal"
            );
            assert_eq!(
                fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
                raw,
                "{label}: roster must stay untouched"
            );
            let err = checked_employee_session(dir.path(), query_id)
                .expect_err("ambiguous ownership must stay visible");
            assert_eq!(err.as_str(), AMBIGUOUS_SESSION, "{label}");
            assert_eq!(
                fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
                raw,
                "{label}: checked routing must stay read-only on unfixable conflicts"
            );
        }
    }

    #[test]
    fn ownership_migration_skips_fresh_session_in_employee_commit_window() {
        for explicit_binding in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let old = "old-session";
            let fresh = "fresh-session";
            let raw = write_ownership_store_fixture(
                dir.path(),
                json!([{
                    "id": "emp-1",
                    "teamAgentId": "team-a",
                    "name": "发票管家",
                    "roleTitle": "财务助理",
                    "activeSessionId": old,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-10T10:00:00.000Z",
                    "updatedAt": "2026-12-10T11:00:00.000Z"
                }]),
                json!([]),
                json!([]),
            );
            let sessions = {
                let mut target_row = json!({
                    "id": fresh,
                    "agentId": "team-a",
                    "agentDir": "/work/team-a",
                    "title": "发票管家",
                    "titleSource": "user",
                    "createdAt": "2026-12-10T12:00:00.000Z",
                    "lastActiveAt": "2026-12-10T12:00:00.000Z"
                });
                if explicit_binding {
                    target_row["employeeId"] = json!("emp-1");
                }
                json!([
                    {
                        "id": old,
                        "agentId": "team-a",
                        "agentDir": "/work/team-a",
                        "title": "发票管家",
                        "titleSource": "user",
                        "employeeId": "emp-1",
                        "createdAt": "2026-12-10T10:00:00.000Z",
                        "lastActiveAt": "2026-12-10T11:00:00.000Z"
                    },
                    target_row
                ])
            };
            fs::write(
                dir.path().join("sessions.json"),
                serde_json::to_string_pretty(&sessions).unwrap(),
            )
            .unwrap();

            if explicit_binding {
                assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
                assert_eq!(
                    fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
                    raw,
                    "explicit employeeId must block shadow promotion"
                );
                assert_eq!(list_employees_in_dir(dir.path(), None).unwrap().len(), 1);
                let committed = reset_employee_turn_in_dir(dir.path(), "emp-1", fresh).unwrap();
                assert_eq!(committed.active_session_id, fresh);
                assert_eq!(committed.archived_session_ids, vec![old.to_string()]);
            } else {
                let turn = PublishedTurn::reserve_in(
                    dir.path().to_path_buf(),
                    "emp-1".into(),
                    old,
                    fresh,
                )
                .unwrap();
                assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
                assert_eq!(
                    fs::read_to_string(dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
                    raw,
                    "in-flight turn target must block shadow promotion"
                );
                let rows = list_employees_in_dir(dir.path(), None).unwrap();
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].id, "emp-1");
                assert_eq!(rows[0].active_session_id, old);
                turn.commit(fresh).unwrap();
                drop(turn);
                let rows = list_employees_in_dir(dir.path(), None).unwrap();
                assert_eq!(rows.len(), 1);
                assert_eq!(rows[0].id, "emp-1");
                assert_eq!(rows[0].active_session_id, fresh);
                assert_eq!(rows[0].archived_session_ids, vec![old.to_string()]);
                assert!(!is_employee_deleted_in_dir(dir.path(), fresh));
            }
        }
    }

    #[test]
    fn ownership_reset_evicts_safe_target_shadow_but_rejects_formal_owner() {
        let dir = tempfile::tempdir().unwrap();
        let old = "old-session";
        let target = "shadow-target-session";
        write_ownership_store_fixture(
            dir.path(),
            json!([
                {
                    "id": "emp-9",
                    "teamAgentId": "team-a",
                    "name": "发票管家",
                    "activeSessionId": old,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:00:00.000Z",
                    "updatedAt": "2026-12-17T11:00:00.000Z"
                },
                {
                    "id": target,
                    "teamAgentId": "team-a",
                    "name": "New Chat",
                    "activeSessionId": target,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:30:00.000Z",
                    "updatedAt": "2026-12-17T10:30:00.000Z"
                }
            ]),
            json!([]),
            json!([]),
        );
        let sessions_raw = serde_json::to_string_pretty(&json!([
            {
                "id": target,
                "agentId": "team-a",
                "agentDir": "/work/team-a",
                "title": "New Chat",
                "titleSource": "auto",
                "createdAt": "2026-12-17T10:30:00.000Z",
                "lastActiveAt": "2026-12-17T10:30:00.000Z"
            }
        ]))
        .unwrap();
        fs::write(dir.path().join("sessions.json"), &sessions_raw).unwrap();

        let reset = reset_employee_turn_in_dir(dir.path(), "emp-9", target).unwrap();
        assert_eq!(reset.id, "emp-9");
        assert_eq!(reset.active_session_id, target);
        assert_eq!(reset.archived_session_ids, vec![old.to_string()]);
        let rows = list_employees_in_dir(dir.path(), None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "emp-9");
        assert!(is_employee_deleted_in_dir(dir.path(), target));
        assert!(!is_session_deleted_in_dir(dir.path(), target));
        assert_eq!(
            fs::read_to_string(dir.path().join("sessions.json")).unwrap(),
            sessions_raw
        );

        let conflict_dir = tempfile::tempdir().unwrap();
        let raw = write_ownership_store_fixture(
            conflict_dir.path(),
            json!([
                {
                    "id": "emp-9",
                    "teamAgentId": "team-a",
                    "name": "发票管家",
                    "activeSessionId": old,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:00:00.000Z",
                    "updatedAt": "2026-12-17T11:00:00.000Z"
                },
                {
                    "id": "emp-other",
                    "teamAgentId": "team-a",
                    "name": "报销专员",
                    "activeSessionId": target,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:30:00.000Z",
                    "updatedAt": "2026-12-17T10:30:00.000Z"
                }
            ]),
            json!([]),
            json!([]),
        );
        let err = reset_employee_turn_in_dir(conflict_dir.path(), "emp-9", target)
            .expect_err("formal occupant must keep the ambiguity guard");
        assert_eq!(err, "Employee session already bound");
        assert_eq!(
            fs::read_to_string(conflict_dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            raw
        );

        let double_shadow_dir = tempfile::tempdir().unwrap();
        let raw = write_ownership_store_fixture(
            double_shadow_dir.path(),
            json!([
                {
                    "id": "emp-9",
                    "teamAgentId": "team-a",
                    "name": "发票管家",
                    "activeSessionId": old,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:00:00.000Z",
                    "updatedAt": "2026-12-17T11:00:00.000Z"
                },
                {
                    "id": target,
                    "teamAgentId": "team-a",
                    "name": "New Chat",
                    "activeSessionId": target,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:30:00.000Z",
                    "updatedAt": "2026-12-17T10:30:00.000Z"
                },
                {
                    "id": "target-shadow",
                    "teamAgentId": "team-a",
                    "name": "新对话",
                    "activeSessionId": target,
                    "archivedSessionIds": [],
                    "createdAt": "2026-12-17T10:31:00.000Z",
                    "updatedAt": "2026-12-17T10:31:00.000Z"
                }
            ]),
            json!([]),
            json!([]),
        );
        let err = reset_employee_turn_in_dir(double_shadow_dir.path(), "emp-9", target)
            .expect_err("multiple shadow shells must stay ambiguous");
        assert_eq!(err, "Employee session already bound");
        assert_eq!(
            fs::read_to_string(double_shadow_dir.path().join(EMPLOYEES_FILENAME)).unwrap(),
            raw
        );
    }

    #[test]
    fn continuation_followed_by_employee_reset_never_rolls_back_fresh_active_session() {
        let dir = tempfile::tempdir().unwrap();
        create_employee_in_dir(
            dir.path(),
            CreateEmployeeInput {
                id: Some("emp-reset-chain".to_string()),
                team_agent_id: "team-dev".to_string(),
                name: "内核与渠道助理".to_string(),
                role_title: Some("助理".to_string()),
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-1".to_string(),
            },
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-1",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "内核与渠道助理",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-25T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "内核与渠道助理",
                    "titleSource": "user",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-25T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-25T10:05:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // Step 1: Forward continuation S1 -> S2 advances active_session_id to S2.
        ensure_migrated_in_dir(dir.path()).unwrap();
        let after_cont = list_employees_in_dir(dir.path(), Some("team-dev")).unwrap();
        assert_eq!(after_cont.len(), 1);
        assert_eq!(after_cont[0].active_session_id, "sess-2");
        assert_eq!(
            after_cont[0].archived_session_ids,
            vec!["sess-1".to_string()]
        );

        // Step 2: employee reset creates fresh unrelated session S3 (no continuationOf).
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-1",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "内核与渠道助理",
                    "titleSource": "user",
                    "lastActiveAt": "2026-12-25T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "内核与渠道助理",
                    "titleSource": "user",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-25T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-25T10:05:00.000Z"
                },
                {
                    "id": "sess-3",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "内核与渠道助理",
                    "titleSource": "user",
                    "employeeId": "emp-reset-chain",
                    "lastActiveAt": "2026-12-26T10:00:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();
        let reset = reset_employee_turn_in_dir(dir.path(), "emp-reset-chain", "sess-3").unwrap();
        assert_eq!(reset.active_session_id, "sess-3");
        assert!(reset.archived_session_ids.contains(&"sess-1".to_string()));
        assert!(reset.archived_session_ids.contains(&"sess-2".to_string()));

        // Step 3: Subsequent read/migration must NOT roll back S3 to archived S2.
        let promoted = ensure_migrated_in_dir(dir.path()).unwrap();
        assert_eq!(promoted, 0);
        let after_read = list_employees_in_dir(dir.path(), Some("team-dev")).unwrap();
        assert_eq!(after_read.len(), 1);
        assert_eq!(after_read[0].active_session_id, "sess-3");
        assert!(!after_read[0].archived_session_ids.contains(&"sess-3".to_string()));
        assert!(after_read[0].archived_session_ids.contains(&"sess-1".to_string()));
        assert!(after_read[0].archived_session_ids.contains(&"sess-2".to_string()));
    }

    #[test]
    fn multiple_historical_archived_continuation_chains_converge_with_zero_disk_rewrites() {
        let dir = tempfile::tempdir().unwrap();
        let initial_store = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![EmployeeRecord {
                id: "emp-multi-chain".to_string(),
                team_agent_id: "team-dev".to_string(),
                name: "前端体验助理".to_string(),
                role_title: Some("助理".to_string()),
                default_target: None,
                permission_mode: None,
                coordinator_guardrails: None,
                workdir_id: None,
                active_session_id: "sess-6".to_string(),
                archived_session_ids: vec![
                    "sess-1".to_string(),
                    "sess-2".to_string(),
                    "sess-4".to_string(),
                    "sess-5".to_string(),
                ],
                created_at: "2026-12-20T09:00:00.000Z".to_string(),
                updated_at: "2026-12-26T09:00:00.000Z".to_string(),
                extra: Map::new(),
            }],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        let store_path = dir.path().join(EMPLOYEES_FILENAME);
        fs::write(
            &store_path,
            serde_json::to_string_pretty(&initial_store).unwrap(),
        )
        .unwrap();

        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-1",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "前端体验助理",
                    "lastActiveAt": "2026-12-21T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "前端体验助理",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-21T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-21T10:05:00.000Z"
                },
                {
                    "id": "sess-4",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "前端体验助理",
                    "lastActiveAt": "2026-12-23T10:00:00.000Z"
                },
                {
                    "id": "sess-5",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "前端体验助理",
                    "continuationOf": {
                        "sessionId": "sess-4",
                        "at": "2026-12-23T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-23T10:05:00.000Z"
                },
                {
                    "id": "sess-6",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "前端体验助理",
                    "employeeId": "emp-multi-chain",
                    "lastActiveAt": "2026-12-26T09:00:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // First convergence pass
        ensure_migrated_in_dir(dir.path()).unwrap();
        let baseline_bytes = fs::read(&store_path).unwrap();
        let baseline_mtime = fs::metadata(&store_path).unwrap().modified().unwrap();

        // 3 consecutive read/migration passes must keep S6 active and perform zero disk rewrites
        for _ in 0..3 {
            std::thread::sleep(std::time::Duration::from_millis(20));
            assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
            let rows = list_employees_in_dir(dir.path(), Some("team-dev")).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].active_session_id, "sess-6");
            assert!(!rows[0].archived_session_ids.contains(&"sess-6".to_string()));
            assert_eq!(fs::read(&store_path).unwrap(), baseline_bytes);
            assert_eq!(
                fs::metadata(&store_path).unwrap().modified().unwrap(),
                baseline_mtime
            );
        }
    }

    #[test]
    fn historical_archived_continuation_cleans_legacy_duplicate_without_displacing_active() {
        let dir = tempfile::tempdir().unwrap();
        let store_path = dir.path().join(EMPLOYEES_FILENAME);
        let initial_store = EmployeeStoreFile {
            version: Some(STORE_VERSION),
            schema_version: None,
            employees: vec![
                EmployeeRecord {
                    id: "emp-owner".to_string(),
                    team_agent_id: "team-dev".to_string(),
                    name: "研发专员".to_string(),
                    role_title: Some("研发".to_string()),
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-3".to_string(),
                    archived_session_ids: vec!["sess-1".to_string()],
                    created_at: "2026-12-20T09:00:00.000Z".to_string(),
                    updated_at: "2026-12-26T09:00:00.000Z".to_string(),
                    extra: Map::new(),
                },
                EmployeeRecord {
                    id: "sess-2".to_string(),
                    team_agent_id: "team-dev".to_string(),
                    name: "研发专员 (2)".to_string(),
                    role_title: None,
                    default_target: None,
                    permission_mode: None,
                    coordinator_guardrails: None,
                    workdir_id: None,
                    active_session_id: "sess-2".to_string(),
                    archived_session_ids: Vec::new(),
                    created_at: "2026-12-21T10:05:00.000Z".to_string(),
                    updated_at: "2026-12-21T10:05:00.000Z".to_string(),
                    extra: Map::new(),
                },
            ],
            deleted_employee_ids: Vec::new(),
            deleted_session_ids: Vec::new(),
            extra: Map::new(),
        };
        fs::write(
            &store_path,
            serde_json::to_string_pretty(&initial_store).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.path().join("sessions.json"),
            serde_json::to_string_pretty(&json!([
                {
                    "id": "sess-1",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "研发专员",
                    "lastActiveAt": "2026-12-21T10:00:00.000Z"
                },
                {
                    "id": "sess-2",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "研发专员 (2)",
                    "continuationOf": {
                        "sessionId": "sess-1",
                        "at": "2026-12-21T10:05:00.000Z"
                    },
                    "lastActiveAt": "2026-12-21T10:05:00.000Z"
                },
                {
                    "id": "sess-3",
                    "agentId": "team-dev",
                    "agentDir": "/work/dev",
                    "title": "研发专员",
                    "employeeId": "emp-owner",
                    "lastActiveAt": "2026-12-26T09:00:00.000Z"
                }
            ]))
            .unwrap(),
        )
        .unwrap();

        // Pass 1: cleans legacy duplicate `sess-2` and archives it while keeping `sess-3` active.
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
        let rows = list_employees_in_dir(dir.path(), Some("team-dev")).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "emp-owner");
        assert_eq!(rows[0].name, "研发专员");
        assert_eq!(rows[0].active_session_id, "sess-3");
        assert!(!rows[0].archived_session_ids.contains(&"sess-3".to_string()));
        assert!(rows[0].archived_session_ids.contains(&"sess-1".to_string()));
        assert!(rows[0].archived_session_ids.contains(&"sess-2".to_string()));

        // Pass 2: strictly idempotent with zero disk rewrites.
        let converged_bytes = fs::read(&store_path).unwrap();
        let converged_mtime = fs::metadata(&store_path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert_eq!(ensure_migrated_in_dir(dir.path()).unwrap(), 0);
        assert_eq!(fs::read(&store_path).unwrap(), converged_bytes);
        assert_eq!(
            fs::metadata(&store_path).unwrap().modified().unwrap(),
            converged_mtime
        );
    }
}
