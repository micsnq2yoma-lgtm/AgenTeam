//! Task-owned notification policy and durable delivery records. No business
//! scheduling or Session configuration is owned here.
use super::*;
use crate::im::channel_messaging::configured_channels;

pub const VERSION: u32 = 1;
pub const MAX_PENDING: usize = 32;
pub const MAX_RETAINED: usize = 32;
pub const MAX_TEXT_BYTES: usize = 64 * 1024;
pub const DEFAULT_EVENTS: &[&str] = &["execution", "done", "blocked", "endCondition"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationRef {
    pub channel_id: String,
    pub session_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "scope", rename_all = "kebab-case", deny_unknown_fields)]
pub enum RecentPrivate {
    Channel {
        #[serde(rename = "channelId")]
        channel_id: String,
    },
    Agent {
        #[serde(rename = "agentId")]
        agent_id: String,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    try_from = "serde_json::Value"
)]
pub enum NotificationTarget {
    #[default]
    Off,
    Conversation {
        #[serde(flatten)]
        address: ConversationRef,
    },
    RecentPrivate {
        #[serde(flatten)]
        target: RecentPrivate,
    },
    /// A desktop chat Session (not an IM conversation). The `im` slot of the
    /// notification config is the single "chat target"; this variant keeps one
    /// target, one parser and one exclusivity rule instead of a parallel field.
    /// It can only be chosen while creating a Task, from a host-verified source
    /// Session, so a Task can never push into an arbitrary Session.
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    /// Input convenience, resolved before TaskStore publication.
    Current,
}

impl TryFrom<serde_json::Value> for NotificationTarget {
    type Error = String;
    fn try_from(value: serde_json::Value) -> Result<Self, String> {
        let object = value
            .as_object()
            .ok_or("Notification target must be an object")?;
        let field = |name: &str| {
            value
                .get(name)
                .and_then(|v| v.as_str())
                .filter(|v| !v.trim().is_empty())
                .map(str::to_string)
                .ok_or_else(|| format!("Notification target requires {name}"))
        };
        let (target, keys): (Self, &[&str]) = match field("type")?.as_str() {
            "off" => (Self::Off, &["type"]),
            "current" => (Self::Current, &["type"]),
            "session" => (
                Self::Session {
                    session_id: field("sessionId")?,
                },
                &["type", "sessionId"],
            ),
            "conversation" => (
                Self::Conversation {
                    address: ConversationRef {
                        channel_id: field("channelId")?,
                        session_key: field("sessionKey")?,
                    },
                },
                &["type", "channelId", "sessionKey"],
            ),
            "recent-private" => match field("scope")?.as_str() {
                "channel" => (
                    Self::RecentPrivate {
                        target: RecentPrivate::Channel {
                            channel_id: field("channelId")?,
                        },
                    },
                    &["type", "scope", "channelId"],
                ),
                "agent" => (
                    Self::RecentPrivate {
                        target: RecentPrivate::Agent {
                            agent_id: field("agentId")?,
                        },
                    },
                    &["type", "scope", "agentId"],
                ),
                _ => return Err("Unknown recent-private scope".into()),
            },
            _ => return Err("Unknown notification target type".into()),
        };
        if object.keys().any(|key| !keys.contains(&key.as_str())) {
            return Err("Unexpected notification target field".into());
        }
        Ok(target)
    }
}

/// What to do with a Session-targeted delivery. Pure so the decision table is
/// testable without a running app; the caller supplies the two facts it
/// verified (durable existence, and a live Sidecar owned by someone).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionVerdict {
    Deliver,
    /// The user turned push-back off in `config.json`. Final for this delivery.
    Disabled,
    /// The chat was deleted. Final: nothing to push into.
    Gone,
    /// The chat exists but no process is running (closed). Not woken.
    Inactive,
}

pub fn session_verdict(enabled: bool, exists: bool, live: bool) -> SessionVerdict {
    match (enabled, exists, live) {
        (false, _, _) => SessionVerdict::Disabled,
        (true, false, _) => SessionVerdict::Gone,
        (true, true, false) => SessionVerdict::Inactive,
        (true, true, true) => SessionVerdict::Deliver,
    }
}

/// `taskResultPushBack` in config.json; on unless the user turned it off. Read
/// only: nothing in the Task system writes the file, so the config-writer rules
/// (re-read under lock, merge) do not apply here.
pub fn push_back_enabled_in(config: &serde_json::Value) -> bool {
    config
        .get("taskResultPushBack")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true)
}

pub fn push_back_enabled() -> bool {
    crate::app_dirs::agenteam_data_dir()
        .map(|dir| dir.join("config.json"))
        .and_then(|path| crate::config_io::read_config_json(&path).ok())
        .is_none_or(|config| push_back_enabled_in(&config))
}

/// Events a Session-targeted Task reports by default: the end of the work, not
/// every round of it, so a push costs one reply per Task.
pub const SESSION_DEFAULT_EVENTS: &[&str] = &["done", "blocked"];

#[derive(Debug, Clone, Default)]
pub struct CreationContext {
    pub conversation: Option<ConversationRef>,
    /// The desktop Session that is creating the Task, verified by the host.
    pub session: Option<String>,
    /// Set by TaskApplication from the Task's execution mode. Only one-shot
    /// Tasks default to a Session target; schedules never wake a chat by default.
    pub run_once: bool,
    pub parent_policy: Option<NotificationConfig>,
    pub allowed_channels: Option<Vec<String>>,
}

