//! Cross-platform inbound IM message burst coalescer.
//!
//! Many IM clients (WeChat, Feishu, WeCom, QQ, Telegram) split a user's
//! simultaneous "text + image(s)" submission into separate inbound events, and
//! media messages additionally incur 1–5s CDN download/decryption latency
//! before reaching Rust. Without coalescing, the text message immediately
//! triggers turn #1 while the image arrives mid-turn and gets queued for turn #2.
//!
//! Design:
//! 1. **Per-(source_type, chat_id, sender_id) isolation**: messages from
//!    different senders in the same group chat are never merged together.
//! 2. **Adaptive windows + media-in-flight extension**:
//!    - Pure text starts with a short burst window (`TEXT_BURST_WINDOW`) to
//!      catch client-side split gaps without introducing noticeable lag on
//!      ordinary text-only messages.
//!    - When a plugin/adapter starts downloading an inbound media attachment,
//!      it emits a lightweight `InboundMediaPending` signal before awaiting CDN
//!      I/O. The coalescer extends the matching sender's deadline (up to
//!      `MEDIA_INFLIGHT_EXTEND_WINDOW`, capped by `MAX_COALESCE_WAIT`), catching
//!      3–5s media downloads cleanly while keeping plain-text latency low.
//! 3. **OpenClaw reply lifecycle safety**: when multiple `OpenClawReply`
//!    messages are merged into one primary turn, the latest message's
//!    `request_id` owns the final reply (preserving the newest context token /
//!    thread anchor), and all absorbed `request_id`s are returned in
//!    `CoalescedBatch::absorbed` so the caller immediately settles them with an
//!    empty no-reply completion (`complete_immediate_without_reply`).

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use super::access::InputAdmission;
use super::model_commands;
use super::types::{ImDeliveryProtocol, ImMessage, ImPlatform, ImSourcePart, ImSourceType};
use super::weixin_quota::is_weixin_platform;

/// Short wait for a plain-text message to catch a paired image/attachment or
/// immediate follow-up text split by the IM client (~0.2–1.3s `sentAt` skew).
pub(crate) const TEXT_BURST_WINDOW: Duration = Duration::from_millis(1500);
/// Wait after an image/file arrives first (user sending image → caption, or
/// selecting multiple images in sequence).
pub(crate) const MEDIA_FOLLOWUP_WINDOW: Duration = Duration::from_millis(1500);
/// Adaptive wait for WeChat (`openclaw-weixin` / `weixin`), where the desktop
/// and mobile clients upload paired images serially to Tencent CDN before
/// emitting each image event (5.4–6.0s skew is common for multi-image sends
/// even before plugin CDN download).
pub(crate) const WEIXIN_TEXT_BURST_WINDOW: Duration = Duration::from_millis(6500);
/// Adaptive follow-up wait for WeChat when media lands before trailing text or
/// a second image in the same burst.
pub(crate) const WEIXIN_MEDIA_FOLLOWUP_WINDOW: Duration = Duration::from_millis(6500);
/// Wait after an image lands on top of buffered text in WeChat so a second
/// serially uploaded image in a "text + 2 images" burst is not split off.
pub(crate) const WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT: Duration = Duration::from_millis(6000);
/// Secondary coalescing window while messages wait in the Rust busy-session
/// queue for an in-flight turn to finish.
pub(crate) const QUEUED_COALESCE_WINDOW: Duration = Duration::from_millis(15_000);
/// Baseline window for Telegram `media_group_id` albums.
pub(crate) const TELEGRAM_ALBUM_WINDOW: Duration = Duration::from_millis(800);
/// Sliding extension when another media item arrives while still waiting for
/// more images or a trailing caption on non-WeChat platforms.
pub(crate) const SLIDE_AFTER_MEDIA_WINDOW: Duration = Duration::from_millis(1500);
/// Short settle window once trailing text arrives AFTER media is already
/// buffered (and no additional media downloads are in flight).
pub(crate) const SETTLE_AFTER_TEXT_AND_MEDIA: Duration = Duration::from_millis(700);
/// Extension granted when an adapter/plugin notifies Rust that a media download
/// for the same sender is currently in flight.
pub(crate) const MEDIA_INFLIGHT_EXTEND_WINDOW: Duration = Duration::from_millis(6000);
/// Conservative bot-wide extension when an unknown OpenClaw plugin triggers
/// `media.fetchRemoteMedia` / `media.saveMediaBuffer` without sender context.
pub(crate) const BOT_WIDE_MEDIA_PENDING_WINDOW: Duration = Duration::from_millis(2500);
/// Minimum / maximum accepted TTL for an `InboundMediaPending` signal.
pub(crate) const MIN_MEDIA_PENDING_TTL: Duration = Duration::from_millis(500);
pub(crate) const MAX_MEDIA_PENDING_TTL: Duration = Duration::from_millis(8000);
/// Hard cap on total wait time from the first message in a burst (non-WeChat).
pub(crate) const MAX_COALESCE_WAIT: Duration = Duration::from_millis(10_000);
/// Hard cap on total wait time for WeChat multi-image bursts (serial CDN upload
/// for text + 2–3 images regularly spans 11–18s).
pub(crate) const WEIXIN_MAX_COALESCE_WAIT: Duration = Duration::from_millis(20_000);
/// Hard cap on messages / attachments merged into a single turn.
pub(crate) const MAX_COALESCE_MESSAGES: usize = 12;
pub(crate) const MAX_COALESCE_ATTACHMENTS: usize = 10;

/// Isolation key for burst coalescing: same chat, same sender, same chat kind.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct CoalesceKey {
    pub(crate) is_group: bool,
    pub(crate) chat_id: String,
    pub(crate) sender_id: String,
}

impl CoalesceKey {
    pub(crate) fn from_message(msg: &ImMessage) -> Self {
        Self {
            is_group: msg.source_type == ImSourceType::Group,
            chat_id: msg.chat_id.clone(),
            sender_id: msg.sender_id.clone(),
        }
    }
}

/// Lightweight signal emitted right before an adapter or OpenClaw plugin starts
/// downloading inbound media (CDN fetch + decrypt).
#[derive(Debug, Clone)]
pub(crate) struct InboundMediaPending {
    pub(crate) source_type: Option<ImSourceType>,
    pub(crate) chat_id: Option<String>,
    pub(crate) sender_id: Option<String>,
    pub(crate) ttl: Duration,
    /// Number of media attachments known to be in flight for this sender.
    pub(crate) count: usize,
}

impl InboundMediaPending {
    pub(crate) fn scoped(
        source_type: ImSourceType,
        chat_id: impl Into<String>,
        sender_id: impl Into<String>,
    ) -> Self {
        Self::scoped_with_count(source_type, chat_id, sender_id, 1)
    }

