//! Persistent IM outbound delivery receipts & safe retry state machine (#55).
//!
//! Tracks per-(sessionId, messageId, channelId) delivery states (`sending`,
//! `sent`, `failed`), persists them under `~/.agenteam/im-delivery-receipts/`,
//! emits real-time `im:delivery-receipt` Tauri events, and guards retries so an
//! already-sent or in-flight message is never duplicated.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::ulog_warn;

pub(crate) const EVENT_IM_DELIVERY_RECEIPT: &str = "im:delivery-receipt";
const RECEIPTS_DIR_NAME: &str = "im-delivery-receipts";
const MAX_ENTRIES_PER_SESSION: usize = 200;
const MAX_ERROR_CHARS: usize = 60;
/// Maximum duration a receipt may stay in `sending` before being treated as timed out.
const STALE_SENDING_TIMEOUT_SECS: i64 = 90;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImDeliveryStatus {
    Sending,
    Sent,
    Failed,
}

/// Public receipt payload emitted via Tauri event and returned to the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImDeliveryReceipt {
    pub session_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub platform: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    pub status: ImDeliveryStatus,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub can_retry: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredDeliveryEntry {
    session_id: String,
    message_id: String,
    channel_id: String,
    platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel_name: Option<String>,
    status: ImDeliveryStatus,
    updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retry_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retry_text: Option<String>,
}

impl StoredDeliveryEntry {
    fn to_public(&self) -> ImDeliveryReceipt {
        let has_retry_payload = self
            .retry_text
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty());
        ImDeliveryReceipt {
            session_id: self.session_id.clone(),
            message_id: self.message_id.clone(),
            channel_id: self.channel_id.clone(),
            platform: self.platform.clone(),
            channel_name: self.channel_name.clone(),
            status: self.status,
            updated_at: self.updated_at.clone(),
            error: self.error.clone(),
            can_retry: self.status == ImDeliveryStatus::Failed && has_retry_payload,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionDeliveryFile {
    version: u32,
    entries: Vec<StoredDeliveryEntry>,
}

/// Input to record or update a single message's IM delivery receipt.
#[derive(Debug, Clone)]
pub(crate) struct DeliveryRecordInput {
    pub session_id: String,
    pub message_id: String,
    pub channel_id: String,
    pub platform: String,
    pub channel_name: Option<String>,
    pub status: ImDeliveryStatus,
    pub error: Option<String>,
    pub retry_role: Option<String>,
    pub retry_text: Option<String>,
}

/// Authorized retry payload returned only when an entry transitions `Failed -> Sending`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RetryDeliveryJob {
    pub role: String,
    pub text: String,
}

/// Sanitize and condense an IM outbound delivery error into a short, user-safe message.
pub(crate) fn sanitize_delivery_error(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "发送失败".to_string();
    }
    if super::channel_send::is_weixin_context_token_error(trimmed) {
        return "微信回复窗口已过期，请在微信发任意消息恢复".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        return "网络超时".to_string();
    }
    if lower.contains("rate limit") || lower.contains("too many requests") || lower.contains("429")
    {
        return "发送频率受限，请稍后重试".to_string();
    }
    if lower.contains("unauthorized")
        || lower.contains("token unauthorized")
        || lower.contains("invalid token")
        || lower.contains(" 401")
        || lower.contains(" 403")
        || lower.contains("forbidden")
    {
        return "渠道鉴权失效，请检查机器人配置".to_string();
    }
    if lower.contains("kicked") || lower.contains("thread not found") || lower.contains("chat not found")
    {
        return "目标会话不可达".to_string();
    }
    if lower.contains("channel disabled") || lower.contains("渠道已停用") {
        return "渠道已停用".to_string();
    }
    if lower.contains("offline")
        || lower.contains("not running")
        || lower.contains("not bound")
        || lower.contains("渠道离线")
        || lower.contains("connection refused")
        || lower.contains("broken pipe")
    {
        return "渠道离线".to_string();
    }
    if lower.contains("message too long") {
        return "消息过长，超出渠道限制".to_string();
    }

