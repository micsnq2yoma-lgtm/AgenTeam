use super::*;
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Team {
    enabled: bool,
    pub(super) metered: Option<Limits>,
}

// Snapshot existing teams once, before accepting any automatic work.
pub(super) fn bootstrap(q: &mut Queue, data: &Path) -> Result<(), String> {
    if q.legacy.is_none() {
        let rows: Vec<Value> = match std::fs::read_to_string(data.join("projects.json")) {
            Ok(s) => {
                serde_json::from_str(s.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Err(e) => return Err(e.to_string()),
        };
        q.legacy = Some(
            rows.iter()
                .filter_map(|r| r["agentId"].as_str().map(String::from))
                .chain(q.items.iter().map(|i| i.team.clone()))
                .chain(q.policy.seats.iter().map(|s| s.team.clone()))
                .collect(),
        );
    }
    Ok(())
}
impl Queue {
    pub(super) fn enabled(&self, t: &str) -> bool {
        self.teams
            .get(t)
            .map(|v| v.enabled)
            .unwrap_or_else(|| self.legacy.as_ref().is_some_and(|old| !old.contains(t)))
    }
    pub(super) fn configure(
        &mut self,
        t: &str,
        enabled: bool,
        metered: Option<Limits>,
    ) -> Result<(), String> {
        if metered
            .as_ref()
            .is_some_and(|l| l.daily == 0 || l.turns != 1 || l.concurrent == 0)
        {
            return Err("Invalid metered limits".into());
        }
        self.teams.insert(t.into(), Team { enabled, metered });
        Ok(())
    }
    fn find_temp(&self, t: &str, id: &str) -> Result<(&Item, &Assignment), String> {
        self.items
            .iter()
            .filter(|i| i.team == t)
            .find_map(|i| {
                i.assignment
                    .as_ref()
                    .filter(|a| a.temporary && a.message == id)
                    .map(|a| (i, a))
            })
            .ok_or_else(|| "Assistant not found".into())
    }
    pub(super) fn pin(&mut self, t: &str, id: &str, pinned: bool) -> Result<(), String> {
        self.find_temp(t, id)?;
        if pinned {
            self.pinned.insert(id.into());
        } else {
            self.pinned.remove(id);
        }
        Ok(())
    }
    pub(super) fn record(&self, t: &str, id: &str) -> Result<String, String> {
        let (i, a) = self.find_temp(t, id)?;
        Ok(format!(
            "{} | {} | {} | {} | {} | {} | {}",
            i.job.id,
            serde_json::to_value(i.state).map_err(|e| e.to_string())?,
            a.pool,
            a.reason,
            a.started,
            i.settled.map(|v| v.to_string()).unwrap_or_default(),
            self.trees
                .get(id)
                .map(|l| l.worktree_path.display().to_string())
                .unwrap_or_default()
        ))
    }
    pub(super) fn stop_target(&self, t: &str, id: &str) -> Result<String, String> {
        let (i, a) = self.find_temp(t, id)?;
        if i.state != State::Running {
            return Err("Already settled".into());
        }
        Ok(a.session.clone())
    }
    pub(super) fn cancel_temp(&mut self, team_id: &str, id: &str) -> Result<(), String> {
        let charge = !self.stop_target(team_id, id)?.is_empty();
        let i = self
            .items
            .iter_mut()
            .find(|i| i.team == team_id && i.assignment.as_ref().is_some_and(|a| a.message == id))
            .ok_or("Missing job")?;
        i.state = State::Cancelled;
        i.settled = Some(now());
        if let Some(a) = &i.assignment {
            self.health.entry(a.pool.clone()).or_default().probe = false;
        }
        self.finish_count(id, charge)?;
        Ok(())
    }
    pub(super) fn desktop(&self, t: &str, time: i64) -> Value {
        let mut pools = BTreeMap::new();
        for s in self.policy.routes().filter(|s| s.team == t) {
            let h = self.health.get(&s.pool).cloned().unwrap_or_default();
            let state = if h.disabled {
                "disabled"
            } else if h.blocked
                || h.debt
                || s.cost == Cost::Unknown
                || (s.cost == Cost::Metered
                    && self.teams.get(t).and_then(|v| v.metered.as_ref()).is_none())
            {
                "blocked"
            } else if self.offline_until > time {
                "offline"
            } else if !h.ready(time)
                || s.expires <= time
                || self
                    .policy
                    .snapshot(&s.account_scope)
                    .is_none_or(|v| v.expires <= time || v.overage || v.used >= 90)
            {
                "limited"
            } else {
                "available"
            };
            pools.insert(&s.pool, state);
        }
        let pools: Vec<_> = pools
            .into_iter()
            .map(|(name, state)| json!({ "name":name,"state":state}))
            .collect();
        let mut active = 0;
        let mut waiting = 0;
        let mut assistants = vec![];
        for i in self.items.iter().filter(|i| i.team == t) {
            let running = i.state == State::Running;
            active += usize::from(running);
            waiting += usize::from(i.state == State::Waiting);
            let Some(a) = i.assignment.as_ref().filter(|a| a.temporary) else {
                continue;
            };
            let id = &a.message;
            let pinned = self.pinned.contains(id);
            let dirty = !running && self.trees.contains_key(id);
            let pending = dirty || i.state == State::Failed;
            if running
                || pending
                || pinned
                || time.saturating_sub(i.settled.unwrap_or(a.started)) < 900
            {
                assistants.push(json!({"id":id,"title":i.job.id,"running":running,"pending":pending,"dirty":dirty,"pinned":pinned}));
            }
        }
        json!({"enabled":self.enabled(t),"paused":self.paused,"active":active,"queueLength":waiting,"metered":self.teams.get(t).and_then(|v|v.metered.as_ref()),"pools":pools,"assistants":assistants})
    }
}
fn team_access<T>(
    team: &str,
    write: bool,
    f: impl FnOnce(&mut Queue) -> Result<T, String>,
) -> Result<T, String> {
    if crate::im::config_store::project_id_for_agent(team).is_none() {
        return Err("Unknown team".into());
    }
    access(write, |q, _| f(q))
}
#[tauri::command]
pub(crate) fn cmd_dispatch_team_status(team_id: String) -> Result<Value, String> {
    team_access(&team_id, false, |q| Ok(q.desktop(&team_id, now())))
}
#[tauri::command]
pub(crate) fn cmd_dispatch_team_policy(
    team_id: String,
    enabled: bool,
    metered: Option<Limits>,
) -> Result<(), String> {
    team_access(&team_id, true, |q| q.configure(&team_id, enabled, metered))?;
    WAKE.notify_one();
    Ok(())
}
#[tauri::command]
pub(crate) fn cmd_dispatch_pin(team_id: String, id: String, pinned: bool) -> Result<(), String> {
    team_access(&team_id, true, |q| q.pin(&team_id, &id, pinned))
}
#[tauri::command]
pub(crate) fn cmd_dispatch_record(team_id: String, id: String) -> Result<String, String> {
    team_access(&team_id, false, |q| q.record(&team_id, &id))
}
#[tauri::command]
pub(crate) async fn cmd_dispatch_stop(team_id: String, id: String) -> Result<(), String> {
    let session = team_access(&team_id, false, |q| q.stop_target(&team_id, &id))?;
    let _guard = crate::sidecar::acquire_session_lifecycle(&[&session]).await;
    let manager = crate::management_api::get_sidecar_state().ok_or("Runtime unavailable")?;
    team_access(&team_id, true, |q| {
        if q.stop_target(&team_id, &id)? != session {
            return Err("Session changed".into());
        }
        if !session.is_empty() {
            crate::sidecar::session_lifecycle::retire_session_writer_strict(manager, &session)?;
        }
        q.cancel_temp(&team_id, &id)
    })?;
    WAKE.notify_one();
    Ok(())
}
