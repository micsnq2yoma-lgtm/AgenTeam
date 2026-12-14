// IM Health State — periodic persistence to ~/.agenteam/im_bots/{botId}/state.json
// Used for Desktop UI status display, restart recovery, and diagnostics.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Mutex;
use tokio::time::{interval, Duration};

use super::router::SessionRouter;
use super::types::{ImActiveSession, ImErrorKind, ImHealthState, ImStatus};
use crate::utils::bom::strip_bom;
use crate::{ulog_info, ulog_warn};

/// Persist interval (seconds)
const PERSIST_INTERVAL_SECS: u64 = 5;

/// ReplySlot remains the authority for pending terminal handoffs. Project the
/// warning from live consumers so recovery clears it without a second store,
/// and keep transport errors/online status owned by their existing lifecycle.
pub(crate) async fn reply_handoff_warning(consumers: &super::ImConsumers) -> Option<String> {
    let routers: Vec<_> = consumers
        .lock()
        .await
        .values()
        .map(|consumer| Arc::clone(&consumer.reply_router))
        .collect();
    let mut count = 0;
    for router in routers {
        count += router.lock().await.pending_terminal_handoff_count();
    }
    (count > 0).then(|| format!("有 {} 条回复投递暂未完成，正在自动恢复。", count))
}

/// Managed health state with periodic persistence
pub struct HealthManager {
    state: Arc<Mutex<ImHealthState>>,
    persist_path: PathBuf,
    active_sessions_projection: Arc<Mutex<()>>,
    persist_write: Arc<Mutex<()>>,
}

impl HealthManager {
    pub fn new(persist_path: PathBuf) -> Self {
        // Try to load existing state, or start fresh
        let state = if persist_path.exists() {
            match std::fs::read_to_string(&persist_path) {
                Ok(content) => serde_json::from_str::<ImHealthState>(&content).unwrap_or_default(),
                Err(_) => ImHealthState::default(),
            }
        } else {
            ImHealthState::default()
        };

        Self {
            state: Arc::new(Mutex::new(state)),
            persist_path,
            active_sessions_projection: Arc::new(Mutex::new(())),
            persist_write: Arc::new(Mutex::new(())),
        }
    }

    /// Get a clone of current health state
    pub async fn get_state(&self) -> ImHealthState {
        self.state.lock().await.clone()
    }

    /// Update status
    pub async fn set_status(&self, status: ImStatus) {
        let mut state = self.state.lock().await;
        if status != ImStatus::Error {
            state.error_kind = None;
        }
        state.status = status;
    }

    /// Set bot username
    pub async fn set_bot_username(&self, username: Option<String>) {
        self.state.lock().await.bot_username = username;
    }

    /// Set error message
    pub async fn set_error(&self, message: Option<String>) {
        let mut state = self.state.lock().await;
        if message.is_none() {
            state.error_kind = None;
        }
        state.error_message = message;
    }

    /// Mark the live channel as functionally degraded (UI surfaces error,
    /// while process-death monitors keep the live bridge/backoff state intact).
    pub async fn set_functional_degraded(&self, message: String) {
        let mut state = self.state.lock().await;
        state.status = ImStatus::Error;
        state.error_message = Some(message);
        state.error_kind = Some(ImErrorKind::FunctionalDegradation);
    }

    /// Clear functional degradation back to `recovered_status` only if the
    /// current error is a functional degradation (never overwriting a terminal
    /// process-death error or manual stop).
    pub async fn clear_functional_degraded(&self, recovered_status: ImStatus) -> bool {
        let mut state = self.state.lock().await;
        if state.status == ImStatus::Error
            && state.error_kind == Some(ImErrorKind::FunctionalDegradation)
        {
            state.status = recovered_status;
            state.error_message = None;
            state.error_kind = None;
            true
        } else {
            false
        }
    }

    /// Mark the channel as dead due to process/connection failure.
    pub async fn set_process_error(&self, message: String) {
        let mut state = self.state.lock().await;
        state.status = ImStatus::Error;
        state.error_message = Some(message);
        state.error_kind = Some(ImErrorKind::ProcessDeath);
    }

    /// Increment restart count
    pub async fn increment_restart_count(&self) {
        self.state.lock().await.restart_count += 1;
    }

    /// Update uptime
    pub async fn set_uptime(&self, seconds: u64) {
        self.state.lock().await.uptime_seconds = seconds;
    }

    /// Update last message timestamp
    pub async fn set_last_message_at(&self, timestamp: String) {
        self.state.lock().await.last_message_at = Some(timestamp);
    }

    /// Update buffered messages count
    pub async fn set_buffered_messages(&self, count: usize) {
        self.state.lock().await.buffered_messages = count;
    }

    /// Update active sessions
    pub async fn set_active_sessions(&self, sessions: Vec<ImActiveSession>) {
        self.state.lock().await.active_sessions = sessions;
    }

    /// Add an active session
    pub async fn add_active_session(&self, session: ImActiveSession) {
        self.state.lock().await.active_sessions.push(session);
    }

