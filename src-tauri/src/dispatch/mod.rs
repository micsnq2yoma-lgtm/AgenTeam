//! Host-owned scheduling. No model prompts or caller-supplied routing tables.
mod desktop;
pub(crate) use desktop::*;
mod wave;
use wave::*;
mod admission;
mod observation;
mod pool_health;
pub(crate) use observation::{observe, Observation};
mod queue;
mod router;
#[cfg(test)]
mod tests;
use admission::*;
use pool_health::*;
use queue::*;
use router::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::Mutex,
};

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}
static LOCK: Mutex<()> = Mutex::new(());
static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();

fn access<T>(
    write: bool,
    f: impl FnOnce(&mut Queue, &Path) -> Result<T, String>,
) -> Result<T, String> {
    let data = crate::app_dirs::agenteam_data_dir().ok_or("Data directory unavailable")?;
    access_in(&data, write, f)
}
fn access_in<T>(
    data: &Path,
    write: bool,
    f: impl FnOnce(&mut Queue, &Path) -> Result<T, String>,
) -> Result<T, String> {
    let path = data.join("dispatch-v1.json");
    let _guard = LOCK.lock().map_err(|_| "Scheduler lock failed")?;
    let mut q = Queue::load(&path)?;
    let result = f(&mut q, data)?;
    if write {
        // Waiting on a dependency or cooldown must not rewrite the queue.
        if std::fs::read(&path).ok().as_deref()
            != Some(
                serde_json::to_vec(&q)
                    .map_err(|e| e.to_string())?
                    .as_slice(),
            )
        {
            q.save(&path)?
        }
    }
    Ok(result)
}

#[tauri::command]
pub(crate) fn cmd_dispatch_pause(paused: bool) -> Result<(), String> {
    access(true, |q, _| {
        q.paused = paused;
        Ok(())
    })?;
    WAKE.notify_one();
    Ok(())
}
#[tauri::command]
pub(crate) fn cmd_dispatch_policy(policy: Policy) -> Result<(), String> {
    access(true, |q, _| {
        let mut assigned = BTreeSet::new();
        for window in policy.windows.values().flatten() {
            if !assigned.insert(window) {
                return Err("Quota window bound more than once".into());
            }
        }
        if policy
            .backup_targets
            .iter()
            .any(|b| !b.valid() || !policy.seats.contains(&b.primary))
        {
            return Err("Invalid backup approval".into());
        }
        if q.policy.backup_targets != policy.backup_targets {
            q.borrowed.clear();
        }
        for s in policy
            .seats
            .iter()
            .chain(policy.backup_targets.iter().map(|b| &b.target))
        {
            if s.pool.is_empty()
                || s.fingerprint.is_empty()
                || s.account_scope.is_empty()
                || s.model.is_empty()
                || s.family.is_empty()
            {
                return Err("Incomplete seat".into());
            }
            if policy.routes().any(|t| {
                t.pool == s.pool
                    && (t.fingerprint != s.fingerprint || t.account_scope != s.account_scope)
            }) {
                return Err("Inconsistent pool".into());
            }
            if q.policy
                .routes()
                .any(|t| t.pool == s.pool && t.fingerprint != s.fingerprint)
            {
                q.health.entry(s.pool.clone()).or_default().rotate()
            }
        }
        q.policy = policy;
        Ok(())
    })?;
    WAKE.notify_one();
    Ok(())
}
#[tauri::command]
pub(crate) fn cmd_dispatch_pool(pool: String, disabled: bool, retest: bool) -> Result<(), String> {
    access(true, |q, _| {
        let h = q.health.entry(pool).or_default();
        h.disabled = disabled;
        if retest {
            h.rotate();
            h.retry_at = now()
        }
        Ok(())
    })?;
    WAKE.notify_one();
    Ok(())
}

