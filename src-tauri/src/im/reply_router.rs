#![allow(dead_code)] // Wired up in Pattern C-6 (mod.rs spawn refactor).
                     // IM Pipeline v2 — Pattern C: ReplyRouter
                     //
                     // Per peer_session reply state machine. Replaces the per-request SSE consumer
                     // that lived inside `stream_to_im` (legacy /api/im/chat path). For each
                     // in-flight requestId, holds a `ReplySlot` capturing block-text accumulator,
                     // draft / placeholder message IDs, and stream protocol state. Events arrive
                     // from `ImEventConsumer` (which long-polls /api/im/events), get routed by
                     // requestId, mutate the slot, then dispatch the appropriate adapter call
                     // (send / edit / finalize / abort).
                     //
                     // Architectural note: ReplyRouter is owned by a single `ImEventConsumer`
                     // task, so event-to-adapter handoff is naturally ordered. Native adapters
                     // perform their platform I/O here. OpenClaw adapters only await the Bridge's
                     // enqueue ACK; the plugin-owned dispatcher performs renderer/platform I/O on
                     // its own per-request queue. The "concurrent in-flight requests" win comes
                     // from request-scoped ownership, not from parallelizing this router.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::adapter::{self, ImStreamAdapter};
use super::types::{
    AnnouncedReplyContext, AskUserQuestionPayload, ImDeliveryProtocol, ImSourceType,
};
use super::{
    finalize_block_with_result, format_draft_text, has_sentence_boundary, GroupStreamContext,
    PendingApproval, PendingApprovals, PendingQuestion, PendingQuestions, THINKING_PLACEHOLDER,
};
use crate::{ulog_error, ulog_info, ulog_warn};

pub const CONTEXT_BANNER_PREFIX: &str = "📁 ";
/// Upper bound for a single outbound IM delivery attempt so a hung adapter never leaves `Sending` stuck.
const IM_DELIVERY_TIMEOUT_SECS: u64 = 60;

/// One-line context banner prepended to the first visible private-chat AI reply
/// after project, session, or model changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplyContextBanner {
    pub text: String,
    pub context: AnnouncedReplyContext,
}

pub fn format_context_banner(project_name: &str, session_label: &str, model_label: &str) -> String {
    format!(
        "📁 {} · 💬 {} · 🤖 {}",
        project_name, session_label, model_label
    )
}

/// Split an injected context banner line from the reply body so native Feishu
/// cards can place the banner in the card header without duplicating it.
pub fn split_context_banner(text: &str) -> Option<(&str, &str)> {
    let (first_line, rest) = text.split_once("\n\n")?;
    if first_line.starts_with(CONTEXT_BANNER_PREFIX)
        && first_line.contains(" · 💬 ")
        && first_line.contains(" · 🤖 ")
    {
        Some((first_line, rest))
    } else {
        None
    }
}

fn is_no_reply_text(text: &str) -> bool {
    super::session_delivery::is_silent_assistant_reply_text(text)
}

fn is_silent_or_empty_reply_text(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.is_empty() || is_no_reply_text(trimmed)
}

// Do not publish a partial control token. Once a possible envelope begins,
// wait for block-end or complete, where the original block can be parsed
// with its Markdown context. Ordinary deltas still stream immediately.
fn could_be_no_reply_prefix(text: &str) -> bool {
    const TAGS: [&str; 5] = [
        "USER_REQUEST",
        "system-reminder",
        "agenteam-session-event",
        "CHANNEL_CONTEXT",
        "ADDITIONAL_METADATA",
    ];
    let last_line = text
        .trim_end()
        .rsplit('\n')
        .next()
        .unwrap_or_default()
        .trim();
    if !last_line.is_empty() && "user".starts_with(last_line) {
        return true;
    }
    if text.match_indices(['<', '&']).any(|(pos, _)| {
        let suffix = &text[pos..];
        if "&lt;".starts_with(suffix) {
            return true;
        }
        suffix
            .strip_prefix('<')
            .or_else(|| suffix.strip_prefix("&lt;"))
            .is_some_and(|name| {
                TAGS.iter()
                    .any(|tag| tag.starts_with(name) || name.starts_with(tag))
            })
    }) {
        return true;
    }
    let mut parts = text.split_whitespace().rev();
    let Some(last) = parts.next() else {
        return false;
    };
    ("NO_REPLY".starts_with(last) || "<NO_REPLY>".starts_with(last))
        && parts.all(is_no_reply_text)
}

fn prepend_context_banner(banner: &str, body: &str) -> String {
    format!("{}\n\n{}", banner, body)
}

fn terminal_text(data: Option<&Value>) -> Option<&str> {
    data.and_then(|value| {
        value.as_str().or_else(|| {
            value
                .get("finalPayloads")
                .and_then(Value::as_array)
                .and_then(|payloads| payloads.first())
                .and_then(|payload| payload.get("text"))
                .and_then(Value::as_str)
        })
    })
}

/// Each admission has a unique lease, so late cleanup can never release a
/// newly registered request's owner (even in the same process generation).
struct ReplyLease {
    manager: crate::sidecar::ManagedSidecarManager,
    session_id: String,
    owner: Option<crate::sidecar::SidecarOwner>,
}

impl Drop for ReplyLease {
    fn drop(&mut self) {
        if let Some(owner) = self.owner.take() {
            crate::sidecar::schedule_release_session_sidecar(
                self.manager.clone(),
                self.session_id.clone(),
                owner,
            );
        }
    }
}

struct ReplyLifecycle {
    cancel: super::event_consumer::CancelFlag,
    manager: crate::sidecar::ManagedSidecarManager,
    session_id: String,
    generation: u64,
}

/// Per-requestId reply state. Mirrors the locals previously declared at the
/// top of `stream_to_im` / `stream_to_im_streaming`. One slot per in-flight
/// IM user message.
pub struct ReplySlot {
    pub delivery_mode: super::types::ChannelDeliveryMode,
    policy_admitted: bool,
    pub request_id: String,
    pub chat_id: String,
    /// Original IM message_id — used by adapter.ack_clear() on terminal.
    pub message_id: String,
    pub source_type: ImSourceType,
    pub requester_user_id: Option<String>,
    pub delivery_protocol: Option<ImDeliveryProtocol>,
    /// Whether the request is in group "always" mode (for NO_REPLY detection).
    pub group_activation_always: bool,

    // ── Edit-based protocol state (Telegram, Feishu, Dingtalk basic, Bridge) ──
    pub block_text: String,
    pub draft_id: Option<String>,
    pub last_edit: Instant,
    pub any_text_sent: bool,
    pub placeholder_id: Option<String>,
    pub first_content_sent: bool,
    pub last_block_text: String,
    /// Accumulated text blocks for edit-less WeChat turns so multi-block replies
    /// are coalesced into one outbound message on turn completion.
    pub buffered_blocks: Vec<String>,

    // ── Streaming protocol state (Dingtalk AI Card / supports_streaming) ──
    pub stream_id: Option<String>,
    pub sequence: u32,
    pub reply_dispatch_started: bool,

    // Result session_id (carried out via 'complete' event for the caller)
    pub completed_session_id: Option<String>,
    /// Whether reply settlement is finished. A producer terminal alone does
    /// not finish an OpenClaw slot until the Bridge acknowledges its handoff.
    pub is_done: bool,
    interaction_ids: Vec<String>,
    _lease: Option<ReplyLease>,
    admission_finished: bool,
    terminal_callback_claimed: bool,
    producer_terminal: Option<Value>,
    context_banner: Option<ReplyContextBanner>,
    banner_prepended: bool,
    active_stream_has_banner: bool,
    receipt_session_id: Option<String>,
    receipt_channel_id: Option<String>,
    receipt_platform: Option<String>,
    receipt_channel_name: Option<String>,
    assistant_message_id: Option<String>,
}

impl ReplySlot {
    pub fn new(
        request_id: String,
        chat_id: String,
        message_id: String,
        source_type: ImSourceType,
        requester_user_id: Option<String>,
        group_activation_always: bool,
        delivery_protocol: Option<ImDeliveryProtocol>,
    ) -> Self {
        Self {
            delivery_mode: super::types::ChannelDeliveryMode::Auto,
            policy_admitted: false,
            request_id,
            chat_id,
            message_id,
            source_type,
            requester_user_id,
            delivery_protocol,
            group_activation_always,
            block_text: String::new(),
            draft_id: None,
            last_edit: Instant::now(),
            any_text_sent: false,
            placeholder_id: None,
            first_content_sent: false,
            last_block_text: String::new(),
            buffered_blocks: Vec::new(),
            stream_id: None,
            sequence: 0,
            reply_dispatch_started: false,
            completed_session_id: None,
            is_done: false,
            interaction_ids: Vec::new(),
            _lease: None,
            admission_finished: false,
            terminal_callback_claimed: false,
            producer_terminal: None,
            context_banner: None,
            banner_prepended: false,
            active_stream_has_banner: false,
            receipt_session_id: None,
            receipt_channel_id: None,
            receipt_platform: None,
            receipt_channel_name: None,
            assistant_message_id: None,
        }
    }
}

/// Per peer_session reply dispatcher. Maps requestId → slot, processes events
/// from /api/im/events, calls adapter to render content. Owned by ImEventConsumer.
pub struct ReplyRouter {
    slots: HashMap<String, ReplySlot>,
    lifecycle: Option<ReplyLifecycle>,
    pending_approvals: PendingApprovals,
    pending_questions: PendingQuestions,
    last_announced_context: Option<AnnouncedReplyContext>,
}

impl ReplyRouter {
    pub(crate) fn new(
        pending_approvals: PendingApprovals,
        pending_questions: PendingQuestions,
    ) -> Self {
        Self {
            slots: HashMap::new(),
            lifecycle: None,
            pending_approvals,
            pending_questions,
            last_announced_context: None,
        }
    }

    pub(crate) fn sync_last_announced_context(&mut self, ctx: Option<AnnouncedReplyContext>) {
        if self.last_announced_context.is_none() {
            self.last_announced_context = ctx;
        }
    }

    pub(crate) fn set_context_banner(&mut self, request_id: &str, banner: ReplyContextBanner) {
        if let Some(slot) = self.slots.get_mut(request_id) {
            // Never attach context banners to group chats.
            if slot.source_type == ImSourceType::Private {
                slot.context_banner = Some(banner);
            }
        }
    }

    pub(crate) fn set_receipt_context(
        &mut self,
        request_id: &str,
        session_id: String,
        channel_id: String,
        platform: String,
        channel_name: Option<String>,
    ) {
        if let Some(slot) = self.slots.get_mut(request_id) {
            slot.receipt_session_id = Some(session_id);
            slot.receipt_channel_id = Some(channel_id);
            slot.receipt_platform = Some(platform);
            slot.receipt_channel_name = channel_name;
        }
    }

    fn begin_slot_delivery_receipt(
        slot: &ReplySlot,
        retry_text: Option<&str>,
    ) -> Option<super::delivery_receipts::SendingReceiptGuard> {
        let (Some(session_id), Some(channel_id), Some(message_id)) = (
            slot.receipt_session_id.as_ref(),
            slot.receipt_channel_id.as_ref(),
            slot.assistant_message_id.as_ref(),
        ) else {
            return None;
        };
        let platform = slot
            .receipt_platform
            .clone()
            .unwrap_or_else(|| "unknown".to_string());
        Some(super::delivery_receipts::SendingReceiptGuard::start(
            super::delivery_receipts::DeliveryRecordInput {
                session_id: session_id.clone(),
                message_id: message_id.clone(),
                channel_id: channel_id.clone(),
                platform,
                channel_name: slot.receipt_channel_name.clone(),
                status: super::delivery_receipts::ImDeliveryStatus::Sending,
                error: None,
                retry_role: Some("assistant".to_string()),
                retry_text: retry_text
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .map(str::to_string),
            },
        ))
    }