    /// Remove an active session
    pub async fn remove_active_session(&self, session_key: &str) {
        self.state
            .lock()
            .await
            .active_sessions
            .retain(|s| s.session_key != session_key);
    }

    /// Reset state (on stop)
    pub async fn reset(&self) {
        let mut state = self.state.lock().await;
        *state = ImHealthState::default();
    }

    /// Persist current state to disk
    pub async fn persist(&self) -> Result<(), String> {
        let _write_guard = self.persist_write.lock().await;
        let mut state = self.state.lock().await;
        let mut next = state.clone();
        next.last_persisted = chrono::Utc::now().to_rfc3339();
        write_health_state(&self.persist_path, &next)?;
        *state = next;
        Ok(())
    }

    /// Serialize a peer-binding transition with every other active-session
    /// projection. Callers that mutate a Router transactionally acquire this
    /// guard before the Router lock, matching `persist_router_active_sessions`.
    pub(crate) async fn lock_active_sessions_projection(&self) -> tokio::sync::OwnedMutexGuard<()> {
        Arc::clone(&self.active_sessions_projection)
            .lock_owned()
            .await
    }

    /// Desktop New can create independently when a binding mutation is busy.
    pub(crate) fn try_lock_active_sessions_projection(
        &self,
    ) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        Arc::clone(&self.active_sessions_projection)
            .try_lock_owned()
            .ok()
    }

    /// Persist an already-snapshotted Router state while the caller owns the
    /// active-session projection guard. This keeps binding mutation, durable
    /// projection, and rollback on one authority path without a second store.
    pub(crate) async fn persist_active_sessions_snapshot(
        &self,
        sessions: Vec<ImActiveSession>,
        history: Vec<super::types::PeerSessionHistory>,
    ) -> Result<(), String> {
        let _write_guard = self.persist_write.lock().await;
        let mut state = self.state.lock().await;
        let mut next = state.clone();
        next.active_sessions = sessions;
        next.peer_session_history = history;
        next.last_persisted = chrono::Utc::now().to_rfc3339();
        // Commit the durable projection before publishing the matching
        // in-memory snapshot. A failed write therefore leaves both authorities
        // on the prior binding and needs no second, failure-prone rollback IO.
        write_health_state(&self.persist_path, &next)?;
        *state = next;
        Ok(())
    }

    /// Start periodic persistence task (runs until shutdown)
    pub fn start_persist_loop(
        &self,
        mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
    ) -> tauri::async_runtime::JoinHandle<()> {
        let state = Arc::clone(&self.state);
        let persist_path = self.persist_path.clone();
        let persist_write = Arc::clone(&self.persist_write);

        tauri::async_runtime::spawn(async move {
            let mut tick = interval(Duration::from_secs(PERSIST_INTERVAL_SECS));

            loop {
                tokio::select! {
                    _ = tick.tick() => {
                        let _write_guard = persist_write.lock().await;
                        let mut s = state.lock().await;
                        let mut next = s.clone();
                        next.last_persisted = chrono::Utc::now().to_rfc3339();
                        if let Err(e) = write_health_state(&persist_path, &next) {
                            ulog_warn!("[im-health] Failed to persist: {}", e);
                        } else {
                            *s = next;
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            ulog_info!("[im-health] Persist loop shutting down");
                            break;
                        }
                    }
                }
            }
        })
    }
}

fn write_health_state(path: &Path, state: &ImHealthState) -> Result<(), String> {
    let json =
        serde_json::to_vec_pretty(state).map_err(|error| format!("Serialize error: {error}"))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create health dir: {error}"))?;
    }
    crate::workspace_files::path_safety::atomic_write_file(path, &json)
        .map_err(|error| format!("Failed to write health state: {error}"))
}

/// Clear persisted `active_sessions` in a channel's `state.json` while keeping
/// `peer_session_history` intact. Used when moving a channel to another Project
/// so old workspace bindings cannot carry over while history stays preserved.
pub(super) fn clear_persisted_active_sessions_preserving_history(
    path: &Path,
) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let content = std::fs::read_to_string(path)
        .map_err(|error| format!("Failed to read health state: {error}"))?;
    let mut state: ImHealthState = serde_json::from_str(strip_bom(&content)).unwrap_or_default();
    if state.active_sessions.is_empty() {
        return Ok(());
    }
    state.active_sessions.clear();
    state.last_persisted = chrono::Utc::now().to_rfc3339();
    write_health_state(path, &state)
}