pub(crate) fn agent_action(a: &str) -> Result<(), u16> {
    match a {
        "status" | "plan" | "enqueue" | "list" | "cancel" => Ok(()),
        _ => Err(403),
    }
}
pub(crate) fn request(team: &str, root: &str, action: &str, input: Value) -> Result<Value, String> {
    let write = matches!(action, "enqueue" | "cancel");
    let result = access(write, |q, data| {
        let owns = |i: &Item| i.team == team && i.root == root;
        match action {
            "status" => Ok(status(q, team, root, data)),
            "list" => {
                let rows:Vec<_>=q.items.iter().filter(|i|owns(i)).map(|i|json!({
                    "id":i.job.id,"state":i.state,"reason":i.assignment.as_ref().map(|a|&a.reason)
                })).collect();
                Ok(json!(rows))
            }
            "cancel" => {
                let i = q
                    .items
                    .iter_mut()
                    .find(|i| owns(i) && i.state == State::Waiting && input["id"] == i.job.id)
                    .ok_or("Waiting job not found")?;
                i.state = State::Cancelled;
                Ok(json!({"cancelled":i.job.id}))
            }
            "plan" | "enqueue" => {
                let start = q.items.len();
                let jobs =
                    serde_json::from_value(input["jobs"].clone()).map_err(|e| e.to_string())?;
                q.add(team, root, jobs)?;
                let mut preview = q.clone();
                let mut decisions = Vec::new();
                for n in start..preview.items.len() {
                    let id = preview.items[n].job.id.clone();
                    match preview.choose(n, data) {
                        Ok(a) => {
                            decisions.push(json!({"id":id,"session":a.session,"reason":a.reason}));
                            let h = preview.health.entry(a.pool.clone()).or_default();
                            h.probe = h.retry_at != 0;
                            preview.items[n].state = State::Running;
                            preview.items[n].assignment = Some(a)
                        }
                        Err(reason) => decisions.push(json!({"id":id,"waiting":reason})),
                    }
                }
                Ok(json!(decisions))
            }
            _ => Err("Desktop only".into()),
        }
    })?;
    if write {
        WAKE.notify_one()
    }
    Ok(result)
}

pub(crate) fn receipt(
    root: &str,
    authority: &crate::session_activity::InboxAuthority,
    failed: bool,
) {
    let crate::session_activity::InboxAuthority::Receipt {
        team,
        child,
        requests,
    } = authority
    else {
        return;
    };
    if !crate::app_dirs::agenteam_data_dir().is_some_and(|d| d.join("dispatch-v1.json").exists()) {
        return;
    }
    let _ = access(true, |q, _| {
        let mut completed = vec![];
        for i in &mut q.items {
            if i.team != *team || i.root != root || i.state != State::Running {
                continue;
            }
            if let Some(a) = i
                .assignment
                .as_ref()
                .filter(|a| a.session == *child && requests.contains(&a.message))
            {
                completed.push(a.message.clone());
                if let Some(l) = q.borrowed.get_mut(&a.session) {
                    l.proven = !failed
                        && !q.health.get(&a.pool).is_some_and(|h| {
                            h.disabled || h.blocked || h.debt || h.retry_at > now()
                        });
                }
                i.settled = Some(now());
                i.state = if failed { State::Failed } else { State::Done };
                let h = q.health.entry(a.pool.clone()).or_default();
                h.probe = false;
                if !failed && !h.blocked {
                    h.retry_at = 0;
                    h.reason = "healthy".into();
                    h.refreshed = false
                }
            }
        }
        for id in completed {
            q.finish_count(&id, true)?;
        }
        Ok(())
    });
    WAKE.notify_one()
}

pub(crate) fn valid_receipt(team: &str, root: &str, child: &str, requests: &[String]) -> bool {
    access(false, |q, _| {
        Ok(q.items.iter().any(|i| {
            i.team == team
                && i.root == root
                && i.settled.is_some_and(|t| (0..600).contains(&(now() - t)))
                && i.assignment
                    .as_ref()
                    .is_some_and(|a| a.session == child && requests.contains(&a.message))
        }))
    })
    .unwrap_or(false)
}

struct Reservation {
    msg: crate::inbox::PendingInboxMessage,
    workspace: PathBuf,
    fresh: Option<Seat>,
}

