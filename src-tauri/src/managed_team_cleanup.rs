//! Atomic cross-domain cleanup for deleted/recreated managed team workspaces.
//!
//! A managed team folder under `<data_dir>/projects/` is only a path, never an
//! ownership identity. When a managed team is deleted, or a blank/template
//! team is freshly created at the same path (`adopt_existing = false`), every
//! persisted domain that could keep the dead team alive or launder its ghost
//! agents/sessions into the new team must be cleaned in one pass:
//!
//! - `projects.json` stale entries at the managed path
//! - `employees.json` dead-team EmployeeRecords + tombstones
//! - `sessions.json` dead/legacy orphan session metadata + transcripts + writers
//! - `config.json` team AgentConfig (IM channels) and path-indexed residue
//! - KnowledgeStore curator bindings and linked folders at the managed path
//! - `tasks.jsonl` Tasks (including managed background tasks) armed on the team
//! - legacy read-only `cron_tasks.json` rows at the managed path
//!
//! Live teams (other project IDs/paths) and external user directories are never
//! touched; the path guard rejects anything outside `<data_dir>/projects/`.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::employee_store;
use crate::knowledge::store::{CurationMode, KnowledgeBasePatch, KnowledgeStore};
use crate::sidecar::ManagedSidecarManager;
use crate::task::{Task, TaskListFilter, TaskStore};
use crate::task_application::TaskApplication;
use crate::utils::bom::strip_bom;
use crate::workspace_path::normalize_workspace_path_identity;
use crate::{ulog_info, ulog_warn};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedTeamCleanupReport {
    pub removed_projects: usize,
    pub removed_employees: usize,
    pub removed_sessions: usize,
    pub tombstoned_sessions: usize,
    pub removed_transcripts: usize,
    pub removed_config_agents: usize,
    pub cleaned_config_keys: usize,
    pub cleared_kb_curators: usize,
    pub removed_kb_linked_folders: usize,
    pub deleted_tasks: usize,
    pub removed_legacy_cron_rows: usize,
    pub retired_sidecars: usize,
}

fn path_has_parent_segment(raw: &str) -> bool {
    raw.split(|c| c == '/' || c == '\\').any(|part| part == "..")
}

fn is_strict_child_identity(child: &str, root: &str) -> bool {
    if child.is_empty() || root.is_empty() || child == root {
        return false;
    }
    let prefix = if root.ends_with('/') {
        root.to_string()
    } else {
        format!("{root}/")
    };
    child.len() > prefix.len() && child.starts_with(&prefix)
}

/// True only when `target_path` is a strict lexical descendant of
/// `<data_dir>/projects/`. Windows drive/UNC paths are compared through the
/// shared case-insensitive workspace identity, so `AAA` and `aaa` match.
pub fn is_managed_projects_path(data_dir: &Path, target_path: &str) -> bool {
    let trimmed = target_path.trim();
    if trimmed.is_empty() || path_has_parent_segment(trimmed) {
        return false;
    }
    let projects_root = data_dir.join("projects");
    let root_identity = normalize_workspace_path_identity(&projects_root.to_string_lossy());
    let target_identity = normalize_workspace_path_identity(trimmed);
    is_strict_child_identity(&target_identity, &root_identity)
}

fn path_matches_target(path: &str, target_identity: &str) -> bool {
    !path.trim().is_empty()
        && normalize_workspace_path_identity(path.trim()) == target_identity
}

fn read_json_file(path: &Path) -> Result<Option<Value>, String> {
    match fs::read_to_string(path) {
        Ok(content) => serde_json::from_str::<Value>(strip_bom(&content))
            .map(Some)
            .map_err(|e| format!("[managed-team-cleanup] Failed to parse {}: {e}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!(
            "[managed-team-cleanup] Failed to read {}: {error}",
            path.display()
        )),
    }
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "[managed-team-cleanup] Failed to create dir {}: {e}",
                parent.display()
            )
        })?;
    }
    let serialized = serde_json::to_string_pretty(value)
        .map_err(|e| format!("[managed-team-cleanup] Failed to serialize JSON: {e}"))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data.json");
    let tmp_path = path.with_file_name(format!("{file_name}.tmp.{}", uuid::Uuid::new_v4()));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)
            .map_err(|e| format!("[managed-team-cleanup] Failed to open temp file: {e}"))?;
        file.write_all(serialized.as_bytes())
            .map_err(|e| format!("[managed-team-cleanup] Failed to write temp file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("[managed-team-cleanup] Failed to fsync temp file: {e}"))?;
    }
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("[managed-team-cleanup] Failed to publish JSON file: {e}")
    })?;
    if let Some(parent) = path.parent() {
        let _ = crate::durable_fs::sync_directory(parent);
    }
    Ok(())
}

fn project_identity_ids(project: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    for key in ["agentId", "id"] {
        if let Some(id) = project
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !ids.iter().any(|existing| existing == id) {
                ids.push(id.to_string());
            }
        }
    }
    ids
}