/// Detach a stopped channel's exact saved route under its channel lifecycle lock.
pub(super) fn detach_persisted_peer(
    path: &Path,
    key: &str,
    session_id: &str,
) -> Result<(), String> {
    let contents = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut state: ImHealthState =
        serde_json::from_str(strip_bom(&contents)).map_err(|e| e.to_string())?;
    let index = state
        .active_sessions
        .iter()
        .position(|p| p.session_key == key && p.session_id == session_id)
        .ok_or("The saved conversation binding changed; refresh and retry.")?;
    let peer = state.active_sessions.remove(index);
    if peer.metadata_indexed || !peer.metadata_birth_pending {
        if let Some(entry) = state
            .peer_session_history
            .iter_mut()
            .find(|p| p.session_key == key)
        {
            if !entry.session_ids.contains(&peer.session_id) {
                entry.session_ids.push(peer.session_id);
            }
        } else {
            state
                .peer_session_history
                .push(super::types::PeerSessionHistory {
                    session_key: peer.session_key,
                    source_type: peer.source_type,
                    source_id: peer
                        .source_id
                        .unwrap_or_else(|| super::router::parse_session_key(key).1),
                    source_display_name: peer.source_display_name,
                    workspace_path: peer.workspace_path,
                    session_ids: vec![peer.session_id],
                    user_id: None,
                    user_username: None,
                    last_announced_context: None,
                });
        }
    }
    state.last_persisted = chrono::Utc::now().to_rfc3339();
    write_health_state(path, &state)
}

/// Rebind a persisted peer route while its channel runtime is stopped.
///
/// Rejects binding a `target_session_id` already held by another peer on the
/// same channel, returns `Ok((false, None))` when the peer already points at
/// `target_session_id`, and returns `Ok((true, old_session_id))` when the route
/// was created or updated.
pub(super) fn rebind_persisted_peer(
    path: &Path,
    key: &str,
    target_session_id: &str,
    workspace_path: &str,
) -> Result<(bool, Option<String>), String> {
    let mut state: ImHealthState = match std::fs::read_to_string(path) {
        Ok(contents) => serde_json::from_str(strip_bom(&contents)).map_err(|e| e.to_string())?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => ImHealthState::default(),
        Err(err) => return Err(err.to_string()),
    };
    if state
        .active_sessions
        .iter()
        .any(|peer| peer.session_key != key && peer.session_id == target_session_id)
    {
        return Err("该对话已被当前机器人的其他聊天绑定，请先解除或选择其他对话。".to_string());
    }
    let now = chrono::Utc::now().to_rfc3339();
    if let Some(peer) = state
        .active_sessions
        .iter_mut()
        .find(|peer| peer.session_key == key)
    {
        if peer.session_id == target_session_id {
            return Ok((false, None));
        }
        let old_session_id = peer.session_id.clone();
        let should_archive = peer.metadata_indexed || !peer.metadata_birth_pending;
        let peer_source_type = peer.source_type.clone();
        let peer_source_id = peer
            .source_id
            .clone()
            .unwrap_or_else(|| super::router::parse_session_key(key).1);
        let peer_display_name = peer.source_display_name.clone();
        let peer_workspace = peer.workspace_path.clone();

        peer.session_id = target_session_id.to_string();
        peer.workspace_path = workspace_path.to_string();
        peer.metadata_birth_pending = false;
        peer.metadata_indexed = true;
        peer.last_active = now.clone();

        if should_archive {
            if let Some(entry) = state
                .peer_session_history
                .iter_mut()
                .find(|entry| entry.session_key == key)
            {
                if !entry.session_ids.contains(&old_session_id) {
                    entry.session_ids.push(old_session_id.clone());
                }
            } else {
                state
                    .peer_session_history
                    .push(super::types::PeerSessionHistory {
                        session_key: key.to_string(),
                        source_type: peer_source_type,
                        source_id: peer_source_id,
                        source_display_name: peer_display_name,
                        workspace_path: peer_workspace,
                        session_ids: vec![old_session_id.clone()],
                        user_id: None,
                        user_username: None,
                        last_announced_context: None,
                    });
            }
        }
        state.last_persisted = now;
        write_health_state(path, &state)?;
        return Ok((true, Some(old_session_id)));
    }

    let (source_type, source_id) = super::router::parse_session_key(key);
    state.active_sessions.push(ImActiveSession {
        session_key: key.to_string(),
        session_id: target_session_id.to_string(),
        source_type,
        source_id: Some(source_id),
        source_display_name: None,
        last_sender_name: None,
        workspace_path: workspace_path.to_string(),
        message_count: 0,
        metadata_birth_pending: false,
        metadata_indexed: true,
        last_active: now.clone(),
        weixin_quota_exhausted: false,
    });
    state.last_persisted = now;
    write_health_state(path, &state)?;
    Ok((true, None))
}

fn summarize_active_sessions(sessions: &[ImActiveSession]) -> String {
    sessions
        .iter()
        .take(4)
        .map(|session| {
            let short_session_id: String = session.session_id.chars().take(8).collect();
            format!(
                "{}:{}",
                session.session_key,
                if short_session_id.is_empty() {
                    "<empty>"
                } else {
                    short_session_id.as_str()
                }
            )
        })
        .collect::<Vec<_>>()
        .join(",")
}

