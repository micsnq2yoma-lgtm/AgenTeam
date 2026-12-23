//! Bind each reply obligation to the process that accepted it, including
//! queued admissions that have no turn identity or persisted turn meta yet.
use super::{InboxMessageKind, PendingInboxMessage};
use crate::agent_network::NetworkError;
use crate::sidecar::ManagedSidecarManager;
use crate::work_ledger::{global_work_ledger, WorkLedger};
use agenteam_agent_network_protocol::ReturnSettlement;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tauri::Manager;

struct Pending {
    generation: u64,
    request: PendingInboxMessage,
    workspace: Option<PathBuf>,
}

type Key = (String, String, Option<uuid::Uuid>);

fn key(msg: &PendingInboxMessage) -> Key {
    (
        msg.to_session_id.clone(),
        msg.message_id.clone(),
        msg.network_return.as_ref().map(|r| r.return_route_id),
    )
}
#[derive(Default)]
struct Registry {
    pending: HashMap<Key, Pending>,
    sending: HashMap<Key, Option<String>>,
    retired: std::collections::VecDeque<Key>,
}
static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Default::default);

pub(super) fn register(
    manager: &ManagedSidecarManager,
    generation: u64,
    msg: &PendingInboxMessage,
) {
    if msg.kind != InboxMessageKind::Request || !msg.reply_back {
        return;
    }
    let Some(parent) = &msg.from_session_id else {
        return;
    };
    let Ok(state) = manager.lock() else { return };
    if !state.is_live(&msg.to_session_id, generation) {
        return;
    }
    let workspace = state
        .session_owners_and_workspace(parent)
        .map(|(_, path)| path);
    let mut request = msg.clone();
    request.text.clear();
    request.text.shrink_to_fit();
    request.attachments = None;
    request.session_event = None;
    let key = key(msg);
    REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .pending
        .insert(
            key,
            Pending {
                generation,
                request,
                workspace,
            },
        );
}

pub(super) fn rejected(msg: &PendingInboxMessage, generation: u64) {
    let key = key(msg);
    let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    if reg
        .pending
        .get(&key)
        .is_some_and(|p| p.generation == generation)
    {
        reg.pending.remove(&key);
    }
}

// The normal send.result takes ownership before its durable Outbox handoff.
// Once retired, a late result cannot race the synthetic result for this ID.
pub(super) fn claim_reply(msg: &PendingInboxMessage) -> Result<Option<PendingInboxMessage>, ()> {
    if msg.kind != InboxMessageKind::Reply {
        return Ok(None);
    }
    let Some(event) = &msg.session_event else {
        return Ok(None);
    };
    if event["type"] != "send.result" {
        return Ok(None);
    }
    let (Some(from), Some(id)) = (&msg.from_session_id, event["requestEventId"].as_str()) else {
        return Ok(None);
    };
    let key = (from.clone(), id.to_owned(), None);
    let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    if reg.retired.contains(&key) {
        return Err(());
    }
    if reg
        .pending
        .get(&key)
        .is_some_and(|p| p.request.from_session_id.as_ref() == Some(&msg.to_session_id))
    {
        return Ok(reg.pending.remove(&key).map(|p| p.request));
    }
    Ok(None)
}

fn path(root: &Path, id: &str) -> PathBuf {
    use sha2::{Digest, Sha256};
    let name = if (1..=160).contains(&id.len())
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        id.to_string()
    } else {
        format!(
            "msg-{}",
            &format!("{:x}", Sha256::digest(id.as_bytes()))[..24]
        )
    };
    root.join("inbox-requests").join(format!("{name}.json"))
}