impl CreationContext {
    /// A verified parent execution already owns its recipient authority. Only
    /// a newly selected destination is constrained by the executing Agent.
    pub fn selection_scope(&self, policy: &NotificationConfig) -> Option<&[String]> {
        if self.parent_policy.is_some() && policy.source.as_deref() == Some("parent-task") {
            None
        } else {
            self.allowed_channels.as_deref()
        }
    }
}

/// Legacy migration is intentionally configuration-only: offline channels still
/// have an identity. Ambiguous/deleted owners remain visible diagnostics.
pub fn migrate_legacy(config: NotificationConfig) -> NotificationConfig {
    if config.version == Some(VERSION) {
        return config;
    }
    if config.bot_channel_id.as_deref().is_none_or(str::is_empty) {
        migrate_legacy_with_channels(config, &[])
    } else {
        migrate_legacy_with_channels(config, &configured_channels())
    }
}

fn migrate_legacy_with_channels(
    mut config: NotificationConfig,
    channels: &[crate::im::channel_messaging::ChannelCapability],
) -> NotificationConfig {
    config.error = None;
    config.channel_owner = None;
    config.im = Some(match config.bot_channel_id.as_deref() {
        None | Some("") => NotificationTarget::Off,
        Some(id) => {
            let matches: Vec<_> = channels.iter().filter(|c| c.id == id).collect();
            if matches.len() != 1 {
                config.error = Some(format!("Legacy notification channel {id} is missing or ambiguous; select a destination."));
                NotificationTarget::Off
            } else if let Some(agent_id) = &matches[0].agent_id {
                NotificationTarget::RecentPrivate {
                    target: RecentPrivate::Agent {
                        agent_id: agent_id.clone(),
                    },
                }
            } else {
                NotificationTarget::RecentPrivate {
                    target: RecentPrivate::Channel {
                        channel_id: id.into(),
                    },
                }
            }
        }
    });
    let events = config
        .events
        .get_or_insert_with(|| vec!["done".into(), "blocked".into(), "endCondition".into()]);
    if !events.iter().any(|e| e == "execution") {
        events.push("execution".into());
    }
    config.version = Some(VERSION);
    config.source = Some("legacy".into());
    config.bot_channel_id = None;
    config.bot_thread = None;
    config
}

pub fn normalize_create(
    input: Option<NotificationConfig>,
    context: &CreationContext,
) -> Result<NotificationConfig, String> {
    let mut config = input.unwrap_or_else(|| NotificationConfig {
        desktop_explicit: false,
        ..Default::default()
    });
    if config.version.is_some_and(|v| v != VERSION) {
        return Err("Unsupported notification version".into());
    }
    let legacy = config.bot_channel_id.is_some() || config.bot_thread.is_some();
    if legacy && config.im.is_some() {
        return Err("Do not mix notification.im and legacy bot fields".into());
    }
    if !config.desktop_explicit {
        config.desktop = context
            .parent_policy
            .as_ref()
            .map(|p| p.desktop)
            .unwrap_or(true);
    }
    if config.events.is_none() {
        config.events = context
            .parent_policy
            .as_ref()
            .and_then(|p| p.events.clone());
    }
    if legacy {
        config.version = None;
        config = migrate_legacy(config);
        if let Some(error) = &config.error {
            return Err(error.clone());
        }
    } else {
        let (target, source) = match config.im.take() {
            Some(NotificationTarget::Current) => match (&context.conversation, &context.session) {
                (Some(address), _) => (
                    NotificationTarget::Conversation {
                        address: address.clone(),
                    },
                    "current",
                ),
                (None, Some(session_id)) => (
                    NotificationTarget::Session {
                        session_id: session_id.clone(),
                    },
                    "current",
                ),
                (None, None) => return Err("No current Channel conversation is available".into()),
            },
            Some(NotificationTarget::Session { session_id }) => {
                // Two different causes that used to share one message: the caller is not a
                // verified desktop chat at all (an external terminal, a Task run, IM, or the
                // switch is off), or it is one but names another Session.
                match context.session.as_deref() {
                    None => {
                        return Err(
                            "A Session target needs the desktop chat that creates the Task: run the command from that chat's own turn (not an external terminal, a Task run or an IM conversation), with task result push-back turned on"
                                .into(),
                        )
                    }
                    Some(creator) if creator != session_id.as_str() => {
                        return Err(
                            "A Session target must be the Session that creates the Task".into(),
                        )
                    }
                    Some(_) => {}
                }
                (NotificationTarget::Session { session_id }, "explicit")
            }
            Some(target) => (target, "explicit"),
            None if context.parent_policy.is_some() => (
                // A Session target is the chat that started the work, not an
                // authority a Task hands on: a follow-up Task created by a Task
                // (or by the turn a push started) must not push into that chat
                // again, or one request becomes an endless chain of replies.
                match context.parent_policy.as_ref().and_then(|p| p.im.clone()) {
                    Some(NotificationTarget::Session { .. }) | None => NotificationTarget::Off,
                    Some(target) => target,
                },
                "parent-task",
            ),
            None if context.conversation.is_some() => (
                NotificationTarget::Conversation {
                    address: context.conversation.clone().unwrap(),
                },
                "conversation",
            ),
            None if context.session.is_some() && context.run_once => (
                NotificationTarget::Session {
                    session_id: context.session.clone().unwrap(),
                },
                "session",
            ),
            None => (NotificationTarget::Off, "default"),
        };
        if matches!(target, NotificationTarget::Session { .. }) && config.events.is_none() {
            config.events = Some(SESSION_DEFAULT_EVENTS.iter().map(|e| (*e).into()).collect());
        }
        config.im = Some(target);
        config.source = Some(source.into());
        config.version = Some(VERSION);
        config.error = None;
    }
    if config.source.as_deref() == Some("parent-task") {
        config.channel_owner = context
            .parent_policy
            .as_ref()
            .and_then(|p| p.channel_owner.clone());
    }
    validate(&config)?;
    Ok(config)
}

