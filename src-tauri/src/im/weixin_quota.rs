//! WeChat iLink Bot `context_token` outbound quota tracking, proactive renewal
//! warning, character-safe chunking, and in-memory failed-reply replay queue.
//!
//! WeChat iLink enforces a server-side cap of ~10 outbound messages per
//! `context_token` (renewed whenever the WeChat peer sends a new inbound
//! message). Exceeding the cap fails with `sendMessage ret=-2 errmsg=prepare
//! failed`.
//!
//! All state in this module is strictly in-memory (never persisted to disk) so
//! private assistant replies are never written to extra files and stale quota
//! warnings never survive an app restart.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::Emitter;

use super::adapter::ImStreamAdapter;
use super::channel_send::is_weixin_context_token_error;
use super::session_delivery::resolve_delivery_chat_id_for_platform;
use super::types::{ImActiveSession, ImPlatform};
use super::AnyAdapter;
use crate::{ulog_info, ulog_warn};

/// Server-side WeChat iLink outbound reply quota per `context_token`.
pub(crate) const WEIXIN_QUOTA_LIMIT: u32 = 10;
/// Attach a one-line renewal reminder once the peer reaches this outbound count
/// (i.e. on the 9th or 10th deliverable message before the token exhausts).
pub(crate) const WEIXIN_WARNING_THRESHOLD: u32 = 9;
/// Minimal single-line suffix appended at most once per `context_token` cycle.
pub(crate) const WEIXIN_QUOTA_WARNING_SUFFIX: &str =
    "\n\n⚠ 微信推送额度即将耗尽，回复任意消息即可续期";
/// Maximum failed AI replies buffered per `(channel_id, peer_chat_id)`.
pub(crate) const WEIXIN_REPLAY_MAX_ITEMS: usize = 3;
/// Time-to-live for buffered failed replies before automatic eviction.
pub(crate) const WEIXIN_REPLAY_TTL: Duration = Duration::from_secs(2 * 60 * 60);
/// Hard character cap for the combined replay message so replay consumes
/// strictly 1 outbound quota slot after renewal (below WeChat's 4000-char limit).
pub(crate) const WEIXIN_REPLAY_MAX_CHARS: usize = 3800;
/// Maximum tracked `(channel_id, peer_chat_id)` entries to keep memory bounded.
const MAX_TRACKED_PEERS: usize = 256;

const WEIXIN_REPLAY_HEADER_SINGLE: &str = "【补发刚才未送达的回复】";

/// Identify WeChat plugin/protocol identifiers (matches both installed and
/// canonical OpenClaw plugin IDs).
pub(crate) fn is_weixin_plugin_id(id: &str) -> bool {
    matches!(id, "weixin" | "openclaw-weixin")
}

/// Identify whether an `ImPlatform` represents WeChat (`openclaw:weixin` or
/// `openclaw:openclaw-weixin`).
pub(crate) fn is_weixin_platform(platform: &ImPlatform) -> bool {
    matches!(platform, ImPlatform::OpenClaw(id) if is_weixin_plugin_id(id))
}

/// Identify whether a serialized platform string represents WeChat.
pub(crate) fn is_weixin_platform_str(platform: &str) -> bool {
    let trimmed = platform.trim();
    if is_weixin_plugin_id(trimmed) {
        return true;
    }
    trimmed
        .strip_prefix("openclaw:")
        .is_some_and(is_weixin_plugin_id)
}

/// Identify whether a live `AnyAdapter` is backed by a WeChat Bridge plugin.
pub(crate) fn is_weixin_adapter(adapter: &AnyAdapter) -> bool {
    match adapter {
        AnyAdapter::Bridge(bridge) => bridge.is_weixin(),
        _ => false,
    }
}