    pub(crate) fn scoped_with_count(
        source_type: ImSourceType,
        chat_id: impl Into<String>,
        sender_id: impl Into<String>,
        count: usize,
    ) -> Self {
        Self {
            source_type: Some(source_type),
            chat_id: Some(chat_id.into()),
            sender_id: Some(sender_id.into()),
            ttl: MEDIA_INFLIGHT_EXTEND_WINDOW,
            count: count.clamp(1, MAX_COALESCE_ATTACHMENTS),
        }
    }
}

/// Output of flushing a coalesced burst.
#[derive(Debug)]
pub(crate) struct CoalescedBatch {
    /// Combined message to route into normal command/Sidecar handling.
    pub(crate) primary: ImMessage,
    /// Additional `OpenClawReply` messages absorbed into `primary` whose
    /// pending plugin dispatches MUST be settled with an empty no-reply ACK.
    pub(crate) absorbed: Vec<ImMessage>,
}

struct CoalesceEntry {
    messages: Vec<ImMessage>,
    first_received: Instant,
    deadline: Instant,
    total_attachments: usize,
    has_real_text: bool,
    is_weixin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PendingMediaKey {
    /// `None` matches either private or group for `(chat_id, sender_id)`.
    is_group: Option<bool>,
    chat_id: String,
    sender_id: String,
}

#[derive(Debug, Clone, Copy)]
struct PendingMediaState {
    until: Instant,
    remaining: usize,
}

pub(crate) struct InboundCoalescer {
    entries: HashMap<CoalesceKey, CoalesceEntry>,
    pending_media: HashMap<PendingMediaKey, PendingMediaState>,
    bot_wide_pending: Option<PendingMediaState>,
}

impl InboundCoalescer {
    pub(crate) fn new() -> Self {
        Self {
            entries: HashMap::new(),
            pending_media: HashMap::new(),
            bot_wide_pending: None,
        }
    }

    /// Earliest deadline among all buffered entries, for exact `sleep_until`.
    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        self.entries.values().map(|e| e.deadline).min()
    }

    /// Record an in-flight media download notification and immediately extend
    /// any matching buffered burst's deadline (up to platform hard cap).
    pub(crate) fn note_media_pending(&mut self, signal: InboundMediaPending, now: Instant) {
        self.prune_expired_pending(now);
        let ttl = signal
            .ttl
            .clamp(MIN_MEDIA_PENDING_TTL, MAX_MEDIA_PENDING_TTL);
        let count = signal.count.clamp(1, MAX_COALESCE_ATTACHMENTS);

        let chat_id = signal
            .chat_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let sender_id = signal
            .sender_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let (Some(chat_id), Some(sender_id)) = (chat_id, sender_id) {
            let is_group = signal.source_type.map(|st| st == ImSourceType::Group);
            let until = now + ttl;
            let pending_key = PendingMediaKey {
                is_group,
                chat_id: chat_id.to_string(),
                sender_id: sender_id.to_string(),
            };
            self.pending_media
                .entry(pending_key)
                .and_modify(|existing| {
                    if until > existing.until {
                        existing.until = until;
                    }
                    existing.remaining = existing.remaining.max(count);
                })
                .or_insert(PendingMediaState {
                    until,
                    remaining: count,
                });

            for (key, entry) in &mut self.entries {
                if key.chat_id == chat_id
                    && key.sender_id == sender_id
                    && is_group.is_none_or(|g| g == key.is_group)
                {
                    let hard_cap =
                        entry.first_received + max_coalesce_wait_for_flag(entry.is_weixin);
                    let extended = until.min(hard_cap);
                    if extended > entry.deadline {
                        entry.deadline = extended;
                    }
                }
            }
            return;
        }

        // Bot-wide fallback for unknown OpenClaw plugins that invoke
        // `media.fetchRemoteMedia` / `media.saveMediaBuffer` without sender info.
        let bot_ttl = ttl.min(BOT_WIDE_MEDIA_PENDING_WINDOW);
        let until = now + bot_ttl;
        self.bot_wide_pending = Some(match self.bot_wide_pending {
            Some(existing) => PendingMediaState {
                until: existing.until.max(until),
                remaining: existing.remaining.max(count),
            },
            None => PendingMediaState {
                until,
                remaining: count,
            },
        });
        for entry in self.entries.values_mut() {
            let hard_cap = entry.first_received + max_coalesce_wait_for_flag(entry.is_weixin);
            let extended = until.min(hard_cap);
            if extended > entry.deadline {
                entry.deadline = extended;
            }
        }
    }

    /// Buffer an admitted message. Returns `Some(batch)` immediately only when
    /// the batch hits `MAX_COALESCE_MESSAGES` or `MAX_COALESCE_ATTACHMENTS`.
    pub(crate) fn push(&mut self, msg: ImMessage, now: Instant) -> Option<CoalescedBatch> {
        self.prune_expired_pending(now);
        let key = CoalesceKey::from_message(&msg);
        let msg_has_attachments = !msg.attachments.is_empty();
        let msg_has_real_text = message_has_real_text(&msg);
        let msg_is_album = msg.media_group_id.is_some();
        let is_weixin = is_weixin_platform(&msg.platform);
        let text_burst_window = base_text_burst_window(&msg.platform);
        let media_followup_window = base_media_followup_window(&msg.platform);
        let media_with_text_window = settle_after_media_with_text(&msg.platform);
        let media_slide_window = slide_after_media_window(&msg.platform);

        // Check whether a media download for this sender is in flight. When
        // attachments arrive, decrement the remaining count rather than wiping
        // the marker so a 2nd/3rd in-flight image still keeps the burst open.
        let active_pending_until = if msg_has_attachments {
            self.consume_pending_for(&key, msg.attachments.len(), now)
        } else {
            self.active_pending_until(&key, now)
        };

        let should_flush_now = {
            let entry = self.entries.entry(key.clone()).or_insert_with(|| CoalesceEntry {
                messages: Vec::new(),
                first_received: now,
                deadline: now,
                total_attachments: 0,
                has_real_text: false,
                is_weixin,
            });
            entry.is_weixin |= is_weixin;

            entry.total_attachments += msg.attachments.len();
            if msg_has_real_text {
                entry.has_real_text = true;
            }
            entry.messages.push(msg);

            let wait = if entry.messages.len() == 1 {
                if msg_is_album {
                    TELEGRAM_ALBUM_WINDOW.max(media_followup_window)
                } else if msg_has_attachments {
                    media_followup_window
                } else {
                    text_burst_window
                }
            } else if entry.has_real_text && entry.total_attachments > 0 {
                if msg_has_attachments {
                    // Text was already buffered and an image just landed: keep
                    // waiting for a potential second image instead of truncating
                    // to 700ms and splitting multi-image bursts.
                    media_with_text_window
                } else {
                    // Trailing text landed after media: settle quickly unless
                    // another media download is still flagged pending.
                    SETTLE_AFTER_TEXT_AND_MEDIA
                }
            } else if msg_has_attachments || msg_is_album {
                media_slide_window
            } else {
                text_burst_window
            };

            let hard_cap = entry.first_received + max_coalesce_wait_for_flag(entry.is_weixin);
            let mut target_deadline = (now + wait).min(hard_cap);
            if let Some(pending_until) = active_pending_until {
                target_deadline = target_deadline.max(pending_until.min(hard_cap));
            }
            // Never shorten an existing deadline unless both text & media are
            // present and no additional media download is flagged in flight.
            if entry.messages.len() == 1
                || (entry.has_real_text
                    && entry.total_attachments > 0
                    && active_pending_until.is_none())
            {
                entry.deadline = target_deadline;
            } else {
                entry.deadline = entry.deadline.max(target_deadline);
            }

            entry.messages.len() >= MAX_COALESCE_MESSAGES
                || entry.total_attachments >= MAX_COALESCE_ATTACHMENTS
        };

        if should_flush_now {
            self.flush_key(&key)
        } else {
            None
        }
    }