pub fn normalize_replacement(
    mut config: NotificationConfig,
    existing: Option<&NotificationConfig>,
) -> Result<NotificationConfig, String> {
    validate(&config)?;
    if let Some(old) = existing.filter(|_| !config.desktop_explicit) {
        config.desktop = old.desktop;
        config.desktop_explicit = old.desktop_explicit;
    }
    if config.im.is_none() && config.bot_channel_id.is_none() && config.bot_thread.is_none() {
        if let Some(existing) = existing {
            let existing = migrate_legacy(existing.clone());
            config.im = existing.im;
            config.channel_owner = existing.channel_owner;
            config.source = existing.source;
            config.error = existing.error;
            if config.events.is_none() {
                config.events = existing.events;
            }
            // Old replacement inputs retain the old execution subscription.
            if config.version.is_none() {
                if let Some(events) = &mut config.events {
                    if !events.iter().any(|event| event == "execution") {
                        events.push("execution".into());
                    }
                }
            }
            config.version = Some(VERSION);
            return Ok(config);
        }
    }
    if config.im.is_none() && config.version.is_none() {
        let migrated = migrate_legacy(config);
        if let Some(error) = &migrated.error {
            return Err(error.clone());
        }
        return Ok(migrated);
    }
    if matches!(config.im, Some(NotificationTarget::Current)) {
        return Err(
            "current requires a live source context; provide an explicit conversation".into(),
        );
    }
    if matches!(config.im, Some(NotificationTarget::Session { .. }))
        && existing.is_none_or(|old| old.im != config.im)
    {
        return Err("A Session target can only be set when the Task is created".into());
    }
    config.version = Some(VERSION);
    if existing.is_some_and(|old| old.im == config.im) {
        config.channel_owner = existing.and_then(|old| old.channel_owner.clone());
        config.source = existing.and_then(|old| old.source.clone());
        config.error = existing.and_then(|old| old.error.clone());
    } else {
        freeze_channel_owner(&mut config)?;
        config.source = Some("explicit".into());
        config.error = None;
    }
    Ok(config)
}

pub fn freeze_channel_owner(config: &mut NotificationConfig) -> Result<(), String> {
    let id = match config.im.as_ref() {
        Some(NotificationTarget::Conversation { address }) => Some(&address.channel_id),
        Some(NotificationTarget::RecentPrivate {
            target: RecentPrivate::Channel { channel_id },
        }) => Some(channel_id),
        _ => None,
    };
    config.channel_owner = id
        .map(|id| crate::im::task_notification::channel(id).map(|c| c.agent_id))
        .transpose()?
        .flatten();
    Ok(())
}