pub(crate) async fn persist_router_active_sessions(
    health: &Arc<HealthManager>,
    router: &Arc<Mutex<SessionRouter>>,
    context: &str,
) -> Result<(), String> {
    let _projection_guard = health.lock_active_sessions_projection().await;
    let (sessions, history) = {
        let router_guard = router.lock().await;
        (router_guard.active_sessions(), router_guard.peer_history())
    };
    let count = sessions.len();
    let summary = summarize_active_sessions(&sessions);
    match health
        .persist_active_sessions_snapshot(sessions, history)
        .await
    {
        Ok(()) => Ok(()),
        Err(e) => {
            ulog_warn!(
                "[im-health] persist active sessions failed context={} count={} sessions=[{}]: {}",
                context,
                count,
                summary,
                e
            );
            Err(e)
        }
    }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/// ~/.agenteam/
fn agenteam_dir() -> PathBuf {
    crate::app_dirs::agenteam_data_dir()
        .unwrap_or_else(|| PathBuf::from(".agenteam"))
}

/// ~/.agenteam/im_bots/{botId}/
/// Panics if bot_id contains path separators or `..` (defense in depth).
pub fn bot_data_dir(bot_id: &str) -> PathBuf {
    assert!(
        !bot_id.is_empty()
            && !bot_id.contains('/')
            && !bot_id.contains('\\')
            && !bot_id.contains(".."),
        "[im-health] Invalid bot_id for path construction: {:?}",
        bot_id
    );
    agenteam_dir().join("im_bots").join(bot_id)
}

/// v3 path: ~/.agenteam/im_bots/{botId}/state.json
pub fn bot_health_path(bot_id: &str) -> PathBuf {
    bot_data_dir(bot_id).join("state.json")
}

/// v3 path: ~/.agenteam/im_bots/{botId}/buffer.json
pub fn bot_buffer_path(bot_id: &str) -> PathBuf {
    bot_data_dir(bot_id).join("buffer.json")
}

/// v3 path: ~/.agenteam/im_bots/{botId}/dedup.json
pub fn bot_dedup_path(bot_id: &str) -> PathBuf {
    bot_data_dir(bot_id).join("dedup.json")
}

// ---------------------------------------------------------------------------
// Agent channel path helpers (v0.1.41 — TD-3)
// ---------------------------------------------------------------------------

/// ~/.agenteam/agents/{agentId}/channels/{channelId}/
pub fn agent_channel_data_dir(agent_id: &str, channel_id: &str) -> PathBuf {
    debug_assert!(
        !agent_id.is_empty()
            && !agent_id.contains('/')
            && !agent_id.contains('\\')
            && !agent_id.contains(".."),
        "[im-health] Invalid agent_id for path construction: {:?}",
        agent_id
    );
    debug_assert!(
        !channel_id.is_empty()
            && !channel_id.contains('/')
            && !channel_id.contains('\\')
            && !channel_id.contains(".."),
        "[im-health] Invalid channel_id for path construction: {:?}",
        channel_id
    );
    agenteam_dir()
        .join("agents")
        .join(agent_id)
        .join("channels")
        .join(channel_id)
}

pub fn agent_channel_health_path(agent_id: &str, channel_id: &str) -> PathBuf {
    agent_channel_data_dir(agent_id, channel_id).join("state.json")
}

/// Read the Session identities retained by a configured channel while its
/// runtime instance is stopped or temporarily detached for replacement.
///
/// The health file is the restart authority for peer bindings. A missing or
/// unreadable file contributes no binding, matching channel restore behavior.
pub(crate) fn persisted_active_session_ids(path: &Path) -> Vec<String> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(state) = serde_json::from_str::<ImHealthState>(strip_bom(&content)) else {
        return Vec::new();
    };
    state
        .active_sessions
        .into_iter()
        .filter_map(|session| {
            let id = session.session_id.trim();
            (!id.is_empty()).then(|| id.to_string())
        })
        .collect()
}

pub fn agent_channel_buffer_path(agent_id: &str, channel_id: &str) -> PathBuf {
    agent_channel_data_dir(agent_id, channel_id).join("buffer.json")
}

pub fn agent_channel_dedup_path(agent_id: &str, channel_id: &str) -> PathBuf {
    agent_channel_data_dir(agent_id, channel_id).join("dedup.json")
}