    /// Immediately flush any buffered burst for `key` (e.g. before dispatching
    /// a bypass management command from the same sender to preserve ordering).
    pub(crate) fn flush_key(&mut self, key: &CoalesceKey) -> Option<CoalescedBatch> {
        let entry = self.entries.remove(key)?;
        Some(merge_coalesced_messages(entry.messages))
    }

    /// Drain all entries whose deadline has elapsed at `now`, oldest first.
    pub(crate) fn drain_expired(&mut self, now: Instant) -> Vec<CoalescedBatch> {
        self.prune_expired_pending(now);
        let mut expired: Vec<(CoalesceKey, Instant)> = self
            .entries
            .iter()
            .filter(|(_, entry)| entry.deadline <= now)
            .map(|(key, entry)| (key.clone(), entry.first_received))
            .collect();
        expired.sort_by_key(|(_, first_received)| *first_received);

        let mut batches = Vec::with_capacity(expired.len());
        for (key, _) in expired {
            if let Some(entry) = self.entries.remove(&key) {
                batches.push(merge_coalesced_messages(entry.messages));
            }
        }
        batches
    }

    /// Drain every remaining buffered burst (used on channel shutdown so all
    /// `OpenClawReply` dispatches can be settled cleanly).
    pub(crate) fn drain_all(&mut self) -> Vec<CoalescedBatch> {
        let mut drained: Vec<(Instant, Vec<ImMessage>)> = self
            .entries
            .drain()
            .map(|(_, entry)| (entry.first_received, entry.messages))
            .collect();
        self.pending_media.clear();
        self.bot_wide_pending = None;
        drained.sort_by_key(|(first_received, _)| *first_received);
        drained
            .into_iter()
            .map(|(_, messages)| merge_coalesced_messages(messages))
            .collect()
    }

    fn prune_expired_pending(&mut self, now: Instant) {
        self.pending_media
            .retain(|_, state| state.until > now && state.remaining > 0);
        if self
            .bot_wide_pending
            .is_some_and(|state| state.until <= now || state.remaining == 0)
        {
            self.bot_wide_pending = None;
        }
    }

    fn consume_pending_for(
        &mut self,
        key: &CoalesceKey,
        landed_attachments: usize,
        now: Instant,
    ) -> Option<Instant> {
        let decrement = landed_attachments.max(1);
        self.pending_media.retain(|pending_key, state| {
            let matches = pending_key.chat_id == key.chat_id
                && pending_key.sender_id == key.sender_id
                && pending_key.is_group.is_none_or(|g| g == key.is_group);
            if matches {
                state.remaining = state.remaining.saturating_sub(decrement);
            }
            state.until > now && state.remaining > 0
        });
        if let Some(mut state) = self.bot_wide_pending {
            state.remaining = state.remaining.saturating_sub(decrement);
            self.bot_wide_pending = if state.until > now && state.remaining > 0 {
                Some(state)
            } else {
                None
            };
        }
        self.active_pending_until(key, now)
    }

    fn active_pending_until(&self, key: &CoalesceKey, now: Instant) -> Option<Instant> {
        let scoped = self
            .pending_media
            .iter()
            .filter(|(pending_key, state)| {
                state.until > now
                    && state.remaining > 0
                    && pending_key.chat_id == key.chat_id
                    && pending_key.sender_id == key.sender_id
                    && pending_key.is_group.is_none_or(|g| g == key.is_group)
            })
            .map(|(_, state)| state.until)
            .max();
        let bot_wide = self
            .bot_wide_pending
            .filter(|state| state.until > now && state.remaining > 0)
            .map(|state| state.until);
        match (scoped, bot_wide) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }
}

fn base_text_burst_window(platform: &ImPlatform) -> Duration {
    if is_weixin_platform(platform) {
        WEIXIN_TEXT_BURST_WINDOW
    } else {
        TEXT_BURST_WINDOW
    }
}

fn base_media_followup_window(platform: &ImPlatform) -> Duration {
    if is_weixin_platform(platform) {
        WEIXIN_MEDIA_FOLLOWUP_WINDOW
    } else {
        MEDIA_FOLLOWUP_WINDOW
    }
}

fn settle_after_media_with_text(platform: &ImPlatform) -> Duration {
    if is_weixin_platform(platform) {
        WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT
    } else {
        SLIDE_AFTER_MEDIA_WINDOW
    }
}

fn slide_after_media_window(platform: &ImPlatform) -> Duration {
    if is_weixin_platform(platform) {
        WEIXIN_MEDIA_FOLLOWUP_WINDOW
    } else {
        SLIDE_AFTER_MEDIA_WINDOW
    }
}

fn max_coalesce_wait_for_flag(is_weixin: bool) -> Duration {
    if is_weixin {
        WEIXIN_MAX_COALESCE_WAIT
    } else {
        MAX_COALESCE_WAIT
    }
}

struct QueuedSessionEntry {
    key: CoalesceKey,
    msg: ImMessage,
    last_updated: Instant,
    message_count: usize,
}

/// Secondary coalescing queue for ordinary IM messages that arrive while the
/// target `session_key` already has an active turn in flight.
///
/// Adjacent queued messages from the same `(is_group, chat_id, sender_id)` that
/// arrive within `QUEUED_COALESCE_WINDOW` are merged into one pending turn
/// before being dispatched to `/api/im/enqueue`. Absorbed `OpenClawReply`
/// messages are returned immediately so the caller settles them cleanly via
/// `complete_immediate_without_reply` while the latest `request_id` owns the
/// eventual reply.
pub(crate) struct BusySessionQueue {
    queues: HashMap<String, VecDeque<QueuedSessionEntry>>,
}