pub fn validate(config: &NotificationConfig) -> Result<(), String> {
    if config.version.is_some_and(|v| v != VERSION) {
        return Err("Unsupported notification version".into());
    }
    if config.im.is_some() && (config.bot_channel_id.is_some() || config.bot_thread.is_some()) {
        return Err("Do not mix notification.im and legacy bot fields".into());
    }
    if let Some(events) = &config.events {
        if events.iter().any(|event| {
            ![
                "execution",
                "done",
                "blocked",
                "stopped",
                "verifying",
                "endCondition",
            ]
            .contains(&event.as_str())
        }) {
            return Err("Unknown notification event".into());
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DeliveryState {
    Waiting,
    Preparing,
    Prepared,
    Sending,
    Sent,
    HandedOff,
    Suppressed,
    Failed,
    Unknown,
    Partial,
    Cancelled,
}
impl DeliveryState {
    pub fn pending(self) -> bool {
        matches!(
            self,
            Self::Waiting | Self::Preparing | Self::Prepared | Self::Sending
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDelivery {
    pub id: String,
    pub events: Vec<String>,
    pub policy: NotificationConfig,
    pub state: DeliveryState,
    pub created_at: i64,
    pub updated_at: i64,
    pub title: String,
    pub result: String,
    pub execution_session_id: Option<String>,
    pub target: Option<ConversationRef>,
    /// Ownership must remain stable even if a connection is reassigned later.
    pub agent_id: Option<String>,
    pub target_session_id: Option<String>,
    pub attempt_id: Option<String>,
    pub prepared_text: Option<String>,
    pub message_ids: Vec<String>,
    pub accepted_parts: usize,
    pub error: Option<String>,
    pub retry_at: Option<i64>,
}

pub fn effective_events(policy: Option<&NotificationConfig>) -> Vec<String> {
    policy.and_then(|p| p.events.clone())
        .unwrap_or_else(|| DEFAULT_EVENTS.iter().map(|s| (*s).into()).collect())
}

/// State and cause are independent facts of one transition, not competing events.
pub fn transition_events(t: &StatusTransition) -> Vec<&'static str> {
    let mut events = Vec::new();
    if let Some(event) = match t.to {
        TaskStatus::Done => Some("done"),
        TaskStatus::Blocked => Some("blocked"),
        TaskStatus::Stopped => Some("stopped"),
        TaskStatus::Verifying => Some("verifying"),
        _ => None,
    } {
        events.push(event);
    }
    if t.source == Some(TransitionSource::EndCondition) {
        events.push("endCondition");
    }
    events
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum DecisionReason {
    DeliveryRecorded,
    DesktopOnly,
    NotSubscribed,
    Disabled,
    InternalTask,
}

/// Immutable settlement evidence; delivery progress stays in notificationDeliveries.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDecision {
    pub events: Vec<String>,
    pub subscribed_events: Vec<String>,
    pub reason: DecisionReason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
}

fn background_task(task: &Task) -> bool {
    task.dispatch_origin == TaskDispatchOrigin::AttachedSession
        || matches!(classify_task_audience(task), TaskAudience::InternalWatcher | TaskAudience::System)
}

pub(super) fn freeze_desktop_default(task: &mut Task) {
    if background_task(task) {
        let policy = task.notification.get_or_insert_with(|| NotificationConfig {
            desktop_explicit: false,
            ..Default::default()
        });
        if !policy.desktop_explicit {
            policy.desktop = false;
        }
    }
}

/// Called inside the original Task mutation, before its atomic persist. This
/// coalesces execution and terminal subscriptions into one notification intent.
pub fn record_event(
    task: &mut Task,
    transition: Option<&StatusTransition>,
    execution: Option<(&str, Option<&str>)>,
) -> Option<NotificationDelivery> {
    if task.deleted {
        return None;
    }
    let internal = background_task(task);
    let mut policy = task
        .notification
        .clone()
        .map(migrate_legacy)
        .unwrap_or_else(|| NotificationConfig { desktop_explicit: false, ..Default::default() });
    let subscribed = effective_events(Some(&policy));
    let mut events = Vec::new();
    if execution.is_some() {
        events.push("execution".to_string());
    }
    if let Some(transition) = transition {
        events.extend(transition_events(transition).into_iter().map(str::to_string));
    }
    let finish = |task: &mut Task, reason, delivery: Option<NotificationDelivery>| {
        if execution.is_some() {
            if let Some(run) = task.last_execution.as_mut() {
                run.notification = Some(NotificationDecision {
                    events: events.clone(),
                    subscribed_events: subscribed.clone(),
                    reason,
                    delivery_id: delivery.as_ref()
                        .filter(|_| reason == DecisionReason::DeliveryRecorded)
                        .map(|d| d.id.clone()),
                });
            }
        }
        delivery
    };
    use crate::notification::DesktopEvent;
    let event = match transition {
        Some(t) if t.to == TaskStatus::Stopped => DesktopEvent::Stopped,
        Some(t) if t.to == TaskStatus::Blocked && (
            matches!(t.source, Some(TransitionSource::Crash | TransitionSource::Watchdog))
            || (execution.is_some() && task.last_execution.as_ref().is_some_and(|run| !run.success))
        ) => DesktopEvent::FinalFailure,
        Some(t) if t.to == TaskStatus::Verifying && t.actor == TransitionActor::Agent =>
            DesktopEvent::UserRequest,
        _ if !internal && policy.desktop_explicit => DesktopEvent::Subscription,
        _ => DesktopEvent::Background,
    };
    policy.desktop = event.allowed() && (!policy.desktop_explicit || policy.desktop);
    if internal && !policy.desktop && policy.im.as_ref().is_none_or(|target| matches!(target, NotificationTarget::Off)) {
        return finish(task, DecisionReason::InternalTask, None);
    }
    let default_review = policy.events.is_none() && transition.is_some_and(|t|
        t.to == TaskStatus::Verifying && t.actor == TransitionActor::Agent);
    if !events.iter().any(|e| subscribed.contains(e)) {
        if !default_review || !policy.desktop {
            return finish(task, DecisionReason::NotSubscribed, None);
        }
        // A desktop-only escalation must never create an unsubscribed IM/Session push.
        policy.im = Some(NotificationTarget::Off);
        policy.error = None;
    }
    let now = now_ms();
    let result = execution
        .map(|e| {
            if e.0.trim().is_empty() {
                format!(
                    "Task execution {}. See the execution Session for details.",
                    if task.last_execution.as_ref().is_some_and(|run| run.success) {
                        "completed without a text result"
                    } else {
                        "failed"
                    }
                )
            } else {
                e.0.to_string()
            }
        })
        .unwrap_or_else(|| {
            transition
                .and_then(|t| t.message.clone())
                .unwrap_or_default()
        });
    let title = format!(
        "任务「{}」{}",
        task.name,
        if execution.is_some() {
            "执行结束"
        } else {
            transition.map(|t| t.to.as_str()).unwrap_or("状态更新")
        }
    );
    let mut delivery = NotificationDelivery {
        id: Uuid::new_v4().to_string(),
        events: events.clone(),
        policy,
        state: DeliveryState::Waiting,
        created_at: now,
        updated_at: now,
        title,
        result,
        execution_session_id: execution.and_then(|e| e.1.map(str::to_string)),
        target: None,
        agent_id: None,
        target_session_id: None,
        attempt_id: None,
        prepared_text: None,
        message_ids: Vec::new(),
        accepted_parts: 0,
        error: None,
        retry_at: None,
    };
    if delivery
        .policy
        .im
        .as_ref()
        .is_none_or(|t| matches!(t, NotificationTarget::Off))
        && delivery.policy.error.is_none()
    {
        return if delivery.policy.desktop {
            finish(task, DecisionReason::DesktopOnly, Some(delivery))
        } else {
            finish(task, DecisionReason::Disabled, None)
        };
    }
    if delivery.result.len() > MAX_TEXT_BYTES
        || task
            .notification_deliveries
            .iter()
            .filter(|d| d.state.pending())
            .count()
            >= MAX_PENDING
    {
        delivery.state = DeliveryState::Failed;
        delivery.error = Some(
            "Notification capacity exceeded; business result is retained in its execution Session"
                .into(),
        );
        delivery.result.clear();
    } else if let Some(error) = &delivery.policy.error {
        delivery.state = DeliveryState::Failed;
        delivery.error = Some(error.clone());
    }
    let terminal_count = task
        .notification_deliveries
        .iter()
        .filter(|d| !d.state.pending())
        .count();
    let mut remove = terminal_count.saturating_sub(MAX_RETAINED - 1);
    task.notification_deliveries.retain(|d| {
        if !d.state.pending() && remove > 0 {
            remove -= 1;
            false
        } else {
            true
        }
    });
    task.notification_deliveries.push(delivery.clone());
    finish(task, DecisionReason::DeliveryRecorded, Some(delivery))
}

pub fn recover(task: &mut Task) -> bool {
    let mut changed = false;
    for d in &mut task.notification_deliveries {
        if matches!(d.state, DeliveryState::Preparing | DeliveryState::Sending) {
            d.state = DeliveryState::Unknown;
            d.error = Some("Application restarted during preparation or delivery; verify before explicitly resending".into());
            d.updated_at = now_ms();
            changed = true;
        } else if d.state == DeliveryState::Prepared {
            // Old clients prepared platform text but had not started sending.
            // The new owner hands the original event to the Session instead.
            d.state = DeliveryState::Waiting;
            d.prepared_text = None;
            d.attempt_id = None;
            changed = true;
        } else if d.attempt_id.take().is_some() {
            changed = true;
        }
    }
    changed
}

pub fn cancel_unstarted(task: &mut Task) {
    for d in &mut task.notification_deliveries {
        if d.state.pending() && d.state != DeliveryState::Sending {
            d.state = DeliveryState::Cancelled;
            d.attempt_id = None;
            d.updated_at = now_ms();
        }
    }
}

/// Preparation facts from the authenticated target Session. Transport callers
/// authenticate the Session; the Task owner settles the exact current attempt.
pub(crate) struct PreparationReceipt<'a> {
    pub outcome: Option<&'a str>,
    pub text: Option<&'a str>,
    pub error: Option<&'a str>,
}

impl TaskStore {
    pub(crate) async fn settle_notification_preparation(
        &self,
        task_id: &str,
        delivery_id: &str,
        attempt_id: &str,
        session_id: &str,
        receipt: PreparationReceipt<'_>,
    ) -> Result<NotificationDelivery, String> {
        self.mutate_notification(task_id, delivery_id, Some(attempt_id), |d| {
            if d.state != DeliveryState::Preparing
                || d.target_session_id.as_deref() != Some(session_id)
            {
                return Err("Notification attempt is no longer current".into());
            }
            d.error = receipt.error.map(str::to_string);
            match receipt.outcome {
                Some("handed-off") => {
                    d.state = DeliveryState::HandedOff;
                    d.attempt_id = None;
                    d.error = None;
                }
                Some("suppressed") => d.state = DeliveryState::Suppressed,
                Some("binding_changed" | "offline") => {
                    d.state = DeliveryState::Waiting;
                    d.attempt_id = None;
                    d.target_session_id = None;
                    d.retry_at = Some(now_ms() + 5_000);
                }
                Some("unknown") => d.state = DeliveryState::Unknown,
                Some("complete") => {
                    let text = receipt.text.unwrap_or("");
                    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES {
                        d.state = DeliveryState::Failed;
                        d.error = Some(
                            "Notification preparation returned empty or oversized text".into(),
                        );
                    } else {
                        d.prepared_text = Some(text.into());
                        d.state = DeliveryState::Prepared;
                    }
                    d.attempt_id = None;
                }
                _ => {
                    d.state = DeliveryState::Failed;
                    d.attempt_id = None;
                }
            }
            Ok(())
        })
        .await
    }

    /// Exact-attempt CAS. No caller can publish a late receipt into another
    /// attempt; no lock is retained across platform or model I/O.
    pub(crate) async fn mutate_notification(
        &self,
        task_id: &str,
        delivery_id: &str,
        expected_attempt: Option<&str>,
        mutate: impl FnOnce(&mut NotificationDelivery) -> Result<(), String>,
    ) -> Result<NotificationDelivery, String> {
        self.ensure_writable()?;
        let mut inner = self.inner.write().await;
        let mut next = inner.clone();
        let task = next.get_mut(task_id).ok_or("Task not found")?;
        let d = task
            .notification_deliveries
            .iter_mut()
            .find(|d| d.id == delivery_id)
            .ok_or("Notification not found")?;
        if expected_attempt.is_some() && d.attempt_id.as_deref() != expected_attempt {
            return Err("Notification attempt is no longer current".into());
        }
        if task.deleted && d.state != DeliveryState::Sending {
            return Err("Task was deleted".into());
        }
        mutate(d)?;
        d.updated_at = now_ms();
        let updated = d.clone();
        Self::persist_locked(&self.jsonl_path, &next)?;
        *inner = next;
        drop(inner);
        emit_task_event("task:updated", serde_json::json!({"taskId":task_id}));
        Ok(updated)
    }

    pub async fn operate_notification(
        &self,
        task_id: &str,
        delivery_id: &str,
        action: &str,
    ) -> Result<NotificationDelivery, String> {
        self.mutate_notification(task_id, delivery_id, None, |d| {
            if matches!(action, "retry" | "resend") && d.result.is_empty() && d.error.as_deref().is_some_and(|error| error.starts_with("Notification capacity exceeded")) { return Err("This result exceeded the notification limit; inspect the execution Session. The business task will not be rerun.".into()); }
            match action {
                "cancel" if !matches!(d.state, DeliveryState::Sending | DeliveryState::Sent | DeliveryState::HandedOff) => { d.state = DeliveryState::Cancelled; d.attempt_id = None; }
                "retry" if matches!(d.state, DeliveryState::Failed | DeliveryState::Waiting | DeliveryState::Suppressed) && (d.attempt_id.is_none() || d.state == DeliveryState::Suppressed) => { d.state = DeliveryState::Waiting; d.attempt_id = None; d.prepared_text = None; d.error = None; d.retry_at = None; }
                "resend" if matches!(d.state, DeliveryState::Unknown | DeliveryState::Partial) => { d.state = DeliveryState::Waiting; d.prepared_text = None; d.attempt_id = None; d.error = None; d.retry_at = None; }
                _ => return Err("This notification cannot perform that action; unknown/partial delivery requires explicit resend (may duplicate)".into()),
            }
            Ok(())
        }).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn policy(value: serde_json::Value) -> NotificationConfig {
        serde_json::from_value(value).unwrap()
    }
    fn conversation() -> ConversationRef {
        ConversationRef {
            channel_id: "feishu-1".into(),
            session_key: "group:one".into(),
        }
    }

    fn session_context(run_once: bool) -> CreationContext {
        CreationContext {
            session: Some("desktop-session".into()),
            run_once,
            ..Default::default()
        }
    }

    #[test]
    fn the_session_verdict_never_asks_to_wake_a_chat() {
        assert_eq!(session_verdict(true, true, true), SessionVerdict::Deliver);
        assert_eq!(session_verdict(true, true, false), SessionVerdict::Inactive);
        assert_eq!(session_verdict(true, false, true), SessionVerdict::Gone);
        assert_eq!(session_verdict(true, false, false), SessionVerdict::Gone);
        // The switch wins over everything else.
        for (exists, live) in [(true, true), (true, false), (false, false)] {
            assert_eq!(session_verdict(false, exists, live), SessionVerdict::Disabled);
        }
    }

    #[test]
    fn push_back_is_on_unless_the_config_turns_it_off() {
        assert!(push_back_enabled_in(&json!({})));
        assert!(push_back_enabled_in(&json!({"taskResultPushBack": true})));
        assert!(!push_back_enabled_in(&json!({"taskResultPushBack": false})));
        // A wrong type never disables it silently.
        assert!(push_back_enabled_in(&json!({"taskResultPushBack": "no"})));
    }

    #[test]
    fn a_task_created_by_a_pushed_task_does_not_push_again() {
        let parent = policy(json!({"version":1,"im":{"type":"session","sessionId":"desktop-session"},"events":["done"]}));
        let context = CreationContext {
            parent_policy: Some(parent),
            // Even a fresh desktop source must not turn a Task-created Task into a chat push.
            session: None,
            run_once: true,
            ..Default::default()
        };
        let child = normalize_create(None, &context).unwrap();
        assert_eq!(child.im, Some(NotificationTarget::Off));
        assert_eq!(child.source.as_deref(), Some("parent-task"));
        // An IM parent target is still inherited, as before.
        let im_parent = policy(json!({"version":1,"im":{"type":"conversation","channelId":"feishu-1","sessionKey":"group:one"}}));
        let inherited = normalize_create(None, &CreationContext { parent_policy: Some(im_parent), ..Default::default() }).unwrap();
        assert!(matches!(inherited.im, Some(NotificationTarget::Conversation { .. })));
    }

    #[test]
    fn an_explicit_session_target_needs_the_verified_creating_chat() {
        let config = |id: &str| {
            policy(json!({"version":1,"im":{"type":"session","sessionId":id},"events":["done"]}))
        };
        // The creating desktop chat naming itself is accepted and recorded as explicit.
        let ok = normalize_create(Some(config("desktop-session")), &session_context(true)).unwrap();
        assert_eq!(ok.source.as_deref(), Some("explicit"));
        // Another Session id is refused with the "creates the Task" message.
        let other = normalize_create(Some(config("someone-else")), &session_context(true)).unwrap_err();
        assert!(other.contains("must be the Session that creates the Task"), "{other}");
        // No verified chat (external terminal, Task run, IM, switch off) says so, instead of
        // blaming the id the caller typed.
        let none = normalize_create(Some(config("desktop-session")), &CreationContext::default()).unwrap_err();
        assert!(none.contains("needs the desktop chat that creates the Task"), "{none}");
        assert!(!none.contains("must be the Session that creates the Task"));
    }

    #[test]
    fn session_target_parses_strictly() {
        let target: NotificationTarget =
            serde_json::from_value(json!({"type":"session","sessionId":"s1"})).unwrap();
        assert_eq!(
            target,
            NotificationTarget::Session {
                session_id: "s1".into()
            }
        );
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            json!({"type":"session","sessionId":"s1"})
        );
        for bad in [
            json!({"type":"session"}),
            json!({"type":"session","sessionId":" "}),
            json!({"type":"session","sessionId":"s1","channelId":"c"}),
        ] {
            assert!(serde_json::from_value::<NotificationTarget>(bad).is_err());
        }
    }

    #[test]
    fn a_one_shot_task_created_in_a_desktop_chat_defaults_to_that_chat_with_done_and_blocked() {
        let config = normalize_create(None, &session_context(true)).unwrap();
        assert_eq!(
            config.im,
            Some(NotificationTarget::Session {
                session_id: "desktop-session".into()
            })
        );
        assert_eq!(config.source.as_deref(), Some("session"));
        assert_eq!(
            config.events,
            Some(vec!["done".to_string(), "blocked".to_string()])
        );
        // No `execution`: a push is one reply per Task, not one per round.
        assert!(!effective_events(Some(&config)).contains(&"execution".to_string()));
    }

    #[test]
    fn schedules_and_ordinary_creation_never_default_to_a_chat() {
        let recurring = normalize_create(None, &session_context(false)).unwrap();
        assert_eq!(recurring.im, Some(NotificationTarget::Off));
        let manual = normalize_create(None, &CreationContext::default()).unwrap();
        assert_eq!(manual.im, Some(NotificationTarget::Off));
    }

    #[test]
    fn an_explicit_choice_wins_over_the_session_default() {
        let off = normalize_create(
            Some(policy(json!({"version":1,"im":{"type":"off"}}))),
            &session_context(true),
        )
        .unwrap();
        assert_eq!(off.im, Some(NotificationTarget::Off));
        let events = normalize_create(
            Some(policy(
                json!({"version":1,"im":{"type":"current"},"events":["execution"]}),
            )),
            &session_context(false),
        )
        .unwrap();
        assert_eq!(events.events, Some(vec!["execution".to_string()]));
        assert!(matches!(
            events.im,
            Some(NotificationTarget::Session { .. })
        ));
    }

    #[test]
    fn an_ordinary_task_cannot_name_another_session() {
        let other = policy(json!({"version":1,"im":{"type":"session","sessionId":"someone-else"}}));
        assert!(normalize_create(Some(other.clone()), &session_context(true)).is_err());
        assert!(normalize_create(Some(other), &CreationContext::default()).is_err());
        let own = policy(json!({"version":1,"im":{"type":"session","sessionId":"desktop-session"}}));
        assert!(normalize_create(Some(own), &session_context(true)).is_ok());
    }

    #[test]
    fn a_session_target_cannot_be_added_by_a_later_update() {
        let existing = normalize_create(None, &CreationContext::default()).unwrap();
        let attempt = policy(json!({"version":1,"im":{"type":"session","sessionId":"x"}}));
        assert!(normalize_replacement(attempt.clone(), Some(&existing)).is_err());
        assert!(normalize_replacement(attempt, None).is_err());
        // Keeping the one it was created with is allowed.
        let created = normalize_create(None, &session_context(true)).unwrap();
        assert!(normalize_replacement(created.clone(), Some(&created)).is_ok());
    }
    fn channel(agent: Option<&str>) -> crate::im::channel_messaging::ChannelCapability {
        crate::im::channel_messaging::ChannelCapability {
            id: "bot".into(),
            platform: crate::im::types::ImPlatform::Feishu,
            name: None,
            mode: crate::im::types::ChannelDeliveryMode::Auto,
            group_activation: None,
            agent_id: agent.map(str::to_string),
            health_path: PathBuf::new(),
        }
    }
    #[test]
    fn wire_targets_roundtrip_without_a_dynamic_persisted_default() {
        for value in [
            json!({"type":"off"}),
            json!({"type":"conversation","channelId":"a","sessionKey":"private:1"}),
            json!({"type":"recent-private","scope":"channel","channelId":"a"}),
            json!({"type":"recent-private","scope":"agent","agentId":"a"}),
        ] {
            let target: NotificationTarget = serde_json::from_value(value.clone()).unwrap();
            assert_eq!(serde_json::to_value(target).unwrap(), value);
        }
        assert!(serde_json::from_value::<NotificationTarget>(
            json!({"type":"conversation","channelId":"a"})
        )
        .is_err());
        assert!(serde_json::from_value::<NotificationTarget>(
            json!({"type":"off","channelId":"a"})
        )
        .is_err());
        assert!(serde_json::from_value::<NotificationConfig>(json!({"version":99})).is_err());
    }
    #[test]
    fn ordinary_and_team_use_exact_source_parent_and_explicit_field_precedence() {
        let context = CreationContext {
            conversation: Some(conversation()),
            ..Default::default()
        };
        let source = normalize_create(None, &context).unwrap();
        assert_eq!(
            source.im,
            Some(NotificationTarget::Conversation {
                address: conversation()
            })
        );
        assert_eq!(source.source.as_deref(), Some("conversation"));
        let parent = policy(json!({"version":1,"desktop":false,"im":{"type":"off"},"events":[]}));
        let context = CreationContext {
            parent_policy: Some(parent),
            ..context
        };
        let inherited = normalize_create(None, &context).unwrap();
        assert!(!inherited.desktop);
        assert_eq!(inherited.events, Some(vec![]));
        assert_eq!(inherited.im, Some(NotificationTarget::Off));
        let explicit = normalize_create(
            Some(policy(json!({"desktop":true,"im":{"type":"current"}}))),
            &context,
        )
        .unwrap();
        assert!(explicit.desktop);
        assert_eq!(explicit.events, Some(vec![]));
        assert_eq!(explicit.im, source.im);
        let no_context = CreationContext::default();
        assert_eq!(
            normalize_create(None, &no_context).unwrap().im,
            Some(NotificationTarget::Off)
        );
        assert!(
            normalize_create(Some(policy(json!({"im":{"type":"current"}}))), &no_context).is_err()
        );
        assert!(serde_json::from_value::<NotificationConfig>(
            json!({"im":{"type":"off"},"botChannelId":"a"})
        )
        .is_err());
    }
    #[test]
    fn legacy_effective_scope_is_preserved_and_missing_owners_remain_visible() {
        for (agent, expected) in [
            (
                Some("agent"),
                json!({"type":"recent-private","scope":"agent","agentId":"agent"}),
            ),
            (
                None,
                json!({"type":"recent-private","scope":"channel","channelId":"bot"}),
            ),
        ] {
            let migrated = migrate_legacy_with_channels(
                policy(
                    json!({"desktop":false,"botChannelId":"bot","botThread":"unused","events":[]}),
                ),
                &[channel(agent)],
            );
            assert!(!migrated.desktop);
            assert_eq!(serde_json::to_value(migrated.im).unwrap(), expected);
            assert_eq!(migrated.events, Some(vec!["execution".into()]));
            assert!(migrated.bot_thread.is_none());
        }
        for channels in [vec![], vec![channel(Some("one")), channel(Some("two"))]] {
            let migrated =
                migrate_legacy_with_channels(policy(json!({"botChannelId":"bot"})), &channels);
            assert!(migrated.error.is_some());
            assert_eq!(migrated.im, Some(NotificationTarget::Off));
        }
        let off =
            migrate_legacy_with_channels(policy(json!({"botThread":"not-a-destination"})), &[]);
        assert_eq!(off.im, Some(NotificationTarget::Off));
    }
    #[test]
    fn verified_parent_authority_survives_a_different_execution_agent() {
        for im in [
            json!({"type":"conversation","channelId":"other","sessionKey":"private:1"}),
            json!({"type":"recent-private","scope":"agent","agentId":"other-agent"}),
        ] {
            let context = CreationContext {
                parent_policy: Some(policy(json!({"version":1,"im":im}))),
                allowed_channels: Some(vec!["execution-channel".into()]),
                ..Default::default()
            };
            let inherited = normalize_create(None, &context).unwrap();
            assert_eq!(serde_json::to_value(&inherited.im).unwrap(), im);
            assert!(context.selection_scope(&inherited).is_none());
            let explicit =
                normalize_create(Some(policy(json!({"version":1,"im":im}))), &context).unwrap();
            assert_eq!(
                context.selection_scope(&explicit),
                Some(["execution-channel".into()].as_slice())
            );
        }
    }
    #[test]
    fn replacement_omission_preserves_destination_but_explicit_clear_does_not() {
        let existing = policy(
            json!({"version":1,"desktop":false,"im":{"type":"conversation","channelId":"other","sessionKey":"private:1"},"source":"conversation"}),
        );
        for input in [
            json!({"desktop":true}),
            json!({"version":1,"desktop":true}),
            json!({"version":1,"events":[]}),
        ] {
            let updated = normalize_replacement(policy(input), Some(&existing)).unwrap();
            assert_eq!(updated.im, existing.im);
            assert_eq!(updated.source, existing.source);
        }
        for input in [
            json!({"version":1,"im":{"type":"off"}}),
            json!({"version":1,"im":null}),
            json!({"botChannelId":null}),
        ] {
            let updated = normalize_replacement(policy(input), Some(&existing)).unwrap();
            assert_eq!(updated.im, Some(NotificationTarget::Off));
        }
    }
    #[test]
    fn patches_preserve_target_and_new_empty_events_mean_none() {
        let source = normalize_create(
            None,
            &CreationContext {
                conversation: Some(conversation()),
                ..Default::default()
            },
        )
        .unwrap();
        let patch: TaskNotificationPatch =
            serde_json::from_value(json!({"version":1,"desktop":false,"events":[]})).unwrap();
        let updated = patch.apply(Some(source.clone())).unwrap();
        assert_eq!(updated.im, source.im);
        assert_eq!(updated.events, Some(vec![]));
        assert!(!updated.desktop);
        let legacy: TaskNotificationPatch = serde_json::from_value(json!({"events":[]})).unwrap();
        assert_eq!(
            legacy.apply(Some(source)).unwrap().events,
            Some(vec!["execution".into()])
        );
    }
}

/// Resolve the input-only convenience before validating a patch. The caller
/// obtains this context from authenticated host admission, never user JSON.
pub(crate) fn resolve_update_current(
    input: &mut TaskUpdateInput,
    context: &CreationContext,
) -> Result<(), String> {
    let target = if let Some(config) = &mut input.notification {
        config.im.as_mut()
    } else if let Some(patch) = &mut input.notification_patch {
        match &mut patch.im {
            NotificationFieldPatch::Set(target) => Some(target),
            _ => None,
        }
    } else {
        None
    };
    if let Some(target @ NotificationTarget::Current) = target {
        *target = NotificationTarget::Conversation {
            address: context
                .conversation
                .clone()
                .ok_or("No current Channel conversation is available")?,
        };
    }
    Ok(())
}