    // Strip noisy URLs / bearer credentials / raw JSON envelopes before truncating.
    let mut cleaned = trimmed
        .replace('\r', " ")
        .replace('\n', " ");
    if let Some(idx) = cleaned.find(": {\"ok\":false") {
        cleaned.truncate(idx);
    }
    if let Some(idx) = cleaned.to_ascii_lowercase().find("bearer ") {
        cleaned.truncate(idx);
    }
    if let Some(idx) = cleaned.find("http://").or_else(|| cleaned.find("https://")) {
        cleaned.truncate(idx);
    }
    let cleaned = cleaned.trim().trim_end_matches(':').trim();
    if cleaned.is_empty() {
        return "发送失败".to_string();
    }
    let mut chars = cleaned.chars();
    let short: String = chars.by_ref().take(MAX_ERROR_CHARS).collect();
    if chars.next().is_some() {
        format!("{}…", short)
    } else {
        short
    }
}

/// Resolve a human-friendly channel display name from agent config on disk (best effort).
pub(crate) fn resolve_channel_display_name(channel_id: &str) -> Option<String> {
    if channel_id.trim().is_empty() {
        return None;
    }
    for agent in super::config_store::read_agent_configs_from_disk() {
        for ch in agent.channels {
            if ch.id == channel_id {
                if let Some(name) = ch.name {
                    let trimmed = name.trim();
                    if !trimmed.is_empty() {
                        return Some(trimmed.to_string());
                    }
                }
            }
        }
    }
    None
}

fn sanitize_session_filename(session_id: &str) -> Option<String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let safe: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        None
    } else {
        Some(format!("{}.json", safe))
    }
}

fn default_receipts_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| dir.join(RECEIPTS_DIR_NAME))
}

fn is_sending_stale(updated_at: &str, now: DateTime<Utc>) -> bool {
    match DateTime::parse_from_rfc3339(updated_at) {
        Ok(parsed) => {
            now.signed_duration_since(parsed.with_timezone(&Utc))
                .num_seconds()
                >= STALE_SENDING_TIMEOUT_SECS
        }
        Err(_) => true,
    }
}

struct DeliveryReceiptStore {
    base_dir: Option<PathBuf>,
    sessions: HashMap<String, Vec<StoredDeliveryEntry>>,
}

impl DeliveryReceiptStore {
    fn new(base_dir: Option<PathBuf>) -> Self {
        Self {
            base_dir,
            sessions: HashMap::new(),
        }
    }

    fn session_file_path(&self, session_id: &str) -> Option<PathBuf> {
        let dir = self.base_dir.as_ref()?;
        let name = sanitize_session_filename(session_id)?;
        Some(dir.join(name))
    }

    fn ensure_loaded(&mut self, session_id: &str) {
        if self.sessions.contains_key(session_id) {
            return;
        }
        let mut loaded = Vec::new();
        if let Some(path) = self.session_file_path(session_id) {
            if let Ok(bytes) = std::fs::read(&path) {
                if let Ok(file) = serde_json::from_slice::<SessionDeliveryFile>(&bytes) {
                    loaded = file.entries;
                }
            }
        }
        // Any `sending` entry left on disk from a previous app crash/restart
        // can never finish on its own — surface it as `failed` so the user can retry.
        let now = Utc::now().to_rfc3339();
        let mut repaired = false;
        for entry in &mut loaded {
            if entry.status == ImDeliveryStatus::Sending {
                entry.status = ImDeliveryStatus::Failed;
                entry.updated_at = now.clone();
                if entry.error.is_none() {
                    entry.error = Some("发送中断，请重试".to_string());
                }
                repaired = true;
            }
        }
        self.sessions.insert(session_id.to_string(), loaded);
        if repaired {
            self.persist_session(session_id);
        }
    }

    /// Reconcile any in-memory `sending` entry that has exceeded the stale timeout
    /// (e.g. a cancelled delivery task or hung adapter) so finished chats never spin forever.
    fn reconcile_stale_sending(
        &mut self,
        session_id: &str,
        now: DateTime<Utc>,
    ) -> Vec<ImDeliveryReceipt> {
        let mut repaired_receipts = Vec::new();
        let now_str = now.to_rfc3339();
        if let Some(entries) = self.sessions.get_mut(session_id) {
            for entry in entries.iter_mut() {
                if entry.status == ImDeliveryStatus::Sending
                    && is_sending_stale(&entry.updated_at, now)
                {
                    entry.status = ImDeliveryStatus::Failed;
                    entry.updated_at = now_str.clone();
                    if entry.error.is_none() {
                        entry.error = Some("发送超时，请重试".to_string());
                    }
                    repaired_receipts.push(entry.to_public());
                }
            }
        }
        if !repaired_receipts.is_empty() {
            self.persist_session(session_id);
        }
        repaired_receipts
    }