/// Migrate bot data from legacy im_bots/{channelId}/ to agents/{agentId}/channels/{channelId}/.
/// Copies files to new path first; only deletes old path on success. Idempotent (skips if new exists).
pub fn migrate_bot_data_to_agent(channel_id: &str, agent_id: &str) {
    let old_dir = bot_data_dir(channel_id);
    let new_dir = agent_channel_data_dir(agent_id, channel_id);

    // Nothing to migrate if old dir doesn't exist
    if !old_dir.exists() {
        // Ensure new dir exists for fresh starts
        let _ = std::fs::create_dir_all(&new_dir);
        return;
    }

    // Skip if new dir already has data (idempotent)
    if new_dir.join("state.json").exists() {
        ulog_info!(
            "[im-health] Agent channel data already exists at {:?}, skipping migration",
            new_dir
        );
        return;
    }

    // Create new dir
    if let Err(e) = std::fs::create_dir_all(&new_dir) {
        ulog_warn!(
            "[im-health] Failed to create agent channel dir {:?}: {}, skipping migration",
            new_dir,
            e
        );
        return;
    }

    // Copy each file
    let files = ["state.json", "buffer.json", "dedup.json"];
    let mut all_copied = true;
    for file in &files {
        let old_path = old_dir.join(file);
        let new_path = new_dir.join(file);
        if old_path.exists() {
            match std::fs::copy(&old_path, &new_path) {
                Ok(_) => ulog_info!(
                    "[im-health] Migrated {} from im_bots/{} to agents/{}/channels/{}",
                    file,
                    channel_id,
                    agent_id,
                    channel_id
                ),
                Err(e) => {
                    ulog_warn!(
                        "[im-health] Failed to copy {} during migration: {}",
                        file,
                        e
                    );
                    all_copied = false;
                }
            }
        }
    }

    // Only delete old dir if all files copied successfully
    if all_copied {
        match std::fs::remove_dir_all(&old_dir) {
            Ok(_) => ulog_info!(
                "[im-health] Removed old bot data dir: im_bots/{}",
                channel_id
            ),
            Err(e) => ulog_warn!(
                "[im-health] Failed to remove old bot dir {:?}: {}",
                old_dir,
                e
            ),
        }
    }
}

/// Clean up agent channel data (called when channel config is removed).
pub fn cleanup_agent_channel_data(agent_id: &str, channel_id: &str) {
    let dir = agent_channel_data_dir(agent_id, channel_id);
    if dir.exists() {
        match std::fs::remove_dir_all(&dir) {
            Ok(_) => ulog_info!(
                "[im-health] Cleaned agent channel data: agents/{}/channels/{}",
                agent_id,
                channel_id
            ),
            Err(e) => ulog_warn!(
                "[im-health] Failed to remove agent channel dir {:?}: {}",
                dir,
                e
            ),
        }
    }
}

// ---------------------------------------------------------------------------
// Legacy path helpers (private, migration only)
// ---------------------------------------------------------------------------

/// v1 legacy: single-bot era — ~/.agenteam/im_state.json
fn legacy_health_path() -> PathBuf {
    agenteam_dir().join("im_state.json")
}
/// v1 legacy: single-bot era — ~/.agenteam/im_buffer.json
fn legacy_buffer_path() -> PathBuf {
    agenteam_dir().join("im_buffer.json")
}

/// v2 flat: multi-bot era — ~/.agenteam/im_{botId}_state.json
fn flat_health_path(bot_id: &str) -> PathBuf {
    agenteam_dir().join(format!("im_{}_state.json", bot_id))
}
/// v2 flat: multi-bot era — ~/.agenteam/im_{botId}_buffer.json
fn flat_buffer_path(bot_id: &str) -> PathBuf {
    agenteam_dir().join(format!("im_{}_buffer.json", bot_id))
}
/// v2 flat: multi-bot era — ~/.agenteam/im_{botId}_dedup.json
fn flat_dedup_path(bot_id: &str) -> PathBuf {
    agenteam_dir().join(format!("im_{}_dedup.json", bot_id))
}

// ---------------------------------------------------------------------------
// Migration: v1 (single-bot) + v2 (flat) → v3 (subdir)
// ---------------------------------------------------------------------------

static ORPHAN_CLEANUP: std::sync::Once = std::sync::Once::new();

/// Migrate legacy/flat files to v3 subdir structure, then clean orphans once.
pub fn migrate_legacy_files(bot_id: &str) {
    // Ensure target directory exists
    let target_dir = bot_data_dir(bot_id);
    if let Err(e) = std::fs::create_dir_all(&target_dir) {
        ulog_warn!(
            "[im-health] Failed to create bot data dir {:?}: {}, skipping migration",
            target_dir,
            e
        );
        return;
    }

    // --- v1: single-bot era → v3 subdir ---
    migrate_single_file(&legacy_health_path(), &bot_health_path(bot_id), "health");
    migrate_single_file(&legacy_buffer_path(), &bot_buffer_path(bot_id), "buffer");

    // --- v2: flat multi-bot → v3 subdir ---
    migrate_flat_file(
        &flat_health_path(bot_id),
        &bot_health_path(bot_id),
        "health",
    );
    migrate_flat_file(
        &flat_buffer_path(bot_id),
        &bot_buffer_path(bot_id),
        "buffer",
    );
    migrate_flat_file(&flat_dedup_path(bot_id), &bot_dedup_path(bot_id), "dedup");

    // --- One-time cleanup of orphaned flat files + legacy markers ---
    ORPHAN_CLEANUP.call_once(|| {
        cleanup_orphaned_flat_files();
        cleanup_legacy_markers();
    });
}