fn close(
    root: &Path,
    request: &PendingInboxMessage,
    state: &str,
    code: &str,
    keys: &[String],
    before_close: impl FnOnce(),
) -> std::io::Result<bool> {
    use std::io::Write;
    let file = path(root, &request.message_id);
    if !file.try_exists()? {
        before_close();
        return Ok(true);
    }
    let mut row: Value = serde_json::from_slice(&std::fs::read(&file)?)?;
    if row["messageId"] != request.message_id
        || row["toSessionId"] != request.to_session_id
        || row["fromSessionId"].as_str() != request.from_session_id.as_deref()
        || !matches!(
            row["state"].as_str(),
            Some("awaiting_reply" | "pending_dispatch")
        )
    {
        return Ok(false);
    }
    before_close();
    let now = chrono::Utc::now().timestamp_millis();
    row["state"] = json!(state);
    row["reason"] = json!(code);
    if !keys.is_empty() {
        row["matterMergeKeys"] = json!(keys);
    }
    row["settledAtMs"] = json!(now);
    row["updatedAtMs"] = json!(now);
    if let Some(events) = row["events"].as_array_mut() {
        events.push(json!({"state":state,"atMs":now,"reason":code}));
    }
    let mut tmp = tempfile::NamedTempFile::new_in(root.join("inbox-requests"))?;
    tmp.write_all(&serde_json::to_vec(&row)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(file).map_err(|e| e.error)?;
    Ok(true)
}

pub(super) fn finish_reply(
    request: &PendingInboxMessage,
    outcome: &super::deliver::DeliverOutcome,
    keys: &[String],
) {
    let (state, reason) = match outcome {
        super::deliver::DeliverOutcome::Delivered { .. } => ("replied", "delivered"),
        super::deliver::DeliverOutcome::SessionNotFound => ("late_dropped", "session_not_found"),
        _ => ("failed", "reply_outbox_pending"),
    };
    let keys = if state == "replied" { keys } else { &[] };
    if let Some(root) = crate::app_dirs::agenteam_data_dir() {
        if let Err(e) = close(&root, request, state, reason, keys, || {}) {
            crate::ulog_warn!("[inbox] reply registry update failed: {}", e);
        }
    }
    crate::matter::lifecycle::finish_reply(
        &format!("reply:{}", request.message_id),
        &request.to_session_id,
        state != "replied",
        keys,
    );
}

fn failure_reply(request: &PendingInboxMessage, code: &str) -> Option<PendingInboxMessage> {
    let reason = match code {
        "background_timeout" => {
            "后台会话已超时终止，本次请求未能确认完成。请核对已有成果后再决定是否重试。"
        }
        _ => "后台会话进程已断开，本次请求未能确认完成。请核对已有成果后再决定是否重试。",
    };
    let mut reply = PendingInboxMessage::new_reply(
        request.to_session_id.clone(),
        "后台会话".into(),
        request.from_session_id.clone()?,
        reason.into(),
        request.message_id.clone(),
    );
    reply.session_event = Some(json!({
        "version":1, "type":"send.result", "eventId":reply.message_id, "requestEventId":request.message_id,
        "requestEventIds":[request.message_id], "sourceSessionId":request.to_session_id, "sourceLabel":reply.from_label,
        "targetSessionId":reply.to_session_id, "status":"error", "terminalReason":"error", "terminalStatus":"error",
        "errorCode":code, "createdAt":chrono::Utc::now().to_rfc3339(), "payload":reason
    }));
    Some(reply)
}

// Hold the claim across the network await, never the registry mutex. Drop also
// handles cancelled callbacks and hands a racing retirement its obligation.
struct NetworkClaim {
    key: Key,
    delivered: bool,
}

impl Drop for NetworkClaim {
    fn drop(&mut self) {
        let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        let deferred = reg.sending.remove(&self.key).flatten();
        if self.delivered {
            reg.pending.remove(&self.key);
        } else if let Some(code) = deferred {
            if let Some(pending) = reg.pending.remove(&self.key) {
                drop(reg);
                tauri::async_runtime::spawn_blocking(move || flush(vec![pending], &code));
            }
        }
    }
}

pub(crate) async fn normal_return(
    session: &str,
    generation: u64,
    id: &str,
    route: &super::types::NetworkReturnReference,
    send: impl std::future::Future<Output = Result<ReturnSettlement, NetworkError>>,
) -> Result<ReturnSettlement, NetworkError> {
    let key = (
        session.to_owned(),
        id.to_owned(),
        Some(route.return_route_id),
    );
    let mut claim = {
        let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        if reg.retired.contains(&key) {
            return Ok(ReturnSettlement::Dropped);
        }
        if reg.sending.contains_key(&key) {
            return Ok(ReturnSettlement::Unconfirmed);
        }
        if let Some(p) = reg.pending.get(&key) {
            if p.generation != generation || p.request.network_return.as_ref() != Some(route) {
                return Ok(ReturnSettlement::Dropped);
            }
            reg.sending.insert(key.clone(), None);
            Some(NetworkClaim {
                key,
                delivered: false,
            })
        } else {
            None
        }
    };
    let settlement = send.await?;
    if let Some(claim) = &mut claim {
        claim.delivered = matches!(settlement, ReturnSettlement::Delivered);
    }
    Ok(settlement)
}

pub(crate) mod remote;

fn settle(
    root: &Path,
    request: &PendingInboxMessage,
    code: &str,
    save: impl FnOnce(&PendingInboxMessage),
) -> Option<PendingInboxMessage> {
    let reply = failure_reply(request, code)?;
    // Persist the real Outbox before publishing a terminal reset-gate row.
    let mut save = Some(save);
    match close(root, request, "failed", code, &[], || {
        if let Some(write) = save.take() {
            write(&reply);
        }
    }) {
        Ok(false) => return None,
        Err(e) => {
            crate::ulog_error!("[inbox] retirement registry update failed: {}", e);
            if let Some(write) = save {
                write(&reply);
            }
        }
        Ok(true) => {}
    }
    if crate::app_dirs::agenteam_data_dir().as_deref() == Some(root) {
        crate::matter::lifecycle::finish(
            &format!("reply:{}", request.message_id),
            &request.to_session_id,
            true,
        );
    }
    Some(reply)
}

impl Registry {
    fn take(&mut self, session: &str, generation: u64, code: &str) -> Vec<Pending> {
        let keys: Vec<_> = self
            .pending
            .iter()
            .filter(|((s, _, _), p)| s == session && p.generation == generation)
            .map(|(k, _)| k.clone())
            .collect();
        keys.into_iter()
            .filter_map(|key| {
                if let Some(deferred) = self.sending.get_mut(&key) {
                    if deferred.is_some() {
                        return None;
                    }
                    *deferred = Some(code.to_owned());
                }
                self.retired.push_back(key.clone());
                if self.retired.len() > 4096 {
                    self.retired.pop_front();
                }
                if self.sending.contains_key(&key) {
                    return None;
                }
                self.pending.remove(&key)
            })
            .collect()
    }
}

pub(crate) fn has_pending(session: &str, generation: u64) -> bool {
    REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .pending
        .iter()
        .any(|((s, _, _), p)| s == session && p.generation == generation)
}

pub(crate) fn retire_before_stop(session: &str, generation: u64, code: &str) {
    let batch = REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(session, generation, code);
    if !batch.is_empty() {
        flush(batch, code);
    }
}

pub(crate) fn retire(session: &str, generation: u64, code: &'static str) {
    let batch = REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(session, generation, code);
    if batch.is_empty() {
        return;
    }
    // Called from remove_sidecar under the manager mutex. Never await a cold
    // parent boot, write files or reacquire the manager on that thread.
    tauri::async_runtime::spawn_blocking(move || flush(batch, code));
}

fn flush(batch: Vec<Pending>, code: &str) {
    let Some(root) = crate::app_dirs::agenteam_data_dir() else {
        crate::ulog_error!(
            "[inbox] no data directory for {} retirement receipts",
            batch.len()
        );
        return;
    };
    for mut pending in batch {
        if pending.request.network_return.is_some() {
            let id = pending.request.message_id.clone();
            match remote::persist(&root, pending.request, code) {
                Ok(path) => remote::schedule(path),
                Err(e) => crate::ulog_error!(
                    "[inbox] remote retirement persist failed request={} error={}",
                    id,
                    e
                ),
            }
            continue;
        }
        // A sender can already be cold at admission (e.g. recovered work).
        if pending.workspace.is_none() {
            pending.workspace = std::fs::read_to_string(root.join("sessions.json"))
                .ok()
                .and_then(|s| {
                    serde_json::from_str::<Vec<Value>>(s.trim_start_matches('\u{feff}')).ok()
                })
                .and_then(|rows| {
                    rows.into_iter()
                        .find(|r| r["id"].as_str() == pending.request.from_session_id.as_deref())
                })
                .and_then(|row| {
                    row["agentDir"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                });
        }
        let ledger = global_work_ledger();
        let mut item = None;
        let Some(reply) = settle(&root, &pending.request, code, |reply| {
            item = ledger.and_then(|ledger| {
                let (id, _) =
                    super::deliver::record_with_ledger(ledger, reply, pending.workspace.as_ref())?;
                ledger.get(&id)
            });
        }) else {
            continue;
        };
        if let (Some(ledger), Some(_)) = (ledger, &item) {
            let _ = ledger.mark_settled(
                &format!("inbox:{}", pending.request.message_id),
                chrono::Utc::now().timestamp_millis(),
            );
        }
        let Some(app) = crate::logger::get_app_handle() else {
            continue;
        };
        tauri::async_runtime::spawn(async move {
            let manager = app.state::<ManagedSidecarManager>();
            let (Some(ledger), Some(item)) = (ledger, item) else {
                crate::ulog_error!(
                    "[inbox] retirement outbox unavailable for {}, attempting direct delivery",
                    pending.request.message_id
                );
                super::deliver::deliver_existing_session_with_resume(
                    app,
                    manager.inner(),
                    reply,
                    pending.workspace,
                )
                .await;
                return;
            };
            crate::network_resume::deliver_outbox_with_sender(
                ledger,
                &item,
                WorkLedger::recovery_continuation_id(),
                chrono::Utc::now().timestamp_millis(),
                |msg, ws| {
                    super::deliver::deliver_existing_session_with_resume(
                        app,
                        manager.inner(),
                        msg,
                        ws,
                    )
                },
            )
            .await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn retirement_and_normal_result_compete_only_for_the_exact_generation_and_request() {
        let session = uuid::Uuid::new_v4().to_string();
        let mut replies = Vec::new();
        for generation in [1, 1, 2] {
            let request = PendingInboxMessage::new_request(
                "parent".into(),
                "p".into(),
                session.clone(),
                "work".into(),
                true,
            );
            let mut reply = PendingInboxMessage::new_reply(
                session.clone(),
                "worker".into(),
                "parent".into(),
                "done".into(),
                "snippet".into(),
            );
            reply.session_event =
                Some(json!({"type":"send.result","requestEventId":request.message_id}));
            REGISTRY.lock().unwrap().pending.insert(
                key(&request),
                Pending {
                    generation,
                    request,
                    workspace: None,
                },
            );
            replies.push(reply);
        }
        assert!(claim_reply(&replies[0]).unwrap().is_some());
        let batch = REGISTRY
            .lock()
            .unwrap()
            .take(&session, 1, "background_timeout");
        assert_eq!(batch.len(), 1);
        assert_eq!(
            batch[0].request.message_id,
            replies[1].session_event.as_ref().unwrap()["requestEventId"]
        );
        assert!(claim_reply(&replies[1]).is_err());
        assert!(claim_reply(&replies[2]).unwrap().is_some());
        assert!(!has_pending(&session, 2));
    }

    fn remote_request() -> PendingInboxMessage {
        let session = uuid::Uuid::new_v4().to_string();
        let mut request = PendingInboxMessage::new_request(
            "remote".into(),
            "p".into(),
            session.clone(),
            "work".into(),
            true,
        );
        let route = super::super::types::NetworkReturnReference {
            connection_id: Some("connection".into()),
            op_id: uuid::Uuid::new_v4(),
            return_route_id: uuid::Uuid::new_v4(),
        };
        request.network_return = Some(route);
        request
    }

    fn pending_remote() -> (String, String, crate::inbox::types::NetworkReturnReference) {
        let request = remote_request();
        let route = request.network_return.clone().unwrap();
        let session = request.to_session_id.clone();
        let id = request.message_id.clone();
        REGISTRY.lock().unwrap().pending.insert(
            key(&request),
            Pending {
                generation: 9,
                request,
                workspace: None,
            },
        );
        (session, id, route)
    }

    #[tokio::test]
    async fn delivery_wins_when_retirement_races_an_inflight_return() {
        let (session, id, route) = pending_remote();
        normal_return(&session, 9, &id, &route, async {
            assert!(REGISTRY
                .lock()
                .unwrap()
                .take(&session, 9, "background_timeout")
                .is_empty());
            assert!(has_pending(&session, 9));
            Ok(ReturnSettlement::Delivered)
        })
        .await
        .unwrap();
        assert!(!has_pending(&session, 9));
    }

    #[tokio::test]
    async fn retirement_blocks_late_send() {
        let (session, id, route) = pending_remote();
        assert_eq!(
            REGISTRY
                .lock()
                .unwrap()
                .take(&session, 9, "background_timeout")
                .len(),
            1
        );
        normal_return(&session, 9, &id, &route, async { panic!("late send") })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn remote_unconfirmed_remains_pending() {
        let (session, id, route) = pending_remote();
        normal_return(&session, 9, &id, &route, async {
            Ok(ReturnSettlement::Unconfirmed)
        })
        .await
        .unwrap();
        assert!(has_pending(&session, 9));
        assert_eq!(
            REGISTRY
                .lock()
                .unwrap()
                .take(&session, 9, "background_timeout")
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn remote_retirement_is_durable_without_connection() {
        let root = tempfile::tempdir().unwrap();
        let request = remote_request();
        let reference = request.network_return.clone().unwrap();
        let path = remote::persist(root.path(), request.clone(), "background_timeout").unwrap();
        let original = std::fs::read(&path).unwrap();
        remote::persist(root.path(), request, "sidecar_unreachable").unwrap();
        let mut count = 0;
        remote::drain(&path, |receipt| {
            count += 1;
            assert_eq!(receipt.reference, reference);
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert_eq!(
                receipt.event,
                serde_json::from_slice::<Value>(&original).unwrap()["event"]
            );
            assert_eq!(receipt.event["errorCode"], "background_timeout");
            std::future::ready(match count {
                1 => Err(NetworkError::new("NETWORK_UNAVAILABLE")),
                2 => Ok(ReturnSettlement::Unconfirmed),
                3 => Ok(ReturnSettlement::Dropped),
                4 => Ok(ReturnSettlement::Delivered),
                _ => panic!("retried after delivery"),
            })
        })
        .await
        .unwrap();
        assert_eq!(count, 4);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn remote_reply_requires_the_exact_route_and_cannot_claim_a_local_request() {
        let request = remote_request();
        let session = request.to_session_id.clone();
        let route = request.network_return.clone().unwrap();
        let id = request.message_id.clone();
        let reply = failure_reply(&request, "sidecar_unreachable").unwrap();
        REGISTRY.lock().unwrap().pending.insert(
            key(&request),
            Pending {
                generation: 9,
                request,
                workspace: None,
            },
        );
        assert!(claim_reply(&reply).unwrap().is_none());
        let mut other = route.clone();
        other.op_id = uuid::Uuid::new_v4();
        normal_return(&session, 9, &id, &other, async {
            Ok(ReturnSettlement::Delivered)
        })
        .await
        .unwrap();
        assert!(has_pending(&session, 9));
        normal_return(&session, 9, &id, &route, async {
            Ok(ReturnSettlement::Delivered)
        })
        .await
        .unwrap();
        assert!(!has_pending(&session, 9));
    }

    #[tokio::test]
    async fn timeout_and_unreachable_close_running_and_queued_once() {
        for code in ["background_timeout", "sidecar_unreachable"] {
            let root = tempfile::tempdir().unwrap();
            let ledger = WorkLedger::open(root.path().join("ledger")).unwrap();
            let dir = root.path().join("inbox-requests");
            std::fs::create_dir(&dir).unwrap();
            for (parent, state) in [
                ("p1", "awaiting_reply"),
                ("p2", "awaiting_reply"),
                ("p3", "replied"),
            ] {
                let msg = PendingInboxMessage::new_request(
                    parent.into(),
                    "parent".into(),
                    "worker".into(),
                    "work".into(),
                    true,
                );
                let path = dir.join(format!("{}.json", msg.message_id));
                std::fs::write(
                    &path,
                    json!({"version":1,"messageId":msg.message_id,"fromSessionId":parent,
                    "toSessionId":"worker","state":state,"replyBack":true})
                    .to_string(),
                )
                .unwrap();
                let mut outbox = None;
                let reply = settle(root.path(), &msg, code, |reply| {
                    let (id, _) =
                        super::super::deliver::record_with_ledger(&ledger, reply, None).unwrap();
                    outbox = ledger.get(&id);
                });
                if state == "replied" {
                    assert!(reply.is_none() && outbox.is_none());
                    continue;
                }
                let reply = reply.expect("missing retirement receipt");
                assert_eq!(reply.to_session_id, parent);
                let event = reply.session_event.unwrap();
                assert_eq!(event["type"], "send.result");
                assert_eq!(event["requestEventId"], msg.message_id);
                assert_eq!(event["status"], "error");
                assert_eq!(event["errorCode"], code);
                let row: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                assert_eq!(row["state"], "failed");
                assert!(settle(root.path(), &msg, code, |_| panic!("duplicate")).is_none());
                let item = outbox.unwrap();
                assert!(
                    crate::network_resume::deliver_outbox_with_sender(
                        &ledger,
                        &item,
                        WorkLedger::recovery_continuation_id(),
                        chrono::Utc::now().timestamp_millis(),
                        |sent, _| async move {
                            assert_eq!(sent.to_session_id, parent);
                            assert_eq!(sent.session_event.unwrap(), event);
                            super::super::deliver::DeliverOutcome::Delivered {
                                message_id: sent.message_id,
                            }
                        }
                    )
                    .await
                );
                assert!(ledger.get(&item.id).is_none());
            }
        }
    }
}

// A fast child can finish before the sender observes Delivered. Recheck
// only this exact request after installing the host binding.
pub(crate) fn reconcile_candidate(id: &str, parent: &str, target: &str) {
    let Some(root) = crate::app_dirs::agenteam_data_dir() else {
        return;
    };
    let Some(mut row) = std::fs::read(path(&root, id))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return;
    };
    if row["messageId"] == id
        && row["fromSessionId"] == parent
        && row["toSessionId"] == target
        && matches!(
            row["state"].as_str(),
            Some("replied" | "failed" | "late_dropped")
        )
    {
        let keys: Vec<String> =
            serde_json::from_value(row["matterMergeKeys"].take()).unwrap_or_default();
        crate::matter::lifecycle::finish_reply(
            &format!("reply:{id}"),
            target,
            row["state"] != "replied",
            &keys,
        );
    }
}