    fn persist_session(&self, session_id: &str) {
        let Some(path) = self.session_file_path(session_id) else {
            return;
        };
        let Some(entries) = self.sessions.get(session_id) else {
            return;
        };
        if let Some(parent) = path.parent() {
            if let Err(err) = std::fs::create_dir_all(parent) {
                ulog_warn!("[im-receipt] failed to create dir {:?}: {}", parent, err);
                return;
            }
        }
        let payload = SessionDeliveryFile {
            version: 1,
            entries: entries.clone(),
        };
        let Ok(bytes) = serde_json::to_vec(&payload) else {
            return;
        };
        write_file_atomic(&path, &bytes);
    }

    fn upsert(&mut self, input: DeliveryRecordInput) -> ImDeliveryReceipt {
        let session_id = input.session_id.clone();
        self.ensure_loaded(&session_id);
        let now = Utc::now().to_rfc3339();
        let sanitized_error = input
            .error
            .as_deref()
            .filter(|e| !e.trim().is_empty())
            .map(sanitize_delivery_error);

        let entries = self.sessions.entry(session_id.clone()).or_default();
        let existing_idx = entries
            .iter()
            .position(|e| e.message_id == input.message_id && e.channel_id == input.channel_id);

        let receipt = if let Some(idx) = existing_idx {
            let entry = &mut entries[idx];
            if !input.platform.is_empty() {
                entry.platform = input.platform;
            }
            if input.channel_name.is_some() {
                entry.channel_name = input.channel_name;
            }
            entry.status = input.status;
            entry.updated_at = now;
            entry.error = if input.status == ImDeliveryStatus::Failed {
                sanitized_error
            } else {
                None
            };
            if let Some(role) = input.retry_role {
                entry.retry_role = Some(role);
            }
            if let Some(text) = input.retry_text {
                if !text.trim().is_empty() {
                    entry.retry_text = Some(text);
                }
            }
            entry.to_public()
        } else {
            let entry = StoredDeliveryEntry {
                session_id: input.session_id,
                message_id: input.message_id,
                channel_id: input.channel_id,
                platform: input.platform,
                channel_name: input.channel_name,
                status: input.status,
                updated_at: now,
                error: if input.status == ImDeliveryStatus::Failed {
                    sanitized_error
                } else {
                    None
                },
                retry_role: input.retry_role,
                retry_text: input.retry_text.filter(|t| !t.trim().is_empty()),
            };
            let public = entry.to_public();
            entries.push(entry);
            if entries.len() > MAX_ENTRIES_PER_SESSION {
                let drop_count = entries.len() - MAX_ENTRIES_PER_SESSION;
                entries.drain(..drop_count);
            }
            public
        };

        self.persist_session(&session_id);
        receipt
    }

    fn list(&mut self, session_id: &str) -> Vec<ImDeliveryReceipt> {
        if session_id.trim().is_empty() {
            return Vec::new();
        }
        self.ensure_loaded(session_id);
        let _ = self.reconcile_stale_sending(session_id, Utc::now());
        self.sessions
            .get(session_id)
            .map(|entries| entries.iter().map(StoredDeliveryEntry::to_public).collect())
            .unwrap_or_default()
    }

    fn begin_retry(
        &mut self,
        session_id: &str,
        message_id: &str,
        channel_id: &str,
    ) -> Result<(RetryDeliveryJob, ImDeliveryReceipt), String> {
        self.ensure_loaded(session_id);
        let _ = self.reconcile_stale_sending(session_id, Utc::now());
        let entries = self
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| "未找到该消息的投递记录".to_string())?;
        let entry = entries
            .iter_mut()
            .find(|e| e.message_id == message_id && e.channel_id == channel_id)
            .ok_or_else(|| "未找到该消息的投递记录".to_string())?;

        match entry.status {
            ImDeliveryStatus::Sent => {
                return Err("该消息已发送成功，无需重复发送".to_string());
            }
            ImDeliveryStatus::Sending => {
                return Err("该消息正在发送中，请稍候".to_string());
            }
            ImDeliveryStatus::Failed => {}
        }

