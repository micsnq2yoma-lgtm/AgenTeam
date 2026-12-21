use super::{
    compute_file_sha256_hex, MailAccessPolicy, MailApp, MailAuthorizedTaskView, MailCandidateTaskView,
    MailError, MailErrorCode, MailResult,
};
use crate::mail_service::account::{now_ms, MailAuthorizedTask};
use serde::Serialize;
use crate::task::{Task, TaskExecutionMode, TaskExecutor, TaskStatus};
use crate::workspace_path::workspace_path_identity_for_access as identity;
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

fn invalid() -> MailError {
    MailError::new(MailErrorCode::InvalidRequest, "Refresh task authorization")
}

fn unique<'a>(rows: &'a Value, matches: impl Fn(&Value) -> bool) -> Option<&'a Value> {
    let mut rows = rows.as_array()?.iter().filter(|r| matches(r));
    let first = rows.next()?;
    rows.next().is_none().then_some(first)
}

struct Catalog {
    projects: Value,
    config: Value,
    sessions: Value,
}

impl Catalog {
    fn load() -> Option<Self> {
        let root = crate::app_dirs::agenteam_data_dir()?;
        let load = |name: &str| -> Option<Value> {
            let text = std::fs::read_to_string(root.join(name)).ok()?;
            serde_json::from_str(crate::utils::bom::strip_bom(&text)).ok()
        };
        Some(Self {
            projects: load("projects.json")?,
            config: load("config.json")?,
            sessions: load("sessions.json").unwrap_or_default(),
        })
    }

    // The same snapshot rules apply to projection, both consent steps and every read.
    // A stale grant remains revocable but never substitutes for a missing owner.
    fn candidate(&self, task: &Task) -> Option<MailCandidateTaskView> {
        if crate::task::validate_safe_id(&task.id, "taskId").is_err()
            || task.deleted || task.status != TaskStatus::Running || task.executor != TaskExecutor::Agent
            || crate::task::is_managed_task(task) || task.managed_kind.is_some()
            || !matches!(task.execution_mode, TaskExecutionMode::Scheduled | TaskExecutionMode::Recurring)
        {
            return None;
        }
        let key = identity(&task.workspace_path);
        if key.is_empty() || task.workspace_id.is_empty() { return None; }
        let project = unique(&self.projects, |p| {
            p["path"].as_str().is_some_and(|path| identity(path) == key)
        })?;
        let owner = project["agentId"].as_str().filter(|id| !id.is_empty())?;
        let project_id = project["id"].as_str().filter(|id| !id.is_empty())?;
        if !project["archivedAt"].is_null() || project["internal"] == true
            || unique(&self.projects, |p| p["agentId"] == owner).is_none()
            || unique(&self.projects, |p| p["id"] == project_id).is_none()
            || (task.workspace_id != owner && task.workspace_id != project_id)
        {
            return None;
        }
        let agent = unique(&self.config["agents"], |a| a["id"] == owner)?;
        if let Some(workspace) = agent["workspacePath"].as_str().filter(|p| !p.is_empty()) {
            if identity(workspace) != key { return None; }
        }
        let overrides = &agent["pluginOverrides"];
        let mail = |v: &Value| v.as_array().is_some_and(|items| items.iter().any(|item| item == "mail"));
        let enabled = mail(&overrides["enabled"]) || (!mail(&overrides["disabled"])
            && overrides["features"]["agenteam.mail"].as_bool()
                .or_else(|| overrides["features"]["mail"].as_bool())
                .unwrap_or_else(|| mail(&self.config["enabledOfficialToolIds"])));
        if !enabled || !agent["archivedAt"].is_null() || agent["deleted"] == true || project["deleted"] == true { return None; }
        let team_name = [agent.get("displayName"), project.get("displayName"), agent.get("name"), project.get("name")]
            .into_iter().flatten().filter_map(Value::as_str).map(str::trim)
            .find(|name| !name.is_empty() && uuid::Uuid::parse_str(name).is_err())?;
        use crate::sidecar::runtime_identity::{
            admit_runtime_identity, distribution_default_runtime_identity, persisted_session_identity,
            resolve_agent_runtime_identity_from_values, RuntimeIdentity,
        };
        let reused = crate::task_execution::reused_session(task);
        let runtime = if let Some(id) = reused {
            let session = unique(&self.sessions, |s| s["id"] == id)?;
            if session["deleted"] == true || identity(session["agentDir"].as_str()?) != key {
                return None;
            }
            persisted_session_identity(session)
        } else if let Some(name) = task.runtime.as_deref() {
            let source = task.runtime_config.as_ref().and_then(|cfg| cfg["source"].as_str());
            admit_runtime_identity(RuntimeIdentity::new(Some(name), source))
        } else {
            resolve_agent_runtime_identity_from_values(
                &self.config, &self.projects, std::path::Path::new(&task.workspace_path),
            ).unwrap_or_else(distribution_default_runtime_identity)
        }.runtime;
        Some(MailCandidateTaskView {
            task_id: task.id.clone(), task_name: task.name.clone(),
            workspace_id: task.workspace_id.clone(), team_name: team_name.into(),
            runtime_supported: runtime == "builtin", effective_runtime: runtime.clone(),
            uses_shared_external_session: reused.is_some() && runtime != "builtin",
            already_authorized: false,
        })
    }
}

