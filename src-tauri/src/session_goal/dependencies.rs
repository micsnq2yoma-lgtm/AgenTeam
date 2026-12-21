use crate::inbox::{
    deliver::DeliverOutcome,
    types::{InboxMessageKind, PendingInboxMessage},
};

pub(crate) struct Receipt {
    parent: String,
    key: String,
    child: String,
    request: bool,
}

impl Receipt {
    pub(crate) fn capture(message: &PendingInboxMessage) -> Option<Self> {
        let from = message.from_session_id.clone()?;
        let to = message.to_session_id.clone();
        if message.kind == InboxMessageKind::Request && message.reply_back {
            return Some(Self {
                parent: from,
                child: to,
                key: format!("reply:{}", message.message_id),
                request: true,
            });
        }
        let event = message.session_event.as_ref()?;
        let key = match (message.kind, event["type"].as_str()?) {
            (InboxMessageKind::Reply, "send.result") => {
                format!("reply:{}", event["requestEventId"].as_str()?)
            }
            (InboxMessageKind::Event, "watch.completed" | "watch.error" | "watch.already_idle") => {
                format!("watch:{}", event["watchId"].as_str()?)
            }
            _ => return None,
        };
        Some(Self {
            parent: to,
            child: from,
            key,
            request: false,
        })
    }

    fn terminal(&self, result: &DeliverOutcome) -> bool {
        match result {
            DeliverOutcome::Delivered { .. } => !self.request,
            DeliverOutcome::SessionNotFound => true,
            DeliverOutcome::Rejected { reason } => {
                self.request
                    || matches!(
                        reason.trim(),
                        "SESSION_DELETED"
                            | "SESSION_ARCHIVED"
                            | "SOURCE_SESSION_ARCHIVED"
                            | "SOURCE_SESSION_DELETED"
                            | "SESSION_OWNERSHIP_CHANGED"
                            | "SESSION_OWNERSHIP_AMBIGUOUS"
                    )
            }
            _ => false,
        }
    }

    pub(crate) async fn settle(self, result: &DeliverOutcome) {
        if self.terminal(result) {
            if let Err(error) = super::get_session_goal_manager()
                .release_work(&self.parent, &self.key, &self.child)
                .await
            {
                crate::ulog_warn!("[Goal] dependency settlement failed: {}", error);
            }
        }
    }
}

// Re-read the request owner's terminal decision. A ledger Settled state
// alone records transport cleanup and cannot distinguish these outcomes.
pub(super) fn request_closed(store: &std::path::Path, id: &str, parent: &str, child: &str) -> bool {
    if uuid::Uuid::parse_str(id).is_err() {
        return false;
    }
    let Some(root) = store.parent() else {
        return false;
    };
    let path = root.join("inbox-requests").join(format!("{id}.json"));
    if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 1024 * 1024) {
        return false;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(row) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return false;
    };
    row["version"] == 1
        && row["messageId"] == id
        && row["fromSessionId"] == parent
        && row["toSessionId"] == child
        && matches!(
            row["state"].as_str(),
            Some(
                "replied"
                    | "session_gone"
                    | "late_dropped"
                    | "expired"
                    | "failed"
                    | "rejected"
                    | "accepted_no_reply"
            )
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transient_rejection_preserves_the_reply_binding() {
        let reply = Receipt {
            parent: "a".into(),
            child: "b".into(),
            key: "reply:id".into(),
            request: false,
        };
        assert!(!reply.terminal(&DeliverOutcome::Rejected {
            reason: "busy".into()
        }));
        assert!(!reply.terminal(&DeliverOutcome::Unconfirmed {
            reason: "timeout".into()
        }));
        assert!(reply.terminal(&DeliverOutcome::Rejected {
            reason: "SESSION_ARCHIVED".into()
        }));
        assert!(reply.terminal(&DeliverOutcome::SessionNotFound));
        assert!(reply.terminal(&DeliverOutcome::Delivered {
            message_id: "id".into()
        }));
    }
}