        let text = entry
            .retry_text
            .clone()
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| "该消息缺少可重试的正文内容".to_string())?;
        let role = entry
            .retry_role
            .clone()
            .unwrap_or_else(|| "assistant".to_string());

        entry.status = ImDeliveryStatus::Sending;
        entry.error = None;
        entry.updated_at = Utc::now().to_rfc3339();
        let receipt = entry.to_public();
        let job = RetryDeliveryJob { role, text };
        self.persist_session(session_id);
        Ok((job, receipt))
    }

    fn finish_retry(
        &mut self,
        session_id: &str,
        message_id: &str,
        channel_id: &str,
        outcome: Result<(), String>,
    ) -> ImDeliveryReceipt {
        self.ensure_loaded(session_id);
        let now = Utc::now().to_rfc3339();
        let entries = self.sessions.entry(session_id.to_string()).or_default();
        let receipt = if let Some(entry) = entries
            .iter_mut()
            .find(|e| e.message_id == message_id && e.channel_id == channel_id)
        {
            match outcome {
                Ok(()) => {
                    entry.status = ImDeliveryStatus::Sent;
                    entry.error = None;
                }
                Err(err) => {
                    entry.status = ImDeliveryStatus::Failed;
                    entry.error = Some(sanitize_delivery_error(&err));
                }
            }
            entry.updated_at = now;
            entry.to_public()
        } else {
            let (status, error) = match outcome {
                Ok(()) => (ImDeliveryStatus::Sent, None),
                Err(err) => (ImDeliveryStatus::Failed, Some(sanitize_delivery_error(&err))),
            };
            ImDeliveryReceipt {
                session_id: session_id.to_string(),
                message_id: message_id.to_string(),
                channel_id: channel_id.to_string(),
                platform: "unknown".to_string(),
                channel_name: None,
                status,
                updated_at: now,
                error,
                can_retry: false,
            }
        };
        self.persist_session(session_id);
        receipt
    }
}

fn write_file_atomic(path: &Path, bytes: &[u8]) {
    let tmp = path.with_extension("json.tmp");
    if let Err(err) = std::fs::write(&tmp, bytes) {
        ulog_warn!("[im-receipt] failed to write tmp {:?}: {}", tmp, err);
        return;
    }
    if std::fs::rename(&tmp, path).is_err() {
        // On Windows, `rename` fails if destination exists; fall back to direct write + cleanup.
        if let Err(err) = std::fs::write(path, bytes) {
            ulog_warn!("[im-receipt] failed to write {:?}: {}", path, err);
        }
        let _ = std::fs::remove_file(&tmp);
    }
}

static STORE: LazyLock<Mutex<DeliveryReceiptStore>> =
    LazyLock::new(|| Mutex::new(DeliveryReceiptStore::new(default_receipts_dir())));

fn emit_receipt(receipt: &ImDeliveryReceipt) {
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return;
    };
    let _ = app_handle.emit(EVENT_IM_DELIVERY_RECEIPT, receipt);
}

/// Record a delivery state transition, persist it, and emit a live frontend event.
pub(crate) fn record_and_emit(input: DeliveryRecordInput) -> Option<ImDeliveryReceipt> {
    if input.session_id.trim().is_empty()
        || input.message_id.trim().is_empty()
        || input.channel_id.trim().is_empty()
    {
        return None;
    }
    let receipt = {
        let mut guard = STORE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.upsert(input)
    };
    emit_receipt(&receipt);
    Some(receipt)
}

/// List all persisted delivery receipts for a session.
pub(crate) fn list_session_receipts(session_id: &str) -> Vec<ImDeliveryReceipt> {
    let mut guard = STORE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.list(session_id)
}

/// Atomically transition a failed receipt back to `sending` and return its retry payload.
pub(crate) fn begin_retry(
    session_id: &str,
    message_id: &str,
    channel_id: &str,
) -> Result<RetryDeliveryJob, String> {
    let (job, receipt) = {
        let mut guard = STORE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.begin_retry(session_id, message_id, channel_id)?
    };
    emit_receipt(&receipt);
    Ok(job)
}

/// Finalize an in-flight retry as `sent` or `failed`, persist, and emit the updated receipt.
pub(crate) fn finish_retry(
    session_id: &str,
    message_id: &str,
    channel_id: &str,
    outcome: Result<(), String>,
) -> ImDeliveryReceipt {
    let receipt = {
        let mut guard = STORE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.finish_retry(session_id, message_id, channel_id, outcome)
    };
    emit_receipt(&receipt);
    receipt
}

/// RAII guard that emits `Sending` on creation and guarantees a terminal `Sent`
/// or `Failed` receipt even if the async delivery future is cancelled or dropped.
pub(crate) struct SendingReceiptGuard {
    input: Option<DeliveryRecordInput>,
}

