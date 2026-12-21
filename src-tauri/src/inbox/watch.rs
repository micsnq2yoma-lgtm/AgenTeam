use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::sidecar::{ManagedSidecarManager, SidecarState};
use crate::{ulog_info, ulog_warn};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWatchRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_mode: Option<super::types::InboxResultMode>,
    pub watch_id: String,
    pub watcher_session_id: String,
    #[serde(default)]
    pub watcher_resume_workspace_path: Option<String>,
    pub target_session_id: String,
    #[serde(default)]
    pub target_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_return: Option<super::types::NetworkReturnReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observer_scope: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionWatchResult {
    pub watch_id: String,
    pub target_session_id: String,
    pub target_state_at_registration: String,
    pub delivery: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_status: Option<String>,
    pub coalesced: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterWatchResponse {
    accepted: bool,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    delivery: Option<String>,
    #[serde(default)]
    target_state_at_registration: Option<String>,
    #[serde(default)]
    final_state: Option<String>,
    #[serde(default)]
    terminal_reason: Option<String>,
    #[serde(default)]
    latest_result: Option<String>,
    #[serde(default)]
    watch_id: Option<String>,
    #[serde(default)]
    turn_id: Option<String>,
    #[serde(default)]
    terminal_status: Option<String>,
    #[serde(default)]
    coalesced: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RollbackWatchResponse {
    accepted: bool,
    #[serde(default)]
    outcome: Option<String>,
}

#[derive(Debug)]
enum WatchRegisterError {
    /// The target definitely did not register this watch; an inline
    /// watch.error cannot duplicate any future target terminal event.
    Definite(String),
    /// The request may have reached the target registry. The target must be
    /// asked to roll back before an inline terminal event can be emitted.
    Uncertain(String),
}

fn lookup_live_port(manager: &ManagedSidecarManager, session_id: &str) -> Option<(u16, String)> {
    let guard = manager.lock().ok()?;
    let sidecar = guard.get_session_sidecar(session_id)?;
    match sidecar.state {
        SidecarState::Healthy if sidecar.is_reusable() => {
            Some((sidecar.port, "healthy".to_string()))
        }
        SidecarState::Healthy => None,
        SidecarState::Starting => Some((sidecar.port, "starting".to_string())),
        SidecarState::Dead => None,
    }
}

async fn register_on_target_sidecar(
    port: u16,
    req: &SessionWatchRequest,
    observed_sidecar_state: &str,
) -> Result<RegisterWatchResponse, WatchRegisterError> {
    let url = format!("http://127.0.0.1:{}/api/session-watch/register", port);
    let client = crate::local_http::json_client(Duration::from_secs(10));
    let deadline = if observed_sidecar_state == "starting" {
        Some(Instant::now() + Duration::from_secs(45))
    } else {
        None
    };
    let mut maybe_registered = false;

    loop {
        let response = client
            .post(&url)
            .header(
                crate::external_cli::INTERNAL_TOKEN_HEADER,
                crate::external_cli::internal_token(),
            )
            .json(&serde_json::json!({
                "watchId": req.watch_id.clone(),
                "resultMode": req.result_mode,
                "watcherSessionId": req.watcher_session_id.clone(),
                "watcherResumeWorkspacePath": req.watcher_resume_workspace_path.clone(),
                "targetSessionId": req.target_session_id.clone(),
                "targetLabel": req.target_label.clone(),
                "observedSidecarState": observed_sidecar_state,
                "networkReturn": req.network_return.clone(),
                "observerScope": req.observer_scope.clone(),
            }))
            .send()
            .await;

        match response {
            Ok(response) => {
                let status = response.status();
                if !status.is_success() {
                    if status.as_u16() == 503 && deadline.is_some_and(|d| Instant::now() < d) {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        continue;
                    }
                    let message = format!("target watch register HTTP {}", status.as_u16());
                    if status.is_server_error() || maybe_registered {
                        return Err(WatchRegisterError::Uncertain(message));
                    }
                    return Err(WatchRegisterError::Definite(message));
                }
                // A 2xx means the target may have persisted the registration
                // even if its body is lost or unparseable.
                maybe_registered = true;
                return response
                    .json::<RegisterWatchResponse>()
                    .await
                    .map_err(|e| WatchRegisterError::Uncertain(
                        format!("target watch register response parse failed: {}", e),
                    ));
            }
            Err(e) => {
                let ambiguous = crate::inbox::deliver::send_error_is_ambiguous(&e);
                if ambiguous {
                    maybe_registered = true;
                }
                if deadline.is_some_and(|d| Instant::now() < d) && (ambiguous || !maybe_registered) {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    continue;
                }
                let message = format!("target watch register HTTP failed: {}", e);
                if ambiguous || maybe_registered {
                    return Err(WatchRegisterError::Uncertain(message));
                }
                return Err(WatchRegisterError::Definite(message));
            }
        }
    }
}

async fn rollback_target_watch(port: u16, req: &SessionWatchRequest) -> Option<String> {
    rollback_target_watch_with_timeout(port, req, Duration::from_secs(5)).await
}

async fn rollback_target_watch_with_timeout(
    port: u16,
    req: &SessionWatchRequest,
    timeout: Duration,
) -> Option<String> {
    let url = format!("http://127.0.0.1:{}/api/session-watch/rollback", port);
    let response = crate::local_http::json_client(timeout)
        .post(&url)
        .header(
            crate::external_cli::INTERNAL_TOKEN_HEADER,
            crate::external_cli::internal_token(),
        )
        .json(&serde_json::json!({
            "watchId": req.watch_id.clone(),
            "targetSessionId": req.target_session_id.clone(),
        }))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = response.json::<RollbackWatchResponse>().await.ok()?;
    if !body.accepted {
        return None;
    }
    body.outcome
}

fn registration_failure_result(
    req: &SessionWatchRequest,
    uncertain: bool,
    rollback_outcome: Option<&str>,
) -> SessionWatchResult {
    // A cancelled/absent rollback proves the target closed this watch ID and
    // can never emit a future terminal event, so one inline watch.error is the
    // only terminal. Otherwise the target's once-only state machine owns it.
    let target_closed = uncertain
        && matches!(rollback_outcome, Some(value) if value == "cancelled" || value == "absent");
    let target_owns_terminal = uncertain && !target_closed;
    SessionWatchResult {
        watch_id: req.watch_id.clone(),
        target_session_id: req.target_session_id.clone(),
        target_state_at_registration: "unknown".to_string(),
        delivery: if target_owns_terminal { "unconfirmed" } else { "error" }.to_string(),
        final_state: Some(if target_owns_terminal {
            "registration_unconfirmed"
        } else {
            "registration_failed"
        }.to_string()),
        terminal_reason: Some(if target_owns_terminal {
            "watch_registration_unconfirmed"
        } else {
            "watch_registration_failed"
        }.to_string()),
        latest_result: None,
        turn_id: None,
        terminal_status: None,
        coalesced: false,
    }
}

pub async fn register_session_watch(
    _app_handle: AppHandle,
    manager: ManagedSidecarManager,
    req: SessionWatchRequest,
) -> SessionWatchResult {
    let Some((port, observed_sidecar_state)) = lookup_live_port(&manager, &req.target_session_id)
    else {
        let exists = crate::sidecar::session_lifecycle::session_exists_for_continuation(
            &manager,
            &req.target_session_id,
        );
        return SessionWatchResult {
            watch_id: req.watch_id,
            target_session_id: req.target_session_id,
            target_state_at_registration: "idle".to_string(),
            delivery: if exists { "already_idle" } else { "not_found" }.to_string(),
            final_state: None,
            terminal_reason: None,
            latest_result: None,
            turn_id: None, terminal_status: None, coalesced: false,
        };
    };

    match register_on_target_sidecar(port, &req, &observed_sidecar_state).await {
        Ok(body) => {
            let RegisterWatchResponse {
                accepted,
                reason,
                delivery: response_delivery,
                target_state_at_registration,
                final_state,
                terminal_reason,
                latest_result,
                watch_id,
                turn_id,
                terminal_status,
                coalesced,
            } = body;
            let target_state = target_state_at_registration
                .unwrap_or_else(|| "unknown".to_string());
            let raw_delivery = response_delivery.unwrap_or_else(|| {
                if accepted {
                    "registered".to_string()
                } else {
                    reason.clone().unwrap_or_else(|| "error".to_string())
                }
            });

            if accepted && raw_delivery == "registered" {
                ulog_info!(
                    "[session-watch] registered watch_id={} target={} watcher={} state={}",
                    req.watch_id,
                    req.target_session_id,
                    req.watcher_session_id,
                    target_state
                );
                return SessionWatchResult {
                    watch_id: watch_id.unwrap_or(req.watch_id),
                    target_session_id: req.target_session_id,
                    target_state_at_registration: target_state,
                    delivery: raw_delivery,
                    final_state: None,
                    terminal_reason: None,
                    latest_result,
                    turn_id, terminal_status, coalesced,
                };
            }

            let closed = reason.as_deref() == Some("WATCH_ID_CLOSED")
                || terminal_reason.as_deref() == Some("WATCH_ID_CLOSED");
            let delivery = if raw_delivery == "already_idle" {
                "already_idle"
            } else if closed || raw_delivery == "unconfirmed" {
                // The target either rejects reuse of a permanently closed ID
                // or explicitly reports an unconfirmed registration. In both
                // cases an inline watch.error could duplicate a target terminal.
                "unconfirmed"
            } else {
                "error"
            };
            let terminal_reason = terminal_reason
                .or_else(|| closed.then(|| "WATCH_ID_CLOSED".to_string()));
            let final_state = final_state.or_else(|| closed.then(|| "closed".to_string()));
            return SessionWatchResult {
                watch_id: req.watch_id,
                target_session_id: req.target_session_id,
                target_state_at_registration: target_state,
                delivery: delivery.to_string(),
                final_state,
                terminal_reason,
                latest_result,
                turn_id, terminal_status, coalesced,
            };
        }
        Err(error) => {
            let (message, uncertain) = match error {
                WatchRegisterError::Definite(message) => (message, false),
                WatchRegisterError::Uncertain(message) => (message, true),
            };
            let rollback_outcome = if uncertain {
                rollback_target_watch(port, &req).await
            } else {
                None
            };
            let result = registration_failure_result(&req, uncertain, rollback_outcome.as_deref());
            if result.delivery == "unconfirmed" {
                ulog_warn!(
                    "[session-watch] registration unconfirmed watch_id={} target={} rollback={:?}: {}",
                    req.watch_id,
                    req.target_session_id,
                    rollback_outcome,
                    message
                );
            } else {
                ulog_warn!(
                    "[session-watch] failed to register watch_id={} target={}: {}",
                    req.watch_id,
                    req.target_session_id,
                    message
                );
            }
            result
        }
    }
}

/// Remove only the watcher bound to this original remote invocation. Cleanup
/// cannot select a URL, cancel a turn, or remove a local/replacement watcher.
pub(crate) async fn remove_network_watch(
    manager:&ManagedSidecarManager,target_session:&str,watch_id:&str,
    reference:&super::types::NetworkReturnReference,
) {
    let dispatch=manager.lock().ok().and_then(|mut state|state.acquire_session_dispatch(target_session).ok().flatten());
    let Some(dispatch)=dispatch else{return;};
    let Ok(url)=dispatch.url_for_path("/api/session-watch/network-remove")else{return;};
    let _=crate::local_http::json_client(Duration::from_secs(10)).post(url)
        .header(crate::external_cli::INTERNAL_TOKEN_HEADER,crate::external_cli::internal_token())
        .json(&serde_json::json!({"targetSessionId":target_session,"watchId":watch_id,"networkReturn":reference}))
        .send().await;
}

/// Local observations remain in each target's existing watch registry. Read
/// current owners rather than introducing a second source registry or history.
pub(crate) async fn manage_local_watches(manager:&ManagedSidecarManager, watcher:&str, cancel:Option<&str>, all:bool) -> Result<Vec<serde_json::Value>,crate::agent_network::NetworkError> {
    let dispatches={
        let mut state=manager.lock().map_err(|_|crate::agent_network::NetworkError::new("SOURCE_OWNER_UNAVAILABLE"))?;
        let ids:Vec<_>=state.live_sidecar_set().into_iter().map(|(id,_)|id).collect();
        ids.into_iter().filter_map(|id|state.acquire_session_dispatch(&id).ok().flatten()).collect::<Vec<_>>()
    };
    let responses=futures_util::future::join_all(dispatches.into_iter().map(|dispatch|async move {
        let url=dispatch.url_for_path("/api/session-watch/manage").map_err(|_|crate::agent_network::NetworkError::new("WATCH_OWNER_UNAVAILABLE"))?;
        let response=crate::local_http::json_client(Duration::from_secs(10)).post(url)
            .header(crate::external_cli::INTERNAL_TOKEN_HEADER,crate::external_cli::internal_token())
            .json(&serde_json::json!({"watcherSessionId":watcher,"cancel":cancel,"all":all})).send().await
            .map_err(|_|crate::agent_network::NetworkError::new("WATCH_OWNER_UNAVAILABLE"))?;
        let value:serde_json::Value=response.error_for_status().map_err(|_|crate::agent_network::NetworkError::new("WATCH_OWNER_UNAVAILABLE"))?
            .json().await.map_err(|_|crate::agent_network::NetworkError::new("WATCH_OWNER_INVALID_RESPONSE"))?;
        Ok::<_,crate::agent_network::NetworkError>(value["watches"].as_array().cloned().unwrap_or_default())
    })).await;
    let mut result=Vec::new();
    for response in responses {
        for row in response? {
            if row["cancelled"] == true {
                if let (Some(id), Some(target)) = (row["watchId"].as_str(), row["targetSessionId"].as_str()) {
                    let _ = crate::session_goal::get_session_goal_manager()
                        .release_work(watcher, &format!("watch:{id}"), target).await;
                }
            }
            result.push(row);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> SessionWatchRequest {
        SessionWatchRequest {
            result_mode: None,
            watch_id: "watch-1".to_string(),
            watcher_session_id: "caller".to_string(),
            watcher_resume_workspace_path: None,
            target_session_id: "target".to_string(),
            target_label: "Target".to_string(),
            network_return: None,
            observer_scope: None,
        }
    }

    #[test]
    fn definite_registration_failure_keeps_inline_terminal() {
        let result = registration_failure_result(&request(), false, None);
        assert_eq!(result.delivery, "error");
        assert_eq!(result.final_state.as_deref(), Some("registration_failed"));
        assert_eq!(
            result.terminal_reason.as_deref(),
            Some("watch_registration_failed")
        );
    }

    #[test]
    fn uncertain_registration_delegates_to_target_unless_rollback_closed_the_id() {
        for outcome in [Some("cancelled"), Some("absent")] {
            let result = registration_failure_result(&request(), true, outcome);
            assert_eq!(
                result.delivery, "error",
                "closed rollback outcome {:?} must emit one inline terminal",
                outcome
            );
            assert_eq!(
                result.terminal_reason.as_deref(),
                Some("watch_registration_failed")
            );
        }
        for outcome in [Some("owned"), None] {
            let result = registration_failure_result(&request(), true, outcome);
            assert_eq!(
                result.delivery, "unconfirmed",
                "target still owns terminal for {:?}",
                outcome
            );
            assert_eq!(
                result.final_state.as_deref(),
                Some("registration_unconfirmed")
            );
            assert_eq!(
                result.terminal_reason.as_deref(),
                Some("watch_registration_unconfirmed")
            );
        }
    }

    #[tokio::test]
    async fn connection_refused_is_a_definite_registration_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let error = register_on_target_sidecar(port, &request(), "healthy")
            .await
            .unwrap_err();
        assert!(matches!(error, WatchRegisterError::Definite(_)));
    }

    #[tokio::test]
    async fn unparseable_2xx_registration_response_is_uncertain() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/api/session-watch/register",
            axum::routing::post(|| async { "bad" }),
        );
        let server = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let error = register_on_target_sidecar(port, &request(), "healthy")
            .await
            .unwrap_err();
        server.abort();
        assert!(matches!(error, WatchRegisterError::Uncertain(_)));
    }

    #[tokio::test]
    async fn rollback_target_watch_http_success_returns_accepted_outcome() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/api/session-watch/rollback",
            axum::routing::post(
                |axum::Json(body): axum::Json<serde_json::Value>| async move {
                    let expected = body["watchId"] == "watch-1"
                        && body["targetSessionId"] == "target";
                    axum::Json(serde_json::json!({
                        "accepted": expected,
                        "outcome": if expected { "cancelled" } else { "invalid" }
                    }))
                },
            ),
        );
        let server = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let outcome = rollback_target_watch(port, &request()).await;
        server.abort();
        assert_eq!(outcome.as_deref(), Some("cancelled"));
    }

    #[tokio::test]
    async fn rollback_target_watch_http_non_2xx_is_none() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/api/session-watch/rollback",
            axum::routing::post(|| async {
                (
                    axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                    axum::Json(serde_json::json!({"accepted": true, "outcome": "cancelled"})),
                )
            }),
        );
        let server = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let outcome = rollback_target_watch(port, &request()).await;
        server.abort();
        assert!(outcome.is_none());
    }

    #[tokio::test]
    async fn rollback_target_watch_http_without_accepted_is_none() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/api/session-watch/rollback",
            axum::routing::post(|| async {
                axum::Json(serde_json::json!({"accepted": false, "outcome": "cancelled"}))
            }),
        );
        let server = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let outcome = rollback_target_watch(port, &request()).await;
        server.abort();
        assert!(outcome.is_none());
    }

    #[tokio::test]
    async fn rollback_target_watch_http_timeout_is_none() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = axum::Router::new().route(
            "/api/session-watch/rollback",
            axum::routing::post(|| async {
                tokio::time::sleep(Duration::from_secs(30)).await;
                axum::Json(serde_json::json!({"accepted": true, "outcome": "cancelled"}))
            }),
        );
        let server = tauri::async_runtime::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let outcome =
            rollback_target_watch_with_timeout(port, &request(), Duration::from_millis(100))
                .await;
        server.abort();
        assert!(outcome.is_none());
    }
}