fn project_path(project: &Value) -> Option<&str> {
    project
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn remove_stale_projects(
    data_dir: &Path,
    target_identity: &str,
    target_team_agent_id: Option<&str>,
) -> Result<(HashSet<String>, HashSet<String>, usize), String> {
    let projects_path = data_dir.join("projects.json");
    let Some(mut projects_value) = read_json_file(&projects_path)? else {
        return Ok((HashSet::new(), HashSet::new(), 0));
    };
    let Value::Array(items) = projects_value else {
        return Err(format!(
            "[managed-team-cleanup] {} is not an array",
            projects_path.display()
        ));
    };

    let mut live_ids = HashSet::new();
    let mut dead_ids = HashSet::new();
    let mut remove_flags = Vec::with_capacity(items.len());
    for project in &items {
        let ids = project_identity_ids(project);
        let path_hit = project_path(project)
            .is_some_and(|path| path_matches_target(path, target_identity));
        let id_hit = target_team_agent_id.is_some_and(|target_id| {
            !target_id.trim().is_empty() && ids.iter().any(|id| id == target_id.trim())
        });
        if path_hit || id_hit {
            dead_ids.extend(ids);
            remove_flags.push(true);
        } else {
            live_ids.extend(ids);
            remove_flags.push(false);
        }
    }

    let removed = remove_flags.iter().filter(|remove| **remove).count();
    if removed == 0 {
        return Ok((live_ids, dead_ids, 0));
    }

    let mut kept = Vec::with_capacity(items.len() - removed);
    for (project, remove) in items.into_iter().zip(remove_flags) {
        if !remove {
            kept.push(project);
        }
    }
    write_json_atomic(&projects_path, &Value::Array(kept))?;
    Ok((live_ids, dead_ids, removed))
}

fn session_id_of(value: &Value) -> Option<&str> {
    value
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn session_agent_dir(value: &Value) -> Option<&str> {
    value
        .get("agentDir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn cleanup_config(
    data_dir: &Path,
    target_identity: &str,
    dead_agent_ids: &HashSet<String>,
    live_ids: &HashSet<String>,
) -> Result<(usize, usize), String> {
    let config_path = data_dir.join("config.json");
    if !config_path.exists() {
        return Ok((0, 0));
    }
    let removed_agents = Cell::new(0usize);
    let cleaned_keys = Cell::new(0usize);

    crate::config_io::with_config_lock(&config_path, true, |config| {
        let Some(root) = config.as_object_mut() else {
            return Ok(());
        };

        if let Some(Value::Array(agents)) = root.get_mut("agents") {
            agents.retain_mut(|agent| {
                let Some(agent_obj) = agent.as_object_mut() else {
                    return true;
                };
                let agent_id = agent_obj
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                if !agent_id.is_empty() && dead_agent_ids.contains(&agent_id) {
                    removed_agents.set(removed_agents.get() + 1);
                    return false;
                }
                let legacy_path_match = ["workspacePath", "defaultWorkspacePath"]
                    .iter()
                    .any(|key| {
                        agent_obj
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_some_and(|path| path_matches_target(path, target_identity))
                    });
                if legacy_path_match {
                    if agent_id.is_empty() || !live_ids.contains(&agent_id) {
                        removed_agents.set(removed_agents.get() + 1);
                        return false;
                    }
                    for key in ["workspacePath", "defaultWorkspacePath"] {
                        let remove_key = agent_obj
                            .get(key)
                            .and_then(Value::as_str)
                            .is_some_and(|path| path_matches_target(path, target_identity));
                        if remove_key && agent_obj.remove(key).is_some() {
                            cleaned_keys.set(cleaned_keys.get() + 1);
                        }
                    }
                }
                true
            });
        }

        if let Some(Value::Array(bots)) = root.get_mut("imBotConfigs") {
            bots.retain(|bot| {
                let Some(bot_obj) = bot.as_object() else {
                    return true;
                };
                let bot_id = bot_obj
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if !bot_id.is_empty() && dead_agent_ids.contains(bot_id) {
                    cleaned_keys.set(cleaned_keys.get() + 1);
                    return false;
                }
                let path_match = ["workspacePath", "defaultWorkspacePath"]
                    .iter()
                    .any(|key| {
                        bot_obj
                            .get(*key)
                            .and_then(Value::as_str)
                            .is_some_and(|path| path_matches_target(path, target_identity))
                    });
                if path_match {
                    cleaned_keys.set(cleaned_keys.get() + 1);
                    return false;
                }
                true
            });
        }

        for key in [
            "defaultWorkspacePath",
            "floatingBallSessionWorkspace",
            "workspacePath",
        ] {
            let should_remove = root
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|path| path_matches_target(path, target_identity));
            if should_remove && root.remove(key).is_some() {
                cleaned_keys.set(cleaned_keys.get() + 1);
            }
        }

        if let Some(Value::Object(overrides)) = root.get_mut("workspacePluginOverrides") {
            let before = overrides.len();
            overrides.retain(|key, _| !path_matches_target(key, target_identity));
            cleaned_keys.set(cleaned_keys.get() + (before - overrides.len()));
        }

        // Strip any remaining nested workspace-path indexed fields on live
        // agents/bots without deleting the live records themselves.
        fn clean_nested_paths(
            object: &mut Map<String, Value>,
            target_identity: &str,
            cleaned: &Cell<usize>,
        ) {
            for key in ["workspacePath", "defaultWorkspacePath"] {
                let should_remove = object
                    .get(key)
                    .and_then(Value::as_str)
                    .is_some_and(|path| path_matches_target(path, target_identity));
                if should_remove && object.remove(key).is_some() {
                    cleaned.set(cleaned.get() + 1);
                }
            }
        }
        if let Some(Value::Array(agents)) = root.get_mut("agents") {
            for agent in agents {
                if let Some(agent_obj) = agent.as_object_mut() {
                    clean_nested_paths(agent_obj, target_identity, &cleaned_keys);
                }
            }
        }
        if let Some(Value::Array(bots)) = root.get_mut("imBotConfigs") {
            for bot in bots {
                if let Some(bot_obj) = bot.as_object_mut() {
                    clean_nested_paths(bot_obj, target_identity, &cleaned_keys);
                }
            }
        }
        Ok(())
    })?;

    Ok((removed_agents.get(), cleaned_keys.get()))
}

fn cleanup_knowledge(
    data_dir: &Path,
    target_identity: &str,
    dead_agent_ids: &HashSet<String>,
) -> (usize, usize) {
    if !data_dir.join("knowledge").exists() {
        return (0, 0);
    }
    let store = KnowledgeStore::new(data_dir.to_path_buf());
    let kbs = match store.list() {
        Ok(kbs) => kbs,
        Err(error) => {
            ulog_warn!(
                "[managed-team-cleanup] Failed to list knowledge bases: {:?}",
                error
            );
            return (0, 0);
        }
    };
    let mut cleared_curators = 0usize;
    let mut removed_linked = 0usize;
    for kb in kbs {
        let curator_dead = kb
            .curator_agent_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .is_some_and(|id| dead_agent_ids.contains(id));
        if curator_dead {
            let mode = if kb.curation_mode == CurationMode::Auto {
                Some(CurationMode::Manual)
            } else {
                None
            };
            let patch = KnowledgeBasePatch {
                curator_agent_id: Some(None),
                curation_mode: mode,
                ..Default::default()
            };
            match store.update(&kb.id, patch) {
                Ok(_) => cleared_curators += 1,
                Err(error) => ulog_warn!(
                    "[managed-team-cleanup] Failed to clear KB curator for {}: {:?}",
                    kb.id,
                    error
                ),
            }
        }
        for folder in &kb.linked_folders {
            if path_matches_target(&folder.path.to_string_lossy(), target_identity) {
                match store.remove_linked_folder(&kb.id, &folder.path) {
                    Ok(_) => removed_linked += 1,
                    Err(error) => ulog_warn!(
                        "[managed-team-cleanup] Failed to unlink folder for {}: {:?}",
                        kb.id,
                        error
                    ),
                }
            }
        }
    }
    (cleared_curators, removed_linked)
}

fn task_belongs_to_dead_team(
    task: &Task,
    dead_ids: &HashSet<String>,
    live_ids: &HashSet<String>,
    target_identity: &str,
) -> bool {
    let workspace_id = task.workspace_id.trim();
    if !workspace_id.is_empty() {
        if dead_ids.contains(workspace_id) {
            return true;
        }
        if live_ids.contains(workspace_id) {
            return false;
        }
    }
    path_matches_target(&task.workspace_path, target_identity)
}

async fn cleanup_tasks(
    task_store: Option<&TaskStore>,
    dead_ids: &HashSet<String>,
    live_ids: &HashSet<String>,
    target_identity: &str,
) -> usize {
    let global_store = crate::task::get_task_store();
    let Some(store) = task_store.or_else(|| global_store.map(|arc| &**arc)) else {
        return 0;
    };
    let tasks = store
        .list(TaskListFilter {
            include_managed: Some(true),
            include_deleted: Some(false),
            ..Default::default()
        })
        .await;
    let selected: Vec<Task> = tasks
        .into_iter()
        .filter(|task| task_belongs_to_dead_team(task, dead_ids, live_ids, target_identity))
        .collect();
    let application = TaskApplication::new(store, None);
    let mut deleted = 0usize;
    for task in selected {
        match application.delete_internal(&task.id).await {
            Ok(()) => deleted += 1,
            Err(error) => ulog_warn!(
                "[managed-team-cleanup] Failed to delete task {}: {}",
                task.id,
                error
            ),
        }
    }
    deleted
}

fn cleanup_legacy_cron(data_dir: &Path, target_identity: &str) -> Result<usize, String> {
    let path = data_dir.join("cron_tasks.json");
    let Some(mut value) = read_json_file(&path)? else {
        return Ok(0);
    };
    let Some(tasks) = value.get_mut("tasks").and_then(Value::as_array_mut) else {
        return Ok(0);
    };
    let before = tasks.len();
    tasks.retain(|row| {
        let path_match = ["workspacePath", "workspace_path"]
            .iter()
            .filter_map(|key| row.get(*key).and_then(Value::as_str))
            .any(|path| path_matches_target(path, target_identity));
        !path_match
    });
    let removed = before.saturating_sub(tasks.len());
    if removed > 0 {
        write_json_atomic(&path, &value)?;
    }
    Ok(removed)
}

fn session_filename_is_safe(session_id: &str) -> bool {
    !session_id.is_empty()
        && !session_id.contains('/')
        && !session_id.contains('\\')
        && !session_id.contains("..")
}

fn remove_transcript_files(data_dir: &Path, session_ids: &[String]) -> usize {
    let mut removed = 0usize;
    for session_id in session_ids {
        if !session_filename_is_safe(session_id) {
            continue;
        }
        for dir in ["sessions-v2", "sessions"] {
            for ext in ["jsonl", "json"] {
                let path = data_dir.join(dir).join(format!("{session_id}.{ext}"));
                if path.is_file() && fs::remove_file(&path).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    removed
}

/// Clean every persisted domain that still references a dead managed team at
/// `target_path`. Refuses paths outside `<data_dir>/projects/`.
pub async fn cleanup_dead_managed_team(
    data_dir: &Path,
    target_path: &str,
    target_team_agent_id: Option<&str>,
    task_store: Option<&TaskStore>,
    sidecars: Option<&ManagedSidecarManager>,
) -> Result<ManagedTeamCleanupReport, String> {
    if !is_managed_projects_path(data_dir, target_path) {
        return Err(
            "[managed-team-cleanup] Refusing to clean path outside managed projects directory"
                .to_string(),
        );
    }
    let target_identity = normalize_workspace_path_identity(target_path.trim());
    let normalized_target_team = target_team_agent_id
        .map(str::trim)
        .filter(|id| !id.is_empty());

    let (live_team_ids, mut dead_team_ids, removed_projects) =
        remove_stale_projects(data_dir, &target_identity, normalized_target_team)?;
    if let Some(target_id) = normalized_target_team {
        dead_team_ids.insert(target_id.to_string());
    }

    // Sessions currently stored at the managed path (including legacy sessions
    // that have neither agentId nor employeeId; their only ownership link is an
    // EmployeeRecord's activeSessionId/archivedSessionIds).
    let sessions_path = data_dir.join("sessions.json");
    let mut sessions_value = read_json_file(&sessions_path)?;
    let mut target_session_ids: HashSet<String> = HashSet::new();
    if let Some(Value::Array(sessions)) = sessions_value.as_ref() {
        for session in sessions {
            let at_target = session_agent_dir(session)
                .is_some_and(|dir| path_matches_target(dir, &target_identity));
            if at_target {
                if let Some(session_id) = session_id_of(session) {
                    target_session_ids.insert(session_id.to_string());
                }
            }
        }
    }

    let purged = employee_store::purge_dead_team_employees_in_dir(
        data_dir,
        &dead_team_ids,
        &live_team_ids,
        &target_session_ids,
    )?;
    let removed_employees = purged.removed_count;
    for team_id in &purged.removed_team_ids {
        if !team_id.is_empty() && !live_team_ids.contains(team_id) {
            dead_team_ids.insert(team_id.clone());
        }
    }
    let dead_bound_sessions: HashSet<String> = purged
        .bound_session_ids
        .iter()
        .map(|sid| sid.trim().to_string())
        .filter(|sid| !sid.is_empty())
        .collect();

    // Surviving employee ownership is authoritative for legacy sessions that
    // carry no agentId/employeeId metadata.
    let surviving_employees = employee_store::read_employees_snapshot_in_dir(data_dir);
    let mut live_employee_team: HashMap<String, String> = HashMap::new();
    let mut live_bound_session_ids: HashSet<String> = HashSet::new();
    for emp in &surviving_employees {
        let team = emp.team_agent_id.trim();
        if team.is_empty() || !live_team_ids.contains(team) {
            continue;
        }
        live_employee_team.insert(emp.id.trim().to_string(), team.to_string());
        live_bound_session_ids.insert(emp.id.trim().to_string());
        live_bound_session_ids.insert(emp.active_session_id.trim().to_string());
        for sid in &emp.archived_session_ids {
            live_bound_session_ids.insert(sid.trim().to_string());
        }
    }

    let mut removed_session_ids: Vec<String> = Vec::new();
    let mut removed_sessions = 0usize;
    if let Some(Value::Array(sessions)) = sessions_value.as_mut() {
        let mut kept = Vec::with_capacity(sessions.len());
        for session in sessions.drain(..) {
            let Some(session_id) = session_id_of(&session).map(str::to_string) else {
                kept.push(session);
                continue;
            };
            let at_target = session_agent_dir(&session)
                .is_some_and(|dir| path_matches_target(dir, &target_identity));
            if !at_target && !dead_bound_sessions.contains(&session_id) {
                kept.push(session);
                continue;
            }
            let explicit_team = session
                .get("agentId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let explicit_employee = session
                .get("employeeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let owned_by_live_team = if let Some(team) = explicit_team {
                live_team_ids.contains(team)
            } else if let Some(employee_id) = explicit_employee {
                live_employee_team.contains_key(employee_id)
            } else {
                live_bound_session_ids.contains(&session_id)
            };
            if owned_by_live_team {
                kept.push(session);
            } else {
                removed_sessions += 1;
                removed_session_ids.push(session_id);
            }
        }
        if removed_sessions > 0 {
            *sessions = kept;
        }
    }
    if removed_sessions > 0 {
        if let Some(value) = sessions_value.as_ref() {
            write_json_atomic(&sessions_path, value)?;
        }
    }

    let mut tombstone_ids: Vec<String> = Vec::new();
    for sid in removed_session_ids
        .iter()
        .chain(purged.bound_session_ids.iter())
    {
        let trimmed = sid.trim();
        if !trimmed.is_empty() && !tombstone_ids.iter().any(|existing| existing == trimmed) {
            tombstone_ids.push(trimmed.to_string());
        }
    }
    let tombstoned_sessions =
        employee_store::tombstone_sessions_in_dir(data_dir, &tombstone_ids)?;

    let mut retired_sidecars = 0usize;
    if let Some(sidecars) = sidecars {
        for sid in &tombstone_ids {
            crate::sidecar::session_lifecycle::retire_session_writer_best_effort(sidecars, sid);
            retired_sidecars += 1;
        }
    }
    let removed_transcripts = remove_transcript_files(data_dir, &tombstone_ids);

    let (removed_config_agents, cleaned_config_keys) =
        cleanup_config(data_dir, &target_identity, &dead_team_ids, &live_team_ids)?;

    let (cleared_kb_curators, removed_kb_linked_folders) =
        cleanup_knowledge(data_dir, &target_identity, &dead_team_ids);

    let deleted_tasks = cleanup_tasks(
        task_store,
        &dead_team_ids,
        &live_team_ids,
        &target_identity,
    )
    .await;
    let removed_legacy_cron_rows = cleanup_legacy_cron(data_dir, &target_identity)?;

    let report = ManagedTeamCleanupReport {
        removed_projects,
        removed_employees,
        removed_sessions,
        tombstoned_sessions,
        removed_transcripts,
        removed_config_agents,
        cleaned_config_keys,
        cleared_kb_curators,
        removed_kb_linked_folders,
        deleted_tasks,
        removed_legacy_cron_rows,
        retired_sidecars,
    };
    ulog_info!(
        "[managed-team-cleanup] Cleaned {}: projects={}, employees={}, sessions={}, transcripts={}, agents={}, configKeys={}, kbCurators={}, linkedFolders={}, tasks={}, legacyCron={}",
        target_identity,
        report.removed_projects,
        report.removed_employees,
        report.removed_sessions,
        report.removed_transcripts,
        report.removed_config_agents,
        report.cleaned_config_keys,
        report.cleared_kb_curators,
        report.removed_kb_linked_folders,
        report.deleted_tasks,
        report.removed_legacy_cron_rows
    );
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::employee_store::ensure_migrated_in_dir;
    use serde_json::json;
    use tempfile::tempdir;

    fn write_json(path: &Path, value: &Value) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    fn employee(
        id: &str,
        team: &str,
        name: &str,
        active_session: &str,
        archived: &[&str],
    ) -> Value {
        json!({
            "id": id,
            "teamAgentId": team,
            "name": name,
            "activeSessionId": active_session,
            "archivedSessionIds": archived,
            "createdAt": "2026-12-01T10:00:00Z",
            "updatedAt": "2026-12-01T10:00:00Z"
        })
    }

    fn task_row(
        id: &str,
        workspace_id: &str,
        workspace_path: &str,
        managed_kind: Option<&str>,
    ) -> Value {
        let mut value = json!({
            "id": id,
            "name": id,
            "executor": "agent",
            "workspaceId": workspace_id,
            "workspacePath": workspace_path,
            "executionMode": "recurring",
            "sessionIds": [],
            "status": "todo",
            "tags": [],
            "createdAt": 1,
            "updatedAt": 1,
            "statusHistory": [],
            "dispatchOrigin": "direct"
        });
        if let Some(kind) = managed_kind {
            value["managedKind"] = Value::String(kind.to_string());
        }
        value
    }

    fn write_tasks(data_dir: &Path, rows: &[Value]) {
        let body = rows
            .iter()
            .map(|row| serde_json::to_string(row).unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        fs::write(data_dir.join("tasks.jsonl"), format!("{body}\n")).unwrap();
    }

    async fn task_ids_by_deleted(data_dir: &Path) -> HashMap<String, bool> {
        let store = TaskStore::new(data_dir.to_path_buf());
        store
            .list(TaskListFilter {
                include_managed: Some(true),
                include_deleted: Some(true),
                ..Default::default()
            })
            .await
            .into_iter()
            .map(|task| (task.id, task.deleted))
            .collect()
    }

    #[test]
    fn managed_path_guard_matches_windows_case_variants_and_rejects_outside_paths() {
        let data_dir = Path::new(r"C:\Users\alice\.agenteam");
        assert!(is_managed_projects_path(
            data_dir,
            r"c:\users\alice\.agenteam\projects\AAA"
        ));
        assert!(is_managed_projects_path(
            data_dir,
            "C:/Users/alice/.agenteam/projects/aaa/"
        ));
        assert!(!is_managed_projects_path(
            data_dir,
            r"C:\Users\alice\.agenteam\projects"
        ));
        assert!(!is_managed_projects_path(
            data_dir,
            r"C:\Users\alice\.agenteam\projects2\AAA"
        ));
        assert!(!is_managed_projects_path(
            data_dir,
            r"C:\Users\alice\Desktop\AAA"
        ));
        assert!(!is_managed_projects_path(
            data_dir,
            r"C:\Users\alice\.agenteam\projects\..\outside"
        ));
        assert_eq!(
            normalize_workspace_path_identity(r"C:\Users\Alice\.agenteam\projects\AAA"),
            normalize_workspace_path_identity("c:/users/alice/.agenteam/projects/aaa")
        );
    }

    #[tokio::test]
    async fn deleting_managed_team_cleans_all_domains_and_preserves_live_and_external() {
        let temp = tempdir().unwrap();
        let data_dir = temp.path().to_path_buf();
        let target = data_dir.join("projects").join("AAA");
        let live_path = data_dir.join("projects").join("Live");
        let external_path = temp.path().join("external-workspace");
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&live_path).unwrap();
        fs::create_dir_all(&external_path).unwrap();
        let target_str = target.to_string_lossy().into_owned();
        let live_str = live_path.to_string_lossy().into_owned();
        let external_str = external_path.to_string_lossy().into_owned();

        write_json(
            &data_dir.join("projects.json"),
            &json!([
                { "id": "team-dead", "agentId": "team-dead", "name": "AAA", "path": target_str },
                { "id": "team-live", "agentId": "team-live", "name": "Live", "path": live_str },
                { "id": "team-ext", "agentId": "team-ext", "name": "External", "path": external_str }
            ]),
        );
        write_json(
            &data_dir.join("employees.json"),
            &json!({
                "version": 1,
                "employees": [
                    employee("emp-dead-lead", "team-dead", "项目负责人", "sess-dead-lead", &["sess-dead-arch"]),
                    employee("emp-dead-2", "team-dead", "智能体一号", "sess-dead-legacy", &[]),
                    employee("emp-old-orphan", "team-dead", "孤儿智能体", "sess-orphan-other", &[]),
                    employee("emp-live", "team-live", "在线智能体", "sess-live", &[]),
                    employee("emp-ext", "team-ext", "外部智能体", "sess-ext", &[])
                ]
            }),
        );
        write_json(
            &data_dir.join("sessions.json"),
            &json!([
                { "id": "sess-dead-lead", "agentDir": target_str, "agentId": "team-dead", "title": "项目负责人" },
                { "id": "sess-dead-arch", "agentDir": target_str, "title": "历史会话" },
                { "id": "sess-dead-legacy", "agentDir": target_str, "title": "智能体一号" },
                { "id": "sess-target-orphan", "agentDir": target_str, "title": "遗留幽灵" },
                { "id": "sess-orphan-other", "agentDir": "/somewhere/else", "title": "跨目录孤儿" },
                { "id": "sess-live", "agentDir": live_str, "agentId": "team-live", "employeeId": "emp-live", "title": "在线会话" },
                { "id": "sess-ext", "agentDir": external_str, "agentId": "team-ext", "employeeId": "emp-ext", "title": "外部会话" }
            ]),
        );
        for sid in ["sess-dead-lead", "sess-dead-legacy", "sess-target-orphan", "sess-orphan-other"] {
            write_json(&data_dir.join("sessions-v2").join(format!("{sid}.jsonl")), &json!({}));
        }
        write_json(&data_dir.join("sessions-v2").join("sess-live.jsonl"), &json!({}));
        write_json(&data_dir.join("sessions-v2").join("sess-ext.jsonl"), &json!({}));

        write_json(
            &data_dir.join("config.json"),
            &json!({
                "agents": [
                    { "id": "team-dead", "name": "Dead Team" },
                    { "id": "legacy-dead-path", "name": "Legacy Dead", "workspacePath": target_str },
                    { "id": "team-live", "name": "Live Team", "workspacePath": live_str },
                    { "id": "team-ext", "name": "External Team" }
                ],
                "imBotConfigs": [
                    { "id": "bot-dead", "defaultWorkspacePath": target_str },
                    { "id": "bot-live", "defaultWorkspacePath": live_str }
                ],
                "defaultWorkspacePath": target_str,
                "floatingBallSessionWorkspace": live_str,
                "workspacePluginOverrides": {}
            }),
        );

        let config_path = data_dir.join("config.json");
        let mut config_seed: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        config_seed["workspacePluginOverrides"] = json!({});
        config_seed["workspacePluginOverrides"][target_str.as_str()] = Value::Bool(true);
        config_seed["workspacePluginOverrides"][live_str.as_str()] = Value::Bool(true);
        write_json(&config_path, &config_seed);

        let kb_store = KnowledgeStore::new(data_dir.clone());
        let kb_dead = kb_store
            .create(KnowledgeBasePatch {
                name: Some("Dead KB".to_string()),
                curator_agent_id: Some(Some("team-dead".to_string())),
                curation_mode: Some(CurationMode::Auto),
                ..Default::default()
            })
            .unwrap();
        kb_store.add_linked_folder(&kb_dead.id, &target).unwrap();
        let kb_live = kb_store
            .create(KnowledgeBasePatch {
                name: Some("Live KB".to_string()),
                curator_agent_id: Some(Some("team-live".to_string())),
                curation_mode: Some(CurationMode::Auto),
                ..Default::default()
            })
            .unwrap();
        kb_store.add_linked_folder(&kb_live.id, &external_path).unwrap();

        write_tasks(
            &data_dir,
            &[
                task_row("task-dead-managed", "team-dead", &target_str, Some("memory_auto_update")),
                task_row("task-dead-heartbeat", "team-dead", "/other/path", Some("heartbeat")),
                task_row("task-dead-empty-ws", "", &target_str, None),
                task_row("task-live", "team-live", &live_str, Some("memory_evolution")),
                task_row("task-ext", "team-ext", &external_str, None),
            ],
        );
        write_json(
            &data_dir.join("cron_tasks.json"),
            &json!({
                "tasks": [
                    { "id": "cron-dead", "workspacePath": target_str },
                    { "id": "cron-live", "workspacePath": live_str },
                    { "id": "cron-ext", "workspacePath": external_str }
                ]
            }),
        );

        let task_store = TaskStore::new(data_dir.clone());
        let report = cleanup_dead_managed_team(
            &data_dir,
            &target_str,
            Some("team-dead"),
            Some(&task_store),
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.removed_projects, 1);
        assert_eq!(report.removed_employees, 3);
        assert_eq!(report.removed_sessions, 5);
        assert_eq!(report.removed_config_agents, 2);
        assert_eq!(report.removed_kb_linked_folders, 1);
        assert_eq!(report.cleared_kb_curators, 1);
        assert_eq!(report.deleted_tasks, 3);
        assert_eq!(report.removed_legacy_cron_rows, 1);
        assert!(report.removed_transcripts >= 4);

        // projects.json: only the live and external projects survive.
        let projects: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("projects.json")).unwrap())
                .unwrap();
        let project_ids: Vec<&str> = projects
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(project_ids, vec!["team-live", "team-ext"]);

        // employees.json: dead + orphan records gone, live/external intact.
        let employees: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("employees.json")).unwrap())
                .unwrap();
        let employee_ids: Vec<&str> = employees["employees"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(employee_ids, vec!["emp-live", "emp-ext"]);
        let deleted_sessions: Vec<&str> = employees["deletedSessionIds"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect();
        for sid in [
            "sess-dead-lead",
            "sess-dead-arch",
            "sess-dead-legacy",
            "sess-target-orphan",
            "sess-orphan-other",
        ] {
            assert!(deleted_sessions.contains(&sid), "missing tombstone {sid}");
        }

        // sessions.json: only live/external remain.
        let sessions: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("sessions.json")).unwrap())
                .unwrap();
        let session_ids: Vec<&str> = sessions
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(session_ids, vec!["sess-live", "sess-ext"]);

        // transcripts: dead removed, live/external preserved.
        assert!(!data_dir.join("sessions-v2").join("sess-dead-lead.jsonl").exists());
        assert!(data_dir.join("sessions-v2").join("sess-live.jsonl").exists());
        assert!(data_dir.join("sessions-v2").join("sess-ext.jsonl").exists());

        // config.json: dead agent + path-indexed residue removed, live/external intact.
        let config: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("config.json")).unwrap())
                .unwrap();
        let agent_ids: Vec<&str> = config["agents"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|a| a.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(agent_ids, vec!["team-live", "team-ext"]);
        let bot_ids: Vec<&str> = config["imBotConfigs"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|b| b.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(bot_ids, vec!["bot-live"]);
        assert!(config.get("defaultWorkspacePath").is_none());
        assert_eq!(
            config["floatingBallSessionWorkspace"].as_str(),
            Some(live_str.as_str())
        );
        assert!(config["workspacePluginOverrides"].get(live_str.as_str()).is_some());
        assert!(config["workspacePluginOverrides"].get(target_str.as_str()).is_none());

        // knowledge: dead curator cleared + linked folder unlinked, live untouched.
        let kbs = kb_store.list().unwrap();
        let dead_kb = kbs.iter().find(|kb| kb.id == kb_dead.id).unwrap();
        assert!(dead_kb.curator_agent_id.is_none());
        assert_eq!(dead_kb.curation_mode, CurationMode::Manual);
        assert!(dead_kb.linked_folders.is_empty());
        let live_kb = kbs.iter().find(|kb| kb.id == kb_live.id).unwrap();
        assert_eq!(live_kb.curator_agent_id.as_deref(), Some("team-live"));
        assert_eq!(live_kb.linked_folders.len(), 1);

        // tasks: dead team tasks soft-deleted (including managed background tasks), live/ext remain.
        let task_deleted = task_ids_by_deleted(&data_dir).await;
        assert_eq!(task_deleted.get("task-dead-managed"), Some(&true));
        assert_eq!(task_deleted.get("task-dead-heartbeat"), Some(&true));
        assert_eq!(task_deleted.get("task-dead-empty-ws"), Some(&true));
        assert_eq!(task_deleted.get("task-live"), Some(&false));
        assert_eq!(task_deleted.get("task-ext"), Some(&false));

        let cron: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("cron_tasks.json")).unwrap())
                .unwrap();
        let cron_ids: Vec<&str> = cron["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(cron_ids, vec!["cron-live", "cron-ext"]);

        // Tombstones prevent migration from resurrecting removed ghost sessions
        // even if a stale sessions.json row is restored from a backup.
        let mut stale_sessions: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("sessions.json")).unwrap())
                .unwrap();
        stale_sessions.as_array_mut().unwrap().push(json!({
            "id": "sess-dead-legacy",
            "agentDir": target_str,
            "title": "遗留幽灵"
        }));
        write_json(&data_dir.join("sessions.json"), &stale_sessions);
        assert_eq!(ensure_migrated_in_dir(&data_dir).unwrap(), 0);
        let remaining = employee_store::read_employees_snapshot_in_dir(&data_dir);
        assert!(remaining.iter().all(|emp| emp.team_agent_id == "team-live" || emp.team_agent_id == "team-ext"));
    }

    #[tokio::test]
    async fn fresh_team_cleanup_removes_legacy_orphans_without_touching_live_teams() {
        let temp = tempdir().unwrap();
        let data_dir = temp.path().to_path_buf();
        let target = data_dir.join("projects").join("AAA");
        let live_path = data_dir.join("projects").join("Live");
        fs::create_dir_all(&live_path).unwrap();
        let target_str = target.to_string_lossy().into_owned();
        let live_str = live_path.to_string_lossy().into_owned();

        write_json(
            &data_dir.join("projects.json"),
            &json!([
                { "id": "team-AAA-old", "agentId": "team-AAA-old", "name": "AAA", "path": target_str },
                { "id": "team-aaa-old", "agentId": "team-aaa-old", "name": "aaa", "path": target_str },
                { "id": "team-live", "agentId": "team-live", "name": "Live", "path": live_str }
            ]),
        );
        write_json(
            &data_dir.join("employees.json"),
            &json!({
                "version": 1,
                "employees": [
                    employee("emp-AAA-lead", "team-AAA-old", "项目负责人", "sess-AAA-lead", &["sess-AAA-old-arch"]),
                    employee("emp-AAA-2", "team-AAA-old", "智能体一号", "sess-AAA-2", &[]),
                    employee("emp-aaa-lead", "team-aaa-old", "项目负责人", "sess-aaa-lead", &[]),
                    employee("emp-aaa-2", "team-aaa-old", "智能体一号", "sess-aaa-2", &[]),
                    employee("emp-live", "team-live", "在线智能体", "sess-live", &[])
                ]
            }),
        );
        write_json(
            &data_dir.join("sessions.json"),
            &json!([
                { "id": "sess-AAA-lead", "agentDir": target_str, "title": "项目负责人" },
                { "id": "sess-AAA-old-arch", "agentDir": target_str, "title": "旧会话" },
                { "id": "sess-AAA-2", "agentDir": target_str, "title": "智能体一号" },
                { "id": "sess-aaa-lead", "agentDir": target_str, "title": "项目负责人" },
                { "id": "sess-aaa-2", "agentDir": target_str, "title": "智能体一号" },
                { "id": "sess-live", "agentDir": live_str, "agentId": "team-live", "employeeId": "emp-live", "title": "在线会话" }
            ]),
        );
        for sid in ["sess-AAA-lead", "sess-AAA-old-arch", "sess-aaa-lead", "sess-live"] {
            write_json(&data_dir.join("sessions-v2").join(format!("{sid}.jsonl")), &json!({}));
        }
        write_json(
            &data_dir.join("config.json"),
            &json!({
                "agents": [
                    { "id": "team-AAA-old", "name": "AAA old" },
                    { "id": "team-aaa-old", "name": "aaa old" },
                    { "id": "team-live", "name": "Live" }
                ],
                "defaultWorkspacePath": target_str,
                "workspacePluginOverrides": {}
            }),
        );
        write_tasks(
            &data_dir,
            &[
                task_row("task-aaa-memory", "team-AAA-old", &target_str, Some("memory_auto_update")),
                task_row("task-aaa-evo", "team-aaa-old", &target_str, Some("memory_evolution")),
                task_row("task-aaa-hb", "", &target_str, Some("heartbeat")),
                task_row("task-live", "team-live", &live_str, Some("memory_evolution")),
            ],
        );
        write_json(
            &data_dir.join("cron_tasks.json"),
            &json!({
                "tasks": [
                    { "id": "cron-AAA", "workspacePath": target_str },
                    { "id": "cron-live", "workspacePath": live_str }
                ]
            }),
        );

        let config_path = data_dir.join("config.json");
        let mut config_seed: Value =
            serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        config_seed["workspacePluginOverrides"] = json!({});
        config_seed["workspacePluginOverrides"][target_str.as_str()] = Value::Bool(true);
        config_seed["workspacePluginOverrides"][live_str.as_str()] = Value::Bool(true);
        write_json(&config_path, &config_seed);

        let task_store = TaskStore::new(data_dir.clone());
        let report = cleanup_dead_managed_team(
            &data_dir,
            &target_str,
            None,
            Some(&task_store),
            None,
        )
        .await
        .unwrap();

        assert_eq!(report.removed_projects, 2);
        assert_eq!(report.removed_employees, 4);
        assert_eq!(report.removed_sessions, 5);
        assert_eq!(report.removed_config_agents, 2);
        assert_eq!(report.deleted_tasks, 3);
        assert_eq!(report.removed_legacy_cron_rows, 1);

        let projects: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("projects.json")).unwrap())
                .unwrap();
        let project_ids: Vec<&str> = projects
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(project_ids, vec!["team-live"]);

        let employees = employee_store::read_employees_snapshot_in_dir(&data_dir);
        assert_eq!(employees.len(), 1);
        assert_eq!(employees[0].id, "emp-live");

        let sessions: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("sessions.json")).unwrap())
                .unwrap();
        let session_ids: Vec<&str> = sessions
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s.get("id").and_then(Value::as_str))
            .collect();
        assert_eq!(session_ids, vec!["sess-live"]);

        let task_deleted = task_ids_by_deleted(&data_dir).await;
        assert_eq!(task_deleted.get("task-aaa-memory"), Some(&true));
        assert_eq!(task_deleted.get("task-aaa-evo"), Some(&true));
        assert_eq!(task_deleted.get("task-aaa-hb"), Some(&true));
        assert_eq!(task_deleted.get("task-live"), Some(&false));

        // Migration after a blank/template AAA team lands must promote zero ghosts.
        assert_eq!(ensure_migrated_in_dir(&data_dir).unwrap(), 0);
        assert_eq!(employee_store::read_employees_snapshot_in_dir(&data_dir).len(), 1);
        assert!(!data_dir.join("sessions-v2").join("sess-AAA-lead.jsonl").exists());
        assert!(data_dir.join("sessions-v2").join("sess-live.jsonl").exists());
    }

    #[tokio::test]
    async fn cleanup_refuses_external_paths_and_never_mutates_them() {
        let temp = tempdir().unwrap();
        let data_dir = temp.path().join(".agenteam");
        let external = temp.path().join("Desktop").join("MyProject");
        fs::create_dir_all(&data_dir.join("projects")).unwrap();
        fs::create_dir_all(&external).unwrap();
        let external_str = external.to_string_lossy().into_owned();
        let employees_file = json!({
            "version": 1,
            "employees": [employee("emp-ext", "team-ext", "外部智能体", "sess-ext", &[])]
        });
        write_json(&data_dir.join("employees.json"), &employees_file);
        let sessions_file = json!([
            { "id": "sess-ext", "agentDir": external_str, "agentId": "team-ext", "employeeId": "emp-ext" }
        ]);
        write_json(&data_dir.join("sessions.json"), &sessions_file);
        write_json(&data_dir.join("sessions-v2").join("sess-ext.jsonl"), &json!({}));
        write_json(
            &data_dir.join("projects.json"),
            &json!([{ "id": "team-ext", "agentId": "team-ext", "path": external_str }]),
        );

        let result = cleanup_dead_managed_team(
            &data_dir,
            &external_str,
            Some("team-ext"),
            None,
            None,
        )
        .await;
        assert!(result.is_err());

        let employees_after: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("employees.json")).unwrap())
                .unwrap();
        assert_eq!(employees_after, employees_file);
        let sessions_after: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("sessions.json")).unwrap())
                .unwrap();
        assert_eq!(sessions_after, sessions_file);
        assert!(data_dir.join("sessions-v2").join("sess-ext.jsonl").exists());
        let projects_after: Value =
            serde_json::from_str(&fs::read_to_string(data_dir.join("projects.json")).unwrap())
                .unwrap();
        assert_eq!(projects_after.as_array().unwrap().len(), 1);
        assert!(external.exists());
    }
}
