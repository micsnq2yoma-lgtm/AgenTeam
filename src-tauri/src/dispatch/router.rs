use super::*;
use tauri::Manager;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Seat {
    pub team: String,
    pub root: String,
    pub session: String,
    pub employee: Option<String>,
    pub workspace: PathBuf,
    pub family: String,
    pub model: String,
    pub provider: String,
    pub effort: Option<String>,
    pub role: String,
    pub quality: u8,
    pub cost: Cost,
    pub account_scope: String,
    pub pool: String,
    pub permission: String,
    pub context: u8,
    pub matter: Option<String>,
    pub scarce: bool,
    pub expires: i64,
    pub fingerprint: String,
    pub write: bool,
    pub heavy: bool,
    pub browser: bool,
    pub peak_bytes: u64,
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
pub(super) enum Cost {
    Included,
    Organization,
    Metered,
    Unknown,
}
#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Limits {
    pub daily: usize,
    pub turns: u32,
    pub concurrent: usize,
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Policy {
    pub(super) seats: Vec<Seat>,
    pub(super) backup_targets: Vec<Backup>,
    pub(super) metered: Option<Limits>,
    pub(super) quota: BTreeMap<String, Snapshot>,
    // Explicit desktop mapping. Never guess an account from a provider alias.
    pub(super) windows: BTreeMap<String, Vec<(String, String)>>,
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Default)]
pub(super) struct Assignment {
    #[serde(default)]
    pub borrowed_for: Option<String>,
    pub session: String,
    pub pool: String,
    pub volumes: Vec<PathBuf>,
    pub peak: u64,
    pub message: String,
    pub reason: String,
    pub temporary: bool,
    #[serde(default)]
    pub fresh: Option<Seat>,
    pub paid: bool,
    pub started: i64,
    pub account: String,
    pub workspace: PathBuf,
}
pub(super) fn independent(author: Option<&str>, family: &str) -> bool {
    author.is_some_and(|a| {
        !a.trim().is_empty()
            && !family.trim().is_empty()
            && !a.trim().eq_ignore_ascii_case(family.trim())
    })
}
#[allow(clippy::too_many_arguments)]
pub(super) fn rank(
    continuity: bool,
    tier: u8,
    cost: u8,
    used: u8,
    scarce: bool,
    temp: bool,
    load: usize,
    last: i64,
) -> impl Ord {
    (
        !continuity,
        tier,
        cost,
        used >= 80,
        scarce,
        temp,
        load,
        last,
    )
}