impl BusySessionQueue {
    pub(crate) fn new() -> Self {
        Self {
            queues: HashMap::new(),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.queues.is_empty()
    }

    pub(crate) fn has_pending(&self, session_key: &str) -> bool {
        self.queues
            .get(session_key)
            .is_some_and(|q| !q.is_empty())
    }

    pub(crate) fn session_keys(&self) -> Vec<String> {
        self.queues.keys().cloned().collect()
    }

    /// Enqueue a message for a busy `session_key`, coalescing it into the tail
    /// entry when the sender matches within `QUEUED_COALESCE_WINDOW` and caps
    /// allow. Returns any absorbed `OpenClawReply` stubs that must be settled
    /// immediately with an empty no-reply completion.
    pub(crate) fn enqueue(
        &mut self,
        session_key: String,
        msg: ImMessage,
        now: Instant,
    ) -> Vec<ImMessage> {
        let key = CoalesceKey::from_message(&msg);
        let queue = self.queues.entry(session_key).or_default();

        let can_merge_with_tail = queue.back().is_some_and(|tail| {
            tail.key == key
                && now.saturating_duration_since(tail.last_updated) <= QUEUED_COALESCE_WINDOW
                && tail.message_count < MAX_COALESCE_MESSAGES
                && tail.msg.attachments.len() + msg.attachments.len() <= MAX_COALESCE_ATTACHMENTS
        });

        if let Some(mut tail) = can_merge_with_tail.then(|| queue.pop_back()).flatten() {
            let merged = merge_coalesced_messages(vec![tail.msg, msg]);
            tail.msg = merged.primary;
            tail.last_updated = now;
            tail.message_count += 1;
            queue.push_back(tail);
            return merged.absorbed;
        }

        queue.push_back(QueuedSessionEntry {
            key,
            msg,
            last_updated: now,
            message_count: 1,
        });
        Vec::new()
    }

    /// Pop the next ready message for `session_key` once its in-flight turn
    /// completes.
    pub(crate) fn pop_ready(&mut self, session_key: &str) -> Option<ImMessage> {
        let msg = self
            .queues
            .get_mut(session_key)
            .and_then(VecDeque::pop_front)
            .map(|entry| entry.msg);
        if self.queues.get(session_key).is_some_and(VecDeque::is_empty) {
            self.queues.remove(session_key);
        }
        msg
    }

    /// Drain all queued messages across every session (used on shutdown or
    /// project switch so every pending `OpenClawReply` dispatch is settled).
    pub(crate) fn drain_all(&mut self) -> Vec<ImMessage> {
        let mut drained = Vec::new();
        for (_, mut queue) in self.queues.drain() {
            while let Some(entry) = queue.pop_front() {
                drained.push(entry.msg);
            }
        }
        drained
    }
}

/// Returns true when a message must execute immediately with 0ms coalescing
/// delay (management commands, plugin commands, QR bind codes, or replies to
/// pending approvals / AskUserQuestion prompts).
pub(crate) fn should_bypass_coalesce(
    msg: &ImMessage,
    is_plugin_command: bool,
    has_pending_approval_match: bool,
    has_pending_question_match: bool,
) -> bool {
    if !msg.attachments.is_empty() || msg.media_group_id.is_some() {
        return false;
    }
    if msg
        .access_admission
        .as_ref()
        .is_some_and(|admission| admission.existing_interaction.is_some())
    {
        return true;
    }
    if is_plugin_command || has_pending_approval_match || has_pending_question_match {
        return true;
    }
    let trimmed = msg.text.trim();
    if trimmed.is_empty() {
        return false;
    }
    if model_commands::management_command(trimmed).is_some() {
        return true;
    }
    let is_telegram_bind = trimmed.starts_with("/start BIND_");
    let is_non_telegram_bind =
        trimmed.starts_with("BIND_") && msg.platform != ImPlatform::Telegram;
    is_telegram_bind || is_non_telegram_bind
}

/// Returns true for platform-synthesized media-only placeholder captions (e.g.
/// WeChat `[图片]`, OpenClaw Lark `<media:image>`). Only applied when the
/// message itself carries attachments so a user literally typing `[图片]` in a
/// plain text message is never stripped.
pub(crate) fn is_media_placeholder_text(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "[图片]"
            | "[视频]"
            | "[文件]"
            | "[语音]"
            | "[语音消息]"
            | "[image]"
            | "[video]"
            | "[file]"
            | "[voice]"
            | "[audio]"
            | "<media:image>"
            | "<media:video>"
            | "<media:audio>"
            | "<media:document>"
            | "<media:file>"
            | "<media:sticker>"
    )
}

fn message_has_real_text(msg: &ImMessage) -> bool {
    let trimmed = msg.text.trim();
    if trimmed.is_empty() {
        return false;
    }
    !(is_media_placeholder_text(trimmed) && !msg.attachments.is_empty())
}

fn merge_admissions(messages: &[ImMessage]) -> Option<InputAdmission> {
    let mut any_admission = false;
    let mut sender_is_owner = false;
    let mut group_approved = false;
    let mut triggered = false;

    for msg in messages {
        if let Some(ref admission) = msg.access_admission {
            any_admission = true;
            sender_is_owner |= admission.sender_is_owner;
            group_approved |= admission.group_approved;
            triggered |= admission.triggered;
        }
    }

    if any_admission {
        Some(InputAdmission {
            sender_is_owner,
            group_approved,
            triggered,
            existing_interaction: None,
        })
    } else {
        None
    }
}