impl SendingReceiptGuard {
    pub(crate) fn start(input: DeliveryRecordInput) -> Self {
        let mut sending = input.clone();
        sending.status = ImDeliveryStatus::Sending;
        sending.error = None;
        record_and_emit(sending);
        Self { input: Some(input) }
    }

    pub(crate) fn finish(mut self, outcome: Result<(), String>) {
        if let Some(mut input) = self.input.take() {
            match outcome {
                Ok(()) => {
                    input.status = ImDeliveryStatus::Sent;
                    input.error = None;
                }
                Err(err) => {
                    input.status = ImDeliveryStatus::Failed;
                    input.error = Some(err);
                }
            }
            record_and_emit(input);
        }
    }
}

impl Drop for SendingReceiptGuard {
    fn drop(&mut self) {
        if let Some(mut input) = self.input.take() {
            input.status = ImDeliveryStatus::Failed;
            input.error = Some("发送中断，请重试".to_string());
            record_and_emit(input);
        }
    }
}

/// RAII guard for `cmd_retry_im_delivery` so a cancelled retry never leaves a stuck `Sending`.
pub(crate) struct RetryReceiptGuard {
    target: Option<(String, String, String)>,
}

impl RetryReceiptGuard {
    pub(crate) fn new(session_id: String, message_id: String, channel_id: String) -> Self {
        Self {
            target: Some((session_id, message_id, channel_id)),
        }
    }

    pub(crate) fn finish(mut self, outcome: Result<(), String>) -> ImDeliveryReceipt {
        let (session_id, message_id, channel_id) = self
            .target
            .take()
            .expect("RetryReceiptGuard::finish called once");
        finish_retry(&session_id, &message_id, &channel_id, outcome)
    }
}