fn matches_binding(s: &Seat, data: &Path, rows: &[Value]) -> bool {
    if s.employee.is_none() {
        return s.session.is_empty()
            && !s.heavy
            && !s.browser
            && if s.write {
                matches!(s.permission.as_str(), "auto-edit" | "acceptEdits")
            } else {
                matches!(s.permission.as_str(), "plan" | "suggest")
            }
            && crate::management_api::matter::team_of(&s.workspace).as_deref() == Some(&s.team);
    }
    let Some(row) = rows.iter().find(|r| r["id"] == s.session) else {
        return false;
    };
    if row["agentDir"].as_str().map(Path::new) != Some(&s.workspace)
        || row["permissionMode"] != s.permission
        || row["providerId"] != s.provider
        || !(row["modelId"] == s.model || row["model"] == s.model)
        || row["reasoningEffort"].as_str() != s.effort.as_deref()
    {
        return false;
    }
    if crate::management_api::matter::team_of(&s.workspace).as_deref() != Some(&s.team) {
        return false;
    }
    if rows.iter().filter(|r| r["id"] == s.session).count() != 1 {
        return false;
    }
    let employees = crate::employee_store::read_employees_snapshot_in_dir(data);
    if let Some(id) = &s.employee {
        !crate::session_visibility::is_hidden_or_ephemeral(row)
            && employees.iter().any(|e| {
                e.id == *id
                    && e.team_agent_id == s.team
                    && e.active_session_id == s.session
                    && e.default_target.as_ref().is_some_and(|t| {
                        t.provider_id.as_ref() == Some(&s.provider)
                            && t.model_id.as_ref().or(t.model.as_ref()) == Some(&s.model)
                            && t.reasoning_effort == s.effort
                    })
            })
    } else {
        false
    }
}
impl Queue {
    pub fn choose(&mut self, n: usize, data: &Path) -> Result<Assignment, String> {
        if self.paused {
            return Err("Paused".into());
        }
        if !self.runnable(n) {
            return Err("Waiting for dependencies".into());
        }
        let i = &self.items[n];
        let j = &i.job;
        let time = now();
        if self.offline_until > time {
            return Err("Local network offline".into());
        }
        let active: Vec<_> = self
            .items
            .iter()
            .filter(|x| x.state == State::Running)
            .collect();
        if active.len() >= 4
            || active
                .iter()
                .any(|x| x.job.heavy && j.heavy || x.job.browser && j.browser)
        {
            return Err("Resource slots full".into());
        }
        let rows: Vec<Value> = serde_json::from_slice(
            &std::fs::read(data.join("sessions.json")).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
        // A queued grant cannot outlive removal or reassignment of its coordinator.
        if !rows
            .iter()
            .any(|r| r["id"] == i.root && !crate::session_visibility::is_hidden_or_ephemeral(r))
            || !crate::employee_store::read_employees_snapshot_in_dir(data)
                .iter()
                .any(|e| {
                    e.team_agent_id == i.team
                        && e.active_session_id == i.root
                        && e.coordinator_guardrails.is_some()
                })
        {
            return Err("Coordinator authorization expired".into());
        }
        let activity = crate::logger::get_app_handle()
            .and_then(|app| {
                app.try_state::<std::sync::Arc<crate::session_activity::SessionActivityRegistry>>()
            })
            .ok_or("Activity unavailable")?;
        let mut options = Vec::new();
        let mut refusal = "No approved eligible seat".to_string();
        let backups = self
            .policy
            .backup_targets
            .iter()
            .filter(|b| b.valid() && self.policy.seats.contains(&b.primary))
            .map(|b| (&b.target, Some(&b.primary)));
        for (s, source) in self.policy.seats.iter().map(|s| (s, None)).chain(backups) {
            let primary = source.unwrap_or(s);
            let named = j.employee.is_some() && j.employee == primary.employee;
            if (named || self.borrowed.contains_key(&primary.session))
                && active.iter().any(|x| {
                    x.team == i.team
                        && (x.job.employee == primary.employee
                            || x.assignment
                                .as_ref()
                                .is_some_and(|a| a.session == primary.session))
                })
            {
                continue;
            }
            let lease = self.borrowed.get(&primary.session);
            if source.is_some() {
                if !named
                    || j.continuity.is_some()
                    || j.review
                    || primary.expires <= time
                    || primary.quality < j.quality
                    || !matches_binding(primary, data, &rows)
                    || activity.is_live_busy(&primary.session)
                    || activity
                        .interactive()
                        .iter()
                        .any(|b| b.session_id == primary.session)
                {
                    continue;
                }
                let h = self.health.get(&primary.pool).cloned().unwrap_or_default();
                let Some(v) = self.policy.snapshot(&primary.account_scope) else {
                    continue;
                };
                if h.disabled
                    || h.probe
                    || v.expires <= time
                    || lease.is_some_and(|l| l.pool != s.pool)
                {
                    continue;
                }
                let unavailable = !h.ready(time) || h.debt || v.used >= 90 || v.overage;
                if !unavailable
                    && !lease.is_some_and(|l| l.proven && !l.restore(time, j.continuity.is_none()))
                {
                    continue;
                }
            } else if let Some(l) = lease {
                if !named || j.continuity.is_some() || (l.proven && !l.restore(time, true)) {
                    continue;
                }
            }
            let temp = s.employee.is_none();
            let context = rows
                .iter()
                .find(|row| row["id"] == s.session)
                .and_then(|r| r["lastContextUsage"]["usedPercent"].as_f64())
                .unwrap_or_default()
                .max(f64::from(s.context));
            if s.team != i.team
                || s.root != i.root
                || s.session == i.root
                || s.expires <= time
                || s.role != j.role
                || s.quality < j.quality
                || j.employee.is_some() && j.employee != primary.employee
                || j.write != s.write
                || !j.write && !matches!(s.permission.as_str(), "plan" | "suggest")
                || j.browser && !s.browser
                || j.heavy && !s.heavy
                || j.review
                    && (temp
                        || s.write
                        || !matches!(s.permission.as_str(), "plan" | "suggest")
                        || !independent(j.author_family.as_deref(), &s.family))
                || context >= 85.0
                || context >= 70.0 && (s.matter.is_none() || s.matter != j.continuity)
                || activity.is_live_busy(&s.session)
                || activity
                    .interactive()
                    .iter()
                    .any(|b| b.session_id == s.session)
                || active.iter().any(|x| {
                    x.assignment.as_ref().is_some_and(|a| {
                        !temp && a.session == s.session || temp && a.temporary && x.team == i.team
                    })
                })
                || !matches_binding(s, data, &rows)
            {
                continue;
            }
            let Some(snapshot) = self.policy.snapshot(&s.account_scope) else {
                continue;
            };
            if snapshot.expires <= time
                || snapshot.used >= 90
                || snapshot.overage
                || s.account_scope.is_empty()
            {
                continue;
            }
            let health = self.health.get(&s.pool).cloned().unwrap_or_default();
            if !health.ready(time) || health.debt {
                continue;
            }
            let paid = s.cost == Cost::Metered;
            if s.cost == Cost::Unknown {
                continue;
            }
            if paid {
                let Some(limits) = self.teams.get(&i.team).and_then(|t| t.metered.as_ref()) else {
                    continue;
                };
                // One direct inbox request. No automatic continuations or retries on paid seats.
                if j.turns != 1
                    || limits.turns < 1
                    || active
                        .iter()
                        .filter(|x| {
                            x.team == i.team && x.assignment.as_ref().is_some_and(|a| a.paid)
                        })
                        .count()
                        >= limits.concurrent
                    || self
                        .items
                        .iter()
                        .filter(|x| x.team == i.team)
                        .filter_map(|x| x.assignment.as_ref())
                        .filter(|a| {
                            a.paid
                                && !self.refunded.contains(&a.message)
                                && a.started / 86400 == time / 86400
                        })
                        .count()
                        >= limits.daily
                {
                    continue;
                }
            }
            let free = volumes(&[data, &s.workspace])?;
            let peak = s.peak_bytes.max(j.peak_bytes);
            if (j.write || j.heavy) && peak == 0 {
                refusal = "Peak reservation required".into();
                continue;
            }
            let mut allowed = true;
            for (vol, bytes) in &free {
                let reserved = active
                    .iter()
                    .filter_map(|x| x.assignment.as_ref())
                    .filter(|a| a.volumes.contains(vol))
                    .fold(peak, |sum, a| sum.saturating_add(a.peak));
                if !disk_ok(*bytes, reserved, self.low.contains(vol), false) {
                    self.low.insert(vol.clone());
                    allowed = false;
                } else {
                    self.low.remove(vol);
                }
                if !disk_ok(*bytes, reserved, false, j.heavy) {
                    allowed = false
                }
                if !allowed {
                    refusal = format!(
                        "Disk {}: {} bytes after reservation, need 10 GiB (15 recovery, 20 heavy)",
                        vol.display(),
                        bytes.saturating_sub(reserved)
                    );
                    break;
                }
            }
            if !allowed {
                continue;
            }
            let load = active
                .iter()
                .filter_map(|x| x.assignment.as_ref())
                .filter(|a| a.pool == s.pool)
                .count();
            let last = self
                .items
                .iter()
                .filter_map(|x| x.assignment.as_ref())
                .filter(|a| a.session == s.session)
                .map(|a| a.started)
                .max()
                .unwrap_or_default();
            let same = s.matter.is_some() && s.matter == j.continuity;
            options.push((
                rank(
                    same,
                    s.quality,
                    s.cost as u8,
                    snapshot.used,
                    s.scarce,
                    temp,
                    load,
                    last,
                ),
                Assignment {
                    borrowed_for: source.map(|p| p.session.clone()),
                    session: s.session.clone(),
                    pool: s.pool.clone(),
                    volumes: free.into_keys().collect(),
                    peak,
                    message: uuid::Uuid::new_v4().to_string(),
                    reason: format!(
                        "{} · tier {} · cost {} · quota {}% · load {}",
                        if same { "Continuity" } else { "New" },
                        s.quality,
                        s.cost as u8,
                        snapshot.used,
                        load
                    ),
                    temporary: temp,
                    fresh: temp.then(|| s.clone()),
                    paid,
                    started: time,
                    account: s.account_scope.clone(),
                    workspace: s.workspace.clone(),
                },
            ));
        }
        options
            .into_iter()
            .min_by(|a, b| a.0.cmp(&b.0).then(a.1.session.cmp(&b.1.session)))
            .map(|(_, a)| a)
            .ok_or(refusal)
    }
}

impl Policy {
    pub(super) fn routes(&self) -> impl Iterator<Item = &Seat> {
        self.seats
            .iter()
            .chain(self.backup_targets.iter().map(|b| &b.target))
    }
    pub(super) fn snapshot(&self, scope: &str) -> Option<Snapshot> {
        let Some(keys) = self.windows.get(scope) else {
            return self.quota.get(scope).cloned();
        };
        if keys.is_empty() {
            return None;
        }
        let readings = crate::subscription_quota::dispatch_readings();
        let mut snapshot = Snapshot {
            overage: false,
            used: 0,
            expires: i64::MAX,
        };
        for (provider, window) in keys {
            let reading = readings
                .iter()
                .find(|r| r.provider == *provider && r.window_key == *window)?;
            snapshot.used = snapshot.used.max(reading.utilization?.floor() as u8);
            snapshot.overage |= reading.is_using_overage == Some(true)
                || reading.status.as_deref() == Some("rejected");
            snapshot.expires = snapshot.expires.min(reading.observed_at / 1000 + 900);
            if let Some(reset) = reading.resets_at {
                snapshot.expires = snapshot.expires.min(reset / 1000)
            }
        }
        Some(snapshot)
    }
}