pub(crate) fn eligible_runtime(task: &Task) -> bool {
    Catalog::load().and_then(|catalog| catalog.candidate(task)).is_some_and(|v| v.runtime_supported)
}

fn same_digest(a: &str, b: &str) -> bool {
    a.len() == 64 && crate::external_cli::constant_time_eq(a.as_bytes(), b.as_bytes())
}

pub(super) fn project_task_views(policy: &MailAccessPolicy) -> (Vec<MailAuthorizedTaskView>, Vec<MailCandidateTaskView>) {
    let store = crate::task::get_task_store();
    let catalog = Catalog::load();
    let candidates: Vec<_> = store.zip(catalog.as_ref()).map(|(store, catalog)| {
        store.blocking_list_active_tasks_snapshot().iter().filter_map(|task| {
            let mut view = catalog.candidate(task)?;
            view.already_authorized = policy.authorized_tasks.iter().any(|a| a.task_id == task.id);
            Some(view)
        }).collect()
    }).unwrap_or_default();
    let views = policy.authorized_tasks.iter().map(|a| {
        let current = candidates.iter().find(|v| v.task_id == a.task_id && v.workspace_id == a.workspace_id);
        let task = current.cloned().unwrap_or_else(|| MailCandidateTaskView {
            task_id: a.task_id.clone(), already_authorized: true, ..Default::default()
        });
        let status = match (current, store) {
            (Some(v), Some(store)) if v.runtime_supported && compute_file_sha256_hex(&store.task_md_file_path(&v.task_id))
                .is_some_and(|digest| same_digest(&digest, &a.task_md_sha256)) => "active",
            (Some(_), _) => "stale",
            _ => "missing",
        };
        MailAuthorizedTaskView { task, status: status.into(), authorized_at_ms: a.authorized_at_ms,
            allow_safe_attachments: a.allow_safe_attachments }
    }).collect();
    (views, candidates)
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Binding {
    task: MailCandidateTaskView,
    session: Option<String>,
    workspace_key: String,
    team_id: String,
    mailboxes: Vec<(String, String)>,
    digest: String,
}

impl Binding {
    fn matches(&self, live: &Self) -> bool {
        same_digest(&self.digest, &live.digest) && self.task == live.task
            && self.workspace_key == live.workspace_key && self.team_id == live.team_id
            && self.mailboxes == live.mailboxes && self.session == live.session
    }
}

fn snapshot(app: &MailApp, id: &str) -> MailResult<Binding> {
    let store = crate::task::get_task_store().ok_or_else(invalid)?;
    let task = store.blocking_get_task_snapshot(id).ok_or_else(invalid)?;
    let catalog = Catalog::load().ok_or_else(invalid)?;
    let view = catalog.candidate(&task)
        .filter(|v| v.runtime_supported).ok_or_else(invalid)?;
    let digest = compute_file_sha256_hex(&store.task_md_file_path(&task.id)).ok_or_else(invalid)?;
    let mailboxes: Vec<_> = app.store.list()?.into_iter().filter(|a| a.enabled)
        .map(|a| (a.name, a.address)).collect();
    if mailboxes.is_empty() { return Err(invalid()); }
    let workspace_key = identity(&task.workspace_path);
    let team_id = unique(&catalog.projects, |p| {
        p["path"].as_str().is_some_and(|path| identity(path) == workspace_key)
    }).and_then(|p| p["agentId"].as_str()).ok_or_else(invalid)?;
    Ok(Binding {
        task: view, session: crate::task_execution::reused_session(&task).map(str::to_owned),
        workspace_key, team_id: team_id.into(), mailboxes, digest,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    #[serde(flatten)]
    task: MailCandidateTaskView,
    enabled_mailbox_count: usize,
    single_mailbox_address: Option<String>,
    current_task_md_sha256: String,
    confirmation_nonce: String,
}

#[derive(Default)]
struct Challenges(VecDeque<(String, Instant, Binding)>);

impl Challenges {
    fn issue(&mut self, binding: Binding, now: Instant) -> String {
        self.0.retain(|(_, expiry, _)| *expiry > now);
        if self.0.len() >= 256 { self.0.pop_front(); }
        let nonce = uuid::Uuid::new_v4().to_string();
        self.0.push_back((nonce.clone(), now + Duration::from_secs(120), binding));
        nonce
    }

    fn take(&mut self, nonce: &str, id: &str, now: Instant) -> Option<Binding> {
        let index = self.0.iter().position(|(key, _, _)| key == nonce)?;
        let (_, expiry, binding) = self.0.remove(index)?;
        (expiry > now && binding.task.task_id == id).then_some(binding)
    }
}

fn challenges() -> &'static Mutex<Challenges> {
    static TABLE: OnceLock<Mutex<Challenges>> = OnceLock::new();
    TABLE.get_or_init(Default::default)
}

pub(super) fn prepare(app: &MailApp, id: &str) -> MailResult<Card> {
    let binding = snapshot(app, id)?;
    let nonce = challenges().lock().map_err(|_| invalid())?.issue(binding.clone(), Instant::now());
    Ok(Card {
        task: binding.task, enabled_mailbox_count: binding.mailboxes.len(),
        single_mailbox_address: (binding.mailboxes.len() == 1).then(|| binding.mailboxes[0].1.clone()),
        current_task_md_sha256: binding.digest, confirmation_nonce: nonce,
    })
}

pub(super) fn commit(app: &MailApp, id: &str, nonce: &str, attachments: Option<bool>) -> MailResult<()> {
    // Remove before disk I/O, so even a failed confirmation consumes the nonce.
    let bound = challenges().lock().map_err(|_| invalid())?.take(nonce, id, Instant::now()).ok_or_else(invalid)?;
    let live = snapshot(app, id)?;
    if !bound.matches(&live) {
        return Err(invalid());
    }
    app.store.upsert_authorized_task(grant(live, attachments))?;
    Ok(())
}

fn grant(live: Binding, attachments: Option<bool>) -> MailAuthorizedTask {
    MailAuthorizedTask {
        task_id: live.task.task_id, workspace_id: live.task.workspace_id,
        task_md_sha256: live.digest, allow_safe_attachments: attachments.unwrap_or(false),
        authorized_at_ms: now_ms(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn task() -> Task {
        serde_json::from_value(json!({
            "id":"t", "name":"Invoice", "executor":"agent", "workspaceId":"p",
            "workspacePath":"/ws", "executionMode":"recurring", "runtime":"builtin",
            "runMode":"single-session", "sessionIds":[], "status":"running",
            "tags":[], "createdAt":1, "updatedAt":1, "statusHistory":[], "dispatchOrigin":"direct"
        })).unwrap()
    }

    fn catalog() -> Catalog {
        Catalog {
            projects: json!([{"id":"p","agentId":"a","path":"/ws"}]),
            config: json!({"agents":[{"id":"a","name":"财务","pluginOverrides":{"enabled":["mail"]}}]}),
            sessions: json!([
                {"id":"external","agentDir":"/ws","runtime":"codex","runtimeSource":"system-cli"},
                {"id":"local","agentDir":"/ws","runtime":"builtin"}
            ]),
        }
    }

    #[test]
    fn filters_non_running_or_unowned_tasks_and_resolves_shared_sessions() {
        let mut c = catalog();
        let mut t = task();
        let view = c.candidate(&t).unwrap();
        assert_eq!(view.team_name, "财务");
        assert!(view.runtime_supported);
        t.execution_mode = TaskExecutionMode::Once;
        assert!(c.candidate(&t).is_none());
        t.execution_mode = TaskExecutionMode::Scheduled;
        t.deleted = true;
        assert!(c.candidate(&t).is_none());
        t.deleted = false;
        t.status = TaskStatus::Stopped;
        assert!(c.candidate(&t).is_none());
        t.status = TaskStatus::Running;
        t.managed_kind = Some("internal".into());
        assert!(c.candidate(&t).is_none());
        t.managed_kind = None;
        t.preselected_session_id = Some("external".into());
        t.session_ids = vec!["local".into()];
        let view = c.candidate(&t).unwrap();
        assert!(!view.runtime_supported && view.uses_shared_external_session);
        t.preselected_session_id = None;
        assert!(c.candidate(&t).unwrap().runtime_supported);
        t.session_ids = vec!["external".into()];
        assert!(!c.candidate(&t).unwrap().runtime_supported);
        t.session_ids.clear();
        t.runtime = Some("codex".into());
        assert!(!c.candidate(&t).unwrap().runtime_supported);
        c.config["agents"][0]["pluginOverrides"] = json!({"disabled":["mail"]});
        assert!(c.candidate(&t).is_none());
        c = catalog();
        c.projects[0]["archivedAt"] = json!("archived");
        assert!(c.candidate(&t).is_none());
        c.projects = json!([{"id":"p","agentId":"a","path":"/ws"},{"id":"p2","path":"/ws"}]);
        assert!(c.candidate(&t).is_none());
    }

    #[test]
    fn grant_is_single_use_expiring_and_bound_to_task_scope_and_file_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("task.md");
        std::fs::write(&path, b"read").unwrap();
        let binding = Binding {
            task: catalog().candidate(&task()).unwrap(), session: None,
            workspace_key: "/ws".into(), team_id: "a".into(),
            mailboxes: vec![("work".into(), "work@example.org".into())],
            digest: compute_file_sha256_hex(&path).unwrap(),
        };
        let now = Instant::now();
        let mut table = Challenges::default();
        let token = table.issue(binding.clone(), now);
        assert!(table.take(&token, "t", now).unwrap().matches(&binding));
        assert!(table.take(&token, "t", now).is_none());
        let token = table.issue(binding.clone(), now);
        assert!(table.take(&token, "other", now).is_none());
        assert!(table.take(&token, "t", now).is_none());
        let token = table.issue(binding.clone(), now);
        assert!(table.take(&token, "t", now + Duration::from_secs(120)).is_none());
        let mut edited = binding.clone();
        std::fs::write(&path, b"read!").unwrap();
        edited.digest = compute_file_sha256_hex(&path).unwrap();
        assert!(!binding.matches(&edited));
        let mut moved = binding.clone();
        moved.task.workspace_id = "elsewhere".into();
        assert!(!binding.matches(&moved));
        assert!(!grant(binding.clone(), None).allow_safe_attachments);
        assert!(grant(binding, Some(true)).allow_safe_attachments);
    }
}