impl Drop for RetryReceiptGuard {
    fn drop(&mut self) {
        if let Some((session_id, message_id, channel_id)) = self.target.take() {
            let _ = finish_retry(
                &session_id,
                &message_id,
                &channel_id,
                Err("发送中断，请重试".to_string()),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_input(
        session_id: &str,
        message_id: &str,
        channel_id: &str,
        status: ImDeliveryStatus,
        error: Option<&str>,
    ) -> DeliveryRecordInput {
        DeliveryRecordInput {
            session_id: session_id.to_string(),
            message_id: message_id.to_string(),
            channel_id: channel_id.to_string(),
            platform: "openclaw:openclaw-weixin".to_string(),
            channel_name: Some("微信工作号".to_string()),
            status,
            error: error.map(str::to_string),
            retry_role: Some("assistant".to_string()),
            retry_text: Some("hello from desktop".to_string()),
        }
    }

    #[test]
    fn transitions_sending_to_sent_and_persists_across_store_reload() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));

        let sending = store.upsert(make_input(
            "sess-1",
            "msg-1",
            "ch-wx",
            ImDeliveryStatus::Sending,
            None,
        ));
        assert_eq!(sending.status, ImDeliveryStatus::Sending);
        assert!(!sending.can_retry);

        let sent = store.upsert(make_input(
            "sess-1",
            "msg-1",
            "ch-wx",
            ImDeliveryStatus::Sent,
            None,
        ));
        assert_eq!(sent.status, ImDeliveryStatus::Sent);
        assert!(sent.error.is_none());
        assert!(!sent.can_retry);

        // Reload in a brand-new store instance (simulates app restart / session reload).
        let mut reloaded = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        let list = reloaded.list("sess-1");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].message_id, "msg-1");
        assert_eq!(list[0].status, ImDeliveryStatus::Sent);
        assert_eq!(list[0].channel_name.as_deref(), Some("微信工作号"));
    }

    #[test]
    fn retry_only_allowed_for_failed_and_prevents_duplicate_sends() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));

        let failed = store.upsert(make_input(
            "sess-2",
            "msg-fail",
            "ch-wx",
            ImDeliveryStatus::Failed,
            Some("Bridge send-text returned 500: {\"ok\":false,\"error\":\"sendMessage ret=-2 errmsg=prepare failed\"}"),
        ));
        assert_eq!(failed.status, ImDeliveryStatus::Failed);
        assert!(failed.can_retry);
        assert_eq!(
            failed.error.as_deref(),
            Some("微信回复窗口已过期，请在微信发任意消息恢复")
        );

        let (job, sending_receipt) = store
            .begin_retry("sess-2", "msg-fail", "ch-wx")
            .expect("retry should start");
        assert_eq!(sending_receipt.status, ImDeliveryStatus::Sending);
        assert_eq!(job.text, "hello from desktop");
        assert_eq!(job.role, "assistant");

        // Concurrent retry while sending must be rejected.
        assert!(store.begin_retry("sess-2", "msg-fail", "ch-wx").is_err());

        let sent = store.finish_retry("sess-2", "msg-fail", "ch-wx", Ok(()));
        assert_eq!(sent.status, ImDeliveryStatus::Sent);
        assert!(sent.error.is_none());
        assert!(!sent.can_retry);

        // Retrying an already-sent message must be rejected.
        assert!(store.begin_retry("sess-2", "msg-fail", "ch-wx").is_err());
    }

    #[test]
    fn interrupted_sending_on_disk_recovers_as_failed_on_reload() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        store.upsert(make_input(
            "sess-crash",
            "msg-inflight",
            "ch-feishu",
            ImDeliveryStatus::Sending,
            None,
        ));

        let mut reloaded = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        let list = reloaded.list("sess-crash");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, ImDeliveryStatus::Failed);
        assert!(list[0].can_retry);
        assert_eq!(list[0].error.as_deref(), Some("发送中断，请重试"));
    }

    #[test]
    fn supports_multiple_channels_per_message_independently() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        store.upsert(make_input(
            "sess-multi",
            "msg-1",
            "ch-wx",
            ImDeliveryStatus::Sent,
            None,
        ));
        store.upsert(make_input(
            "sess-multi",
            "msg-1",
            "ch-feishu",
            ImDeliveryStatus::Failed,
            Some("request timed out"),
        ));

        let list = store.list("sess-multi");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].channel_id, "ch-wx");
        assert_eq!(list[0].status, ImDeliveryStatus::Sent);
        assert_eq!(list[1].channel_id, "ch-feishu");
        assert_eq!(list[1].status, ImDeliveryStatus::Failed);
        assert_eq!(list[1].error.as_deref(), Some("网络超时"));
    }

    #[test]
    fn sanitizes_sensitive_and_verbose_errors() {
        assert_eq!(sanitize_delivery_error("request timed out"), "网络超时");
        assert_eq!(
            sanitize_delivery_error("Rate limited, retry after 5s"),
            "发送频率受限，请稍后重试"
        );
        assert_eq!(
            sanitize_delivery_error("Token unauthorized"),
            "渠道鉴权失效，请检查机器人配置"
        );
        assert_eq!(
            sanitize_delivery_error("Bot kicked from group"),
            "目标会话不可达"
        );
        assert_eq!(
            sanitize_delivery_error("Failed with Bearer secret-token-12345"),
            "Failed with"
        );
        assert_eq!(
            sanitize_delivery_error("POST https://api.secret.local/token?x=1 failed"),
            "POST"
        );
    }

    #[test]
    fn stale_in_memory_sending_recovers_as_failed_and_allows_retry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        store.upsert(make_input(
            "sess-stale",
            "msg-stuck",
            "ch-wx",
            ImDeliveryStatus::Sending,
            None,
        ));

        // Backdate the in-memory entry beyond STALE_SENDING_TIMEOUT_SECS.
        let stale_ts = (Utc::now() - chrono::Duration::seconds(STALE_SENDING_TIMEOUT_SECS + 30))
            .to_rfc3339();
        store
            .sessions
            .get_mut("sess-stale")
            .unwrap()
            .first_mut()
            .unwrap()
            .updated_at = stale_ts.clone();

        let list = store.list("sess-stale");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, ImDeliveryStatus::Failed);
        assert!(list[0].can_retry);
        assert_eq!(list[0].error.as_deref(), Some("发送超时，请重试"));
        assert_ne!(list[0].updated_at, stale_ts);

        // User can now retry immediately without being blocked by stale `Sending`.
        let (job, retry_receipt) = store
            .begin_retry("sess-stale", "msg-stuck", "ch-wx")
            .expect("stale sending should transition to retryable failed");
        assert_eq!(retry_receipt.status, ImDeliveryStatus::Sending);
        assert_eq!(job.text, "hello from desktop");
    }

    #[test]
    fn fresh_in_memory_sending_remains_sending_within_timeout() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut store = DeliveryReceiptStore::new(Some(dir.path().to_path_buf()));
        store.upsert(make_input(
            "sess-fresh",
            "msg-inflight",
            "ch-wx",
            ImDeliveryStatus::Sending,
            None,
        ));

        let list = store.list("sess-fresh");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].status, ImDeliveryStatus::Sending);
        assert!(!list[0].can_retry);
    }
}