fn reserve() -> Result<Option<Reservation>, String> {
    access(true, |q, data| {
        for n in 0..q.items.len() {
            if !q.runnable(n) {
                continue;
            }
            let Ok(a) = q.choose(n, data) else { continue };
            q.reserve_count(n, &a)?;
            if let Some(key) = &a.borrowed_for {
                q.borrowed
                    .entry(key.clone())
                    .or_insert_with(|| Borrow::new(&a.pool, a.started));
            } else if q
                .borrowed
                .get(&a.session)
                .is_some_and(|l| l.restore(a.started, true))
            {
                q.borrowed.remove(&a.session);
            }
            let h = q.health.entry(a.pool.clone()).or_default();
            h.probe = h.retry_at != 0;
            let i = &mut q.items[n];
            let mut msg = crate::inbox::PendingInboxMessage::new_request(
                i.root.clone(),
                "Dispatch".into(),
                a.session.clone(),
                i.job.prompt.clone(),
                true,
            );
            msg.message_id = a.message.clone();
            let workspace = a.workspace.clone();
            let fresh = a.fresh.clone();
            i.state = State::Running;
            i.assignment = Some(a);
            return Ok(Some(Reservation {
                msg,
                workspace,
                fresh,
            }));
        }
        Ok(None)
    })
}

pub(crate) async fn run() {
    use crate::inbox::deliver::{prepare_existing_delivery, DeliverOutcome};
    if let Err(reason) = access(true, bootstrap) {
        crate::ulog_warn!("[dispatch] cannot initialize team defaults: {}", reason);
    }
    loop {
        reap_finished().await;
        let pending =
            access(false, |q, _| Ok((0..q.items.len()).any(|n| q.runnable(n)))).unwrap_or(false);
        if !pending {
            WAKE.notified().await;
            continue;
        }
        if let (Some(app), Some(manager)) = (
            crate::logger::get_app_handle(),
            crate::management_api::get_sidecar_state(),
        ) {
            if crate::management_api::egress_restricted_response()
                .await
                .is_none()
            {
                observation::balance_if_needed().await;
                if let Ok(Some(Reservation {
                    msg,
                    workspace: path,
                    fresh,
                })) = reserve()
                {
                    let id = msg.message_id.clone();
                    let outcome = if let Some(seat) = fresh {
                        start_temporary(app, manager, msg, seat).await
                    } else {
                        match tokio::time::timeout(
                            std::time::Duration::from_secs(120),
                            prepare_existing_delivery(app, manager, msg, path),
                        )
                        .await
                        {
                            Ok(Ok(prepared)) => {
                                prepared
                                    .admit(app, None, || {
                                        access(false, |q, data| recheck(q, data, &id))
                                    })
                                    .await
                            }
                            Ok(Err(outcome)) => outcome,
                            Err(_) => DeliverOutcome::SessionNotFound,
                        }
                    };
                    if matches!(
                        outcome,
                        DeliverOutcome::Rejected { .. }
                            | DeliverOutcome::SessionNotFound
                            | DeliverOutcome::DeliveryFailed {
                                ambiguous: false,
                                ..
                            }
                    ) {
                        let _ = access(true, |q, _| {
                            q.finish_count(&id, false)?;
                            if let Some(i) = q.items.iter_mut().find(|i| {
                                i.state == State::Running
                                    && i.assignment.as_ref().is_some_and(|a| a.message == id)
                            }) {
                                i.state = State::Failed;
                                i.settled = Some(now());
                                if let Some(a) = &i.assignment {
                                    q.health.entry(a.pool.clone()).or_default().probe = false
                                }
                            }
                            Ok(())
                        });
                    }
                    continue;
                }
            }
        }
        let _ = tokio::time::timeout(std::time::Duration::from_secs(15), WAKE.notified()).await;
    }
}