    fn effective_banner<'a>(
        last_announced: Option<&AnnouncedReplyContext>,
        slot: &'a ReplySlot,
    ) -> Option<&'a ReplyContextBanner> {
        if slot.source_type != ImSourceType::Private {
            return None;
        }
        let banner = slot.context_banner.as_ref()?;
        if last_announced == Some(&banner.context) {
            return None;
        }
        Some(banner)
    }

    /// Pre-register a slot when /api/im/enqueue accepts the request.
    /// If a slot already exists (rare race — re-enqueue), it's preserved.
    pub(crate) fn register(
        &mut self,
        request_id: String,
        chat_id: String,
        message_id: String,
        source_type: ImSourceType,
        requester_user_id: Option<String>,
        group_ctx: Option<&GroupStreamContext>,
        delivery_protocol: Option<ImDeliveryProtocol>,
    ) -> bool {
        if self
            .lifecycle
            .as_ref()
            .is_some_and(|lifecycle| lifecycle.cancel.load(std::sync::atomic::Ordering::SeqCst))
        {
            return false;
        }
        if self.slots.contains_key(&request_id) {
            return true;
        }
        let group_activation_always = matches!(
            group_ctx.map(|g| &g.activation),
            Some(super::types::GroupActivation::Always),
        );
        let mut slot = ReplySlot::new(
            request_id.clone(),
            chat_id,
            message_id,
            source_type,
            requester_user_id,
            group_activation_always,
            delivery_protocol,
        );
        if let Some(lifecycle) = &self.lifecycle {
            let owner = crate::sidecar::SidecarOwner::BackgroundCompletion(format!(
                "im-reply:{}",
                uuid::Uuid::new_v4()
            ));
            let mut manager = lifecycle.manager.lock().unwrap_or_else(|e| e.into_inner());
            if !manager.add_session_owner_to_generation(
                &lifecycle.session_id,
                lifecycle.generation,
                owner.clone(),
            ) {
                return false;
            }
            slot._lease = Some(ReplyLease {
                manager: lifecycle.manager.clone(),
                session_id: lifecycle.session_id.clone(),
                owner: Some(owner),
            });
        }
        self.slots.insert(request_id, slot);
        true
    }

    pub(crate) fn set_pending_delivery_mode(
        &mut self,
        request_id: &str,
        mode: super::types::ChannelDeliveryMode,
    ) {
        if let Some(slot) = self.slots.get_mut(request_id) {
            if !slot.policy_admitted && slot.producer_terminal.is_none() {
                slot.delivery_mode = mode;
            }
        }
    }

    /// Return deduplicated chat IDs that currently have an admitted, in-flight
    /// automatic turn needing periodic native typing keepalive.
    /// OpenClawReply slots are excluded because their plugins manage typing
    /// keepalive natively via `createTypingCallbacks`.
    pub(crate) fn active_typing_chat_ids(&self) -> Vec<String> {
        let mut chats: Vec<String> = Vec::new();
        for slot in self.slots.values() {
            if slot.policy_admitted
                && !slot.is_done
                && slot.delivery_mode.allows_automatic()
                && !matches!(slot.delivery_protocol, Some(ImDeliveryProtocol::OpenClawReply))
                && !chats.iter().any(|c| c == &slot.chat_id)
            {
                chats.push(slot.chat_id.clone());
            }
        }
        chats
    }

    /// Return `(chat_id, message_id)` for a registered slot, used to guarantee
    /// best-effort `ack_clear` on consumer shutdown when terminal replay is skipped.
    pub(crate) fn slot_message_target(&self, request_id: &str) -> Option<(String, String)> {
        self.slots
            .get(request_id)
            .map(|slot| (slot.chat_id.clone(), slot.message_id.clone()))
    }

    /// Dispatch a single event from /api/im/events to the matching slot.
    ///
    /// Returns `Some(TerminalOutcome)` when the slot reaches a terminal state
    /// (caller can use this to record session_id, etc.). Returns `None` when
    /// the slot stays alive. Post-stream hooks (ack_clear + post_stream_cleanup)
    /// fire automatically on terminal so callers don't repeat the dance.
    pub async fn dispatch<A: ImStreamAdapter>(
        &mut self,
        event: &Value,
        adapter: &A,
        sidecar_port: u16,
    ) -> Option<TerminalOutcome> {
        // Bus events have shape: { seq, requestId, type, data, ts }
        let event_type = event.get("type").and_then(|v| v.as_str()).unwrap_or("");

        // C7 fix: session-level events (requestId=null) MUST be handled before the
        // requestId-scoped routing below. The legacy code returned None on null
        // requestId, silently dropping `gap` (eviction / cross-generation reset)
        // and any future system-wide events the bus introduces.
        let request_id_opt = event.get("requestId").and_then(|v| v.as_str());
        if request_id_opt.is_none() || request_id_opt == Some("") {
            self.handle_session_event(event_type, event, adapter).await;
            return None;
        }
        let request_id = request_id_opt.unwrap().to_string();

        if !self.slots.contains_key(&request_id) {
            ulog_warn!(
                "[reply-router] Dropped event for unregistered requestId={} type={}",
                request_id,
                event_type,
            );
            return None;
        }

        let (chat_id, message_id, already_done) = {
            let slot = self.slots.get(&request_id).expect("checked above");
            (slot.chat_id.clone(), slot.message_id.clone(), slot.is_done)
        };
        if already_done {
            return None;
        }
        let uses_openclaw_reply = self.uses_idempotent_terminal(&request_id);
        let is_terminal = matches!(event_type, "complete" | "error" | "cancelled");
        if uses_openclaw_reply
            && self.producer_terminal(&request_id).is_some()
            && !is_terminal
        {
            // Late partial/policy/interaction events cannot reopen an already
            // terminal execution while its original handoff is being recovered.
            return None;
        }
        // Preserve producer authority before any cancellable delivery await.
        // Shutdown may interrupt transport, but cannot replace this outcome.
        if matches!(event_type, "complete" | "error" | "cancelled") {
            self.slots
                .get_mut(&request_id)?
                .producer_terminal
                .get_or_insert_with(|| event.clone());
        }
        // Retried receipts (including a later registry-expired error) must
        // never replace the original outcome, payload or delivery policy.
        let retained_terminal = if uses_openclaw_reply && is_terminal {
            self.producer_terminal(&request_id).cloned()
        } else {
            None
        };
        let event = retained_terminal.as_ref().unwrap_or(event);
        let event_type = event["type"].as_str().unwrap_or("");

        if let Some(mode) = event
            .get("channelDeliveryMode")
            .and_then(|value| serde_json::from_value(value.clone()).ok())
        {
            let slot = self.slots.get_mut(&request_id)?;
            slot.delivery_mode = mode;
        }
        if event_type == "assistant-message-id" {
            if let Some(id) = event
                .get("data")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(slot) = self.slots.get_mut(&request_id) {
                    slot.assistant_message_id = Some(id.to_string());
                }
            }
            return None;
        }
        if event_type == "delivery-policy" {
            let slot = self.slots.get_mut(&request_id)?;
            if !slot.policy_admitted {
                slot.policy_admitted = true;
                let is_openclaw_reply = matches!(
                    slot.delivery_protocol,
                    Some(ImDeliveryProtocol::OpenClawReply)
                );
                if is_openclaw_reply {
                    if let Err(error) = adapter
                        .set_reply_delivery_mode(&request_id, slot.delivery_mode)
                        .await
                    {
                        ulog_error!(
                            "[reply-router] delivery policy rejected requestId={}: {}",
                            request_id,
                            error
                        );
                    }
                }
                if slot.delivery_mode.allows_automatic() {
                    if is_openclaw_reply && !slot.reply_dispatch_started {
                        // Start the plugin's reply dispatcher immediately on admission so
                        // `onReplyStart()` (e.g. WeChat iLink sendTyping / Lark Typing reaction)
                        // fires before the model emits its first token.
                        if let Err(error) = adapter.start_reply_dispatch(&request_id).await {
                            ulog_error!(
                                "[reply-router] OpenClaw run start failed on delivery-policy requestId={}: {}",
                                request_id,
                                error
                            );
                        } else {
                            slot.reply_dispatch_started = true;
                        }
                    }
                    adapter.ack_processing(&chat_id, &message_id).await;
                    adapter.send_typing(&chat_id).await;
                }
            }
            return None;
        }
        if !self
            .slots
            .get(&request_id)?
            .delivery_mode
            .allows_automatic()
            && !matches!(
                event_type,
                "permission-request" | "ask-user-question-request" | "ask-user-question-expired"
            )
        {
            if matches!(event_type, "complete" | "error" | "cancelled") {
                let slot = self.slots.get_mut(&request_id)?;
                if matches!(
                    slot.delivery_protocol,
                    Some(ImDeliveryProtocol::OpenClawReply)
                ) {
                    return self.dispatch_openclaw_terminal(event, &request_id, adapter).await;
                }
                slot.is_done = true;
                return Some(TerminalOutcome {
                    session_id: event
                        .pointer("/data/sessionId")
                        .and_then(Value::as_str)
                        .map(String::from),
                    silent: true,
                    announced_context: None,
                });
            }
            return None;
        }

        let mut filtered;
        let event = if matches!(event_type, "block-end" | "complete" | "error" | "cancelled") {
            let slot = self.slots.get_mut(&request_id)?;
            filtered = event.clone();
            if event_type == "block-end" {
                if let Some(full) = event["data"].as_str().filter(|s| !s.is_empty()) {
                    slot.block_text = full.to_owned();
                    filtered["data"] = json!("");
                }
            }
            if !slot.block_text.is_empty() {
                let clean = super::outbound_sanitize::channel_body(&slot.block_text);
                slot.block_text = if clean.is_empty() {
                    "NO_REPLY".into()
                } else {
                    clean
                };
            }
            if let Some(items) = filtered
                .pointer_mut("/data/finalPayloads")
                .and_then(Value::as_array_mut)
            {
                items.retain_mut(|item| {
                    let Some(text) = item["text"].as_str() else {
                        return true;
                    };
                    let clean = super::outbound_sanitize::channel_body(text);
                    if clean.is_empty()
                        && !text.is_empty()
                        && item.get("mediaUrl").is_none()
                        && item.get("mediaUrls").is_none()
                    {
                        return false;
                    }
                    item["text"] = json!(clean);
                    true
                });
            }
            &filtered
        } else {
            event
        };

        // The producer's explicit empty terminal is a lifecycle receipt, for
        // example an IM input merged into an already replying runtime turn.
        // Do not manufacture a second "No response"/error/cancelled message.
        // Legacy terminals without finalPayloads still use the old fallback.
        let empty_terminal = matches!(event_type, "complete" | "error" | "cancelled")
            && event
                .pointer("/data/finalPayloads")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
        if !uses_openclaw_reply && empty_terminal {
            let slot = self.slots.get_mut(&request_id)?;
            if !slot.any_text_sent && slot.block_text.is_empty() && slot.stream_id.is_none() {
                if let Some(id) = slot.placeholder_id.take() {
                    let _ = adapter.delete_message(&chat_id, &id).await;
                }
                if let Some(id) = slot.draft_id.take() {
                    let _ = adapter.delete_message(&chat_id, &id).await;
                }
                slot.is_done = true;
                adapter.post_stream_cleanup(&chat_id).await;
                adapter::ImAdapter::ack_clear(adapter, &chat_id, &message_id).await;
                return Some(TerminalOutcome {
                    session_id: None,
                    silent: true,
                    announced_context: None,
                });
            }
        }
        if !uses_openclaw_reply && event_type == "complete" && event["reconciled"] == true {
            // A receipt may replace missing deltas. Never finalize a stale
            // partial as the whole answer; use producer-owned canonical text.
            let text = event
                .pointer("/data/finalPayloads")
                .and_then(Value::as_array)
                .map(|payloads| {
                    payloads
                        .iter()
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n\n")
                });
            if let Some(text) = text.filter(|text| !text.is_empty()) {
                let slot = self.slots.get_mut(&request_id)?;
                if text != slot.last_block_text {
                    slot.block_text = text.clone();
                    slot.last_block_text = text;
                }
            }
        }
        let outcome = if uses_openclaw_reply {
            self.dispatch_openclaw_reply(event_type, event, &request_id, adapter, sidecar_port)
                .await
        } else if adapter.supports_streaming() {
            self.dispatch_streaming(event_type, event, &request_id, adapter, sidecar_port)
                .await
        } else {
            self.dispatch_edit_based(event_type, event, &request_id, adapter, sidecar_port)
                .await
        };

        // Pattern C: terminal cleanup hooks. Fire AFTER inner dispatch completes
        // (slot is_done set, last edit/finalize already done) and BEFORE the
        // caller unregister + on_terminal callback runs. Keeps the protocol-
        // specific cleanup (DingTalk AI Card finalize) and ACK reaction clear
        // in one place — adapter calls can be retired later without touching
        // every call site.
        if outcome.is_some() {
            if !uses_openclaw_reply {
                adapter.post_stream_cleanup(&chat_id).await;
            }
            adapter::ImAdapter::ack_clear(adapter, &chat_id, &message_id).await;
        }

        outcome
    }

    async fn handle_question_request<A: ImStreamAdapter>(
        &mut self,
        event: &Value,
        request_id: &str,
        adapter: &A,
        sidecar_port: u16,
    ) {
        let Some(slot) = self.slots.get(request_id) else {
            return;
        };
        let raw = event.get("data").and_then(|v| v.as_str()).unwrap_or("");
        let payload: AskUserQuestionPayload = match serde_json::from_str(raw) {
            Ok(payload) => payload,
            Err(e) => {
                ulog_warn!("[reply-router] Invalid AskUserQuestion payload: {}", e);
                return;
            }
        };
        let question_request_id = payload.request_id.clone();
        let chat_id = slot.chat_id.clone();
        let requester_user_id = slot.requester_user_id.clone();
        let source_type = slot.source_type.clone();

        if payload.questions.iter().any(|q| q.is_secret) {
            let _ = adapter
                .send_message(
                    &chat_id,
                    "本次提问包含敏感输入，IM 渠道暂不支持安全收集，已自动取消。请在桌面端继续，或改用非敏感文本。",
                )
                .await;
            super::questions::cancel_question(sidecar_port, &question_request_id).await;
            return;
        }

        self.slots
            .get_mut(request_id)
            .expect("registered slot")
            .interaction_ids
            .push(question_request_id.clone());
        // Register before platform I/O: a button can arrive before send returns.
        self.pending_questions.lock().await.insert(
            question_request_id.clone(),
            PendingQuestion {
                sidecar_port,
                chat_id: chat_id.clone(),
                card_message_id: String::new(),
                requester_user_id,
                source_type: source_type.clone(),
                questions: payload.questions.clone(),
                created_at: Instant::now(),
            },
        );
        match adapter
            .send_question_card(&chat_id, &payload, &source_type)
            .await
        {
            Ok(message_id) => {
                let mut guard = self.pending_questions.lock().await;
                if let Some(pending) = guard.get_mut(&question_request_id) {
                    pending.card_message_id = message_id.unwrap_or_default();
                } else if let Some(message_id) = message_id {
                    drop(guard);
                    let _ = adapter
                        .update_question_status(&chat_id, &message_id, "resolved")
                        .await;
                }
            }
            Err(_) => {
                ulog_error!("[reply-router] Question delivery failed; cancelling pending question");
                if super::questions::cancel_question(sidecar_port, &question_request_id).await {
                    self.pending_questions
                        .lock()
                        .await
                        .remove(&question_request_id);
                }
            }
        }
    }

    async fn handle_question_expired<A: ImStreamAdapter>(&mut self, event: &Value, adapter: &A) {
        let raw = event.get("data").and_then(|v| v.as_str()).unwrap_or("");
        let json_payload: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
        let question_request_id = json_payload["requestId"].as_str().unwrap_or("").to_string();
        if question_request_id.is_empty() {
            return;
        }
        let pending = self
            .pending_questions
            .lock()
            .await
            .remove(&question_request_id);
        if let Some(p) = pending {
            if !p.card_message_id.is_empty() {
                let _ = adapter
                    .update_question_status(&p.chat_id, &p.card_message_id, "expired")
                    .await;
            }
        }
    }

    async fn dispatch_edit_based<A: ImStreamAdapter>(
        &mut self,
        event_type: &str,
        event: &Value,
        request_id: &str,
        adapter: &A,
        sidecar_port: u16,
    ) -> Option<TerminalOutcome> {
        let last_announced = self.last_announced_context.clone();
        let slot = self.slots.get_mut(request_id)?;
        let chat_id = slot.chat_id.clone();
        let data = event.get("data");
        let banner_text = Self::effective_banner(last_announced.as_ref(), slot)
            .map(|b| b.text.clone());
        let weixin_coalesce = adapter.is_weixin() && !adapter.supports_edit();

        match event_type {
            // Bus emits 'delta' (per-token streaming text). The accumulated text
            // arrives via separate state — the legacy SSE protocol used 'partial'
            // with full text. Bus events deliver the delta only; we accumulate.
            "delta" => {
                let chunk = data.and_then(|v| v.as_str()).unwrap_or("");
                if chunk.is_empty() {
                    return None;
                }
                slot.block_text.push_str(chunk);
                if could_be_no_reply_prefix(&slot.block_text) {
                    return None;
                }

                let draft_source = if !slot.any_text_sent
                    && !slot.banner_prepended
                    && !is_silent_or_empty_reply_text(&slot.block_text)
                {
                    if let Some(ref banner) = banner_text {
                        prepend_context_banner(banner, &slot.block_text)
                    } else {
                        slot.block_text.clone()
                    }
                } else {
                    slot.block_text.clone()
                };

                // First meaningful text → create draft message (if adapter supports edit)
                if adapter.supports_edit()
                    && slot.draft_id.is_none()
                    && !slot.block_text.trim().is_empty()
                    && has_sentence_boundary(&slot.block_text)
                {
                    let display = format_draft_text(&draft_source, adapter.max_message_length());
                    if let Ok(Some(id)) =
                        adapter.send_message_returning_id(&chat_id, &display).await
                    {
                        slot.draft_id = Some(id);
                        slot.last_edit = Instant::now();
                    }
                    slot.first_content_sent = true;
                }

                // Throttled edit
                if let Some(ref did) = slot.draft_id {
                    let throttle = Duration::from_millis(adapter.preferred_throttle_ms());
                    if slot.last_edit.elapsed() >= throttle {
                        slot.last_edit = Instant::now();
                        let display =
                            format_draft_text(&draft_source, adapter.max_message_length());
                        let _ = adapter.edit_message(&chat_id, did, &display).await;
                    }
                }
                None
            }

            "block-end" => {
                // Producer (agent-session.ts) emits `block-end` with `data: ''`
                // (no payload — the SDK's content_block_stop carries no text).
                // Empty `data` means "use the slot's accumulated text"; the
                // legacy `unwrap_or_else` fallback only fired on `None`, so
                // `Some("")` slipped through as `final_text = ""` → trim empty
                // → abort_stream (which renders `[Aborted]` on Feishu lark
                // streaming sessions). Treat empty string as "not provided".
                let final_text = data
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| slot.block_text.clone());
                if final_text.trim().is_empty() || is_no_reply_text(&final_text) {
                    if let Some(ref did) = slot.draft_id {
                        let _ = adapter.delete_message(&chat_id, did).await;
                    }
                } else if weixin_coalesce {
                    slot.buffered_blocks.push(final_text);
                } else {
                    let rendered = if !slot.any_text_sent && !slot.banner_prepended {
                        if let Some(ref banner) = banner_text {
                            slot.banner_prepended = true;
                            prepend_context_banner(banner, &final_text)
                        } else {
                            final_text.clone()
                        }
                    } else {
                        final_text.clone()
                    };
                    let receipt_guard = Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                    let send_outcome = match tokio::time::timeout(
                        Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                        finalize_block_with_result(
                            adapter,
                            &chat_id,
                            slot.draft_id.clone(),
                            &rendered,
                        ),
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err("request timed out".to_string()),
                    };
                    if let Some(guard) = receipt_guard {
                        guard.finish(send_outcome);
                    }
                    slot.any_text_sent = true;
                }
                slot.last_block_text = std::mem::take(&mut slot.block_text);
                slot.draft_id = None;
                None
            }

            "complete" => {
                // C5 fix: bus emits 'complete' with `data` = the SDK's result text
                // (legacy 'partial-then-complete' would carry the result string),
                // NOT a session_id. The session_id for record_response is taken from
                // the peer_session, not from the event payload. Returning None here
                // tells the caller "use the existing peer_session_id".
                let trimmed_last = slot.last_block_text.trim();
                let trimmed_current = slot.block_text.trim();
                let is_no_reply = slot.buffered_blocks.is_empty()
                    && (!slot.any_text_sent
                        || slot.group_activation_always
                        || matches!(slot.source_type, ImSourceType::Group))
                    && (is_no_reply_text(trimmed_current)
                        || (trimmed_current.is_empty() && is_no_reply_text(trimmed_last)));

                if is_no_reply {
                    if let Some(ref did) = slot.draft_id {
                        let _ = adapter.delete_message(&chat_id, did).await;
                    }
                    if let Some(ref pid) = slot.placeholder_id {
                        let _ = adapter.delete_message(&chat_id, pid).await;
                    }
                    slot.is_done = true;
                    return Some(TerminalOutcome {
                        session_id: None,
                        silent: true,
                        announced_context: None,
                    });
                }

                // Flush any remaining block text (coalescing buffered blocks on WeChat)
                if weixin_coalesce {
                    let mut parts = std::mem::take(&mut slot.buffered_blocks);
                    if !slot.block_text.trim().is_empty() && !is_no_reply_text(&slot.block_text) {
                        parts.push(std::mem::take(&mut slot.block_text));
                    }
                    let combined = parts.join("\n\n");
                    if !combined.trim().is_empty() && !is_no_reply_text(&combined) {
                        let rendered = if !slot.any_text_sent && !slot.banner_prepended {
                            if let Some(ref banner) = banner_text {
                                slot.banner_prepended = true;
                                prepend_context_banner(banner, &combined)
                            } else {
                                combined
                            }
                        } else {
                            combined
                        };
                        if let Some(channel_id) = adapter.weixin_quota_channel_id() {
                            let receipt_guard =
                                Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                            let send_outcome = match tokio::time::timeout(
                                Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                                super::weixin_quota::send_weixin_text_with_quota(
                                    adapter,
                                    channel_id,
                                    &chat_id,
                                    &rendered,
                                    true,
                                ),
                            )
                            .await
                            {
                                Ok(Ok(_)) => Ok(()),
                                Ok(Err(e)) => {
                                    ulog_warn!("[im-stream] send_weixin_text_with_quota failed: {}", e);
                                    Err(e)
                                }
                                Err(_) => {
                                    ulog_warn!("[im-stream] send_weixin_text_with_quota timed out");
                                    Err("request timed out".to_string())
                                }
                            };
                            if let Some(guard) = receipt_guard {
                                guard.finish(send_outcome);
                            }
                        } else {
                            let receipt_guard =
                                Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                            let send_outcome = match tokio::time::timeout(
                                Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                                finalize_block_with_result(adapter, &chat_id, None, &rendered),
                            )
                            .await
                            {
                                Ok(res) => res,
                                Err(_) => Err("request timed out".to_string()),
                            };
                            if let Some(guard) = receipt_guard {
                                guard.finish(send_outcome);
                            }
                        }
                        slot.any_text_sent = true;
                    }
                } else if !slot.block_text.trim().is_empty() && !is_no_reply_text(&slot.block_text) {
                    let rendered = if !slot.any_text_sent && !slot.banner_prepended {
                        if let Some(ref banner) = banner_text {
                            slot.banner_prepended = true;
                            prepend_context_banner(banner, &slot.block_text)
                        } else {
                            slot.block_text.clone()
                        }
                    } else {
                        slot.block_text.clone()
                    };
                    let receipt_guard = Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                    let send_outcome = match tokio::time::timeout(
                        Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                        finalize_block_with_result(
                            adapter,
                            &chat_id,
                            slot.draft_id.clone(),
                            &rendered,
                        ),
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err("request timed out".to_string()),
                    };
                    if let Some(guard) = receipt_guard {
                        guard.finish(send_outcome);
                    }
                    slot.any_text_sent = true;
                } else if let Some(ref did) = slot.draft_id {
                    let _ = adapter.delete_message(&chat_id, did).await;
                }
                if !slot.any_text_sent {
                    if let Some(ref pid) = slot.placeholder_id {
                        if adapter
                            .edit_message(&chat_id, pid, "(No response)")
                            .await
                            .is_err()
                        {
                            let _ = adapter.delete_message(&chat_id, pid).await;
                            let _ = adapter.send_message(&chat_id, "(No response)").await;
                        }
                    } else {
                        let _ = adapter.send_message(&chat_id, "(No response)").await;
                    }
                }
                let announced_context = if slot.banner_prepended {
                    slot.context_banner.as_ref().map(|b| b.context.clone())
                } else {
                    None
                };
                slot.is_done = true;
                if let Some(ref ctx) = announced_context {
                    self.last_announced_context = Some(ctx.clone());
                }
                Some(TerminalOutcome {
                    session_id: None,
                    silent: false,
                    announced_context,
                })
            }

            "ask-user-question-request" => {
                self.handle_question_request(event, request_id, adapter, sidecar_port)
                    .await;
                None
            }

            "ask-user-question-expired" => {
                self.handle_question_expired(event, adapter).await;
                None
            }

            "permission-request" => {
                let raw = data.and_then(|v| v.as_str()).unwrap_or("");
                let json_payload: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
                let perm_request_id = json_payload["requestId"].as_str().unwrap_or("").to_string();
                let tool_name = json_payload["toolName"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_string();
                let tool_input_str = match json_payload["input"] {
                    Value::String(ref s) => s.clone(),
                    Value::Null => String::new(),
                    ref other => serde_json::to_string(other).unwrap_or_default(),
                };
                let allow_always = approval_allows_always(&json_payload);
                ulog_info!(
                    "[reply-router] Permission request: tool={}, rid={}, allow_always={}",
                    tool_name,
                    &perm_request_id[..perm_request_id.len().min(16)],
                    allow_always,
                );
                {
                    let mut guard = self.pending_approvals.lock().await;
                    let now = Instant::now();
                    guard.retain(|_, p| {
                        now.duration_since(p.created_at) < Duration::from_secs(15 * 60)
                    });
                    guard.insert(
                        perm_request_id.clone(),
                        PendingApproval {
                            requester_user_id: slot.requester_user_id.clone(),
                            sidecar_port,
                            chat_id: chat_id.clone(),
                            card_message_id: String::new(),
                            allow_always,
                            created_at: now,
                        },
                    );
                }
                slot.interaction_ids.push(perm_request_id.clone());
                let card_msg_id = match adapter
                    .send_approval_card(
                        &chat_id,
                        &perm_request_id,
                        &tool_name,
                        &tool_input_str,
                        allow_always,
                    )
                    .await
                {
                    Ok(Some(mid)) => mid,
                    Ok(None) => String::new(),
                    Err(e) => {
                        ulog_error!("[reply-router] Failed to send approval card: {}", e);
                        String::new()
                    }
                };
                if let Some(pending) = self
                    .pending_approvals
                    .lock()
                    .await
                    .get_mut(&perm_request_id)
                {
                    pending.card_message_id = card_msg_id;
                }

                None
            }

            "activity" => {
                // Non-text block (thinking / tool_use). Show placeholder if user
                // hasn't seen any content yet. Skip on edit-less WeChat so a
                // non-deletable "思考中…" bubble does not burn a context_token slot.
                if !weixin_coalesce && !slot.first_content_sent && slot.placeholder_id.is_none() {
                    if let Ok(Some(id)) = adapter
                        .send_message_returning_id(&chat_id, THINKING_PLACEHOLDER)
                        .await
                    {
                        slot.placeholder_id = Some(id);
                    }
                    slot.first_content_sent = true;
                }
                None
            }

            "error" | "cancelled" => {
                let msg = terminal_text(data).unwrap_or("Unknown error");
                if let Some(ref did) = slot.draft_id {
                    let _ = adapter.delete_message(&chat_id, did).await;
                }
                if let Some(ref pid) = slot.placeholder_id {
                    let _ = adapter.delete_message(&chat_id, pid).await;
                }
                // W4 fix: cancel reason ('user' / 'timeout' / etc.) is an internal
                // CancelReason enum string — never surface it raw to chat. Show a
                // localized line; reason stays in logs.
                let user_msg = if event_type == "cancelled" {
                    "🛑 已取消".to_string()
                } else {
                    format!("⚠️ {}", msg)
                };
                let _ = adapter.send_message(&chat_id, &user_msg).await;
                slot.is_done = true;
                Some(TerminalOutcome {
                    session_id: None,
                    silent: false,
                    announced_context: None,
                })
            }

            _ => None, // unknown event type — ignore
        }
    }

    async fn dispatch_openclaw_reply<A: ImStreamAdapter>(
        &mut self,
        event_type: &str,
        event: &Value,
        request_id: &str,
        adapter: &A,
        sidecar_port: u16,
    ) -> Option<TerminalOutcome> {
        // Interactive cards remain ordinary adapter operations. They do not
        // participate in the reply snapshot/final transport.
        if matches!(
            event_type,
            "ask-user-question-request" | "ask-user-question-expired" | "permission-request"
        ) {
            return self
                .dispatch_edit_based(event_type, event, request_id, adapter, sidecar_port)
                .await;
        }

        let last_announced = self.last_announced_context.clone();
        let slot = self.slots.get_mut(request_id)?;
        let chat_id = slot.chat_id.clone();
        let data = event.get("data");
        let banner_text = Self::effective_banner(last_announced.as_ref(), slot)
            .map(|b| b.text.clone());

        if !slot.reply_dispatch_started {
            if let Err(error) = adapter.start_reply_dispatch(request_id).await {
                ulog_error!(
                    "[reply-router] OpenClaw run start failed requestId={}: {}",
                    request_id,
                    error
                );
                // Delivery failure is not an execution terminal. Keep the slot
                // and its lease until the producer terminal (or confirmed loss).
                // Terminal RPCs do not require a successful start ACK.
                if !matches!(event_type, "complete" | "error" | "cancelled") {
                    return None;
                }
            } else {
                slot.reply_dispatch_started = true;
            }
        }

        match event_type {
            "delta" => {
                let chunk = data.and_then(Value::as_str).unwrap_or("");
                if chunk.is_empty() {
                    return None;
                }
                slot.block_text.push_str(chunk);
                if could_be_no_reply_prefix(&slot.block_text) {
                    return None;
                }

                let partial_text = if !slot.any_text_sent && !slot.block_text.trim().is_empty() {
                    if let Some(ref banner) = banner_text {
                        prepend_context_banner(banner, &slot.block_text)
                    } else {
                        slot.block_text.clone()
                    }
                } else {
                    slot.block_text.clone()
                };
                if let Some(stream_id) = slot.stream_id.as_deref() {
                    slot.sequence += 1;
                    if let Err(error) = adapter
                        .update_reply_stream(stream_id, &partial_text, slot.sequence, false)
                        .await
                    {
                        ulog_error!(
                            "[reply-router] OpenClaw partial handoff failed requestId={} streamId={}: {}",
                            request_id,
                            stream_id,
                            error
                        );
                    }
                } else {
                    match adapter
                        .start_reply_stream(request_id, &chat_id, &partial_text)
                        .await
                    {
                        Ok(stream_id) if !stream_id.is_empty() => {
                            slot.stream_id = Some(stream_id);
                            slot.sequence = 1;
                        }
                        Ok(_) => ulog_error!(
                            "[reply-router] OpenClaw start stream returned empty ID requestId={}",
                            request_id
                        ),
                        Err(error) => ulog_error!(
                            "[reply-router] OpenClaw start stream failed requestId={}: {}",
                            request_id,
                            error
                        ),
                    }
                }
                None
            }

            "block-end" => {
                if let Some(stream_id) = slot.stream_id.take() {
                    if let Err(error) = adapter.finish_reply_stream_block(&stream_id).await {
                        ulog_error!(
                            "[reply-router] OpenClaw block barrier failed requestId={} streamId={}: {}",
                            request_id,
                            stream_id,
                            error
                        );
                    }
                }
                if !slot.block_text.trim().is_empty() && !is_no_reply_text(&slot.block_text) {
                    slot.any_text_sent = true;
                }
                slot.last_block_text = std::mem::take(&mut slot.block_text);
                slot.sequence = 0;
                None
            }

            "complete" | "error" | "cancelled" => self.dispatch_openclaw_terminal(event, request_id, adapter).await,

            "activity" => None,
            _ => None,
        }
    }

    async fn dispatch_openclaw_terminal<A: ImStreamAdapter>(
        &mut self,
        event: &Value,
        request_id: &str,
        adapter: &A,
    ) -> Option<TerminalOutcome> {
        let last_announced = self.last_announced_context.clone();
        let slot = self.slots.get_mut(request_id)?;
        let chat_id = slot.chat_id.clone();
        let event_type = event["type"].as_str()?;
        let automatic = slot.delivery_mode.allows_automatic();
        let mut payloads = if automatic {
            event
                .pointer("/data/finalPayloads")
                .filter(|value| value.is_array())
                .cloned()
                .unwrap_or_else(|| json!([]))
        } else {
            // An empty terminal settles tool-only input without another reply.
            let _ = adapter
                .set_reply_delivery_mode(request_id, slot.delivery_mode)
                .await;
            json!([])
        };
        let mut has_visible_text = false;
        let mut pending_announced_context: Option<AnnouncedReplyContext> = None;
        if event_type == "complete" && automatic {
            let banner = Self::effective_banner(last_announced.as_ref(), slot).cloned();
            if let Some(arr) = payloads.as_array_mut() {
                for item in arr.iter_mut() {
                    let visible = item
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|t| !is_silent_or_empty_reply_text(t));
                    if visible {
                        has_visible_text = true;
                        if let Some(ref b) = banner {
                            if let Some(orig) = item.get("text").and_then(Value::as_str) {
                                item["text"] = json!(prepend_context_banner(&b.text, orig));
                                pending_announced_context = Some(b.context.clone());
                            }
                        }
                        break;
                    }
                }
            }
            if adapter.is_weixin() && has_visible_text {
                super::weixin_quota::coalesce_weixin_final_payloads(
                    &mut payloads,
                    adapter.max_message_length(),
                );
            }
        }
        let mut weixin_chunks_to_send: u32 = 0;
        let mut weixin_warning_attached = false;
        if automatic && adapter.is_weixin() {
            if let Some(channel_id) = adapter.weixin_quota_channel_id() {
                if let Some(arr) = payloads.as_array_mut() {
                    if let Some(last_text_item) = arr.iter_mut().rev().find(|item| {
                        item.get("text")
                            .and_then(Value::as_str)
                            .is_some_and(|t| !is_silent_or_empty_reply_text(t))
                    }) {
                        if let Some(orig) = last_text_item
                            .get("text")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                        {
                            let (prepared, warned) = super::weixin_quota::prepare_outbound_text(
                                channel_id,
                                &chat_id,
                                &orig,
                                adapter.max_message_length(),
                            );
                            if warned {
                                last_text_item["text"] = json!(prepared);
                                weixin_warning_attached = true;
                            }
                        }
                    }
                    weixin_chunks_to_send = arr
                        .iter()
                        .filter(|item| {
                            item.get("text")
                                .and_then(Value::as_str)
                                .is_some_and(|t| !is_silent_or_empty_reply_text(t))
                        })
                        .count() as u32;
                }
            }
        }
        let openclaw_receipt_text = if event_type == "complete" && automatic && has_visible_text {
            let joined = payloads
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| item.get("text").and_then(Value::as_str))
                        .filter(|t| !is_silent_or_empty_reply_text(t))
                        .collect::<Vec<_>>()
                        .join("\n\n")
                })
                .unwrap_or_default();
            if joined.trim().is_empty() {
                None
            } else {
                Some(joined)
            }
        } else {
            None
        };
        let receipt_guard = openclaw_receipt_text
            .as_deref()
            .and_then(|text| Self::begin_slot_delivery_receipt(slot, Some(text)));
        let admission = match tokio::time::timeout(
            Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
            async {
                if event_type == "complete" {
                    adapter.complete_reply_dispatch(request_id, &payloads).await
                } else {
                    let payload = payloads
                        .as_array()
                        .and_then(|values| values.first())
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    adapter
                        .abort_reply_dispatch(request_id, event_type, &payload)
                        .await
                }
            },
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err("request timed out".to_string()),
        };
        let accepted = match admission {
            Err(error) => {
                if let Some(guard) = receipt_guard {
                    guard.finish(Err(error.clone()));
                }
                ulog_warn!("[reply-router] OpenClaw terminal handoff pending requestId={} terminal={}: {}; retaining original outcome for recovery",
                    request_id, event_type, error);
                return None;
            }
            Ok(adapter::ReplyDispatchAdmission::DispatchMissing) => {
                if let Some(guard) = receipt_guard {
                    guard.finish(Err("渠道投递会话已失效，请重试".to_string()));
                }
                ulog_warn!("[reply-router] OpenClaw delivery unknown requestId={} terminal={}: original dispatcher no longer exists",
                    request_id, event_type);
                false
            }
            Ok(adapter::ReplyDispatchAdmission::Accepted) => {
                if let Some(guard) = receipt_guard {
                    guard.finish(Ok(()));
                }
                ulog_info!(
                    "[reply-router] OpenClaw terminal handoff accepted requestId={} terminal={}",
                    request_id,
                    event_type
                );
                true
            }
        };
        if accepted && weixin_chunks_to_send > 0 {
            if let Some(channel_id) = adapter.weixin_quota_channel_id() {
                if super::weixin_quota::record_outbound_success(
                    channel_id,
                    &chat_id,
                    weixin_chunks_to_send,
                    weixin_warning_attached,
                ) {
                    super::weixin_quota::emit_quota_status_changed(channel_id, &chat_id, true);
                }
            }
        }
        slot.is_done = true;
        let announced_context = if accepted {
            pending_announced_context
        } else {
            None
        };
        if let Some(ref ctx) = announced_context {
            self.last_announced_context = Some(ctx.clone());
        }
        let silent = !automatic
            || (event_type == "complete" && !has_visible_text)
            || (event_type == "complete"
                && slot.group_activation_always
                && payloads.as_array().is_some_and(|values| {
                    values.iter().any(|payload| {
                        payload
                            .get("text")
                            .and_then(Value::as_str)
                            .is_some_and(is_no_reply_text)
                    })
                }));
        Some(TerminalOutcome {
            session_id: if automatic {
                None
            } else {
                event
                    .pointer("/data/sessionId")
                    .and_then(Value::as_str)
                    .map(String::from)
            },
            silent,
            announced_context,
        })
    }

    async fn dispatch_streaming<A: ImStreamAdapter>(
        &mut self,
        event_type: &str,
        event: &Value,
        request_id: &str,
        adapter: &A,
        sidecar_port: u16,
    ) -> Option<TerminalOutcome> {
        let last_announced = self.last_announced_context.clone();
        let slot = self.slots.get_mut(request_id)?;
        let chat_id = slot.chat_id.clone();
        let data = event.get("data");
        let banner_text = Self::effective_banner(last_announced.as_ref(), slot)
            .map(|b| b.text.clone());

        match event_type {
            "delta" => {
                let chunk = data.and_then(|v| v.as_str()).unwrap_or("");
                if chunk.is_empty() {
                    return None;
                }
                slot.block_text.push_str(chunk);
                if could_be_no_reply_prefix(&slot.block_text) {
                    return None;
                }

                let should_prepend_first = !slot.any_text_sent
                    && !slot.banner_prepended
                    && !is_silent_or_empty_reply_text(&slot.block_text);
                let stream_text = if should_prepend_first {
                    if let Some(ref banner) = banner_text {
                        prepend_context_banner(banner, &slot.block_text)
                    } else {
                        slot.block_text.clone()
                    }
                } else {
                    slot.block_text.clone()
                };

                if slot.stream_id.is_none()
                    && !slot.block_text.trim().is_empty()
                    && has_sentence_boundary(&slot.block_text)
                {
                    if let Ok(sid) = adapter.start_stream(&chat_id, &stream_text).await {
                        if !sid.is_empty() {
                            slot.stream_id = Some(sid);
                            slot.sequence = 1;
                            slot.any_text_sent = true;
                            slot.first_content_sent = true;
                            if should_prepend_first && banner_text.is_some() {
                                slot.banner_prepended = true;
                                slot.active_stream_has_banner = true;
                            }
                        }
                    }
                } else if let Some(ref sid) = slot.stream_id {
                    slot.sequence += 1;
                    let text_for_chunk = if slot.active_stream_has_banner {
                        if let Some(ref banner) = banner_text {
                            prepend_context_banner(banner, &slot.block_text)
                        } else {
                            slot.block_text.clone()
                        }
                    } else {
                        slot.block_text.clone()
                    };
                    let _ = adapter
                        .stream_chunk(&chat_id, sid, &text_for_chunk, slot.sequence, false)
                        .await;
                }
                None
            }

            "activity" => {
                if let Some(ref sid) = slot.stream_id {
                    slot.sequence += 1;
                    let _ = adapter
                        .stream_chunk(&chat_id, sid, "", slot.sequence, true)
                        .await;
                } else if !slot.first_content_sent {
                    if let Ok(Some(id)) = adapter
                        .send_message_returning_id(&chat_id, THINKING_PLACEHOLDER)
                        .await
                    {
                        slot.placeholder_id = Some(id);
                    }
                    slot.first_content_sent = true;
                }
                None
            }

            "block-end" => {
                // Same fallback semantics as the edit-based path: producer
                // emits `block-end` with empty `data` — fall back to the slot
                // accumulator. Without this filter, every block-end aborted
                // the active stream → Feishu lark card showed `[Aborted]`.
                let final_text = data
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| slot.block_text.clone());
                if !final_text.trim().is_empty() && !is_no_reply_text(&final_text) {
                    let needs_banner = (!slot.any_text_sent && !slot.banner_prepended)
                        || (slot.stream_id.is_some() && slot.active_stream_has_banner);
                    let rendered = if needs_banner {
                        if let Some(ref banner) = banner_text {
                            slot.banner_prepended = true;
                            prepend_context_banner(banner, &final_text)
                        } else {
                            final_text.clone()
                        }
                    } else {
                        final_text.clone()
                    };
                    let receipt_guard = Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                    let send_result = match tokio::time::timeout(
                        Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                        async {
                            if let Some(ref sid) = slot.stream_id {
                                adapter.finalize_stream(&chat_id, sid, &rendered).await
                            } else {
                                adapter.send_message(&chat_id, &rendered).await
                            }
                        },
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err("request timed out".to_string()),
                    };
                    if let Some(guard) = receipt_guard {
                        guard.finish(send_result);
                    }
                    slot.any_text_sent = true;
                } else if let Some(ref sid) = slot.stream_id {
                    let _ = adapter.abort_stream(&chat_id, sid).await;
                }
                slot.last_block_text = std::mem::take(&mut slot.block_text);
                slot.stream_id = None;
                slot.active_stream_has_banner = false;
                slot.sequence = 0;
                None
            }

            "complete" => {
                // C5 fix: see edit-based path. session_id NOT taken from event payload.
                let trimmed_last = slot.last_block_text.trim();
                let trimmed_current = slot.block_text.trim();
                let is_no_reply = (!slot.any_text_sent || slot.group_activation_always)
                    && (is_no_reply_text(trimmed_current)
                        || (trimmed_current.is_empty() && is_no_reply_text(trimmed_last)));
                if is_no_reply {
                    if let Some(ref sid) = slot.stream_id {
                        let _ = adapter.abort_stream(&chat_id, sid).await;
                    }
                    if let Some(ref pid) = slot.placeholder_id {
                        let _ = adapter.delete_message(&chat_id, pid).await;
                    }
                    slot.is_done = true;
                    return Some(TerminalOutcome {
                        session_id: None,
                        silent: true,
                        announced_context: None,
                    });
                }

                if !slot.block_text.trim().is_empty() && !is_no_reply_text(&slot.block_text) {
                    let needs_banner = (!slot.any_text_sent && !slot.banner_prepended)
                        || (slot.stream_id.is_some() && slot.active_stream_has_banner);
                    let rendered = if needs_banner {
                        if let Some(ref banner) = banner_text {
                            slot.banner_prepended = true;
                            prepend_context_banner(banner, &slot.block_text)
                        } else {
                            slot.block_text.clone()
                        }
                    } else {
                        slot.block_text.clone()
                    };
                    let receipt_guard = Self::begin_slot_delivery_receipt(slot, Some(&rendered));
                    let stream_send_result = match tokio::time::timeout(
                        Duration::from_secs(IM_DELIVERY_TIMEOUT_SECS),
                        async {
                            if let Some(ref sid) = slot.stream_id {
                                adapter.finalize_stream(&chat_id, sid, &rendered).await
                            } else {
                                adapter.send_message(&chat_id, &rendered).await
                            }
                        },
                    )
                    .await
                    {
                        Ok(res) => res,
                        Err(_) => Err("request timed out".to_string()),
                    };
                    if let Some(guard) = receipt_guard {
                        guard.finish(stream_send_result);
                    }
                    slot.any_text_sent = true;
                } else if let Some(ref sid) = slot.stream_id {
                    let _ = adapter.abort_stream(&chat_id, sid).await;
                }
                slot.stream_id = None;
                slot.active_stream_has_banner = false;
                if !slot.any_text_sent {
                    if let Some(ref pid) = slot.placeholder_id {
                        if adapter
                            .edit_message(&chat_id, pid, "(No response)")
                            .await
                            .is_err()
                        {
                            let _ = adapter.delete_message(&chat_id, pid).await;
                            let _ = adapter.send_message(&chat_id, "(No response)").await;
                        }
                    } else {
                        let _ = adapter.send_message(&chat_id, "(No response)").await;
                    }
                }
                let announced_context = if slot.banner_prepended {
                    slot.context_banner.as_ref().map(|b| b.context.clone())
                } else {
                    None
                };
                slot.is_done = true;
                if let Some(ref ctx) = announced_context {
                    self.last_announced_context = Some(ctx.clone());
                }
                Some(TerminalOutcome {
                    session_id: None,
                    silent: false,
                    announced_context,
                })
            }

            "ask-user-question-request" => {
                self.handle_question_request(event, request_id, adapter, sidecar_port)
                    .await;
                None
            }

            "ask-user-question-expired" => {
                self.handle_question_expired(event, adapter).await;
                None
            }

            "permission-request" => {
                // Same as edit-based path
                let raw = data.and_then(|v| v.as_str()).unwrap_or("");
                let json_payload: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
                let perm_request_id = json_payload["requestId"].as_str().unwrap_or("").to_string();
                let tool_name = json_payload["toolName"]
                    .as_str()
                    .unwrap_or("unknown")
                    .to_string();
                let tool_input_str = match json_payload["input"] {
                    Value::String(ref s) => s.clone(),
                    Value::Null => String::new(),
                    ref other => serde_json::to_string(other).unwrap_or_default(),
                };
                let allow_always = approval_allows_always(&json_payload);
                {
                    let mut guard = self.pending_approvals.lock().await;
                    let now = Instant::now();
                    guard.retain(|_, p| {
                        now.duration_since(p.created_at) < Duration::from_secs(15 * 60)
                    });
                    guard.insert(
                        perm_request_id.clone(),
                        PendingApproval {
                            requester_user_id: slot.requester_user_id.clone(),
                            sidecar_port,
                            chat_id: chat_id.clone(),
                            card_message_id: String::new(),
                            allow_always,
                            created_at: now,
                        },
                    );
                }
                slot.interaction_ids.push(perm_request_id.clone());
                let card_msg_id = adapter
                    .send_approval_card(
                        &chat_id,
                        &perm_request_id,
                        &tool_name,
                        &tool_input_str,
                        allow_always,
                    )
                    .await
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                if let Some(pending) = self
                    .pending_approvals
                    .lock()
                    .await
                    .get_mut(&perm_request_id)
                {
                    pending.card_message_id = card_msg_id;
                }

                None
            }

            "error" | "cancelled" => {
                let msg = terminal_text(data).unwrap_or("Unknown error");
                if let Some(ref sid) = slot.stream_id {
                    let _ = adapter.abort_stream(&chat_id, sid).await;
                }
                if let Some(ref pid) = slot.placeholder_id {
                    let _ = adapter.delete_message(&chat_id, pid).await;
                }
                // W4 fix: cancel reason ('user' / 'timeout' / etc.) is an internal
                // CancelReason enum string — never surface it raw to chat. Show a
                // localized line; reason stays in logs.
                let user_msg = if event_type == "cancelled" {
                    "🛑 已取消".to_string()
                } else {
                    format!("⚠️ {}", msg)
                };
                let _ = adapter.send_message(&chat_id, &user_msg).await;
                slot.is_done = true;
                Some(TerminalOutcome {
                    session_id: None,
                    silent: false,
                    announced_context: None,
                })
            }

            _ => None,
        }
    }

    /// Handle bus session-level events (requestId=null) — primarily `gap`
    /// (ImEventBus ring eviction or cross-generation reset). Currently
    /// surfaces a single user-visible warning to ALL active slots when a gap
    /// is observed; in practice IM volumes don't trigger eviction often.
    async fn handle_session_event<A: ImStreamAdapter>(
        &mut self,
        event_type: &str,
        event: &Value,
        adapter: &A,
    ) {
        if event_type != "gap" {
            return; // unknown session-level event — ignore
        }
        let dropped_seqs = event
            .get("data")
            .and_then(|d| d.get("droppedSeqs"))
            .and_then(|s| s.as_array())
            .and_then(|arr| {
                let lo = arr.first().and_then(|v| v.as_u64())?;
                let hi = arr.get(1).and_then(|v| v.as_u64())?;
                Some((lo, hi))
            });
        let reason = event
            .get("data")
            .and_then(|d| d.get("reason"))
            .and_then(|r| r.as_str())
            .unwrap_or("eviction");
        let affected_request_ids: Option<std::collections::HashSet<String>> = event
            .get("data")
            .and_then(|d| d.get("requestIds"))
            .and_then(|ids| ids.as_array())
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| id.as_str().map(ToString::to_string))
                    .collect()
            });
        ulog_warn!(
            "[reply-router] gap event observed reason={} dropped={:?} active_slots={}",
            reason,
            dropped_seqs,
            self.slots.len(),
        );
        // For each active slot, surface a one-line warning so the user
        // doesn't see partial replies as truthful complete content. Skip
        // already-done slots (their UI is finalized).
        let chat_ids: Vec<String> = self
            .slots
            .iter()
            .filter(|(request_id, slot)| {
                !slot.is_done
                    && slot.delivery_mode.allows_automatic()
                    && affected_request_ids
                        .as_ref()
                        .map_or(true, |ids| ids.contains(request_id.as_str()))
            })
            .map(|(_, slot)| slot.chat_id.clone())
            .collect();
        if chat_ids.is_empty() {
            return;
        }
        let prefix = if reason == "session-reset" {
            "⚠️ 会话已重置，部分回复未送达"
        } else {
            "⚠️ 部分流式内容丢失（事件队列溢出）"
        };
        // De-dup chat_ids — multiple slots in the same chat get one warning each.
        let mut seen = std::collections::HashSet::new();
        for chat_id in chat_ids {
            if seen.insert(chat_id.clone()) {
                let _ = adapter.send_message(&chat_id, prefix).await;
            }
        }
    }

    pub(crate) fn set_lifecycle(
        &mut self,
        cancel: super::event_consumer::CancelFlag,
        manager: crate::sidecar::ManagedSidecarManager,
        session_id: String,
        generation: u64,
    ) {
        self.lifecycle = Some(ReplyLifecycle {
            cancel,
            manager,
            session_id,
            generation,
        });
    }

    /// Claim all outstanding obligations under the short router lock. Cleanup
    /// and platform I/O then run on this detached router, never the registry lock.
    pub(crate) fn take_for_shutdown(&mut self) -> Self {
        if let Some(lifecycle) = &self.lifecycle {
            lifecycle
                .cancel
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let mut pending = Self::new(
            self.pending_approvals.clone(),
            self.pending_questions.clone(),
        );
        pending.slots = std::mem::take(&mut self.slots);
        pending
    }

    pub(crate) fn request_ids(&self) -> Vec<String> {
        self.slots.keys().cloned().collect()
    }

    pub(crate) fn producer_terminal(&self, request_id: &str) -> Option<&Value> {
        self.slots.get(request_id)?.producer_terminal.as_ref()
    }

    pub(crate) fn uses_idempotent_terminal(&self, request_id: &str) -> bool {
        self.slots.get(request_id).is_some_and(|slot| {
            matches!(
                slot.delivery_protocol,
                Some(ImDeliveryProtocol::OpenClawReply)
            )
        })
    }

    pub(crate) async fn clear_interactions(&mut self, request_id: &str) {
        if let Some(slot) = self.slots.get_mut(request_id) {
            let mut approvals = self.pending_approvals.lock().await;
            let mut questions = self.pending_questions.lock().await;
            for id in slot.interaction_ids.drain(..) {
                approvals.remove(&id);
                questions.remove(&id);
            }
        }
    }

    /// Drop a slot after handling its terminal event. Caller invokes after
    /// processing TerminalOutcome.
    pub async fn unregister(&mut self, request_id: &str) {
        if let Some(mut slot) = self.slots.remove(request_id) {
            if let Some(mut lease) = slot._lease.take() {
                if let Some(owner) = lease.owner.take() {
                    if let Err(error) = crate::sidecar::release_session_sidecar(
                        &lease.manager,
                        &lease.session_id,
                        &owner,
                    )
                    .await
                    {
                        ulog_warn!("[reply-router] Reply lease release failed: {}", error);
                    }
                }
            }
        }
    }

    pub(crate) fn claim_terminal_callback(&mut self, request_id: &str) -> bool {
        let Some(slot) = self.slots.get_mut(request_id) else {
            return false;
        };
        if slot.terminal_callback_claimed {
            return false;
        }
        slot.terminal_callback_claimed = true;
        true
    }

    pub(crate) fn finish_admission(&mut self, request_id: &str) {
        if let Some(slot) = self.slots.get_mut(request_id) {
            slot.admission_finished = true;
        }
    }

    pub(crate) fn reconcilable_request_ids(&self) -> Vec<String> {
        self.slots
            .iter()
            .filter(|(_, slot)| slot.admission_finished)
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(crate) fn pending_terminal_handoff_count(&self) -> usize {
        self.slots
            .values()
            .filter(|slot| {
                !slot.is_done
                    && slot.producer_terminal.is_some()
                    && slot.delivery_protocol == Some(ImDeliveryProtocol::OpenClawReply)
            })
            .count()
    }

    /// Diagnostic.
    pub fn slot_count(&self) -> usize {
        self.slots.len()
    }
}

/// Determine whether an IM approval card should expose an "always allow" choice.
/// Returns false when the runtime explicitly suppresses always-allow rules or
/// when native permissionOptions do not contain a single unambiguous `allow_always`
/// option (0 options or multiple distinct scopes that coarse IM replies cannot pick).
fn approval_allows_always(payload: &Value) -> bool {
    if payload["suppressAlwaysAllowRule"].as_bool() == Some(true) {
        return false;
    }
    if let Some(options) = payload["permissionOptions"].as_array() {
        let allow_always_count = options
            .iter()
            .filter(|opt| opt["kind"].as_str() == Some("allow_always"))
            .count();
        return allow_always_count == 1;
    }
    true
}

/// Returned by `dispatch` when a slot reaches a terminal state.
#[derive(Debug)]
pub struct TerminalOutcome {
    /// Sidecar's session_id from the 'complete' event payload, if any.
    pub session_id: Option<String>,
    /// Group "always" mode NO_REPLY → don't surface to the user (silent close).
    pub silent: bool,
    /// When a private-chat context banner was prepended to a visible reply and
    /// delivered, records the context that must be persisted as announced.
    pub announced_context: Option<AnnouncedReplyContext>,
}

/// Thin wrapper enabling sharing a `ReplyRouter` across `ImEventConsumer`
/// reconnect cycles via Arc<Mutex<...>>. Each `dispatch` call is brief
/// (one event), so contention is negligible.
pub type SharedReplyRouter = Arc<Mutex<ReplyRouter>>;

pub(crate) fn shared_router(
    pending_approvals: PendingApprovals,
    pending_questions: PendingQuestions,
) -> SharedReplyRouter {
    Arc::new(Mutex::new(ReplyRouter::new(
        pending_approvals,
        pending_questions,
    )))
}

// Allow `adapter` module to be referenced — keeps cargo check happy if no other
// reference exists in this file (currently used via type imports above).
#[allow(unused_imports)]
use adapter::ImStreamAdapter as _ImStreamAdapter;

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::{Duration, Instant};
    use tokio::sync::Mutex;

    use serde_json::json;

    use super::{approval_allows_always, ReplyRouter};

    use crate::im::adapter::{AdapterResult, ImAdapter, ImStreamAdapter};
    use crate::im::types::{ImDeliveryProtocol, ImSourceType};

    #[tokio::test]
    async fn protocol_leak_stream() {
        for protocol in [None, Some(ImDeliveryProtocol::OpenClawReply)] {
            let mut router = ReplyRouter::new(Default::default(), Default::default());
            let adapter = RecordingAdapter::default();
            router.register(
                "r".into(),
                "chat".into(),
                "m".into(),
                ImSourceType::Private,
                None,
                None,
                protocol,
            );
            let raw = "<NO_REPLY>\nuser\n<USER_REQUEST>\n<system-reminder>\nsecret.";
            for chunk in [
                "<NO_REPLY>\n",
                "user\n",
                "<USER_",
                "REQUEST>\n<system-reminder>\nsecret.",
            ] {
                router
                    .dispatch(
                        &json!({"requestId":"r","type":"delta","data":chunk}),
                        &adapter,
                        0,
                    )
                    .await;
                // A dispatch lease is internal. No visible stream operation may start.
                assert!(adapter
                    .reply_operations()
                    .iter()
                    .all(|op| op["kind"] == "start"));
                assert!(adapter.sent_messages().is_empty());
            }
            let out = router.dispatch(&json!({"requestId":"r","type":"complete","data":{"finalPayloads":[{"text":raw}]}}), &adapter, 0).await.unwrap();
            assert!(out.silent);
            assert!(adapter.sent_messages().is_empty());
            assert!(adapter.reply_operations().iter().all(|op| {
                op["kind"] == "start"
                    || (op["kind"] == "complete" && op["finalPayloads"] == json!([]))
            }));
        }
    }

    #[test]
    fn protocol_leak_prefix() {
        assert!(super::could_be_no_reply_prefix(
            "<NO_REPLY>\nuser\n<USER_REQUEST>"
        ));
    }

    #[test]
    fn repeated_silent_stream_prefix_waits_for_real_text() {
        assert!(super::could_be_no_reply_prefix("<NO_REPLY>\n<NO_"));
        assert!(super::could_be_no_reply_prefix("NO_REPLY <NO_REPLY>"));
        assert!(!super::could_be_no_reply_prefix("report <NO_REPLY>"));
    }

    #[derive(Default)]
    struct RecordingAdapter {
        sent_messages: StdMutex<Vec<(String, String)>>,
        reply_operations: StdMutex<Vec<serde_json::Value>>,
        ordinary_effects: StdMutex<Vec<&'static str>>,
        question_pending: Option<crate::im::PendingQuestions>,
        fail_send: bool,
        fail_start: bool,
        panic_start_once: std::sync::atomic::AtomicBool,
        terminal_pause: Option<Arc<TerminalPause>>,
    }

    #[tokio::test]
    async fn replay_rejection_reports_403_and_clears_only_rejected_request() {
        let adapter = RecordingAdapter::default();
        let router = Arc::new(Mutex::new(ReplyRouter::new(
            Default::default(),
            Default::default(),
        )));
        let mut msg = serde_json::from_value::<crate::im::types::BufferedMessage>(json!({
            "chat_id":"room", "message_id":"m", "text":"test", "sender_id":"guest",
            "source_type":"group", "platform":"telegram", "timestamp":"2026-10-20T00:00:00Z", "retry_count":0
        })).unwrap().to_im_message();
        for code in [503, 403] {
            msg.request_id = code.to_string();
            assert!(router.lock().await.register(
                msg.request_id.clone(),
                msg.chat_id.clone(),
                msg.message_id.clone(),
                msg.source_type.clone(),
                None,
                None,
                None
            ));
            crate::im::agent_channel::handle_enqueue_error(
                &router,
                &adapter,
                "test",
                &msg,
                &crate::im::router::RouteError::Response(code, "Builtin required".into()),
            )
            .await;
        }
        assert_eq!(router.lock().await.request_ids(), ["503"]);
        assert_eq!(adapter.sent_texts(), ["⚠️ Builtin required"]);
        assert_eq!(*adapter.ordinary_effects.lock().unwrap(), ["clear"]);
    }

    struct TerminalPause {
        before_accept: bool,
        used: std::sync::atomic::AtomicBool,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    impl RecordingAdapter {
        fn sent_messages(&self) -> Vec<(String, String)> {
            self.sent_messages.lock().unwrap().clone()
        }

        fn sent_texts(&self) -> Vec<String> {
            self.sent_messages()
                .into_iter()
                .map(|(_, text)| text)
                .collect()
        }

        fn reply_operations(&self) -> Vec<serde_json::Value> {
            self.reply_operations.lock().unwrap().clone()
        }
    }

    impl ImAdapter for RecordingAdapter {
        async fn verify_connection(&self) -> AdapterResult<String> {
            Ok("test".to_string())
        }

        async fn register_commands(&self) -> AdapterResult<()> {
            Ok(())
        }

        async fn listen_loop(&self, _shutdown_rx: tokio::sync::watch::Receiver<bool>) {}

        async fn send_message(&self, chat_id: &str, text: &str) -> AdapterResult<()> {
            if let Some(pending) = &self.question_pending {
                assert!(
                    pending.lock().await.contains_key("ask-1"),
                    "pending must exist before platform send"
                );
            }
            if self.fail_send {
                return Err("delivery failed".to_string());
            }
            self.sent_messages
                .lock()
                .unwrap()
                .push((chat_id.to_string(), text.to_string()));
            Ok(())
        }

        async fn ack_received(&self, _chat_id: &str, _message_id: &str) {
            self.ordinary_effects.lock().unwrap().push("received");
        }

        async fn ack_processing(&self, _chat_id: &str, _message_id: &str) {
            self.ordinary_effects.lock().unwrap().push("processing");
        }

        async fn ack_clear(&self, _chat_id: &str, _message_id: &str) {
            self.ordinary_effects.lock().unwrap().push("clear");
        }

        async fn send_typing(&self, _chat_id: &str) {
            self.ordinary_effects.lock().unwrap().push("typing");
        }
    }

    impl ImStreamAdapter for RecordingAdapter {
        async fn send_message_returning_id(
            &self,
            chat_id: &str,
            text: &str,
        ) -> AdapterResult<Option<String>> {
            self.send_message(chat_id, text).await?;
            Ok(Some("sent-id".to_string()))
        }

        async fn edit_message(
            &self,
            _chat_id: &str,
            _message_id: &str,
            _text: &str,
        ) -> AdapterResult<()> {
            Ok(())
        }

        async fn delete_message(&self, _chat_id: &str, _message_id: &str) -> AdapterResult<()> {
            Ok(())
        }

        fn max_message_length(&self) -> usize {
            4096
        }

        async fn send_approval_card(
            &self,
            _chat_id: &str,
            _request_id: &str,
            _tool_name: &str,
            _tool_input: &str,
            _allow_always: bool,
        ) -> AdapterResult<Option<String>> {
            Ok(Some("approval-id".to_string()))
        }

        async fn update_approval_status(
            &self,
            _chat_id: &str,
            _message_id: &str,
            _status: &str,
        ) -> AdapterResult<()> {
            Ok(())
        }

        async fn update_question_status(
            &self,
            _chat_id: &str,
            _message_id: &str,
            _status: &str,
        ) -> AdapterResult<()> {
            Ok(())
        }

        async fn send_photo(
            &self,
            _chat_id: &str,
            _data: Vec<u8>,
            _filename: &str,
            _caption: Option<&str>,
        ) -> AdapterResult<Option<String>> {
            Ok(Some("photo-id".to_string()))
        }

        async fn send_file(
            &self,
            _chat_id: &str,
            _data: Vec<u8>,
            _filename: &str,
            _mime_type: &str,
            _caption: Option<&str>,
        ) -> AdapterResult<Option<String>> {
            Ok(Some("file-id".to_string()))
        }

        async fn finalize_message(
            &self,
            _chat_id: &str,
            _message_id: &str,
            _text: &str,
        ) -> AdapterResult<()> {
            Ok(())
        }

        async fn start_reply_dispatch(&self, request_id: &str) -> AdapterResult<()> {
            assert!(
                !self
                    .panic_start_once
                    .swap(false, std::sync::atomic::Ordering::SeqCst),
                "fixture adapter panic"
            );
            if self.fail_start {
                return Err("temporary connection failure".into());
            }
            self.reply_operations
                .lock()
                .unwrap()
                .push(json!({ "kind": "start", "requestId": request_id }));
            Ok(())
        }

        async fn start_reply_stream(
            &self,
            request_id: &str,
            chat_id: &str,
            initial_text: &str,
        ) -> AdapterResult<String> {
            let stream_id = format!("stream-{}", self.reply_operations.lock().unwrap().len());
            self.reply_operations.lock().unwrap().push(json!({
                "kind": "stream-start",
                "requestId": request_id,
                "chatId": chat_id,
                "text": initial_text,
                "streamId": stream_id,
            }));
            Ok(stream_id)
        }

        async fn update_reply_stream(
            &self,
            stream_id: &str,
            text: &str,
            sequence: u32,
            is_thinking: bool,
        ) -> AdapterResult<()> {
            self.reply_operations.lock().unwrap().push(json!({
                "kind": "partial",
                "streamId": stream_id,
                "text": text,
                "sequence": sequence,
                "isThinking": is_thinking,
            }));
            Ok(())
        }

        async fn finish_reply_stream_block(&self, stream_id: &str) -> AdapterResult<()> {
            self.reply_operations
                .lock()
                .unwrap()
                .push(json!({ "kind": "block-boundary", "streamId": stream_id }));
            Ok(())
        }

        async fn complete_reply_dispatch(
            &self,
            request_id: &str,
            final_payloads: &serde_json::Value,
        ) -> AdapterResult<crate::im::adapter::ReplyDispatchAdmission> {
            let pause = self
                .terminal_pause
                .as_ref()
                .filter(|pause| !pause.used.swap(true, std::sync::atomic::Ordering::SeqCst));
            if let Some(pause) = pause.filter(|pause| pause.before_accept) {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
            // Model the Bridge's existing idempotent terminal admission.
            {
                let mut operations = self.reply_operations.lock().unwrap();
                if !operations
                    .iter()
                    .any(|op| op["kind"] == "complete" && op["requestId"] == request_id)
                {
                    operations.push(json!({ "kind": "complete", "requestId": request_id, "finalPayloads": final_payloads }));
                }
            }
            if let Some(pause) = pause.filter(|pause| !pause.before_accept) {
                pause.entered.notify_one();
                pause.release.notified().await;
            }
            Ok(crate::im::adapter::ReplyDispatchAdmission::Accepted)
        }

        async fn abort_reply_dispatch(
            &self,
            request_id: &str,
            reason: &str,
            terminal_payload: &serde_json::Value,
        ) -> AdapterResult<crate::im::adapter::ReplyDispatchAdmission> {
            self.reply_operations.lock().unwrap().push(json!({
                "kind": "abort",
                "requestId": request_id,
                "reason": reason,
                "terminalPayload": terminal_payload,
            }));
            Ok(crate::im::adapter::ReplyDispatchAdmission::Accepted)
        }
    }

    #[tokio::test]
    async fn empty_producer_terminal_settles_joined_requests_without_a_second_reply() {
        for protocol in [None, Some(ImDeliveryProtocol::OpenClawReply)] {
            for terminal in ["complete", "error", "cancelled"] {
                let mut router = ReplyRouter::new(Default::default(), Default::default());
                let adapter = RecordingAdapter::default();
                router.register(
                    "joined".into(),
                    "chat".into(),
                    "message".into(),
                    ImSourceType::Private,
                    Some("user".into()),
                    None,
                    protocol.clone(),
                );
                let outcome = router
                    .dispatch(
                        &json!({"requestId":"joined","type":terminal,
                    "data":{"finalPayloads":[]}}),
                        &adapter,
                        1,
                    )
                    .await
                    .unwrap();
                assert!(adapter.sent_messages().is_empty());
                if protocol.is_none() {
                    assert!(outcome.silent);
                }
                assert!(router.slots.get("joined").unwrap().is_done);
                router.unregister("joined").await;
                assert_eq!(router.slot_count(), 0);
            }
        }
    }

    #[tokio::test]
    async fn tool_only_discards_normal_events_and_settles_native_and_plugin_requests() {
        for protocol in [None, Some(ImDeliveryProtocol::OpenClawReply)] {
            for terminal in ["complete", "error", "cancelled"] {
                let mut router = ReplyRouter::new(Default::default(), Default::default());
                let adapter = RecordingAdapter::default();
                router.register(
                    "r".into(),
                    "chat".into(),
                    "message".into(),
                    ImSourceType::Private,
                    Some("user".into()),
                    None,
                    protocol.clone(),
                );
                router.set_pending_delivery_mode(
                    "r",
                    crate::im::types::ChannelDeliveryMode::ToolOnly,
                );
                for kind in [
                    "delivery-policy",
                    "delta",
                    "thinking",
                    "tool-start",
                    "block-end",
                    "gap",
                ] {
                    let request = if kind == "gap" {
                        serde_json::Value::Null
                    } else {
                        json!("r")
                    };
                    router.dispatch(&json!({"requestId":request,"type":kind,"channelDeliveryMode":"tool_only","data":"must not send"}), &adapter, 1).await;
                }
                let outcome = router.dispatch(&json!({"requestId":"r","type":terminal,"channelDeliveryMode":"tool_only","data":{"sessionId":"s","text":"must not send"}}), &adapter, 1).await.unwrap();
                assert!(outcome.silent);
                assert_eq!(outcome.session_id.as_deref(), Some("s"));
                assert!(adapter.sent_messages().is_empty());
                assert!(adapter.ordinary_effects.lock().unwrap().is_empty());
                let operations = adapter.reply_operations();
                assert!(operations
                    .iter()
                    .all(|op| op["kind"] == "complete" || op["kind"] == "abort"));
                if protocol.is_some() {
                    assert_eq!(operations.len(), 1);
                }
                router.unregister("r").await;
                assert_eq!(router.slot_count(), 0);
            }
        }
    }

    #[tokio::test]
    async fn ask_user_question_request_registers_pending_question_by_inner_id() {
        let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let mut router = ReplyRouter::new(
            Arc::clone(&pending_approvals),
            Arc::clone(&pending_questions),
        );
        router.register(
            "turn-1".to_string(),
            "chat-1".to_string(),
            "msg-1".to_string(),
            ImSourceType::Private,
            Some("user-1".to_string()),
            None,
            None,
        );
        let adapter = RecordingAdapter {
            question_pending: Some(Arc::clone(&pending_questions)),
            ..Default::default()
        };

        router
            .dispatch(
                &json!({
                    "seq": 1,
                    "requestId": "turn-1",
                    "type": "ask-user-question-request",
                    "data": serde_json::to_string(&json!({
                        "requestId": "ask-1",
                        "questions": [{
                            "id": "choice",
                            "header": "Choice",
                            "question": "Pick one",
                            "options": [{ "label": "A", "description": "" }],
                            "multiSelect": false
                        }],
                        "previewFormat": "html"
                    })).unwrap(),
                    "ts": 0
                }),
                &adapter,
                4321,
            )
            .await;

        let guard = pending_questions.lock().await;
        let pending = guard
            .get("ask-1")
            .expect("question is tracked by inner request id");
        assert_eq!(pending.sidecar_port, 4321);
        assert_eq!(pending.chat_id, "chat-1");
        assert_eq!(pending.requester_user_id.as_deref(), Some("user-1"));
        assert!(!guard.contains_key("turn-1"));
        assert!(pending.card_message_id.is_empty());
        let messages = adapter.sent_messages();
        assert!(messages[0].1.contains("Pick one"));
        assert!(messages[0].1.contains("1. A"));
    }

    #[tokio::test]
    async fn invisible_question_is_cancelled_and_only_removed_after_runtime_acceptance() {
        use axum::{routing::post, Json, Router};
        for accepted in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let received = Arc::new(StdMutex::new(Vec::new()));
            let captured = Arc::clone(&received);
            let app = Router::new().route(
                "/api/ask-user-question/respond",
                post(move |Json(body): Json<serde_json::Value>| {
                    let captured = Arc::clone(&captured);
                    async move {
                        captured.lock().unwrap().push(body);
                        Json(json!({"success":accepted}))
                    }
                }),
            );
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let pending = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
            let mut router = ReplyRouter::new(Default::default(), Arc::clone(&pending));
            router.register(
                "turn".into(),
                "chat".into(),
                "msg".into(),
                ImSourceType::Private,
                Some("user".into()),
                None,
                None,
            );
            router
                .dispatch(
                    &json!({"requestId":"turn", "type":"ask-user-question-request", "data":json!({
                "requestId":"ask-1", "questions":[{"question":"Pick", "header":"Choice"}]
            }).to_string()}),
                    &RecordingAdapter {
                        fail_send: true,
                        question_pending: Some(Arc::clone(&pending)),
                        ..Default::default()
                    },
                    port,
                )
                .await;
            assert_eq!(
                received.lock().unwrap().as_slice(),
                &[json!({"requestId":"ask-1", "answers":null})]
            );
            assert_eq!(pending.lock().await.contains_key("ask-1"), !accepted);
            server.abort();
        }
    }

    #[tokio::test]
    async fn rejected_bridge_card_uses_text_or_cancels_only_after_runtime_acceptance() {
        use axum::{http::StatusCode, routing::post, Json, Router};
        for (text_delivered, cancellation_accepted) in
            [(true, false), (false, false), (false, true)]
        {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let texts = Arc::new(StdMutex::new(Vec::new()));
            let cancellations = Arc::new(StdMutex::new(Vec::new()));
            let captured_texts = Arc::clone(&texts);
            let captured_cancellations = Arc::clone(&cancellations);
            let app = Router::new()
                .route(
                    "/send-question-card",
                    post(|| async {
                        // The Bridge maps Lark's resolved empty message ID to this response.
                        (StatusCode::BAD_GATEWAY, Json(json!({"ok":false})))
                    }),
                )
                .route(
                    "/send-text",
                    post(move |Json(body): Json<serde_json::Value>| {
                        let captured = Arc::clone(&captured_texts);
                        async move {
                            captured.lock().unwrap().push(body);
                            if text_delivered {
                                (
                                    StatusCode::OK,
                                    Json(json!({"ok":true,"messageId":"text-1"})),
                                )
                            } else {
                                (StatusCode::BAD_GATEWAY, Json(json!({"ok":false})))
                            }
                        }
                    }),
                )
                .route(
                    "/api/ask-user-question/respond",
                    post(move |Json(body): Json<serde_json::Value>| {
                        let captured = Arc::clone(&captured_cancellations);
                        async move {
                            captured.lock().unwrap().push(body);
                            Json(json!({"success":cancellation_accepted}))
                        }
                    }),
                );
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let pending = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
            let mut router = ReplyRouter::new(Default::default(), Arc::clone(&pending));
            router.register(
                "turn".into(),
                "chat".into(),
                "msg".into(),
                ImSourceType::Private,
                Some("user".into()),
                None,
                None,
            );
            router.dispatch(&json!({"requestId":"turn", "type":"ask-user-question-request", "data":json!({
                "requestId":"ask-1", "questions":[{"id":"choice", "question":"Pick one", "header":"Choice",
                    "options":[{"label":"Original option","description":"Original detail"}]}]
            }).to_string()}), &super::super::bridge::BridgeAdapter::new("lark".into(), port), port).await;
            let sent = texts.lock().unwrap().clone();
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0]["chatId"], "chat");
            let text = sent[0]["text"].as_str().unwrap();
            assert!(
                text.contains("Pick one")
                    && text.contains("Original option")
                    && text.contains("Original detail")
            );
            let pending = pending.lock().await;
            if text_delivered {
                assert_eq!(pending["ask-1"].card_message_id, "text-1");
                assert!(cancellations.lock().unwrap().is_empty());
            } else {
                assert_eq!(
                    cancellations.lock().unwrap().as_slice(),
                    &[json!({"requestId":"ask-1","answers":null})]
                );
                assert_eq!(pending.contains_key("ask-1"), !cancellation_accepted);
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn scoped_gap_warns_only_affected_active_slots() {
        let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let mut router = ReplyRouter::new(pending_approvals, pending_questions);
        router.register(
            "active-request".to_string(),
            "chat-active".to_string(),
            "msg-active".to_string(),
            ImSourceType::Private,
            None,
            None,
            None,
        );
        router.register(
            "other-request".to_string(),
            "chat-other".to_string(),
            "msg-other".to_string(),
            ImSourceType::Private,
            None,
            None,
            None,
        );
        let adapter = RecordingAdapter::default();

        router
            .dispatch(
                &json!({
                    "seq": 1,
                    "requestId": null,
                    "type": "gap",
                    "data": {
                        "droppedSeqs": [1, 42],
                        "requestIds": ["other-request"]
                    },
                    "ts": 0
                }),
                &adapter,
                0,
            )
            .await;

        assert_eq!(
            adapter.sent_messages(),
            vec![(
                "chat-other".to_string(),
                "⚠️ 部分流式内容丢失（事件队列溢出）".to_string(),
            )],
        );
    }

    #[tokio::test]
    async fn openclaw_reply_uses_request_protocol_and_keeps_block_boundary_non_terminal() {
        let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let mut router = ReplyRouter::new(pending_approvals, pending_questions);
        router.register(
            "request-1".to_string(),
            "chat-1".to_string(),
            "msg-1".to_string(),
            ImSourceType::Private,
            None,
            None,
            Some(ImDeliveryProtocol::OpenClawReply),
        );
        let adapter = RecordingAdapter::default();

        assert!(router
            .dispatch(
                &json!({ "requestId": "request-1", "type": "delta", "data": "first" }),
                &adapter,
                0,
            )
            .await
            .is_none());
        assert!(router
            .dispatch(
                &json!({ "requestId": "request-1", "type": "block-end", "data": "" }),
                &adapter,
                0,
            )
            .await
            .is_none());
        assert_eq!(router.slot_count(), 1);
        assert!(router
            .dispatch(
                &json!({ "requestId": "request-1", "type": "delta", "data": "second" }),
                &adapter,
                0,
            )
            .await
            .is_none());
        let terminal = router
            .dispatch(
                &json!({
                    "requestId": "request-1",
                    "type": "complete",
                    "data": { "finalPayloads": [{ "text": "canonical final" }] }
                }),
                &adapter,
                0,
            )
            .await;

        assert!(terminal.is_some());
        assert_eq!(adapter.sent_messages(), Vec::<(String, String)>::new());
        assert_eq!(
            adapter.reply_operations(),
            vec![
                json!({ "kind": "start", "requestId": "request-1" }),
                json!({
                    "kind": "stream-start",
                    "requestId": "request-1",
                    "chatId": "chat-1",
                    "text": "first",
                    "streamId": "stream-1"
                }),
                json!({ "kind": "block-boundary", "streamId": "stream-1" }),
                json!({
                    "kind": "stream-start",
                    "requestId": "request-1",
                    "chatId": "chat-1",
                    "text": "second",
                    "streamId": "stream-3"
                }),
                json!({
                    "kind": "complete",
                    "requestId": "request-1",
                    "finalPayloads": [{ "text": "canonical final" }]
                }),
            ]
        );
    }

    #[tokio::test]
    async fn openclaw_reply_abort_forwards_only_the_producer_terminal_payload() {
        let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let mut router = ReplyRouter::new(pending_approvals, pending_questions);
        router.register(
            "request-1".to_string(),
            "chat-1".to_string(),
            "msg-1".to_string(),
            ImSourceType::Private,
            None,
            None,
            Some(ImDeliveryProtocol::OpenClawReply),
        );
        let adapter = RecordingAdapter::default();

        let terminal = router
            .dispatch(
                &json!({
                    "requestId": "request-1",
                    "type": "error",
                    "data": {
                        "finalPayloads": [{ "text": "safe error", "isError": true }]
                    }
                }),
                &adapter,
                0,
            )
            .await;

        assert!(terminal.is_some());
        assert_eq!(
            adapter.reply_operations(),
            vec![
                json!({ "kind": "start", "requestId": "request-1" }),
                json!({
                    "kind": "abort",
                    "requestId": "request-1",
                    "reason": "error",
                    "terminalPayload": { "text": "safe error", "isError": true }
                }),
            ]
        );
    }

    #[tokio::test]
    async fn native_adapter_reads_error_text_from_typed_terminal_payload() {
        let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
        let mut router = ReplyRouter::new(pending_approvals, pending_questions);
        router.register(
            "request-1".to_string(),
            "chat-1".to_string(),
            "msg-1".to_string(),
            ImSourceType::Private,
            None,
            None,
            None,
        );
        let adapter = RecordingAdapter::default();

        let terminal = router
            .dispatch(
                &json!({
                    "requestId": "request-1",
                    "type": "error",
                    "data": {
                        "finalPayloads": [{ "text": "safe error", "isError": true }]
                    }
                }),
                &adapter,
                0,
            )
            .await;

        assert!(terminal.is_some());
        assert_eq!(
            adapter.sent_messages(),
            vec![("chat-1".to_string(), "⚠️ safe error".to_string())]
        );
    }
    #[tokio::test]
    async fn retired_consumer_delivers_the_admitted_terminal_before_exiting() {
        for protocol in [None, Some(ImDeliveryProtocol::OpenClawReply)] {
            use super::super::event_consumer::{spawn_consumer, ConsumerLifetime};
            use axum::response::sse::{Event, Sse};
            use std::sync::atomic::{AtomicBool, Ordering};
            let pending_approvals = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
            let pending_questions = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
            let mut router = ReplyRouter::new(pending_approvals, pending_questions);
            router.register(
                "old-request".into(),
                "chat".into(),
                "msg".into(),
                ImSourceType::Private,
                Some("user".into()),
                None,
                protocol.clone(),
            );
            let router = Arc::new(tokio::sync::Mutex::new(router));
            let adapter = Arc::new(RecordingAdapter::default());
            let (events_tx, events_rx) =
                tokio::sync::mpsc::unbounded_channel::<serde_json::Value>();
            let receiver = Arc::new(tokio::sync::Mutex::new(Some(events_rx)));
            let connected = Arc::new(tokio::sync::Notify::new());
            let app = axum::Router::new().route(
                "/api/im/events",
                axum::routing::get({
                    let connected = connected.clone();
                    move || {
                        let receiver = receiver.clone();
                        let connected = connected.clone();
                        async move {
                            let rx = receiver.lock().await.take().unwrap();
                            connected.notify_one();
                            Sse::new(futures_util::stream::unfold(rx, |mut rx| async {
                                rx.recv().await.map(|value| {
                                    (
                                        Ok::<_, std::convert::Infallible>(
                                            Event::default().json_data(value).unwrap(),
                                        ),
                                        rx,
                                    )
                                })
                            }))
                        }
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let retired = Arc::new(AtomicBool::new(true));
            let cancel = Arc::new(AtomicBool::new(false));
            let terminal = Arc::new(AtomicBool::new(false));
            let manager = crate::sidecar::create_sidecar_manager();
            let owner = crate::sidecar::SidecarOwner::BackgroundCompletion("test-old-reply".into());
            manager.lock().unwrap().insert_test_ready_frontend_sidecar(
                "old-session",
                port,
                owner.clone(),
            );
            let generation = manager
                .lock()
                .unwrap()
                .generation_for("old-session")
                .unwrap();
            let handle = spawn_consumer(
                crate::local_http::sse_client(),
                port,
                "old-session".into(),
                "old-request".into(),
                router.clone(),
                adapter.clone(),
                ConsumerLifetime {
                    cancel: cancel.clone(),
                    retire_when_idle: retired,
                    preserve_producer: Arc::new(AtomicBool::new(false)),
                    manager: manager.clone(),
                    generation,
                },
                Arc::new({
                    let terminal = terminal.clone();
                    move |id, _| {
                        assert_eq!(id, "old-request");
                        terminal.store(true, Ordering::SeqCst);
                    }
                }),
            );
            tokio::time::timeout(std::time::Duration::from_secs(3), connected.notified())
                .await
                .unwrap();
            assert!(!cancel.load(Ordering::SeqCst));
            events_tx.send(serde_json::json!({ "seq":1, "requestId":"old-request", "type":"error", "data":{"finalPayloads":[{"text":"old turn completed","isError":true}]} })).unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(3), handle)
                .await
                .unwrap()
                .unwrap();
            crate::sidecar::release_session_sidecar(&manager, "old-session", &owner)
                .await
                .unwrap();
            assert!(terminal.load(Ordering::SeqCst));
            assert!(cancel.load(Ordering::SeqCst));
            assert_eq!(router.lock().await.slot_count(), 0);
            if protocol.is_some() {
                assert!(adapter
                    .reply_operations()
                    .iter()
                    .any(|operation| operation.to_string().contains("old turn completed")));
            } else {
                assert!(adapter
                    .sent_messages()
                    .iter()
                    .any(|(_, text)| text.contains("old turn completed")));
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn delivery_start_failure_does_not_end_execution_or_hide_real_terminal() {
        let mut replies = ReplyRouter::new(
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
        );
        replies.register(
            "r".into(),
            "chat".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            Some(ImDeliveryProtocol::OpenClawReply),
        );
        let adapter = RecordingAdapter {
            fail_start: true,
            ..Default::default()
        };
        assert!(replies
            .dispatch(
                &json!({"requestId":"r", "type":"delta", "data":"working"}),
                &adapter,
                0
            )
            .await
            .is_none());
        assert_eq!(replies.slot_count(), 1);
        assert!(!replies.slots["r"].is_done);
        assert!(replies.dispatch(&json!({"requestId":"r", "type":"error", "data":{"finalPayloads":[{"text":"producer failure"}]}}), &adapter, 0).await.is_some());
        assert!(adapter
            .reply_operations()
            .iter()
            .any(|op| op["kind"] == "abort"));
    }

    fn idle_peer(key: &str, session: &str, port: u16) -> crate::im::types::PeerSession {
        crate::im::types::PeerSession {
            session_key: key.into(),
            session_id: session.into(),
            sidecar_port: port,
            workspace_path: std::path::PathBuf::from("/synthetic"),
            source_type: ImSourceType::Private,
            source_id: "chat".into(),
            source_display_name: None,
            last_sender_name: None,
            message_count: 1,
            metadata_birth_pending: false,
            metadata_indexed: true,
            last_active: Instant::now() - Duration::from_secs(1900),
        }
    }

    #[tokio::test]
    async fn idle_gc_keeps_silent_work_with_or_without_a_tab_and_releases_after_terminal() {
        use crate::im::enqueue::{collect_idle_im_sessions, ensure_im_consumer};
        use crate::sidecar::{create_sidecar_manager, release_session_sidecar, SidecarOwner};
        for tab_present in [false, true] {
            let manager = create_sidecar_manager();
            let agent = SidecarOwner::Agent("peer".into());
            let tab = SidecarOwner::Tab("tab".into());
            let port = 1; // No network server is needed to exercise lifecycle ownership.
            manager.lock().unwrap().insert_test_ready_frontend_sidecar(
                "session",
                port,
                agent.clone(),
            );
            if tab_present {
                manager
                    .lock()
                    .unwrap()
                    .add_session_owner("session", tab.clone());
            }
            let generation = manager.lock().unwrap().generation_for("session").unwrap();
            let consumers = Arc::new(Mutex::new(HashMap::new()));
            let adapter = Arc::new(RecordingAdapter::default());
            let replies = ensure_im_consumer(
                &consumers,
                &manager,
                "peer",
                port,
                "session",
                generation,
                "r".into(),
                adapter.clone(),
                Arc::new(Mutex::new(HashMap::new())),
                Arc::new(Mutex::new(HashMap::new())),
                crate::local_http::sse_client(),
                Arc::new(|_, _| {}),
            )
            .await
            .unwrap();
            assert!(replies.lock().await.register(
                "r".into(),
                "chat".into(),
                "m".into(),
                ImSourceType::Private,
                None,
                None,
                Some(ImDeliveryProtocol::OpenClawReply)
            ));
            let router = Arc::new(Mutex::new(crate::im::router::SessionRouter::new(
                std::path::PathBuf::from("/synthetic"),
            )));
            router
                .lock()
                .await
                .upsert_peer_session(idle_peer("peer", "session", port));
            let peer_locks = Arc::new(Mutex::new(HashMap::new()));
            assert_eq!(
                collect_idle_im_sessions(&router, &manager, &consumers, &peer_locks, |_| panic!(
                    "busy work must not enter GC"
                ))
                .await,
                0
            );
            assert!(manager.lock().unwrap().is_live("session", generation));
            assert!(!consumers.lock().await["peer"]
                .cancel
                .load(std::sync::atomic::Ordering::SeqCst));
            // Even a binding-owner release cannot kill the request lease.
            release_session_sidecar(&manager, "session", &agent)
                .await
                .unwrap();
            assert!(manager.lock().unwrap().is_live("session", generation));
            manager
                .lock()
                .unwrap()
                .add_session_owner("session", agent.clone());
            {
                let mut replies = replies.lock().await;
                assert!(replies
                    .dispatch(
                        &json!({"requestId":"r","type":"complete","data":{"finalPayloads":[]}}),
                        adapter.as_ref(),
                        port
                    )
                    .await
                    .is_some());
                replies.unregister("r").await;
            }
            // Failed preservation keeps the binding and consumer intact.
            assert_eq!(
                collect_idle_im_sessions(&router, &manager, &consumers, &peer_locks, |_| Err(
                    "unavailable".into()
                ))
                .await,
                0
            );
            assert_eq!(
                collect_idle_im_sessions(&router, &manager, &consumers, &peer_locks, |_| Ok(()))
                    .await,
                1
            );
            assert_eq!(
                router
                    .lock()
                    .await
                    .peer_session_snapshot("peer")
                    .unwrap()
                    .sidecar_port,
                0
            );
            assert!(consumers.lock().await.is_empty());
            assert_eq!(
                manager.lock().unwrap().is_live("session", generation),
                tab_present
            );
            if tab_present {
                release_session_sidecar(&manager, "session", &tab)
                    .await
                    .unwrap();
            }
        }
    }

    #[tokio::test]
    async fn stopped_consumer_settles_each_pending_request_and_rejects_late_registration() {
        use crate::im::enqueue::{drop_im_consumer, ensure_im_consumer};
        use crate::sidecar::{create_sidecar_manager, release_session_sidecar, SidecarOwner};
        let manager = create_sidecar_manager();
        let agent = SidecarOwner::Agent("peer".into());
        manager
            .lock()
            .unwrap()
            .insert_test_ready_frontend_sidecar("session", 1, agent.clone());
        let generation = manager.lock().unwrap().generation_for("session").unwrap();
        let consumers = Arc::new(Mutex::new(HashMap::new()));
        let adapter = Arc::new(RecordingAdapter::default());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let replies = ensure_im_consumer(
            &consumers,
            &manager,
            "peer",
            1,
            "session",
            generation,
            "r1".into(),
            adapter.clone(),
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
            crate::local_http::sse_client(),
            Arc::new(move |id, _| {
                let _ = tx.send(id);
            }),
        )
        .await
        .unwrap();
        for id in ["r1", "r2"] {
            assert!(replies.lock().await.register(
                id.into(),
                "chat".into(),
                "m".into(),
                ImSourceType::Private,
                None,
                None,
                Some(ImDeliveryProtocol::OpenClawReply)
            ));
        }
        drop_im_consumer(&consumers, "peer").await;
        for _ in 0..2 {
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
        }
        assert_eq!(replies.lock().await.slot_count(), 0);
        assert!(!replies.lock().await.register(
            "late".into(),
            "chat".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            None
        ));
        assert_eq!(
            adapter
                .reply_operations()
                .iter()
                .filter(|op| op["kind"] == "abort")
                .count(),
            2
        );
        release_session_sidecar(&manager, "session", &agent)
            .await
            .unwrap();
        assert!(!manager.lock().unwrap().is_live("session", generation));
    }

    #[tokio::test]
    async fn old_generation_cleanup_cannot_release_or_cancel_a_new_request() {
        use crate::im::enqueue::{drop_im_consumer, ensure_im_consumer};
        use crate::sidecar::{create_sidecar_manager, release_session_sidecar, SidecarOwner};
        let manager = create_sidecar_manager();
        let agent = SidecarOwner::Agent("peer".into());
        manager
            .lock()
            .unwrap()
            .insert_test_ready_frontend_sidecar("session", 1, agent.clone());
        let old_generation = manager.lock().unwrap().generation_for("session").unwrap();
        let consumers = Arc::new(Mutex::new(HashMap::new()));
        let adapter = Arc::new(RecordingAdapter::default());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let callback: Arc<dyn Fn(String, super::TerminalOutcome) + Send + Sync> =
            Arc::new(move |id, _| {
                let _ = tx.send(id);
            });
        let old = ensure_im_consumer(
            &consumers,
            &manager,
            "peer",
            1,
            "session",
            old_generation,
            "old".into(),
            adapter.clone(),
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
            crate::local_http::sse_client(),
            callback.clone(),
        )
        .await
        .unwrap();
        assert!(old.lock().await.register(
            "old".into(),
            "chat".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            Some(ImDeliveryProtocol::OpenClawReply)
        ));
        manager
            .lock()
            .unwrap()
            .insert_test_ready_frontend_sidecar("session", 1, agent.clone());
        let generation = manager.lock().unwrap().generation_for("session").unwrap();
        assert_ne!(generation, old_generation);
        let new = ensure_im_consumer(
            &consumers,
            &manager,
            "peer",
            1,
            "session",
            generation,
            "new".into(),
            adapter.clone(),
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
            crate::local_http::sse_client(),
            callback,
        )
        .await
        .unwrap();
        assert!(new.lock().await.register(
            "new".into(),
            "chat".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            Some(ImDeliveryProtocol::OpenClawReply)
        ));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap(),
            "old"
        );
        assert_eq!(old.lock().await.slot_count(), 0);
        assert_eq!(new.lock().await.slot_count(), 1);
        assert!(!consumers.lock().await["peer"]
            .cancel
            .load(std::sync::atomic::Ordering::SeqCst));
        release_session_sidecar(&manager, "session", &agent)
            .await
            .unwrap();
        assert!(manager.lock().unwrap().is_live("session", generation));
        drop_im_consumer(&consumers, "peer").await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap(),
            "new"
        );
        assert!(!manager.lock().unwrap().is_live("session", generation));
    }

    #[tokio::test]
    async fn recovered_terminal_uses_canonical_text_instead_of_a_truncated_native_draft() {
        let mut replies = ReplyRouter::new(
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
        );
        replies.register(
            "r".into(),
            "chat".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            None,
        );
        let adapter = RecordingAdapter::default();
        replies
            .dispatch(
                &json!({"requestId":"r","type":"delta","data":"partial"}),
                &adapter,
                0,
            )
            .await;
        assert!(replies.dispatch(&json!({"requestId":"r","type":"complete","reconciled":true,"data":{"finalPayloads":[{"text":"full canonical answer"}]}}), &adapter, 0).await.is_some());
        assert!(adapter
            .sent_messages()
            .iter()
            .any(|(_, text)| text == "full canonical answer"));
        assert!(replies.claim_terminal_callback("r"));
        assert!(!replies.claim_terminal_callback("r"));
    }
    struct ConsumerProbe {
        replies: super::SharedReplyRouter,
        consumers: crate::im::ImConsumers,
        manager: crate::sidecar::ManagedSidecarManager,
        events: tokio::sync::broadcast::Sender<serde_json::Value>,
        receipt: Arc<StdMutex<serde_json::Value>>,
        queries: Arc<StdMutex<Vec<serde_json::Value>>>,
        queried: Arc<tokio::sync::Notify>,
        cancellations: Arc<StdMutex<Vec<serde_json::Value>>>,
        terminal: tokio::sync::mpsc::UnboundedReceiver<String>,
        connections: tokio::sync::mpsc::UnboundedReceiver<u64>,
        server: tauri::async_runtime::JoinHandle<()>,
        port: u16,
    }

    impl ConsumerProbe {
        async fn start(adapter: Arc<RecordingAdapter>) -> Self {
            use crate::sidecar::{create_sidecar_manager, SidecarOwner};
            use axum::{
                extract::Query,
                response::sse::{Event, Sse},
                routing::{get, post},
                Json,
            };
            let (events, _) = tokio::sync::broadcast::channel::<serde_json::Value>(32);
            let (connected, mut connections) = tokio::sync::mpsc::unbounded_channel();
            let receipt = Arc::new(StdMutex::new(json!({"outcomes":{"r":{"state":"active"}}})));
            let queries = Arc::new(StdMutex::new(Vec::new()));
            let queried = Arc::new(tokio::sync::Notify::new());
            let cancellations = Arc::new(StdMutex::new(Vec::new()));
            let app = axum::Router::new()
                .route(
                    "/api/im/events",
                    get({
                        let events = events.clone();
                        let connected = connected.clone();
                        move |Query(query): Query<HashMap<String, String>>| {
                            let receiver = events.subscribe();
                            connected
                                .send(query["since"].parse::<u64>().unwrap())
                                .unwrap();
                            async move {
                                Sse::new(futures_util::stream::unfold(receiver, |mut rx| async {
                                    rx.recv().await.ok().map(|event| {
                                        (
                                            Ok::<_, std::convert::Infallible>(
                                                Event::default().json_data(event).unwrap(),
                                            ),
                                            rx,
                                        )
                                    })
                                }))
                            }
                        }
                    }),
                )
                .route(
                    "/api/im/requests",
                    post({
                        let receipt = receipt.clone();
                        let queries = queries.clone();
                        let queried = queried.clone();
                        move |Json(body): Json<serde_json::Value>| {
                            // Pre-admission queries stay active in this scenario,
                            // including an immediate interval query still in flight
                            // when the test installs the post-admission terminal.
                            let result = if body["settleUnknown"] == json!([]) {
                                json!({"outcomes":{"r":{"state":"active"}}})
                            } else {
                                receipt.lock().unwrap().clone()
                            };
                            queries.lock().unwrap().push(body);
                            queried.notify_one();
                            async move { Json(result) }
                        }
                    }),
                )
                .route(
                    "/api/im/cancel",
                    post({
                        let cancellations = cancellations.clone();
                        move |Json(body): Json<serde_json::Value>| {
                            cancellations.lock().unwrap().push(body);
                            async { Json(json!({"success":true})) }
                        }
                    }),
                );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let manager = create_sidecar_manager();
            manager.lock().unwrap().insert_test_ready_frontend_sidecar(
                "session",
                port,
                SidecarOwner::Tab("tab".into()),
            );
            let generation = manager.lock().unwrap().generation_for("session").unwrap();
            let consumers = Arc::new(Mutex::new(HashMap::new()));
            let (tx, terminal) = tokio::sync::mpsc::unbounded_channel();
            let replies = crate::im::enqueue::ensure_im_consumer(
                &consumers,
                &manager,
                "peer",
                port,
                "session",
                generation,
                "r".into(),
                adapter,
                Default::default(),
                Default::default(),
                crate::local_http::sse_client(),
                Arc::new(move |id, _| {
                    tx.send(id).unwrap();
                }),
            )
            .await
            .unwrap();
            assert!(replies.lock().await.register(
                "r".into(),
                "chat".into(),
                "msg".into(),
                ImSourceType::Private,
                None,
                None,
                Some(ImDeliveryProtocol::OpenClawReply)
            ));
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(3), connections.recv())
                    .await
                    .unwrap(),
                Some(0)
            );
            Self {
                replies,
                consumers,
                manager,
                events,
                receipt,
                queries,
                queried,
                cancellations,
                terminal,
                connections,
                server,
                port,
            }
        }

        async fn stopped(&mut self) {
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(3), self.terminal.recv())
                    .await
                    .unwrap()
                    .unwrap(),
                "r"
            );
            // `dispatch_event` deliberately runs `on_terminal` outside the
            // router lock and only then re-locks to unregister the slot, so
            // the callback can be observed before the slot is gone. Wait for
            // that follow-up instead of racing the consumer task.
            tokio::time::timeout(Duration::from_secs(3), async {
                while self.replies.lock().await.slot_count() != 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("the terminal slot must be unregistered after its callback");
            assert!(self.terminal.try_recv().is_err());
        }

        async fn close(self) {
            let handle = self.consumers.lock().await.remove("peer").unwrap();
            handle
                .cancel
                .store(true, std::sync::atomic::Ordering::SeqCst);
            tokio::time::timeout(Duration::from_secs(3), handle._join)
                .await
                .unwrap()
                .unwrap();
            crate::sidecar::release_session_sidecar(
                &self.manager,
                "session",
                &crate::sidecar::SidecarOwner::Tab("tab".into()),
            )
            .await
            .unwrap();
            assert!(!self.manager.lock().unwrap().has_session_sidecar("session"));
            self.server.abort();
        }
    }

    #[tokio::test]
    async fn consumer_stop_preserves_terminal_before_and_after_bridge_acceptance() {
        for before_accept in [true, false] {
            let pause = Arc::new(TerminalPause {
                before_accept,
                used: false.into(),
                entered: Default::default(),
                release: Default::default(),
            });
            let adapter = Arc::new(RecordingAdapter {
                terminal_pause: Some(pause.clone()),
                ..Default::default()
            });
            let mut probe = ConsumerProbe::start(adapter.clone()).await;
            let payload = json!([{"text":"canonical result"}]);
            probe.events.send(json!({"seq":1,"requestId":"r","type":"complete","data":{"finalPayloads":payload}})).unwrap();
            tokio::time::timeout(Duration::from_secs(3), pause.entered.notified())
                .await
                .unwrap();
            probe.consumers.lock().await["peer"]
                .cancel
                .store(true, std::sync::atomic::Ordering::SeqCst);
            probe.stopped().await;
            let operations = adapter.reply_operations();
            assert_eq!(
                operations
                    .iter()
                    .filter(|op| op["kind"] == "complete")
                    .count(),
                1
            );
            assert!(operations.iter().any(|op| op["finalPayloads"] == payload));
            assert!(!operations.iter().any(|op| op["kind"] == "abort"));
            assert!(probe.cancellations.lock().unwrap().is_empty());
            probe.close().await;
        }
    }

    #[tokio::test]
    async fn consumer_reconciles_gap_after_active_receipt_without_reexecuting() {
        let adapter = Arc::new(RecordingAdapter::default());
        let mut probe = ConsumerProbe::start(adapter.clone()).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while probe.queries.lock().unwrap().is_empty() {
                probe.queried.notified().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(probe.queries.lock().unwrap()[0]["settleUnknown"], json!([]));
        assert_eq!(probe.replies.lock().await.slot_count(), 1);
        assert!(probe.terminal.try_recv().is_err());
        probe.replies.lock().await.finish_admission("r");
        let payload = json!([{"text":"recovered canonical"}]);
        *probe.receipt.lock().unwrap() = json!({"outcomes":{"r":{"state":"terminal","event":{
            "requestId":"r","type":"complete","data":{"finalPayloads":payload}
        }}}});
        probe
            .events
            .send(json!({"seq":20,"requestId":null,"type":"gap","data":{"droppedSeqs":[1,20]}}))
            .unwrap();
        probe.stopped().await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), probe.connections.recv())
                .await
                .unwrap(),
            Some(20),
            "the gap must reconnect from its last dropped sequence"
        );
        assert!(probe
            .queries
            .lock()
            .unwrap()
            .iter()
            .any(|q| q["settleUnknown"] == json!(["r"])));
        assert_eq!(
            adapter
                .reply_operations()
                .iter()
                .filter(|op| op["kind"] == "complete")
                .count(),
            1
        );
        assert!(probe.cancellations.lock().unwrap().is_empty());
        probe.close().await;
    }

    #[tokio::test]
    async fn consumer_panic_cleans_question_and_releases_request_lease() {
        let adapter = Arc::new(RecordingAdapter {
            panic_start_once: true.into(),
            ..Default::default()
        });
        let mut probe = ConsumerProbe::start(adapter.clone()).await;
        probe.replies.lock().await.dispatch(&json!({"requestId":"r","type":"ask-user-question-request","data":serde_json::to_string(&json!({
            "requestId":"ask-1","questions":[{"id":"choice","header":"Choice","question":"Pick one","options":[{"label":"A","description":""}],"multiSelect":false}]
        })).unwrap()}), adapter.as_ref(), probe.port).await;
        let questions = probe.replies.lock().await.pending_questions.clone();
        assert!(questions.lock().await.contains_key("ask-1"));
        probe
            .events
            .send(json!({"seq":1,"requestId":"r","type":"delta","data":"trigger panic"}))
            .unwrap();
        probe.stopped().await;
        assert!(questions.lock().await.is_empty());
        assert_eq!(
            adapter
                .reply_operations()
                .iter()
                .filter(|op| op["kind"] == "abort")
                .count(),
            1
        );
        assert_eq!(probe.cancellations.lock().unwrap().len(), 1);
        let generation = probe
            .manager
            .lock()
            .unwrap()
            .generation_for("session")
            .unwrap();
        // A replacement consumer can still admit work on the retained Tab's Session.
        let mut replacement = ReplyRouter::new(Default::default(), Default::default());
        replacement.set_lifecycle(
            Arc::new(false.into()),
            probe.manager.clone(),
            "session".into(),
            generation,
        );
        assert!(replacement.register(
            "next".into(),
            "chat".into(),
            "msg".into(),
            ImSourceType::Private,
            None,
            None,
            None
        ));
        replacement.unregister("next").await;
        probe.close().await;
    }

    #[tokio::test]
    async fn context_banner_native_first_unchanged_changed_group_silent_error_and_merged_turn() {
        use super::{format_context_banner, ReplyContextBanner};
        use crate::im::types::AnnouncedReplyContext;

        let adapter = RecordingAdapter::default();
        let mut router = ReplyRouter::new(Default::default(), Default::default());

        let ctx_v1 = AnnouncedReplyContext {
            project_id: "proj-a".into(),
            session_id: "sess-1".into(),
            model: "claude-sonnet-4-6".into(),
            project_name: Some("AgenTeam".into()),
            session_label: Some("首页重构".into()),
        };
        let banner_v1 = ReplyContextBanner {
            text: format_context_banner("AgenTeam", "首页重构", "claude-sonnet-4-6"),
            context: ctx_v1.clone(),
        };

        // 1. First private reply includes banner and reports announced_context.
        assert!(router.register("r1".into(), "c1".into(), "m1".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r1", banner_v1.clone());
        router.dispatch(&json!({"requestId":"r1","type":"delta","data":"你好。"}), &adapter, 0).await;
        let out = router.dispatch(&json!({"requestId":"r1","type":"complete","data":{}}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context.as_ref(), Some(&ctx_v1));
        assert!(adapter.sent_texts().iter().any(|t| t == &format!("{}\n\n你好。", banner_v1.text)));
        router.unregister("r1").await;

        // 2. Unchanged context: second reply omits banner and does not re-announce.
        assert!(router.register("r2".into(), "c1".into(), "m2".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r2", banner_v1.clone());
        router.dispatch(&json!({"requestId":"r2","type":"delta","data":"第二条。"}), &adapter, 0).await;
        let out = router.dispatch(&json!({"requestId":"r2","type":"complete","data":{}}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context, None);
        assert_eq!(adapter.sent_texts().last().unwrap(), "第二条。");
        router.unregister("r2").await;

        // 3. After /new, /model, /project, or handover (session_id / model / project_id changes),
        //    failed / cancelled / NO_REPLY / empty turns must NOT prepend or update announced_context.
        let ctx_v2 = AnnouncedReplyContext {
            project_id: "proj-b".into(),
            session_id: "sess-2".into(),
            model: "gpt-5".into(),
            project_name: Some("Backend".into()),
            session_label: Some("sess-2".into()),
        };
        let banner_v2 = ReplyContextBanner {
            text: format_context_banner("Backend", "sess-2", "gpt-5"),
            context: ctx_v2.clone(),
        };

        // 3a. NO_REPLY does not prepend or advance announced context.
        assert!(router.register("r-noreply".into(), "c1".into(), "m3".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r-noreply", banner_v2.clone());
        router.dispatch(&json!({"requestId":"r-noreply","type":"delta","data":"NO_REPLY"}), &adapter, 0).await;
        let out = router.dispatch(&json!({"requestId":"r-noreply","type":"complete","data":{}}), &adapter, 0).await.unwrap();
        assert!(out.silent);
        assert_eq!(out.announced_context, None);
        router.unregister("r-noreply").await;

        // 3b. Error turn does not prepend or advance announced context.
        assert!(router.register("r-err".into(), "c1".into(), "m4".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r-err", banner_v2.clone());
        let out = router.dispatch(&json!({"requestId":"r-err","type":"error","data":"boom"}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context, None);
        assert!(!adapter.sent_texts().last().unwrap().contains("📁"));
        router.unregister("r-err").await;

        // 3c. Cancelled turn does not prepend or advance announced context.
        assert!(router.register("r-cancel".into(), "c1".into(), "m5".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r-cancel", banner_v2.clone());
        let out = router.dispatch(&json!({"requestId":"r-cancel","type":"cancelled","data":"user"}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context, None);
        assert_eq!(adapter.sent_texts().last().unwrap(), "🛑 已取消");
        router.unregister("r-cancel").await;

        // 3d. Merged turn secondary request (empty finalPayloads) does not prepend or advance.
        assert!(router.register("r-merged-2".into(), "c1".into(), "m6".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r-merged-2", banner_v2.clone());
        let out = router.dispatch(&json!({"requestId":"r-merged-2","type":"complete","data":{"finalPayloads":[]}}), &adapter, 0).await.unwrap();
        assert!(out.silent);
        assert_eq!(out.announced_context, None);
        router.unregister("r-merged-2").await;

        // 3e. Now the real visible reply after change DOES prepend banner_v2 once.
        assert!(router.register("r-real".into(), "c1".into(), "m7".into(), ImSourceType::Private, None, None, None));
        router.set_context_banner("r-real", banner_v2.clone());
        router.dispatch(&json!({"requestId":"r-real","type":"delta","data":"切换成功后的回复。"}), &adapter, 0).await;
        let out = router.dispatch(&json!({"requestId":"r-real","type":"complete","data":{}}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context.as_ref(), Some(&ctx_v2));
        assert_eq!(adapter.sent_texts().last().unwrap(), &format!("{}\n\n切换成功后的回复。", banner_v2.text));
        router.unregister("r-real").await;

        // 4. Group chats never prepend context banners even if set_context_banner is called.
        let mut group_router = ReplyRouter::new(Default::default(), Default::default());
        assert!(group_router.register("g1".into(), "grp".into(), "mg1".into(), ImSourceType::Group, None, None, None));
        group_router.set_context_banner("g1", banner_v2.clone());
        group_router.dispatch(&json!({"requestId":"g1","type":"delta","data":"群回复。"}), &adapter, 0).await;
        let out = group_router.dispatch(&json!({"requestId":"g1","type":"complete","data":{}}), &adapter, 0).await.unwrap();
        assert_eq!(out.announced_context, None);
        assert_eq!(adapter.sent_texts().last().unwrap(), "群回复。");
        group_router.unregister("g1").await;
    }

    #[tokio::test]
    async fn context_banner_openclaw_bridge_prepends_first_visible_final_payload_and_skips_merged_empty() {
        use super::{format_context_banner, ReplyContextBanner};
        use crate::im::types::AnnouncedReplyContext;

        let adapter = RecordingAdapter::default();
        let mut router = ReplyRouter::new(Default::default(), Default::default());
        let ctx = AnnouncedReplyContext {
            project_id: "proj-a".into(),
            session_id: "sess-oc".into(),
            model: "claude-opus-4-6".into(),
            project_name: Some("AgenTeam".into()),
            session_label: Some("Bridge对话".into()),
        };
        let banner = ReplyContextBanner {
            text: format_context_banner("AgenTeam", "Bridge对话", "claude-opus-4-6"),
            context: ctx.clone(),
        };

        // Primary request in a merged turn gets the banner on stream + finalPayloads[0].
        assert!(router.register("oc-1".into(), "c1".into(), "m1".into(), ImSourceType::Private, None, None, Some(ImDeliveryProtocol::OpenClawReply)));
        router.set_context_banner("oc-1", banner.clone());
        assert!(router.register("oc-2".into(), "c1".into(), "m2".into(), ImSourceType::Private, None, None, Some(ImDeliveryProtocol::OpenClawReply)));
        router.set_context_banner("oc-2", banner.clone());

        router.dispatch(&json!({"requestId":"oc-1","type":"delta","data":"桥接回复"}), &adapter, 0).await;
        let out1 = router.dispatch(&json!({"requestId":"oc-1","type":"complete","data":{"finalPayloads":[{"text":"桥接回复"}]}}), &adapter, 0).await.unwrap();
        assert!(!out1.silent);
        assert_eq!(out1.announced_context.as_ref(), Some(&ctx));

        // Secondary merged request has empty finalPayloads → silent, no banner, no second announcement.
        let out2 = router.dispatch(&json!({"requestId":"oc-2","type":"complete","data":{"finalPayloads":[]}}), &adapter, 0).await.unwrap();
        assert!(out2.silent);
        assert_eq!(out2.announced_context, None);

        let ops = adapter.reply_operations();
        let oc1_complete = ops.iter().find(|op| op["kind"] == "complete" && op["requestId"] == "oc-1").unwrap();
        assert_eq!(
            oc1_complete["finalPayloads"][0]["text"],
            format!("{}\n\n桥接回复", banner.text)
        );
        let oc2_complete = ops.iter().find(|op| op["kind"] == "complete" && op["requestId"] == "oc-2").unwrap();
        assert_eq!(oc2_complete["finalPayloads"], json!([]));
    }

    #[tokio::test]
    async fn project_switch_preserve_producer_detaches_consumer_without_cancelling_source_session() {
        let adapter = Arc::new(RecordingAdapter::default());
        let mut probe = ConsumerProbe::start(adapter.clone()).await;
        // Simulate `/project` switch shutdown: mark preserve_producer before cancelling consumer.
        {
            let guard = probe.consumers.lock().await;
            let handle = guard.get("peer").unwrap();
            handle
                .preserve_producer
                .store(true, std::sync::atomic::Ordering::SeqCst);
            handle
                .cancel
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        probe.stopped().await;
        // Source Sidecar must NOT receive /api/im/cancel so the accepted turn finishes normally.
        assert!(
            probe.cancellations.lock().unwrap().is_empty(),
            "project switch must not cancel an already-admitted source Session turn"
        );
        probe.close().await;
    }

    #[test]
    fn legacy_im_state_without_last_announced_context_loads_and_roundtrips_new_field() {
        use crate::im::types::{AnnouncedReplyContext, ImHealthState};

        // Legacy state.json without `lastAnnouncedContext` deserializes cleanly.
        let legacy_json = json!({
            "botUsername": "my_bot",
            "status": "stopped",
            "uptimeSeconds": 0,
            "lastMessageAt": null,
            "activeSessions": [],
            "peerSessionHistory": [{
                "sessionKey": "agent:a:telegram:private:1",
                "sourceType": "private",
                "sourceId": "1",
                "sourceDisplayName": "Alice",
                "workspacePath": "/ws/a",
                "sessionIds": ["s1"]
            }],
            "errorMessage": null,
            "restartCount": 0,
            "bufferedMessages": 0,
            "lastPersisted": "2026-12-01T00:00:00Z"
        });
        let parsed: ImHealthState = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(parsed.peer_session_history.len(), 1);
        assert!(parsed.peer_session_history[0].last_announced_context.is_none());

        // Round-trip through SessionRouter preserves last_announced_context.
        let mut router = crate::im::router::SessionRouter::new_for_agent(
            std::path::PathBuf::from("/ws/a"),
            "a".into(),
        );
        router.restore_peer_history(parsed.peer_session_history);
        let ctx = AnnouncedReplyContext {
            project_id: "proj-a".into(),
            session_id: "s1".into(),
            model: "claude-sonnet-4-6".into(),
            project_name: Some("AgenTeam".into()),
            session_label: Some("首页重构".into()),
        };
        router.set_last_announced_context("agent:a:telegram:private:1", ctx.clone());
        let wire = serde_json::to_string(&router.peer_history()).unwrap();
        let mut restored = crate::im::router::SessionRouter::new_for_agent(
            std::path::PathBuf::from("/ws/a"),
            "a".into(),
        );
        restored.restore_peer_history(serde_json::from_str(&wire).unwrap());
        assert_eq!(
            restored.last_announced_context("agent:a:telegram:private:1"),
            Some(ctx)
        );

        // Previous-version state.json with 3-field `lastAnnouncedContext` still deserializes cleanly.
        let v1_ctx_json = json!({
            "projectId": "proj-a",
            "sessionId": "s1",
            "model": "claude-sonnet-4-6"
        });
        let v1_ctx: AnnouncedReplyContext = serde_json::from_value(v1_ctx_json).unwrap();
        assert_eq!(v1_ctx.project_name, None);
        assert_eq!(v1_ctx.session_label, None);
    }

    #[tokio::test]
    async fn streaming_multi_block_reply_prepends_context_banner_only_on_first_block() {
        use super::{format_context_banner, ReplyContextBanner};
        use crate::im::types::AnnouncedReplyContext;

        #[derive(Default)]
        struct StreamingRecordingAdapter {
            events: StdMutex<Vec<(String, String)>>,
            next_stream: std::sync::atomic::AtomicUsize,
        }

        impl ImAdapter for StreamingRecordingAdapter {
            async fn verify_connection(&self) -> AdapterResult<String> {
                Ok("stream-test".into())
            }
            async fn register_commands(&self) -> AdapterResult<()> {
                Ok(())
            }
            async fn listen_loop(&self, _shutdown_rx: tokio::sync::watch::Receiver<bool>) {}
            async fn send_message(&self, _chat_id: &str, text: &str) -> AdapterResult<()> {
                self.events
                    .lock()
                    .unwrap()
                    .push(("send".into(), text.to_string()));
                Ok(())
            }
            async fn ack_received(&self, _chat_id: &str, _message_id: &str) {}
            async fn ack_processing(&self, _chat_id: &str, _message_id: &str) {}
            async fn ack_clear(&self, _chat_id: &str, _message_id: &str) {}
            async fn send_typing(&self, _chat_id: &str) {}
        }

        impl ImStreamAdapter for StreamingRecordingAdapter {
            async fn send_message_returning_id(
                &self,
                chat_id: &str,
                text: &str,
            ) -> AdapterResult<Option<String>> {
                self.send_message(chat_id, text).await?;
                Ok(Some("m".into()))
            }
            async fn edit_message(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _text: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn delete_message(&self, _chat_id: &str, _message_id: &str) -> AdapterResult<()> {
                Ok(())
            }
            fn max_message_length(&self) -> usize {
                4096
            }
            async fn send_approval_card(
                &self,
                _chat_id: &str,
                _request_id: &str,
                _tool_name: &str,
                _tool_input: &str,
                _allow_always: bool,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn update_approval_status(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _status: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn update_question_status(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _status: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn send_photo(
                &self,
                _chat_id: &str,
                _data: Vec<u8>,
                _filename: &str,
                _caption: Option<&str>,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn send_file(
                &self,
                _chat_id: &str,
                _data: Vec<u8>,
                _filename: &str,
                _mime_type: &str,
                _caption: Option<&str>,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn finalize_message(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _text: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            fn supports_streaming(&self) -> bool {
                true
            }
            async fn start_stream(
                &self,
                _chat_id: &str,
                initial_text: &str,
            ) -> AdapterResult<String> {
                let id = self
                    .next_stream
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1;
                self.events
                    .lock()
                    .unwrap()
                    .push((format!("start:{id}"), initial_text.to_string()));
                Ok(format!("s-{id}"))
            }
            async fn stream_chunk(
                &self,
                _chat_id: &str,
                stream_id: &str,
                text: &str,
                _sequence: u32,
                _is_thinking: bool,
            ) -> AdapterResult<()> {
                self.events
                    .lock()
                    .unwrap()
                    .push((format!("chunk:{stream_id}"), text.to_string()));
                Ok(())
            }
            async fn finalize_stream(
                &self,
                _chat_id: &str,
                stream_id: &str,
                final_text: &str,
            ) -> AdapterResult<()> {
                self.events
                    .lock()
                    .unwrap()
                    .push((format!("finalize:{stream_id}"), final_text.to_string()));
                Ok(())
            }
        }

        let adapter = StreamingRecordingAdapter::default();
        let mut probe = ReplyRouter::new(Default::default(), Default::default());
        probe.register(
            "leak".into(),
            "c".into(),
            "m".into(),
            ImSourceType::Private,
            None,
            None,
            None,
        );
        for chunk in ["<NO_REPLY>\n", "user\n", "<USER_REQUEST>\nsecret."] {
            probe
                .dispatch(
                    &json!({"requestId":"leak","type":"delta","data":chunk}),
                    &adapter,
                    0,
                )
                .await;
        }
        let outcome = probe
            .dispatch(
                &json!({"requestId":"leak","type":"complete","data":{}}),
                &adapter,
                0,
            )
            .await
            .unwrap();
        assert!(outcome.silent);
        assert!(adapter.events.lock().unwrap().is_empty());
        let mut router = ReplyRouter::new(Default::default(), Default::default());
        let ctx = AnnouncedReplyContext {
            project_id: "proj-a".into(),
            session_id: "sess-stream".into(),
            model: "claude-sonnet-4-6".into(),
            project_name: Some("AgenTeam".into()),
            session_label: Some("多段回复".into()),
        };
        let banner = ReplyContextBanner {
            text: format_context_banner("AgenTeam", "多段回复", "claude-sonnet-4-6"),
            context: ctx.clone(),
        };

        assert!(router.register(
            "st-1".into(),
            "c1".into(),
            "m1".into(),
            ImSourceType::Private,
            None,
            None,
            None
        ));
        router.set_context_banner("st-1", banner.clone());

        // Block 1: start_stream + stream_chunk + block-end finalize all carry banner.
        router
            .dispatch(&json!({"requestId":"st-1","type":"delta","data":"第一段。"}), &adapter, 0)
            .await;
        router
            .dispatch(&json!({"requestId":"st-1","type":"delta","data":"继续。"}), &adapter, 0)
            .await;
        router
            .dispatch(&json!({"requestId":"st-1","type":"block-end","data":""}), &adapter, 0)
            .await;

        // Block 2 (e.g. after tool call): start_stream + stream_chunk + complete finalize must NOT repeat banner.
        router
            .dispatch(&json!({"requestId":"st-1","type":"delta","data":"第二段。"}), &adapter, 0)
            .await;
        router
            .dispatch(&json!({"requestId":"st-1","type":"delta","data":"收尾。"}), &adapter, 0)
            .await;
        let out = router
            .dispatch(&json!({"requestId":"st-1","type":"complete","data":{}}), &adapter, 0)
            .await
            .unwrap();
        assert_eq!(out.announced_context.as_ref(), Some(&ctx));

        let events = adapter.events.lock().unwrap().clone();
        assert_eq!(
            events,
            vec![
                ("start:1".into(), format!("{}\n\n第一段。", banner.text)),
                ("chunk:s-1".into(), format!("{}\n\n第一段。继续。", banner.text)),
                ("finalize:s-1".into(), format!("{}\n\n第一段。继续。", banner.text)),
                ("start:2".into(), "第二段。".into()),
                ("chunk:s-2".into(), "第二段。收尾。".into()),
                ("finalize:s-2".into(), "第二段。收尾。".into()),
            ]
        );
    }

    #[test]
    fn approval_allows_always_respects_suppression_and_option_cardinality() {
        assert!(approval_allows_always(&serde_json::json!({
            "requestId": "r1",
            "toolName": "Bash"
        })));
        assert!(!approval_allows_always(&serde_json::json!({
            "requestId": "r2",
            "suppressAlwaysAllowRule": true
        })));
        assert!(!approval_allows_always(&serde_json::json!({
            "requestId": "r3",
            "permissionOptions": [
                {"kind": "allow_once", "optionId": "a1", "name": "Yes"},
                {"kind": "reject_once", "optionId": "d1", "name": "No"}
            ]
        })));
        assert!(approval_allows_always(&serde_json::json!({
            "requestId": "r4",
            "permissionOptions": [
                {"kind": "allow_once", "optionId": "a1", "name": "Yes"},
                {"kind": "allow_always", "optionId": "aa1", "name": "Always"},
                {"kind": "reject_once", "optionId": "d1", "name": "No"}
            ]
        })));
        assert!(!approval_allows_always(&serde_json::json!({
            "requestId": "r5",
            "permissionOptions": [
                {"kind": "allow_always", "optionId": "ws", "name": "Always workspace"},
                {"kind": "allow_always", "optionId": "cmd", "name": "Always command"},
                {"kind": "reject_once", "optionId": "d1", "name": "No"}
            ]
        })));
    }

    #[tokio::test]
    async fn weixin_edit_based_coalesces_multi_block_reply_and_skips_thinking_placeholder() {
        #[derive(Default)]
        struct WeixinSpyAdapter {
            sent: StdMutex<Vec<String>>,
        }

        impl ImAdapter for WeixinSpyAdapter {
            async fn verify_connection(&self) -> AdapterResult<String> {
                Ok("wx".into())
            }
            async fn register_commands(&self) -> AdapterResult<()> {
                Ok(())
            }
            async fn listen_loop(&self, _shutdown_rx: tokio::sync::watch::Receiver<bool>) {}
            async fn send_message(&self, _chat_id: &str, text: &str) -> AdapterResult<()> {
                self.sent.lock().unwrap().push(text.to_string());
                Ok(())
            }
            async fn ack_received(&self, _chat_id: &str, _message_id: &str) {}
            async fn ack_processing(&self, _chat_id: &str, _message_id: &str) {}
            async fn ack_clear(&self, _chat_id: &str, _message_id: &str) {}
            async fn send_typing(&self, _chat_id: &str) {}
        }

        impl ImStreamAdapter for WeixinSpyAdapter {
            async fn send_message_returning_id(
                &self,
                chat_id: &str,
                text: &str,
            ) -> AdapterResult<Option<String>> {
                self.send_message(chat_id, text).await?;
                Ok(Some("m-wx".into()))
            }
            async fn edit_message(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _text: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn delete_message(&self, _chat_id: &str, _message_id: &str) -> AdapterResult<()> {
                Ok(())
            }
            fn max_message_length(&self) -> usize {
                4000
            }
            fn supports_edit(&self) -> bool {
                false
            }
            fn is_weixin(&self) -> bool {
                true
            }
            async fn send_approval_card(
                &self,
                _chat_id: &str,
                _request_id: &str,
                _tool_name: &str,
                _tool_input: &str,
                _allow_always: bool,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn update_approval_status(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _status: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn update_question_status(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _status: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
            async fn send_photo(
                &self,
                _chat_id: &str,
                _data: Vec<u8>,
                _filename: &str,
                _caption: Option<&str>,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn send_file(
                &self,
                _chat_id: &str,
                _data: Vec<u8>,
                _filename: &str,
                _mime_type: &str,
                _caption: Option<&str>,
            ) -> AdapterResult<Option<String>> {
                Ok(None)
            }
            async fn finalize_message(
                &self,
                _chat_id: &str,
                _message_id: &str,
                _text: &str,
            ) -> AdapterResult<()> {
                Ok(())
            }
        }

        let adapter = WeixinSpyAdapter::default();
        let mut router = ReplyRouter::new(
            Arc::new(Mutex::new(HashMap::new())),
            Arc::new(Mutex::new(HashMap::new())),
        );
        assert!(router.register(
            "wx-1".into(),
            "peer@im.wechat".into(),
            "m1".into(),
            ImSourceType::Private,
            None,
            None,
            None
        ));

        // Activity must NOT send "思考中…" placeholder on edit-less WeChat.
        router
            .dispatch(&json!({"requestId":"wx-1","type":"activity","data":""}), &adapter, 0)
            .await;
        assert!(adapter.sent.lock().unwrap().is_empty());

        // Block 1 + block-end must be buffered, not sent immediately.
        router
            .dispatch(&json!({"requestId":"wx-1","type":"delta","data":"正在查询…"}), &adapter, 0)
            .await;
        router
            .dispatch(&json!({"requestId":"wx-1","type":"block-end","data":""}), &adapter, 0)
            .await;
        assert!(adapter.sent.lock().unwrap().is_empty());

        // Block 2 + complete flushes both blocks as ONE single outbound message.
        router
            .dispatch(&json!({"requestId":"wx-1","type":"delta","data":"查询完成，结果如下。"}), &adapter, 0)
            .await;
        let out = router
            .dispatch(&json!({"requestId":"wx-1","type":"complete","data":{}}), &adapter, 0)
            .await
            .unwrap();
        assert!(!out.silent);
        let sent = adapter.sent.lock().unwrap().clone();
        assert_eq!(sent, vec!["正在查询…\n\n查询完成，结果如下。".to_string()]);
    }

    #[tokio::test]
    async fn openclaw_delivery_policy_starts_reply_dispatch_immediately_and_once() {
        let mut router = ReplyRouter::new(Default::default(), Default::default());
        let adapter = RecordingAdapter::default();
        assert!(router.register(
            "oc-req-1".into(),
            "peer@im.wechat".into(),
            "msg-1".into(),
            ImSourceType::Private,
            Some("user-1".into()),
            None,
            Some(ImDeliveryProtocol::OpenClawReply),
        ));

        // Delivery policy admission must immediately trigger start_reply_dispatch
        // so plugin typing/reaction hooks fire before the first token arrives.
        router
            .dispatch(
                &json!({
                    "requestId": "oc-req-1",
                    "type": "delivery-policy",
                    "channelDeliveryMode": "auto"
                }),
                &adapter,
                1,
            )
            .await;

        let ops_after_policy = adapter.reply_operations();
        assert_eq!(
            ops_after_policy
                .iter()
                .filter(|op| op["kind"] == "start")
                .count(),
            1
        );
        // OpenClawReply slots delegate typing keepalive to plugin-bridge timers,
        // so native active_typing_chat_ids must exclude them.
        assert!(router.active_typing_chat_ids().is_empty());

        // Subsequent delta must NOT call start_reply_dispatch a second time.
        router
            .dispatch(
                &json!({
                    "requestId": "oc-req-1",
                    "type": "delta",
                    "data": "你好"
                }),
                &adapter,
                1,
            )
            .await;
        assert_eq!(
            adapter
                .reply_operations()
                .iter()
                .filter(|op| op["kind"] == "start")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn native_active_typing_chat_ids_tracks_admitted_slots_until_terminal() {
        let mut router = ReplyRouter::new(Default::default(), Default::default());
        let adapter = RecordingAdapter::default();
        assert!(router.register(
            "tg-1".into(),
            "chat-42".into(),
            "m-1".into(),
            ImSourceType::Private,
            None,
            None,
            None,
        ));
        assert!(router.register(
            "tg-2".into(),
            "chat-42".into(),
            "m-2".into(),
            ImSourceType::Private,
            None,
            None,
            None,
        ));

        // Not yet admitted -> empty
        assert!(router.active_typing_chat_ids().is_empty());

        for req in ["tg-1", "tg-2"] {
            router
                .dispatch(
                    &json!({
                        "requestId": req,
                        "type": "delivery-policy",
                        "channelDeliveryMode": "auto"
                    }),
                    &adapter,
                    1,
                )
                .await;
        }
        // Deduplicated by chat_id
        assert_eq!(router.active_typing_chat_ids(), vec!["chat-42".to_string()]);

        // Completing one slot keeps typing active for the other in-flight slot
        let _ = router
            .dispatch(
                &json!({"requestId": "tg-1", "type": "complete", "data": {}}),
                &adapter,
                1,
            )
            .await;
        assert_eq!(router.active_typing_chat_ids(), vec!["chat-42".to_string()]);

        // Completing the last slot clears typing keepalive
        let _ = router
            .dispatch(
                &json!({"requestId": "tg-2", "type": "complete", "data": {}}),
                &adapter,
                1,
            )
            .await;
        assert!(router.active_typing_chat_ids().is_empty());
    }
}