/// Split text by Unicode character count (`chars().count()`) rather than UTF-8
/// byte length.
///
/// WeChat's `textChunkLimit` (4000) counts characters (JS UTF-16 code units /
/// CJK characters), whereas `adapter::split_message` splits by UTF-8 bytes
/// (~1333 Chinese characters per 4000 bytes), causing 1.4k–4k character replies
/// to needlessly split into 2–3 WeChat messages and burn extra `context_token`
/// quota.
pub(crate) fn split_message_by_chars(text: &str, max_chars: usize) -> Vec<String> {
    if max_chars == 0 || text.chars().count() <= max_chars {
        return vec![text.to_string()];
    }

    let mut chunks = Vec::new();
    let mut remaining = text;

    while !remaining.is_empty() {
        let mut safe_end = remaining.len();
        for (idx, (byte_idx, _)) in remaining.char_indices().enumerate() {
            if idx == max_chars {
                safe_end = byte_idx;
                break;
            }
        }
        if safe_end == remaining.len() {
            chunks.push(remaining.to_string());
            break;
        }

        let search_range = &remaining[..safe_end];
        let break_point = search_range
            .rfind("\n\n")
            .or_else(|| search_range.rfind('\n'))
            .or_else(|| {
                search_range
                    .rfind('。')
                    .map(|pos| pos + '。'.len_utf8())
                    .filter(|&end| end <= safe_end)
            })
            .or_else(|| search_range.rfind(". ").map(|pos| pos + 1))
            .or_else(|| search_range.rfind(' '))
            .unwrap_or(safe_end);

        let break_at = if break_point == 0 {
            safe_end
        } else {
            break_point
        };

        let piece = &remaining[..break_at];
        if !piece.is_empty() {
            chunks.push(piece.to_string());
        }
        remaining = remaining[break_at..].trim_start();
    }

    if chunks.is_empty() {
        vec![text.to_string()]
    } else {
        chunks
    }
}

/// Coalesce multiple plain-text items in an OpenClaw `finalPayloads` JSON array
/// into the minimum number of chunks within `max_chars` (typically 1 message)
/// for WeChat. Non-plain-text payloads (e.g. carrying media fields) are kept
/// untouched in their original order.
pub(crate) fn coalesce_weixin_final_payloads(payloads: &mut Value, max_chars: usize) {
    let Some(arr) = payloads.as_array_mut() else {
        return;
    };
    if arr.len() <= 1 {
        // Still chunk a single oversized payload by char limit so the plugin
        // never receives an over-limit text, while preserving 1 item when safe.
        if let Some(first) = arr.first() {
            if is_plain_text_payload(first) {
                let text = first["text"].as_str().unwrap_or("");
                let is_error = first["isError"].as_bool() == Some(true);
                let chunks = split_message_by_chars(text, max_chars);
                if chunks.len() > 1 {
                    *arr = chunks
                        .into_iter()
                        .map(|chunk| make_text_payload(chunk, is_error))
                        .collect();
                }
            }
        }
        return;
    }

    let mut out: Vec<Value> = Vec::with_capacity(arr.len());
    let mut text_buf: Vec<String> = Vec::new();
    let mut buf_is_error = false;

    let flush_buf = |out: &mut Vec<Value>, text_buf: &mut Vec<String>, is_error: &mut bool| {
        if text_buf.is_empty() {
            return;
        }
        let joined = text_buf.join("\n\n");
        text_buf.clear();
        let err = *is_error;
        *is_error = false;
        for chunk in split_message_by_chars(&joined, max_chars) {
            out.push(make_text_payload(chunk, err));
        }
    };

    for item in arr.drain(..) {
        if is_plain_text_payload(&item) {
            let text = item["text"].as_str().unwrap_or("");
            if !text.trim().is_empty() {
                if item["isError"].as_bool() == Some(true) {
                    buf_is_error = true;
                }
                text_buf.push(text.to_string());
            }
        } else {
            flush_buf(&mut out, &mut text_buf, &mut buf_is_error);
            out.push(item);
        }
    }
    flush_buf(&mut out, &mut text_buf, &mut buf_is_error);

    *arr = out;
}

fn is_plain_text_payload(item: &Value) -> bool {
    let Some(obj) = item.as_object() else {
        return false;
    };
    if !obj.get("text").is_some_and(Value::is_string) {
        return false;
    }
    obj.keys()
        .all(|k| matches!(k.as_str(), "text" | "isError"))
}