fn status(q: &Queue, team: &str, root: &str, data: &Path) -> Value {
    let mut pools = BTreeMap::new();
    let mut quotas = BTreeMap::new();
    let active: Vec<_> = q
        .items
        .iter()
        .filter(|i| i.state == State::Running)
        .filter_map(|i| i.assignment.as_ref())
        .collect();
    for seat in q
        .policy
        .seats
        .iter()
        .filter(|s| s.team == team && s.root == root)
    {
        let h = q.health.get(&seat.pool).cloned().unwrap_or_default();
        quotas.insert(&seat.account_scope, q.policy.snapshot(&seat.account_scope));
        let disk = volumes(&[data, &seat.workspace]).ok().map(|volumes| {
            volumes
                .into_iter()
                .map(|(vol, free)| {
                    let reserved = active
                        .iter()
                        .filter(|a| a.volumes.contains(&vol))
                        .fold(0u64, |v, a| v.saturating_add(a.peak));
                    json!({"volume":vol,"freeBytes":free,"reservedBytes":reserved,
                    "admitted":disk_ok(free,reserved,q.low.contains(&vol),false),
                    "heavyAdmitted":disk_ok(free,reserved,false,true)})
                })
                .collect::<Vec<_>>()
        });
        pools.insert(
            &seat.pool,
            json!({
                "userDisabled":h.disabled,"providerHealth":h.reason,"retryAt":h.retry_at,
                "credentialState":if h.blocked{"blocked"}else{"available"},
                "halfOpen":h.probe,"accountScope":seat.account_scope,
                "inFlightSlots":active.iter().filter(|a|a.pool==seat.pool).count(),"disk":disk
            }),
        );
    }
    let waiting = q
        .items
        .iter()
        .filter(|i| i.team == team && i.root == root && i.state == State::Waiting)
        .count();
    json!({"paused":q.paused,"offlineUntil":q.offline_until,"queueLength":waiting,
        "pools":pools,"quotaSnapshot":quotas,"metered":q.teams.get(team).and_then(|t|t.metered.as_ref()),
        "diskFloorGiB":10,"diskRecoveryGiB":15,"heavyFloorGiB":20})
}

// Cold startup can span a pause, credential change or employee reset. Recheck the
// original reservation in a private snapshot before handing it to the runtime.
fn recheck(queue: &Queue, data: &Path, id: &str) -> Result<(), String> {
    let mut trial = queue.clone();
    let n = trial
        .items
        .iter()
        .position(|i| {
            i.state == State::Running && i.assignment.as_ref().is_some_and(|a| a.message == id)
        })
        .ok_or("Reservation revoked")?;
    let original = trial.items[n]
        .assignment
        .take()
        .ok_or("Missing assignment")?;
    if original.paid && original.started / 86400 != now() / 86400 {
        return Err("Billing day changed".into());
    }
    trial.items[n].state = State::Waiting;
    trial.health.entry(original.pool.clone()).or_default().probe = false;
    if let Some(source) = &original.borrowed_for {
        trial.policy.seats.retain(|s| &s.session == source);
        trial
            .policy
            .backup_targets
            .retain(|b| &b.primary.session == source && Some(&b.target) == original.fresh.as_ref());
    } else {
        trial.policy.seats.retain(|s| {
            s.session == original.session
                && s.pool == original.pool
                && s.account_scope == original.account
        });
    }
    let selected = trial.choose(n, data)?;
    if selected.borrowed_for != original.borrowed_for
        || selected.fresh != original.fresh
        || selected.paid != original.paid
        || selected.peak != original.peak
        || selected.workspace != original.workspace
    {
        return Err("Approved target changed".into());
    }
    Ok(())
}