/// v1 migration: copy then rename original to `.migrated`.
fn migrate_single_file(legacy: &Path, target: &Path, label: &str) {
    if !legacy.exists() || target.exists() {
        return;
    }
    match std::fs::copy(legacy, target) {
        Ok(_) => {
            ulog_info!("[im-health] Migrated legacy {} → {:?}", label, target);
            let migrated = legacy.with_extension("json.migrated");
            if let Err(e) = std::fs::rename(legacy, &migrated) {
                ulog_warn!(
                    "[im-health] Failed to rename legacy {} to .migrated: {}",
                    label,
                    e
                );
            }
        }
        Err(e) => {
            ulog_warn!("[im-health] Failed to migrate legacy {} file: {}", label, e);
        }
    }
}

/// v2 flat migration: copy then delete source (per-bot file, no sharing concern).
fn migrate_flat_file(src: &Path, dst: &Path, label: &str) {
    if !src.exists() || dst.exists() {
        return;
    }
    match std::fs::copy(src, dst) {
        Ok(_) => {
            if let Err(e) = std::fs::remove_file(src) {
                ulog_warn!(
                    "[im-health] Migrated flat {} → {:?} but failed to remove source: {}",
                    label,
                    dst,
                    e
                );
            } else {
                ulog_info!("[im-health] Migrated flat {} → {:?}", label, dst);
            }
        }
        Err(e) => ulog_warn!("[im-health] Failed to migrate flat {}: {}", label, e),
    }
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/// Delete all persisted files for a bot (called when bot config is removed).
pub fn cleanup_bot_data(bot_id: &str) {
    // Remove v3 subdir
    let dir = bot_data_dir(bot_id);
    if dir.exists() {
        match std::fs::remove_dir_all(&dir) {
            Ok(_) => ulog_info!("[im-health] Cleaned bot data dir: {}", bot_id),
            Err(e) => ulog_warn!("[im-health] Failed to remove bot dir {:?}: {}", dir, e),
        }
    }

    // Clean up any residual v2 flat files
    for path in [
        flat_health_path(bot_id),
        flat_buffer_path(bot_id),
        flat_dedup_path(bot_id),
    ] {
        let _ = std::fs::remove_file(&path);
    }
}

/// Remove v1 legacy `.migrated` marker files.
fn cleanup_legacy_markers() {
    let dir = agenteam_dir();
    for name in ["im_state.json.migrated", "im_buffer.json.migrated"] {
        let path = dir.join(name);
        if path.exists() {
            let _ = std::fs::remove_file(&path);
            ulog_info!("[im-health] Cleaned legacy marker: {}", name);
        }
    }
}

/// Scan ~/.agenteam/ for orphaned v2 flat files (bot IDs not in config.json).
fn cleanup_orphaned_flat_files() {
    let dir = agenteam_dir();
    let active_ids = read_active_bot_ids(&dir);
    // If we can't read config, don't delete anything (safety)
    if active_ids.is_none() {
        return;
    }
    let active_ids = active_ids.unwrap();

    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("im_")
            && (name.ends_with("_state.json")
                || name.ends_with("_buffer.json")
                || name.ends_with("_dedup.json"))
        {
            if let Some(bot_id) = extract_bot_id_from_flat_filename(&name) {
                // Skip active bots (their files will be migrated on next start)
                if active_ids.contains(&bot_id) {
                    continue;
                }
                let _ = std::fs::remove_file(entry.path());
                ulog_info!("[im-health] Cleaned orphaned flat file: {}", name);
            }
        }
    }
}

/// Read active bot IDs from config.json. Returns None on any read/parse error.
/// Includes both legacy imBotConfigs IDs and agent channel IDs to prevent orphan cleanup
/// from accidentally deleting data for either path.
fn read_active_bot_ids(agenteam: &Path) -> Option<HashSet<String>> {
    let config_path = agenteam.join("config.json");
    let content = std::fs::read_to_string(&config_path).ok()?;
    // Tolerate UTF-8 BOM (issue #170 #6) — without this a hand-edited
    // config.json silently drops all bot IDs, then orphan-cleanup deletes
    // their data. See utils/bom.rs.
    let config: serde_json::Value = serde_json::from_str(strip_bom(&content)).ok()?;

    let mut ids = HashSet::new();

    // Legacy imBotConfigs
    if let Some(bots) = config.get("imBotConfigs").and_then(|v| v.as_array()) {
        for b in bots {
            if let Some(id) = b.get("id").and_then(|v| v.as_str()) {
                ids.insert(id.to_string());
            }
        }
    }

    // Agent channel IDs (v0.1.41)
    if let Some(agents) = config.get("agents").and_then(|v| v.as_array()) {
        for agent in agents {
            if let Some(channels) = agent.get("channels").and_then(|v| v.as_array()) {
                for ch in channels {
                    if let Some(id) = ch.get("id").and_then(|v| v.as_str()) {
                        ids.insert(id.to_string());
                    }
                }
            }
        }
    }

    Some(ids)
}