fn make_text_payload(text: String, is_error: bool) -> Value {
    if is_error {
        json!({ "text": text, "isError": true })
    } else {
        json!({ "text": text })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct QuotaKey {
    channel_id: String,
    peer_chat_id: String,
}

#[derive(Debug, Clone)]
struct PendingWeixinReply {
    text: String,
    enqueued_at: Instant,
}

#[derive(Debug, Clone)]
struct PeerQuotaState {
    outbound_count: u32,
    warning_sent: bool,
    exhausted: bool,
    pending_replies: VecDeque<PendingWeixinReply>,
    updated_at: Instant,
}

impl PeerQuotaState {
    fn new(now: Instant) -> Self {
        Self {
            outbound_count: 0,
            warning_sent: false,
            exhausted: false,
            pending_replies: VecDeque::new(),
            updated_at: now,
        }
    }

    fn prune_expired(&mut self, now: Instant) {
        while let Some(front) = self.pending_replies.front() {
            if now.saturating_duration_since(front.enqueued_at) > WEIXIN_REPLAY_TTL {
                self.pending_replies.pop_front();
            } else {
                break;
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InboundRenewalResult {
    pub was_exhausted: bool,
    pub replay_text: Option<String>,
    pub replayed_count: usize,
}

#[derive(Default)]
pub(crate) struct WeixinQuotaTracker {
    entries: HashMap<QuotaKey, PeerQuotaState>,
}

impl WeixinQuotaTracker {
    fn key(channel_id: &str, peer_chat_id: &str) -> QuotaKey {
        QuotaKey {
            channel_id: channel_id.to_string(),
            peer_chat_id: peer_chat_id.to_string(),
        }
    }

    fn evict_if_needed(&mut self) {
        if self.entries.len() < MAX_TRACKED_PEERS {
            return;
        }
        if let Some(oldest_key) = self
            .entries
            .iter()
            .min_by_key(|(_, state)| state.updated_at)
            .map(|(k, _)| k.clone())
        {
            self.entries.remove(&oldest_key);
        }
    }

    /// Prepare outbound WeChat text, appending the one-line renewal reminder
    /// once when this send will reach the 9th or 10th outbound message in the
    /// current `context_token` cycle.
    ///
    /// Returns `(prepared_text, warning_attached)`. `warning_sent` is committed
    /// only after the send succeeds (via `record_outbound_success`).
    pub(crate) fn prepare_outbound_text(
        &self,
        channel_id: &str,
        peer_chat_id: &str,
        text: &str,
        max_chars: usize,
    ) -> (String, bool) {
        if text.trim().is_empty() {
            return (text.to_string(), false);
        }
        let Some(state) = self.entries.get(&Self::key(channel_id, peer_chat_id)) else {
            // Fresh cycle (outbound_count == 0): only warn if this single reply
            // itself already splits into >= WEIXIN_WARNING_THRESHOLD chunks.
            let base_chunks = split_message_by_chars(text, max_chars).len() as u32;
            if base_chunks >= WEIXIN_WARNING_THRESHOLD {
                return maybe_append_warning(text, 0, base_chunks, max_chars);
            }
            return (text.to_string(), false);
        };
        if state.warning_sent || state.exhausted {
            return (text.to_string(), false);
        }
        let base_chunks = split_message_by_chars(text, max_chars).len() as u32;
        if state.outbound_count.saturating_add(base_chunks) >= WEIXIN_WARNING_THRESHOLD {
            return maybe_append_warning(text, state.outbound_count, base_chunks, max_chars);
        }
        (text.to_string(), false)
    }

    /// Record successful WeChat outbound message(s) and return the exhausted
    /// state transition:
    /// - `Some(true)`: flipped `false -> true` (quota just exhausted)
    /// - `Some(false)`: flipped `true -> false` (previously exhausted peer
    ///   delivered successfully again, proving the server-side `context_token`
    ///   has recovered)
    /// - `None`: no change in exhausted flag
    pub(crate) fn record_outbound_success_transition(
        &mut self,
        channel_id: &str,
        peer_chat_id: &str,
        chunks_sent: u32,
        warning_attached: bool,
        now: Instant,
    ) -> Option<bool> {
        if chunks_sent == 0 {
            return None;
        }
        let key = Self::key(channel_id, peer_chat_id);
        if !self.entries.contains_key(&key) {
            self.evict_if_needed();
        }
        let state = self
            .entries
            .entry(key)
            .or_insert_with(|| PeerQuotaState::new(now));
        state.updated_at = now;
        if state.exhausted {
            // Delivery succeeded while previously marked exhausted — the token
            // cycle has recovered, so start a fresh cycle and clear the warning.
            state.outbound_count = chunks_sent;
            state.warning_sent = warning_attached;
            state.pending_replies.clear();
            if state.outbound_count >= WEIXIN_QUOTA_LIMIT {
                state.exhausted = true;
                return None;
            }
            state.exhausted = false;
            return Some(false);
        }
        state.outbound_count = state.outbound_count.saturating_add(chunks_sent);
        if warning_attached {
            state.warning_sent = true;
        }
        if state.outbound_count >= WEIXIN_QUOTA_LIMIT {
            state.exhausted = true;
            Some(true)
        } else {
            None
        }
    }

    /// Record successful WeChat outbound message(s). Returns `true` when the
    /// peer transitions from non-exhausted to exhausted (`outbound_count >= 10`).
    pub(crate) fn record_outbound_success(
        &mut self,
        channel_id: &str,
        peer_chat_id: &str,
        chunks_sent: u32,
        warning_attached: bool,
        now: Instant,
    ) -> bool {
        self.record_outbound_success_transition(
            channel_id,
            peer_chat_id,
            chunks_sent,
            warning_attached,
            now,
        ) == Some(true)
    }

    /// Record a WeChat `context_token` exhaustion error (`ret=-2` / expired),
    /// optionally buffering the unsent AI reply text in memory (bounded to 3
    /// items with 2-hour TTL). Returns `true` if `exhausted` flipped from
    /// `false` to `true`.
    pub(crate) fn record_context_token_exhausted(
        &mut self,
        channel_id: &str,
        peer_chat_id: &str,
        failed_ai_text: Option<&str>,
        now: Instant,
    ) -> bool {
        let key = Self::key(channel_id, peer_chat_id);
        if !self.entries.contains_key(&key) {
            self.evict_if_needed();
        }
        let state = self
            .entries
            .entry(key)
            .or_insert_with(|| PeerQuotaState::new(now));
        state.prune_expired(now);
        let was_exhausted = state.exhausted;
        state.exhausted = true;
        state.outbound_count = state.outbound_count.max(WEIXIN_QUOTA_LIMIT);
        state.updated_at = now;

        if let Some(raw_text) = failed_ai_text {
            let cleaned = strip_warning_suffix(raw_text).trim();
            if !cleaned.is_empty() {
                let duplicate_tail = state
                    .pending_replies
                    .back()
                    .is_some_and(|last| last.text == cleaned);
                if !duplicate_tail {
                    state.pending_replies.push_back(PendingWeixinReply {
                        text: cleaned.to_string(),
                        enqueued_at: now,
                    });
                    while state.pending_replies.len() > WEIXIN_REPLAY_MAX_ITEMS {
                        state.pending_replies.pop_front();
                    }
                }
            }
        }

        !was_exhausted
    }

    /// Reset outbound count & exhausted flag upon receiving a new inbound
    /// WeChat message from this peer, atomically taking any non-expired queued
    /// replies formatted into a single replay message.
    pub(crate) fn record_inbound(
        &mut self,
        channel_id: &str,
        peer_chat_id: &str,
        now: Instant,
    ) -> InboundRenewalResult {
        let key = Self::key(channel_id, peer_chat_id);
        let Some(state) = self.entries.get_mut(&key) else {
            return InboundRenewalResult {
                was_exhausted: false,
                replay_text: None,
                replayed_count: 0,
            };
        };

        state.prune_expired(now);
        let was_exhausted = state.exhausted;
        state.outbound_count = 0;
        state.warning_sent = false;
        state.exhausted = false;
        state.updated_at = now;

        let taken = std::mem::take(&mut state.pending_replies);
        let items: Vec<String> = taken.into_iter().map(|entry| entry.text).collect();
        let replayed_count = items.len();
        let replay_text = format_replay_message(&items, WEIXIN_REPLAY_MAX_CHARS);

        InboundRenewalResult {
            was_exhausted,
            replay_text,
            replayed_count,
        }
    }

    pub(crate) fn is_peer_exhausted(&self, channel_id: &str, peer_chat_id: &str) -> bool {
        self.entries
            .get(&Self::key(channel_id, peer_chat_id))
            .is_some_and(|state| state.exhausted)
    }

    /// Clear all tracked peer quota states for `channel_id`.
    /// Returns `true` if at least one cleared peer was in `exhausted` state.
    pub(crate) fn clear_channel(&mut self, channel_id: &str) -> bool {
        let had_exhausted = self
            .entries
            .iter()
            .any(|(key, state)| key.channel_id == channel_id && state.exhausted);
        self.entries
            .retain(|key, _| key.channel_id != channel_id);
        had_exhausted
    }
}

fn strip_warning_suffix(text: &str) -> &str {
    text.strip_suffix(WEIXIN_QUOTA_WARNING_SUFFIX)
        .unwrap_or(text)
}

fn maybe_append_warning(
    text: &str,
    current_count: u32,
    base_chunks: u32,
    max_chars: usize,
) -> (String, bool) {
    if text.ends_with(WEIXIN_QUOTA_WARNING_SUFFIX) {
        return (text.to_string(), true);
    }
    let with_suffix = format!("{text}{WEIXIN_QUOTA_WARNING_SUFFIX}");
    let chunks_with_suffix = split_message_by_chars(&with_suffix, max_chars).len() as u32;
    // Append whenever it does not push us past the 10-message quota limit or
    // does not add an extra split chunk.
    if chunks_with_suffix == base_chunks
        || current_count.saturating_add(chunks_with_suffix) <= WEIXIN_QUOTA_LIMIT
    {
        (with_suffix, true)
    } else {
        (text.to_string(), false)
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let mut truncated: String = text.chars().take(keep).collect();
    truncated.push('…');
    truncated
}

pub(crate) fn format_replay_message(items: &[String], max_chars: usize) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    if items.len() == 1 {
        let header = format!("{WEIXIN_REPLAY_HEADER_SINGLE}\n");
        let body_budget = max_chars.saturating_sub(header.chars().count());
        let body = truncate_chars(items[0].trim(), body_budget);
        return Some(format!("{header}{body}"));
    }

    let header = format!("【补发刚才未送达的回复（共 {} 条）】\n", items.len());
    let header_chars = header.chars().count();
    let overhead_per_item = 8; // e.g. "1. " + "\n\n"
    let total_overhead = header_chars + items.len() * overhead_per_item;
    let body_budget = max_chars.saturating_sub(total_overhead);
    let per_item_budget = (body_budget / items.len()).max(60);

    let mut sections = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let clipped = truncate_chars(item.trim(), per_item_budget);
        sections.push(format!("{}. {}", idx + 1, clipped));
    }
    let combined = format!("{header}{}", sections.join("\n\n"));
    Some(truncate_chars(&combined, max_chars))
}

// ===== Global singleton & helpers =====

static WEIXIN_QUOTA: OnceLock<Mutex<WeixinQuotaTracker>> = OnceLock::new();

fn global_tracker() -> &'static Mutex<WeixinQuotaTracker> {
    WEIXIN_QUOTA.get_or_init(|| Mutex::new(WeixinQuotaTracker::default()))
}

pub(crate) fn prepare_outbound_text(
    channel_id: &str,
    peer_chat_id: &str,
    text: &str,
    max_chars: usize,
) -> (String, bool) {
    let guard = global_tracker()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.prepare_outbound_text(channel_id, peer_chat_id, text, max_chars)
}

pub(crate) fn record_outbound_success(
    channel_id: &str,
    peer_chat_id: &str,
    chunks_sent: u32,
    warning_attached: bool,
) -> bool {
    let transition = {
        let mut guard = global_tracker()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.record_outbound_success_transition(
            channel_id,
            peer_chat_id,
            chunks_sent,
            warning_attached,
            Instant::now(),
        )
    };
    match transition {
        Some(true) => true,
        Some(false) => {
            emit_quota_status_changed(channel_id, peer_chat_id, false);
            false
        }
        None => false,
    }
}

pub(crate) fn record_context_token_exhausted(
    channel_id: &str,
    peer_chat_id: &str,
    failed_ai_text: Option<&str>,
) -> bool {
    let mut guard = global_tracker()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.record_context_token_exhausted(channel_id, peer_chat_id, failed_ai_text, Instant::now())
}

pub(crate) fn record_inbound(channel_id: &str, peer_chat_id: &str) -> InboundRenewalResult {
    let mut guard = global_tracker()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.record_inbound(channel_id, peer_chat_id, Instant::now())
}

pub(crate) fn clear_channel(channel_id: &str) {
    let had_exhausted = {
        let mut guard = global_tracker()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clear_channel(channel_id)
    };
    if had_exhausted {
        emit_quota_status_changed(channel_id, "*", false);
    }
}

/// Annotate runtime `weixin_quota_exhausted` on active session snapshots right
/// before returning them to the frontend (never persisted to disk).
pub(crate) fn annotate_active_sessions(
    channel_id: &str,
    platform: &ImPlatform,
    sessions: &mut [ImActiveSession],
) {
    if !is_weixin_platform(platform) || sessions.is_empty() {
        return;
    }
    let guard = global_tracker()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for session in sessions.iter_mut() {
        let fallback_id;
        let raw_id = match session.source_id.as_deref() {
            Some(id) if !id.is_empty() => id,
            _ => {
                fallback_id = super::router::parse_session_key(&session.session_key).1;
                fallback_id.as_str()
            }
        };
        let peer_chat_id = resolve_delivery_chat_id_for_platform(
            channel_id,
            platform,
            &session.source_type,
            raw_id,
        );
        session.weixin_quota_exhausted = guard.is_peer_exhausted(channel_id, &peer_chat_id);
    }
}

/// Notify desktop frontend listeners when a WeChat peer's `context_token`
/// quota warning state flips (exhausted <-> renewed).
pub(crate) fn emit_quota_status_changed(channel_id: &str, peer_chat_id: &str, exhausted: bool) {
    let Some(app_handle) = crate::logger::get_app_handle() else {
        return;
    };
    let event_name = if exhausted {
        "weixin_quota_exhausted"
    } else {
        "weixin_quota_renewed"
    };
    let payload = json!({
        "channelId": channel_id,
        "chatId": peer_chat_id,
        "event": event_name,
        "weixinQuotaExhausted": exhausted,
    });
    let _ = app_handle.emit("agent:status-changed", payload.clone());
    let _ = app_handle.emit("im:status-changed", payload);
}

/// Send WeChat outbound text with character-safe chunking, proactive 9th/10th
/// renewal warning, quota counting, and `ret=-2` replay buffering.
pub(crate) async fn send_weixin_text_with_quota<A: ImStreamAdapter>(
    adapter: &A,
    channel_id: &str,
    peer_chat_id: &str,
    text: &str,
    cache_on_exhausted: bool,
) -> Result<usize, String> {
    if text.trim().is_empty() {
        return Ok(0);
    }
    let max_chars = adapter.max_message_length();
    let (prepared, warning_attached) =
        prepare_outbound_text(channel_id, peer_chat_id, text, max_chars);
    let chunks = split_message_by_chars(&prepared, max_chars);
    let mut sent = 0usize;

    for (idx, chunk) in chunks.iter().enumerate() {
        match adapter.send_message_returning_id(peer_chat_id, chunk).await {
            Ok(_) => {
                sent += 1;
            }
            Err(error) => {
                let mut status_changed = false;
                if sent > 0 {
                    status_changed |= record_outbound_success(
                        channel_id,
                        peer_chat_id,
                        sent as u32,
                        false,
                    );
                }
                if is_weixin_context_token_error(&error) {
                    let unsent_text = if cache_on_exhausted {
                        if sent == 0 {
                            Some(text.to_string())
                        } else {
                            let rest = chunks[idx..].join("\n\n");
                            Some(strip_warning_suffix(&rest).to_string())
                        }
                    } else {
                        None
                    };
                    status_changed |= record_context_token_exhausted(
                        channel_id,
                        peer_chat_id,
                        unsent_text.as_deref(),
                    );
                    ulog_warn!(
                        "[weixin-quota] context_token exhausted channel={} peer={} sent_chunks={} buffered={}",
                        channel_id,
                        peer_chat_id,
                        sent,
                        unsent_text.is_some(),
                    );
                }
                if status_changed {
                    emit_quota_status_changed(channel_id, peer_chat_id, true);
                }
                return Err(error);
            }
        }
    }

    if sent > 0 {
        let exhausted_now =
            record_outbound_success(channel_id, peer_chat_id, sent as u32, warning_attached);
        if warning_attached {
            ulog_info!(
                "[weixin-quota] attached renewal warning channel={} peer={} sent_chunks={}",
                channel_id,
                peer_chat_id,
                sent,
            );
        }
        if exhausted_now {
            ulog_warn!(
                "[weixin-quota] reached quota limit ({}) channel={} peer={}",
                WEIXIN_QUOTA_LIMIT,
                channel_id,
                peer_chat_id,
            );
            emit_quota_status_changed(channel_id, peer_chat_id, true);
        }
    }

    Ok(sent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_weixin_platforms_and_excludes_others() {
        assert!(is_weixin_platform(&ImPlatform::OpenClaw(
            "openclaw-weixin".into()
        )));
        assert!(is_weixin_platform(&ImPlatform::OpenClaw("weixin".into())));
        for other in [
            ImPlatform::Feishu,
            ImPlatform::Telegram,
            ImPlatform::Dingtalk,
            ImPlatform::OpenClaw("openclaw-lark".into()),
            ImPlatform::OpenClaw("wecom".into()),
            ImPlatform::OpenClaw("qqbot".into()),
            ImPlatform::OpenClaw("custom-plugin".into()),
        ] {
            assert!(!is_weixin_platform(&other), "should not match {:?}", other);
        }
    }

    #[test]
    fn split_message_by_chars_keeps_cjk_under_4000_chars_in_single_chunk() {
        // 2000 Chinese characters = 6000 UTF-8 bytes.
        // Byte-based splitting with max_len=4000 splits into 2 chunks, whereas
        // character-based splitting keeps it in 1 WeChat message.
        let text = "你".repeat(2000);
        let chunks = split_message_by_chars(&text, 4000);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].chars().count(), 2000);

        // 4500 Chinese characters must split cleanly into 2 chunks <= 4000 chars each.
        let long_text = format!("{}\n\n{}", "甲".repeat(2500), "乙".repeat(2000));
        let long_chunks = split_message_by_chars(&long_text, 4000);
        assert_eq!(long_chunks.len(), 2);
        assert_eq!(long_chunks[0], "甲".repeat(2500));
        assert_eq!(long_chunks[1], "乙".repeat(2000));
    }

    #[test]
    fn coalesce_weixin_final_payloads_merges_multi_block_reply_into_one() {
        let mut payloads = json!([
            { "text": "第一段分析" },
            { "text": "第二段结论" },
            { "text": "第三段建议" }
        ]);
        coalesce_weixin_final_payloads(&mut payloads, 4000);
        let arr = payloads.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["text"], "第一段分析\n\n第二段结论\n\n第三段建议");
    }

    #[test]
    fn quota_tracks_count_attaches_warning_once_at_9th_and_resets_on_inbound() {
        let mut tracker = WeixinQuotaTracker::default();
        let t0 = Instant::now();

        // Messages 1..=8: no warning, not exhausted
        for i in 1..=8 {
            let (prepared, warned) = tracker.prepare_outbound_text("ch1", "peer1", "hello", 4000);
            assert!(!warned, "message {i} should not warn");
            assert_eq!(prepared, "hello");
            let flipped = tracker.record_outbound_success("ch1", "peer1", 1, warned, t0);
            assert!(!flipped);
            assert!(!tracker.is_peer_exhausted("ch1", "peer1"));
        }

        // Message 9: attaches warning once
        let (prepared9, warned9) = tracker.prepare_outbound_text("ch1", "peer1", "msg9", 4000);
        assert!(warned9);
        assert!(prepared9.ends_with(WEIXIN_QUOTA_WARNING_SUFFIX));
        let flipped9 = tracker.record_outbound_success("ch1", "peer1", 1, warned9, t0);
        assert!(!flipped9);
        assert!(!tracker.is_peer_exhausted("ch1", "peer1"));

        // Message 10: warning already sent, marks exhausted
        let (prepared10, warned10) = tracker.prepare_outbound_text("ch1", "peer1", "msg10", 4000);
        assert!(!warned10);
        assert_eq!(prepared10, "msg10");
        let flipped10 = tracker.record_outbound_success("ch1", "peer1", 1, warned10, t0);
        assert!(flipped10);
        assert!(tracker.is_peer_exhausted("ch1", "peer1"));

        // Inbound message resets count, warning_sent, and exhausted
        let renewal = tracker.record_inbound("ch1", "peer1", t0 + Duration::from_secs(10));
        assert!(renewal.was_exhausted);
        assert_eq!(renewal.replay_text, None);
        assert!(!tracker.is_peer_exhausted("ch1", "peer1"));

        // Next cycle starts fresh at 0
        let (prepared_next, warned_next) =
            tracker.prepare_outbound_text("ch1", "peer1", "fresh", 4000);
        assert!(!warned_next);
        assert_eq!(prepared_next, "fresh");
    }

    #[test]
    fn replay_queue_caps_at_3_evicts_oldest_respects_ttl_and_takes_atomically() {
        let mut tracker = WeixinQuotaTracker::default();
        let t0 = Instant::now();

        // Buffer 4 failed AI replies -> oldest ("r1") is evicted, keeping r2, r3, r4
        assert!(tracker.record_context_token_exhausted(
            "ch1",
            "peer1",
            Some(&format!("r1{WEIXIN_QUOTA_WARNING_SUFFIX}")),
            t0
        ));
        assert!(!tracker.record_context_token_exhausted("ch1", "peer1", Some("r2"), t0));
        assert!(!tracker.record_context_token_exhausted("ch1", "peer1", Some("r3"), t0));
        assert!(!tracker.record_context_token_exhausted("ch1", "peer1", Some("r4"), t0));
        assert!(tracker.is_peer_exhausted("ch1", "peer1"));

        // Inbound renewal atomically takes the 3 items merged into 1 single message
        let renewal = tracker.record_inbound("ch1", "peer1", t0 + Duration::from_secs(60));
        assert!(renewal.was_exhausted);
        assert_eq!(renewal.replayed_count, 3);
        let replay = renewal.replay_text.expect("replay message");
        assert!(!replay.contains("r1"));
        assert!(replay.contains("1. r2"));
        assert!(replay.contains("2. r3"));
        assert!(replay.contains("3. r4"));
        assert!(!replay.contains(WEIXIN_QUOTA_WARNING_SUFFIX));
        assert!(replay.chars().count() <= WEIXIN_REPLAY_MAX_CHARS);

        // Second inbound immediately after must NOT duplicate replay
        let second = tracker.record_inbound("ch1", "peer1", t0 + Duration::from_secs(61));
        assert!(!second.was_exhausted);
        assert_eq!(second.replay_text, None);
        assert_eq!(second.replayed_count, 0);

        // TTL expiry (> 2 hours) drops stale entries
        assert!(tracker.record_context_token_exhausted("ch1", "peer1", Some("stale"), t0));
        let expired = tracker.record_inbound(
            "ch1",
            "peer1",
            t0 + WEIXIN_REPLAY_TTL + Duration::from_secs(1),
        );
        assert!(expired.was_exhausted);
        assert_eq!(expired.replay_text, None);
        assert_eq!(expired.replayed_count, 0);
    }

    #[test]
    fn replay_message_truncates_oversized_entries_into_single_message() {
        let items = vec!["甲".repeat(3000), "乙".repeat(3000), "丙".repeat(3000)];
        let replay = format_replay_message(&items, WEIXIN_REPLAY_MAX_CHARS).unwrap();
        assert!(replay.chars().count() <= WEIXIN_REPLAY_MAX_CHARS);
        assert_eq!(split_message_by_chars(&replay, 4000).len(), 1);
    }

    #[test]
    fn clear_channel_reports_exhausted_clearance_and_resets_state() {
        let mut tracker = WeixinQuotaTracker::default();
        let t0 = Instant::now();
        assert!(tracker.record_context_token_exhausted("ch-wx", "peer1", Some("msg"), t0));
        assert!(tracker.is_peer_exhausted("ch-wx", "peer1"));

        // First clear reports that an exhausted peer was cleared (so caller emits refresh).
        assert!(tracker.clear_channel("ch-wx"));
        assert!(!tracker.is_peer_exhausted("ch-wx", "peer1"));
        // Second clear has nothing exhausted left.
        assert!(!tracker.clear_channel("ch-wx"));
    }

    #[test]
    fn outbound_success_after_exhausted_clears_warning_and_starts_fresh_cycle() {
        let mut tracker = WeixinQuotaTracker::default();
        let t0 = Instant::now();
        assert!(tracker.record_context_token_exhausted("ch-wx", "peer1", Some("msg"), t0));
        assert!(tracker.is_peer_exhausted("ch-wx", "peer1"));

        // Once outbound delivery succeeds again, exhausted must flip true -> false.
        let transition = tracker.record_outbound_success_transition(
            "ch-wx",
            "peer1",
            1,
            false,
            t0 + Duration::from_secs(5),
        );
        assert_eq!(transition, Some(false));
        assert!(!tracker.is_peer_exhausted("ch-wx", "peer1"));
    }
}