async fn start_temporary(
    app: &tauri::AppHandle,
    manager: &crate::sidecar::ManagedSidecarManager,
    msg: crate::inbox::PendingInboxMessage,
    seat: Seat,
) -> crate::inbox::deliver::DeliverOutcome {
    use crate::inbox::deliver::{prepare_fresh_session, DeliverOutcome, FreshSessionStartRequest};
    let id = msg.message_id;
    let workspace = if seat.write {
        let repo = seat.workspace.clone();
        let key = id.clone();
        let Ok(Ok(lease)) = tokio::task::spawn_blocking(move || {
            crate::task_worktree::prepare_dispatch(&repo, &key)
        })
        .await
        else {
            return DeliverOutcome::SessionNotFound;
        };
        if access(true, |q, _| {
            q.trees.insert(id.clone(), lease.clone());
            Ok(())
        })
        .is_err()
        {
            return DeliverOutcome::SessionNotFound;
        }
        lease.worktree_path
    } else {
        seat.workspace.clone()
    };
    let request = FreshSessionStartRequest {
        agent_id: seat.team.clone(),
        workspace_path: workspace.to_string_lossy().into_owned(),
        from_session_id: msg.from_session_id,
        from_label: msg.from_label,
        source_kind: msg.source_kind,
        reply_back: true,
        result_mode: None,
        title: Some(
            if seat.write {
                "Temporary worktree"
            } else {
                "Temporary review"
            }
            .into(),
        ),
        model: Some(seat.model.clone()),
        reasoning_effort: seat.effort.clone(),
        prompt: msg.text,
    };
    let mut prepared = match tokio::time::timeout(
        std::time::Duration::from_secs(120),
        prepare_fresh_session(app, manager, request, Some(id.clone())),
    )
    .await
    {
        Ok(Ok(p)) => p,
        _ => return DeliverOutcome::SessionNotFound,
    };
    prepared.temporary = Some((seat.provider.clone(), seat.permission.clone()));
    let session = prepared.session_id().to_owned();
    let result = prepared
        .admit(app, None, || {
            access(true, |q, data| {
                recheck(q, data, &id)?;
                if seat.write {
                    let lease = q.trees.get(&id).ok_or("Missing worktree")?;
                    if lease.worktree_path != workspace {
                        return Err("Changed workspace".into());
                    }
                    crate::task_worktree::verify_dispatch(lease, &id)
                        .map_err(|e| format!("{e:?}"))?;
                }
                let assignment = q
                    .items
                    .iter_mut()
                    .filter(|i| i.state == State::Running)
                    .filter_map(|i| i.assignment.as_mut())
                    .find(|a| a.message == id)
                    .ok_or("Reservation missing")?;
                assignment.session = session;
                Ok(())
            })
        })
        .await;
    match result.status.as_str() {
        "accepted" => DeliverOutcome::Delivered { message_id: id },
        "rejected" => DeliverOutcome::Rejected {
            reason: "Temporary session declined".into(),
        },
        _ => DeliverOutcome::Unconfirmed {
            reason: "Temporary admission unconfirmed".into(),
        },
    }
}

// Only attempt automatic retirement once. Dirty or unverifiable trees stay
// visible until an explicit user decision, even after another restart.
async fn reap_finished() {
    let Some(manager) = crate::management_api::get_sidecar_state() else {
        return;
    };
    let Ok(trees) = access(false, |q, _| {
        Ok(q.items
            .iter()
            .filter(|i| i.state != State::Running)
            .filter_map(|i| {
                let a = i.assignment.as_ref()?;
                if !a.temporary || q.retained.contains(&a.message) {
                    return None;
                }
                Some((
                    a.message.clone(),
                    a.session.clone(),
                    q.trees.get(&a.message)?.clone(),
                ))
            })
            .collect::<Vec<_>>())
    }) else {
        return;
    };
    for (id, session, lease) in trees {
        let _guard = crate::sidecar::acquire_session_lifecycle(&[&session]).await;
        let clean = tokio::task::spawn_blocking(move || {
            if !session.is_empty()
                && crate::sidecar::session_lifecycle::retire_session_writer_strict(
                    manager, &session,
                )
                .is_err()
            {
                return false;
            }
            crate::task_worktree::release(&lease.repo_root, &lease, false).is_ok()
        })
        .await
        .unwrap_or(false);
        let _ = access(true, |q, _| {
            if clean {
                q.trees.remove(&id);
            } else {
                q.retained.insert(id);
            }
            Ok(())
        });
    }
}