/// Extract bot_id from flat filename like "im_{botId}_state.json".
fn extract_bot_id_from_flat_filename(name: &str) -> Option<String> {
    let name = name.strip_prefix("im_")?;
    // Find the suffix (_state.json, _buffer.json, _dedup.json)
    for suffix in ["_state.json", "_buffer.json", "_dedup.json"] {
        if let Some(bot_id) = name.strip_suffix(suffix) {
            if !bot_id.is_empty() {
                return Some(bot_id.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::router::SessionRouter;
    use super::super::types::{ImSourceType, PeerSession};
    use super::*;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Instant;
    use tokio::sync::Mutex;

    fn peer(session_key: &str, session_id: &str) -> PeerSession {
        PeerSession {
            session_key: session_key.to_string(),
            session_id: session_id.to_string(),
            sidecar_port: 0,
            workspace_path: PathBuf::from("/tmp/workspace"),
            source_type: ImSourceType::Private,
            source_id: session_key.to_string(),
            source_display_name: None,
            last_sender_name: None,
            message_count: 0,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: Instant::now(),
        }
    }

    #[tokio::test]
    async fn router_active_session_projection_reads_current_router_state() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.json");
        let health = Arc::new(HealthManager::new(path.clone()));
        let router = Arc::new(Mutex::new(SessionRouter::new(PathBuf::from(
            "/tmp/workspace",
        ))));

        {
            let mut router_guard = router.lock().await;
            router_guard.upsert_peer_session(peer("agent:a:weixin:private:a", "session-a"));
            let stale_snapshot = router_guard.active_sessions();
            assert_eq!(stale_snapshot.len(), 1);
            router_guard.upsert_peer_session(peer("agent:a:weixin:private:b", "session-b"));
        }

        persist_router_active_sessions(&health, &router, "test-current-router-state")
            .await
            .expect("persist active sessions");

        let state = health.get_state().await;
        let mut ids = state
            .active_sessions
            .iter()
            .map(|session| session.session_id.as_str())
            .collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, vec!["session-a", "session-b"]);

        let disk_state: ImHealthState =
            serde_json::from_str(&std::fs::read_to_string(path).expect("state file"))
                .expect("state json");
        assert_eq!(disk_state.active_sessions.len(), 2);
    }

    #[tokio::test]
    async fn failed_projection_write_does_not_publish_the_staged_binding_in_memory() {
        let dir = tempfile::tempdir().expect("tempdir");
        // An existing directory cannot be replaced by the atomic file rename,
        // giving this test a deterministic write failure on every platform.
        let health = HealthManager::new(dir.path().to_path_buf());
        health
            .set_active_sessions(vec![ImActiveSession {
                session_key: "agent:a:feishu:private:user".to_string(),
                session_id: "session-a".to_string(),
                source_type: ImSourceType::Private,
                source_id: Some("user".to_string()),
                source_display_name: None,
                last_sender_name: None,
                workspace_path: "/tmp/workspace".to_string(),
                message_count: 1,
                metadata_birth_pending: false,
                metadata_indexed: true,
                last_active: chrono::Utc::now().to_rfc3339(),
                weixin_quota_exhausted: false,
            }])
            .await;
        let mut staged = health.get_state().await.active_sessions;
        staged[0].session_id = "session-b".to_string();

        assert!(health
            .persist_active_sessions_snapshot(staged, Vec::new())
            .await
            .is_err());
        assert_eq!(
            health.get_state().await.active_sessions[0].session_id,
            "session-a"
        );
    }

    #[tokio::test]
    async fn pending_new_binding_round_trips_through_the_existing_health_schema() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.json");
        let health = HealthManager::new(path.clone());
        let session_key = "agent:a:feishu:private:user";
        let mut router = SessionRouter::new(PathBuf::from("/tmp/workspace"));
        router.upsert_peer_session(peer(session_key, "session-a"));

        let transition = router.stage_new_session_binding(session_key);
        health
            .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
            .await
            .expect("persist pending binding");

        let restored = HealthManager::new(path).get_state().await;
        let pending = restored.active_sessions.first().expect("pending binding");
        assert_eq!(pending.session_id, transition.target_session_id());
        assert_eq!(pending.message_count, 0);
        assert!(pending.metadata_birth_pending);
        assert!(!pending.metadata_indexed);
    }

    #[test]
    fn persisted_active_session_ids_preserve_stopped_channel_bindings() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("state.json");
        let mut state = ImHealthState::default();
        state.active_sessions = vec![super::super::types::ImActiveSession {
            session_key: "agent:a:weixin:private:u1".to_string(),
            session_id: "persisted-session".to_string(),
            source_type: ImSourceType::Private,
            source_id: Some("u1".to_string()),
            source_display_name: None,
            last_sender_name: None,
            workspace_path: "/tmp/workspace".to_string(),
            message_count: 1,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: chrono::Utc::now().to_rfc3339(),
            weixin_quota_exhausted: false,
        }];
        std::fs::write(&path, serde_json::to_vec(&state).expect("serialize state"))
            .expect("write state");

        assert_eq!(
            persisted_active_session_ids(&path),
            vec!["persisted-session".to_string()]
        );
        let key = "agent:a:weixin:private:u1";
        assert!(super::detach_persisted_peer(&path, key, "previous").is_err());
        assert_eq!(
            persisted_active_session_ids(&path),
            vec!["persisted-session"]
        );
        super::detach_persisted_peer(&path, key, "persisted-session").unwrap();
        assert!(persisted_active_session_ids(&path).is_empty());
        let saved: ImHealthState = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(
            saved.peer_session_history[0].session_ids,
            vec!["persisted-session"]
        );
    }
    #[tokio::test]
    async fn history_and_current_binding_round_trip_in_one_channel_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let manager = HealthManager::new(path.clone());
        let mut router = SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
        router.upsert_peer_session(peer("agent:a:feishu:private:user", "first"));
        router.upsert_peer_session(peer("agent:a:feishu:private:user", "second"));
        manager
            .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
            .await
            .unwrap();
        let restored = HealthManager::new(path).get_state().await;
        assert_eq!(restored.active_sessions[0].session_id, "second");
        assert_eq!(
            restored.peer_session_history[0].session_ids,
            vec!["first", "second"]
        );
        let mut old = serde_json::to_value(restored).unwrap();
        old.as_object_mut().unwrap().remove("peerSessionHistory");
        let legacy: crate::im::types::ImHealthState = serde_json::from_value(old).unwrap();
        assert!(legacy.peer_session_history.is_empty());
        assert_eq!(legacy.active_sessions[0].session_id, "second");
    }
    #[tokio::test]
    async fn identical_peer_keys_in_different_bots_persist_independent_history() {
        let dir = tempfile::tempdir().unwrap();
        let key = "agent:a:feishu:group:same-room";
        for (channel, first, second) in [
            ("bot-a", "a-first", "a-second"),
            ("bot-b", "b-first", "b-second"),
        ] {
            let path = dir.path().join(channel).join("state.json");
            let health = HealthManager::new(path.clone());
            let mut router =
                SessionRouter::new_for_agent(PathBuf::from("/tmp/workspace"), "a".into());
            router.upsert_peer_session(peer(key, first));
            router.upsert_peer_session(peer(key, second));
            health
                .persist_active_sessions_snapshot(router.active_sessions(), router.peer_history())
                .await
                .unwrap();
            let state = HealthManager::new(path).get_state().await;
            assert_eq!(state.active_sessions[0].session_id, second);
            assert_eq!(
                state.peer_session_history[0].session_ids,
                vec![first, second]
            );
        }
    }

    #[test]
    fn rebind_persisted_peer_updates_target_preserves_history_and_blocks_cross_peer_collision() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let key_a = "agent:a:feishu:private:u1";
        let key_b = "agent:a:feishu:group:g1";
        let initial = ImHealthState {
            active_sessions: vec![
                ImActiveSession {
                    session_key: key_a.to_string(),
                    session_id: "sess-old".to_string(),
                    source_type: ImSourceType::Private,
                    source_id: Some("u1".to_string()),
                    source_display_name: Some("Alice".to_string()),
                    last_sender_name: None,
                    workspace_path: "/tmp/ws".to_string(),
                    message_count: 3,
                    metadata_birth_pending: false,
                    metadata_indexed: true,
                    last_active: "2026-12-06T00:00:00Z".to_string(),
                    weixin_quota_exhausted: false,
                },
                ImActiveSession {
                    session_key: key_b.to_string(),
                    session_id: "sess-group".to_string(),
                    source_type: ImSourceType::Group,
                    source_id: Some("g1".to_string()),
                    source_display_name: Some("Dev Group".to_string()),
                    last_sender_name: None,
                    workspace_path: "/tmp/ws".to_string(),
                    message_count: 1,
                    metadata_birth_pending: false,
                    metadata_indexed: true,
                    last_active: "2026-12-06T00:00:00Z".to_string(),
                    weixin_quota_exhausted: false,
                },
            ],
            ..ImHealthState::default()
        };
        std::fs::write(&path, serde_json::to_vec(&initial).unwrap()).unwrap();

        // Collision with another peer on the same channel must be rejected.
        let err = super::rebind_persisted_peer(&path, key_a, "sess-group", "/tmp/ws").unwrap_err();
        assert!(err.contains("其他聊天绑定"));

        // Rebinding to a new existing session archives old session and updates binding.
        let (changed, replaced) =
            super::rebind_persisted_peer(&path, key_a, "sess-target", "/tmp/ws").unwrap();
        assert!(changed);
        assert_eq!(replaced.as_deref(), Some("sess-old"));

        // Idempotent repeat returns Ok((false, None)).
        let (changed_again, repeated) =
            super::rebind_persisted_peer(&path, key_a, "sess-target", "/tmp/ws").unwrap();
        assert!(!changed_again);
        assert_eq!(repeated, None);

        let saved: ImHealthState = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let peer_a = saved
            .active_sessions
            .iter()
            .find(|p| p.session_key == key_a)
            .unwrap();
        assert_eq!(peer_a.session_id, "sess-target");
        assert!(peer_a.metadata_indexed);
        assert!(!peer_a.metadata_birth_pending);
        assert_eq!(
            saved.peer_session_history[0].session_ids,
            vec!["sess-old".to_string()]
        );
    }
}