/// Merge one or more coalesced messages from the same `(source_type, chat_id, sender_id)`
/// into a single primary `ImMessage` plus any absorbed `OpenClawReply` messages
/// that require immediate no-reply settlement.
pub(crate) fn merge_coalesced_messages(mut messages: Vec<ImMessage>) -> CoalescedBatch {
    debug_assert!(!messages.is_empty());
    if messages.len() == 1 {
        let mut single = messages.remove(0);
        single.media_group_id = None;
        return CoalescedBatch {
            primary: single,
            absorbed: Vec::new(),
        };
    }

    // Preserve numeric message_id ordering for homogeneous Telegram albums.
    let shared_album_id = messages[0].media_group_id.as_deref();
    if shared_album_id.is_some()
        && messages
            .iter()
            .all(|m| m.media_group_id.as_deref() == shared_album_id)
    {
        messages.sort_by_key(|m| m.message_id.parse::<i64>().unwrap_or(0));
    }

    let parts: Vec<ImSourcePart> = messages
        .iter()
        .flat_map(|message| {
            if message.source_metadata.parts.is_empty() {
                vec![ImSourcePart::from_message(message)]
            } else {
                message.source_metadata.parts.clone()
            }
        })
        .collect();

    let merged_admission = merge_admissions(&messages);
    let merged_is_mention = messages.iter().any(|m| m.is_mention);
    let merged_reply_to_bot = messages.iter().any(|m| m.reply_to_bot);
    let merged_mentions_self = messages
        .iter()
        .any(|m| m.source_metadata.mentions_self == Some(true));
    let merged_reply_to_self = messages
        .iter()
        .any(|m| m.source_metadata.reply_to_self == Some(true));

    // For OpenClaw reply protocol, let the LATEST message own the active
    // request_id (ensuring WeChat uses the freshest context_token and card/reply
    // channels anchor on the final item), and settle all earlier request_ids
    // immediately with empty no-reply completions.
    let latest_openclaw_idx = messages.iter().rposition(|m| {
        m.delivery_protocol == Some(ImDeliveryProtocol::OpenClawReply) && !m.request_id.is_empty()
    });
    let primary_openclaw_request_id = latest_openclaw_idx.map(|idx| messages[idx].request_id.clone());

    let mut absorbed: Vec<ImMessage> = Vec::new();
    if let Some(ref primary_req_id) = primary_openclaw_request_id {
        for msg in &messages {
            if msg.delivery_protocol == Some(ImDeliveryProtocol::OpenClawReply)
                && !msg.request_id.is_empty()
                && &msg.request_id != primary_req_id
            {
                let mut stub = msg.clone();
                // Avoid duplicating attachment bytes in absorbed settlement stubs.
                stub.attachments.clear();
                absorbed.push(stub);
            }
        }
    }

    let has_any_attachments = messages.iter().any(|m| !m.attachments.is_empty());
    let mut text_segments: Vec<String> = Vec::new();
    for msg in &messages {
        let trimmed = msg.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if has_any_attachments && !msg.attachments.is_empty() && is_media_placeholder_text(trimmed)
        {
            continue;
        }
        text_segments.push(trimmed.to_string());
    }
    let merged_text = text_segments.join("\n");

    let mut base = messages.remove(0);
    for msg in messages {
        base.attachments.extend(msg.attachments);
        if base.reply_to_body.is_none() {
            base.reply_to_body = msg.reply_to_body;
        }
        if base.group_system_prompt.is_none() {
            base.group_system_prompt = msg.group_system_prompt;
        }
        if base.hint_group_name.is_none() {
            base.hint_group_name = msg.hint_group_name;
        }
        if base.sender_name.is_none() {
            base.sender_name = msg.sender_name;
        }
    }

    base.text = merged_text;
    base.media_group_id = None;
    base.is_mention = merged_is_mention;
    base.reply_to_bot = merged_reply_to_bot;
    base.access_admission = merged_admission;

    if let Some(req_id) = primary_openclaw_request_id {
        base.request_id = req_id;
        base.delivery_protocol = Some(ImDeliveryProtocol::OpenClawReply);
    }

    if parts.len() > 1 {
        base.source_metadata.platform_message_id = None;
        base.source_metadata.sent_at = None;
        base.source_metadata.parts = parts;
        if merged_mentions_self {
            base.source_metadata.mentions_self = Some(true);
        }
        if merged_reply_to_self {
            base.source_metadata.reply_to_self = Some(true);
        }
        // Reproject every attachment after merging, not only the first message.
        if let Some(data) = base.source_metadata.context_data.as_mut() {
            data["attachments"] = serde_json::json!([]);
        }
    }

    CoalescedBatch {
        primary: base,
        absorbed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::access::ExistingInteraction;
    use crate::im::types::{ImAttachment, ImAttachmentType, ImSourceMetadata};

    fn make_msg(
        platform: ImPlatform,
        source_type: ImSourceType,
        chat_id: &str,
        sender_id: &str,
        message_id: &str,
        text: &str,
        images: usize,
        openclaw_req_id: Option<&str>,
    ) -> ImMessage {
        let attachments = (0..images)
            .map(|idx| ImAttachment {
                file_name: format!("img-{message_id}-{idx}.png"),
                mime_type: "image/png".into(),
                data: vec![idx as u8 + 1],
                attachment_type: ImAttachmentType::Image,
            })
            .collect();
        ImMessage {
            access_admission: Some(InputAdmission {
                sender_is_owner: true,
                group_approved: true,
                triggered: source_type == ImSourceType::Private,
                existing_interaction: None,
            }),
            source_metadata: ImSourceMetadata {
                platform_message_id: Some(message_id.into()),
                sent_at: chrono::DateTime::from_timestamp(1_700_000_000, 0),
                context_data: Some(serde_json::json!({"attachments": ["old"]})),
                ..Default::default()
            },
            chat_id: chat_id.into(),
            message_id: message_id.into(),
            text: text.into(),
            sender_id: sender_id.into(),
            sender_name: Some("Tester".into()),
            account_id: None,
            source_type,
            platform,
            timestamp: chrono::Utc::now(),
            attachments,
            media_group_id: None,
            is_mention: false,
            reply_to_bot: false,
            hint_group_name: None,
            reply_to_body: None,
            group_system_prompt: None,
            request_id: openclaw_req_id.unwrap_or("").into(),
            delivery_protocol: openclaw_req_id.map(|_| ImDeliveryProtocol::OpenClawReply),
        }
    }

    #[test]
    fn weixin_text_then_slow_image_with_media_pending_coalesces_and_settles_absorbed() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        // t=0ms: text arrives from WeChat
        let text_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-1",
            "帮我看下这张截图里的问题",
            0,
            Some("req-text"),
        );
        assert!(coalescer.push(text_msg, t0).is_none());

        // t=970ms: WeChat plugin receives the paired image and starts CDN download (~2.1s)
        let t_pending = t0 + Duration::from_millis(970);
        coalescer.note_media_pending(
            InboundMediaPending::scoped(ImSourceType::Private, "wx-user-1", "wx-user-1"),
            t_pending,
        );

        // t=2000ms: past the 1500ms plain-text window, but extended by media-in-flight
        assert!(coalescer
            .drain_expired(t0 + Duration::from_millis(2000))
            .is_empty());

        // t=3050ms: image finishes downloading and arrives at Rust with placeholder "[图片]"
        let t_img = t0 + Duration::from_millis(3050);
        let img_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-2",
            "[图片]",
            1,
            Some("req-img"),
        );
        assert!(coalescer.push(img_msg, t_img).is_none());

        // Waits WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT in case a 2nd image follows
        assert!(coalescer
            .drain_expired(t_img + SETTLE_AFTER_TEXT_AND_MEDIA)
            .is_empty());
        let batches = coalescer.drain_expired(t_img + WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT);
        assert_eq!(batches.len(), 1);
        let batch = &batches[0];
        assert_eq!(batch.primary.text, "帮我看下这张截图里的问题");
        assert_eq!(batch.primary.attachments.len(), 1);
        // Latest OpenClaw request_id owns the final reply (fresh context_token)
        assert_eq!(batch.primary.request_id, "req-img");
        assert_eq!(
            batch.primary.delivery_protocol,
            Some(ImDeliveryProtocol::OpenClawReply)
        );
        // Earlier request_id is returned for immediate no-reply settlement
        assert_eq!(batch.absorbed.len(), 1);
        assert_eq!(batch.absorbed[0].request_id, "req-text");
        // Parts preserve both source messages so downstream marks aggregation="batch"
        assert_eq!(batch.primary.source_metadata.parts.len(), 2);
        assert_eq!(
            batch.primary.source_metadata.parts[0].event_id,
            "req-text"
        );
        assert_eq!(batch.primary.source_metadata.parts[1].event_id, "req-img");
        assert_eq!(
            batch.primary.source_metadata.context_data.as_ref().unwrap()["attachments"],
            serde_json::json!([])
        );
    }

    #[test]
    fn plain_text_without_media_flushes_at_short_burst_window() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let text_msg = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "ou-user-1",
            "ou-user-1",
            "fs-1",
            "你好",
            0,
            None,
        );
        assert!(coalescer.push(text_msg, t0).is_none());
        assert!(coalescer
            .drain_expired(t0 + TEXT_BURST_WINDOW - Duration::from_millis(1))
            .is_empty());
        let batches = coalescer.drain_expired(t0 + TEXT_BURST_WINDOW);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "你好");
        assert!(batches[0].absorbed.is_empty());
    }

    #[test]
    fn weixin_text_then_slow_image_3400ms_without_media_pending_coalesces_and_settles_fast() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        // Exact reproduction of real WeChat CDN upload skew: text arrives at t=0,
        // image arrives 3.38s later without any prior InboundMediaPending hint.
        let text_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-text",
            "看下这张图",
            0,
            Some("req-text"),
        );
        assert!(coalescer.push(text_msg, t0).is_none());

        // Still buffered at t=3300ms (within WEIXIN_TEXT_BURST_WINDOW = 6500ms)
        assert!(coalescer
            .drain_expired(t0 + Duration::from_millis(3300))
            .is_empty());

        let t_img = t0 + Duration::from_millis(3380);
        let img_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-img",
            "[图片]",
            1,
            Some("req-img"),
        );
        assert!(coalescer.push(img_msg, t_img).is_none());

        // Once text + image 1 are present, keeps WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT
        // open so a second serially uploaded image is not split into another turn.
        assert!(coalescer
            .drain_expired(t_img + SETTLE_AFTER_TEXT_AND_MEDIA)
            .is_empty());
        let batches = coalescer.drain_expired(t_img + WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "看下这张图");
        assert_eq!(batches[0].primary.attachments.len(), 1);
        assert_eq!(batches[0].primary.request_id, "req-img");
        assert_eq!(batches[0].absorbed.len(), 1);
        assert_eq!(batches[0].absorbed[0].request_id, "req-text");
    }

    #[test]
    fn weixin_plain_text_flushes_at_adaptive_window() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let text_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-1",
            "你好",
            0,
            Some("req-1"),
        );
        assert!(coalescer.push(text_msg, t0).is_none());
        assert!(coalescer
            .drain_expired(t0 + WEIXIN_TEXT_BURST_WINDOW - Duration::from_millis(1))
            .is_empty());
        let batches = coalescer.drain_expired(t0 + WEIXIN_TEXT_BURST_WINDOW);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "你好");
        assert!(batches[0].absorbed.is_empty());
    }

    #[test]
    fn weixin_image_first_then_delayed_text_coalesces_and_settles_fast() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let img_msg = make_msg(
            ImPlatform::OpenClaw("weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-img",
            "[图片]",
            1,
            Some("req-img"),
        );
        assert!(coalescer.push(img_msg, t0).is_none());
        let t_text = t0 + Duration::from_millis(3400);
        let text_msg = make_msg(
            ImPlatform::OpenClaw("weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-text",
            "帮我解释这张图",
            0,
            Some("req-text"),
        );
        assert!(coalescer.push(text_msg, t_text).is_none());
        let batches = coalescer.drain_expired(t_text + SETTLE_AFTER_TEXT_AND_MEDIA);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "帮我解释这张图");
        assert_eq!(batches[0].primary.attachments.len(), 1);
        assert_eq!(batches[0].primary.request_id, "req-text");
        assert_eq!(batches[0].absorbed.len(), 1);
        assert_eq!(batches[0].absorbed[0].request_id, "req-img");
    }

    #[test]
    fn image_first_then_text_coalesces_cleanly() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let img = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "chat-1",
            "ou-1",
            "m1",
            "",
            1,
            None,
        );
        let txt = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "chat-1",
            "ou-1",
            "m2",
            "上面这张图请帮我转成表格",
            0,
            None,
        );
        assert!(coalescer.push(img, t0).is_none());
        assert!(coalescer
            .push(txt, t0 + Duration::from_millis(900))
            .is_none());
        let batches = coalescer
            .drain_expired(t0 + Duration::from_millis(900) + SETTLE_AFTER_TEXT_AND_MEDIA);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "上面这张图请帮我转成表格");
        assert_eq!(batches[0].primary.attachments.len(), 1);
        assert_eq!(batches[0].primary.source_metadata.parts.len(), 2);
    }

    #[test]
    fn media_pending_before_text_arrives_handles_reverse_race() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        // Image download begins BEFORE text reaches Rust
        coalescer.note_media_pending(
            InboundMediaPending::scoped(ImSourceType::Private, "c1", "u1"),
            t0,
        );
        let text = make_msg(
            ImPlatform::OpenClaw("openclaw-lark".into()),
            ImSourceType::Private,
            "c1",
            "u1",
            "m-text",
            "分析这张图",
            0,
            Some("req-1"),
        );
        assert!(coalescer
            .push(text, t0 + Duration::from_millis(200))
            .is_none());
        // Still buffered at t=2500ms because media download was flagged pending
        assert!(coalescer
            .drain_expired(t0 + Duration::from_millis(2500))
            .is_empty());
        let img = make_msg(
            ImPlatform::OpenClaw("openclaw-lark".into()),
            ImSourceType::Private,
            "c1",
            "u1",
            "m-img",
            "<media:image>",
            1,
            Some("req-2"),
        );
        let t_img = t0 + Duration::from_millis(3200);
        assert!(coalescer.push(img, t_img).is_none());
        // Keeps SLIDE_AFTER_MEDIA_WINDOW open so a second image in the burst can land
        assert!(coalescer
            .drain_expired(t_img + SETTLE_AFTER_TEXT_AND_MEDIA)
            .is_empty());
        let batches = coalescer.drain_expired(t_img + SLIDE_AFTER_MEDIA_WINDOW);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "分析这张图");
        assert_eq!(batches[0].primary.attachments.len(), 1);
        assert_eq!(batches[0].primary.request_id, "req-2");
        assert_eq!(batches[0].absorbed.len(), 1);
        assert_eq!(batches[0].absorbed[0].request_id, "req-1");
    }

    #[test]
    fn group_chat_isolates_different_senders_and_preserves_mention_trigger_for_same_sender() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        let mut alice_text = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "group-1",
            "alice",
            "m1",
            "@bot 看图",
            0,
            None,
        );
        alice_text.is_mention = true;
        alice_text.access_admission.as_mut().unwrap().triggered = true;

        let alice_img = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "group-1",
            "alice",
            "m2",
            "",
            1,
            None,
        );
        // Bob's message in the same group must NEVER merge with Alice's
        let bob_text = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "group-1",
            "bob",
            "m3",
            "路过说一句",
            0,
            None,
        );

        assert!(coalescer.push(alice_text, t0).is_none());
        assert!(coalescer
            .push(bob_text, t0 + Duration::from_millis(100))
            .is_none());
        assert!(coalescer
            .push(alice_img, t0 + Duration::from_millis(400))
            .is_none());

        let batches = coalescer.drain_expired(t0 + Duration::from_secs(3));
        assert_eq!(batches.len(), 2);
        let alice = batches
            .iter()
            .find(|b| b.primary.sender_id == "alice")
            .unwrap();
        let bob = batches
            .iter()
            .find(|b| b.primary.sender_id == "bob")
            .unwrap();
        assert_eq!(alice.primary.text, "@bot 看图");
        assert_eq!(alice.primary.attachments.len(), 1);
        assert!(alice.primary.is_mention);
        assert!(alice.primary.access_admission.as_ref().unwrap().triggered);
        assert_eq!(bob.primary.text, "路过说一句");
        assert!(bob.primary.attachments.is_empty());
        assert!(!bob.primary.access_admission.as_ref().unwrap().triggered);
    }

    #[test]
    fn commands_bind_and_pending_interactions_bypass_coalesce() {
        let cmd = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "u1",
            "u1",
            "1",
            "/status",
            0,
            Some("r1"),
        );
        assert!(should_bypass_coalesce(&cmd, false, false, false));

        let bind = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "u1",
            "u1",
            "2",
            "BIND_12345678",
            0,
            None,
        );
        assert!(should_bypass_coalesce(&bind, false, false, false));

        let mut interaction = make_msg(
            ImPlatform::Telegram,
            ImSourceType::Private,
            "u1",
            "u1",
            "3",
            "允许",
            0,
            None,
        );
        interaction
            .access_admission
            .as_mut()
            .unwrap()
            .existing_interaction = Some(ExistingInteraction::Approval("req-a".into()));
        assert!(should_bypass_coalesce(&interaction, false, false, false));

        let ordinary = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "u1",
            "u1",
            "4",
            "普通文字消息",
            0,
            Some("r4"),
        );
        assert!(!should_bypass_coalesce(&ordinary, false, false, false));
    }

    #[test]
    fn literal_placeholder_text_without_attachments_is_preserved() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let literal = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "u1",
            "u1",
            "1",
            "[图片]",
            0,
            Some("r1"),
        );
        let follow = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "u1",
            "u1",
            "2",
            "帮我把上面这个字样去掉",
            0,
            Some("r2"),
        );
        coalescer.push(literal, t0);
        coalescer.push(follow, t0 + Duration::from_millis(200));
        let batches = coalescer.drain_expired(
            t0 + Duration::from_millis(200) + WEIXIN_TEXT_BURST_WINDOW,
        );
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "[图片]\n帮我把上面这个字样去掉");
    }

    #[test]
    fn hitting_attachment_cap_flushes_immediately_and_enforces_hard_wait_cap() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        // Attachment cap immediate flush
        for idx in 0..MAX_COALESCE_ATTACHMENTS {
            let m = make_msg(
                ImPlatform::OpenClaw("qqbot".into()),
                ImSourceType::Private,
                "c1",
                "u1",
                &format!("m-{idx}"),
                "",
                1,
                Some(&format!("r-{idx}")),
            );
            let res = coalescer.push(m, t0 + Duration::from_millis(idx as u64 * 100));
            if idx + 1 < MAX_COALESCE_ATTACHMENTS {
                assert!(res.is_none());
            } else {
                let batch = res.expect("must flush immediately at attachment cap");
                assert_eq!(batch.primary.attachments.len(), MAX_COALESCE_ATTACHMENTS);
                assert_eq!(batch.absorbed.len(), MAX_COALESCE_ATTACHMENTS - 1);
                assert_eq!(
                    batch.primary.request_id,
                    format!("r-{}", MAX_COALESCE_ATTACHMENTS - 1)
                );
            }
        }

        // Hard wait cap prevents infinite extension via repeated media-pending signals
        let m = make_msg(
            ImPlatform::OpenClaw("wecom".into()),
            ImSourceType::Private,
            "c2",
            "u2",
            "m-cap",
            "文字",
            0,
            Some("r-cap"),
        );
        coalescer.push(m, t0);
        for sec in 1..=12 {
            coalescer.note_media_pending(
                InboundMediaPending::scoped(ImSourceType::Private, "c2", "u2"),
                t0 + Duration::from_secs(sec),
            );
        }
        assert_eq!(
            coalescer.next_deadline(),
            Some(t0 + MAX_COALESCE_WAIT)
        );
    }

    #[test]
    fn bot_wide_media_pending_extends_existing_burst_conservatively() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();
        let m = make_msg(
            ImPlatform::OpenClaw("wecom".into()),
            ImSourceType::Private,
            "c1",
            "u1",
            "m1",
            "帮我看下企微图",
            0,
            Some("r1"),
        );
        coalescer.push(m, t0);
        coalescer.note_media_pending(
            InboundMediaPending {
                source_type: None,
                chat_id: None,
                sender_id: None,
                ttl: Duration::from_secs(6),
                count: 1,
            },
            t0 + Duration::from_millis(1000),
        );
        // Extended by BOT_WIDE_MEDIA_PENDING_WINDOW (2500ms) from t=1000ms → t=3500ms
        assert!(coalescer
            .drain_expired(t0 + Duration::from_millis(3400))
            .is_empty());
        let batches = coalescer.drain_expired(t0 + Duration::from_millis(3500));
        assert_eq!(batches.len(), 1);
    }

    #[test]
    fn busy_session_queue_coalesces_same_sender_text_and_media_and_returns_absorbed() {
        let mut queue = BusySessionQueue::new();
        let t0 = Instant::now();
        let session_key = "im:openclaw-weixin:private:wx-user-1".to_string();

        let text_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "m-text",
            "上一轮跑完后帮我看这张图",
            0,
            Some("req-q1"),
        );
        let absorbed1 = queue.enqueue(session_key.clone(), text_msg, t0);
        assert!(absorbed1.is_empty());
        assert!(queue.has_pending(&session_key));

        // 6 seconds later (past initial coalesce window), image arrives while session is still busy
        let img_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "m-img",
            "[图片]",
            1,
            Some("req-q2"),
        );
        let absorbed2 = queue.enqueue(session_key.clone(), img_msg, t0 + Duration::from_secs(6));
        assert_eq!(absorbed2.len(), 1);
        assert_eq!(absorbed2[0].request_id, "req-q1");

        let ready = queue.pop_ready(&session_key).expect("merged message ready");
        assert_eq!(ready.text, "上一轮跑完后帮我看这张图");
        assert_eq!(ready.attachments.len(), 1);
        assert_eq!(ready.request_id, "req-q2");
        assert_eq!(ready.source_metadata.parts.len(), 2);
        assert!(!queue.has_pending(&session_key));
        assert!(queue.is_empty());
    }

    #[test]
    fn busy_session_queue_isolates_different_senders_and_respects_window_and_drain() {
        let mut queue = BusySessionQueue::new();
        let t0 = Instant::now();
        let session_key = "im:feishu:group:g1".to_string();

        let alice = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "g1",
            "alice",
            "m1",
            "alice text",
            0,
            None,
        );
        let bob = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "g1",
            "bob",
            "m2",
            "bob text",
            0,
            None,
        );
        let bob_late = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Group,
            "g1",
            "bob",
            "m3",
            "bob after window",
            0,
            None,
        );

        assert!(queue.enqueue(session_key.clone(), alice, t0).is_empty());
        assert!(queue
            .enqueue(session_key.clone(), bob, t0 + Duration::from_secs(1))
            .is_empty());
        assert!(queue
            .enqueue(
                session_key.clone(),
                bob_late,
                t0 + Duration::from_secs(1) + QUEUED_COALESCE_WINDOW + Duration::from_secs(1),
            )
            .is_empty());

        let first = queue.pop_ready(&session_key).unwrap();
        assert_eq!(first.sender_id, "alice");
        let drained = queue.drain_all();
        assert_eq!(drained.len(), 2);
        assert_eq!(drained[0].text, "bob text");
        assert_eq!(drained[1].text, "bob after window");
        assert!(queue.is_empty());
    }

    #[test]
    fn weixin_text_plus_two_serially_uploaded_images_coalesce_into_single_turn() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        // Exact reproduction of real WeChat multi-image burst timing:
        // text at t=0, image 1 at t=5.8s, image 2 at t=11.3s.
        let text_msg = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-text",
            "帮我看下这两张截图",
            0,
            Some("req-text"),
        );
        assert!(coalescer.push(text_msg, t0).is_none());

        // Still buffered at t=5.8s (within WEIXIN_TEXT_BURST_WINDOW = 6500ms)
        let t_img1 = t0 + Duration::from_millis(5835);
        assert!(coalescer.drain_expired(t_img1).is_empty());
        let img1 = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-img-1",
            "[图片]",
            1,
            Some("req-img-1"),
        );
        assert!(coalescer.push(img1, t_img1).is_none());

        // Image 2 lands 5.47s after image 1 (t=11.3s > 10s non-WeChat cap)
        let t_img2 = t_img1 + Duration::from_millis(5469);
        assert!(coalescer.drain_expired(t_img2).is_empty());
        let img2 = make_msg(
            ImPlatform::OpenClaw("openclaw-weixin".into()),
            ImSourceType::Private,
            "wx-user-1",
            "wx-user-1",
            "wx-img-2",
            "[图片]",
            1,
            Some("req-img-2"),
        );
        assert!(coalescer.push(img2, t_img2).is_none());

        let batches = coalescer.drain_expired(t_img2 + WEIXIN_SETTLE_AFTER_MEDIA_WITH_TEXT);
        assert_eq!(batches.len(), 1);
        let batch = &batches[0];
        assert_eq!(batch.primary.text, "帮我看下这两张截图");
        assert_eq!(batch.primary.attachments.len(), 2);
        assert_eq!(batch.primary.request_id, "req-img-2");
        assert_eq!(batch.absorbed.len(), 2);
        assert_eq!(batch.absorbed[0].request_id, "req-text");
        assert_eq!(batch.absorbed[1].request_id, "req-img-1");
        assert_eq!(batch.primary.source_metadata.parts.len(), 3);
    }

    #[test]
    fn multi_image_media_pending_count_preserves_window_for_second_image() {
        let mut coalescer = InboundCoalescer::new();
        let t0 = Instant::now();

        let text_msg = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "chat-multi",
            "ou-multi",
            "m-text",
            "对比两张图",
            0,
            None,
        );
        assert!(coalescer.push(text_msg, t0).is_none());

        // Two images are downloading concurrently (count = 2)
        let t_pending = t0 + Duration::from_millis(300);
        coalescer.note_media_pending(
            InboundMediaPending::scoped_with_count(
                ImSourceType::Private,
                "chat-multi",
                "ou-multi",
                2,
            ),
            t_pending,
        );

        // Image 1 lands at t=1.2s — remaining count drops 2 -> 1 so pending stays active
        let t_img1 = t0 + Duration::from_millis(1200);
        let img1 = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "chat-multi",
            "ou-multi",
            "m-img1",
            "",
            1,
            None,
        );
        assert!(coalescer.push(img1, t_img1).is_none());

        // Still buffered past SLIDE_AFTER_MEDIA_WINDOW because image 2 is still pending
        let t_img2 = t0 + Duration::from_millis(4500);
        assert!(coalescer.drain_expired(t_img2).is_empty());
        let img2 = make_msg(
            ImPlatform::Feishu,
            ImSourceType::Private,
            "chat-multi",
            "ou-multi",
            "m-img2",
            "",
            1,
            None,
        );
        assert!(coalescer.push(img2, t_img2).is_none());

        let batches = coalescer.drain_expired(t_img2 + SLIDE_AFTER_MEDIA_WINDOW);
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].primary.text, "对比两张图");
        assert_eq!(batches[0].primary.attachments.len(), 2);
    }
}
