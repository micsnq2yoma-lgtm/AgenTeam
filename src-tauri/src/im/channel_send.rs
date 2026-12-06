//! Shared platform text transport and evidence-based receipt classification.
use super::adapter::ImStreamAdapter;
use super::channel_messaging::ChannelTarget;

pub(crate) const ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED: &str = "weixin_context_token_expired";
pub(crate) const ERROR_CODE_DELIVERY_REJECTED: &str = "delivery_rejected";
pub(crate) const ERROR_CODE_DELIVERY_FAILED: &str = "delivery_failed";

/// Detect WeChat iLink Bot server-side `context_token` expiry / reply-quota
/// exhaustion (`sendMessage ret=-2 errmsg=prepare failed`) or missing token.
pub(crate) fn is_weixin_context_token_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    (lower.contains("sendmessage ret=-2") && lower.contains("prepare failed"))
        || lower.contains("contexttoken missing")
        || (lower.contains("context_token")
            && (lower.contains("expired") || lower.contains("invalid")))
}

/// Classify an IM outbound delivery error into a stable diagnostic code and an
/// optional user-facing recovery hint.
pub(crate) fn classify_delivery_failure(error: &str) -> (&'static str, Option<&'static str>) {
    if is_weixin_context_token_error(error) {
        return (
            ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED,
            Some("微信回复窗口已过期或达到单次回复上限，请在微信向机器人发送任意消息恢复同步。"),
        );
    }
    if failure_status(error) == "failed" {
        return (ERROR_CODE_DELIVERY_REJECTED, None);
    }
    (ERROR_CODE_DELIVERY_FAILED, None)
}

// Adapter APIs still expose String errors. Only their explicit API rejection
// prefixes prove non-acceptance; transport, parse and opaque plugin failures
// remain unknown. Do not infer safety to retry from a generic exception.
pub(crate) fn failure_status(error: &str) -> &'static str {
    if is_weixin_context_token_error(error)
        || error.contains("Bridge send-text returned 4")
        || error.contains("Bridge send-media returned 4")
        || error.starts_with("Feishu API error code ")
        || error.starts_with("API error ")
        || error.starts_with("DingTalk API HTTP 4")
        || error.starts_with("Token request ")
        || error.starts_with("Image upload error ")
        || error.starts_with("File upload error ")
        || error.starts_with("Rate limited, ")
        || matches!(
            error,
            "Bot kicked from group"
                | "Token unauthorized"
                | "Thread not found"
                | "Message too long"
        )
    {
        "failed"
    } else {
        "unknown"
    }
}

#[derive(Default)]
pub(crate) struct SendProgress {
    pub ids: Vec<String>,
    pub accepted: usize,
}

pub(crate) async fn send_text(
    adapter: &super::AnyAdapter,
    target: &ChannelTarget,
    transport: &str,
    text: &str,
    timeout: Option<std::time::Duration>,
) -> Result<SendProgress, (SendProgress, String)> {
    let is_weixin = super::weixin_quota::is_weixin_adapter(adapter);
    let (chunks, warning_attached) = if is_weixin {
        let max_chars = adapter.max_message_length();
        let (prepared, warned) = super::weixin_quota::prepare_outbound_text(
            &target.channel_id,
            transport,
            text,
            max_chars,
        );
        (
            super::weixin_quota::split_message_by_chars(&prepared, max_chars),
            warned,
        )
    } else {
        (
            super::adapter::split_message(text, adapter.max_message_length()),
            false,
        )
    };

    let result = send_chunk_list(&chunks, timeout, |chunk| async move {
        match adapter {
            super::AnyAdapter::Feishu(feishu) => {
                feishu
                    .send_channel_content(target, Some(&chunk), None)
                    .await
            }
            super::AnyAdapter::Dingtalk(dingtalk) => {
                dingtalk.send_text_message(transport, &chunk).await
            }
            // TelegramAdapter::send_message_returning_id emits a transient
            // sendMessageDraft when draft streaming is enabled. Direct
            // one-shot sends must always land as real messages via sendMessage.
            super::AnyAdapter::Telegram(telegram) => telegram
                .send_message(transport, &chunk)
                .await
                .map(|opt_id| opt_id.map(|id| id.to_string()))
                .map_err(|error| error.to_string()),
            super::AnyAdapter::Bridge(_) => {
                adapter.send_message_returning_id(transport, &chunk).await
            }
        }
    })
    .await;

    if is_weixin {
        match &result {
            Ok(progress) => {
                if progress.accepted > 0
                    && super::weixin_quota::record_outbound_success(
                        &target.channel_id,
                        transport,
                        progress.accepted as u32,
                        warning_attached,
                    )
                {
                    super::weixin_quota::emit_quota_status_changed(
                        &target.channel_id,
                        transport,
                        true,
                    );
                }
            }
            Err((progress, error)) => {
                let mut status_changed = false;
                if progress.accepted > 0 {
                    status_changed |= super::weixin_quota::record_outbound_success(
                        &target.channel_id,
                        transport,
                        progress.accepted as u32,
                        false,
                    );
                }
                if is_weixin_context_token_error(error) {
                    let unsent = if progress.accepted == 0 {
                        text.to_string()
                    } else {
                        chunks[progress.accepted.min(chunks.len())..].join("\n\n")
                    };
                    status_changed |= super::weixin_quota::record_context_token_exhausted(
                        &target.channel_id,
                        transport,
                        Some(&unsent),
                    );
                }
                if status_changed {
                    super::weixin_quota::emit_quota_status_changed(
                        &target.channel_id,
                        transport,
                        true,
                    );
                }
            }
        }
    }

    result
}

async fn send_chunk_list<F, Fut>(
    chunks: &[String],
    timeout: Option<std::time::Duration>,
    mut send: F,
) -> Result<SendProgress, (SendProgress, String)>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>>,
{
    let mut progress = SendProgress::default();
    let deadline = timeout.map(|duration| tokio::time::Instant::now() + duration);
    for chunk in chunks {
        let result = if let Some(deadline) = deadline {
            tokio::time::timeout_at(deadline, send(chunk.clone()))
                .await
                .unwrap_or_else(|_| {
                    Err("Platform request timed out; it may have accepted the message".into())
                })
        } else {
            send(chunk.clone()).await
        };
        match result {
            Ok(id) => {
                progress.accepted += 1;
                progress.ids.extend(id);
            }
            Err(error) => return Err((progress, error)),
        }
    }
    Ok(progress)
}

#[cfg(test)]
async fn send_chunks<F, Fut>(
    text: &str,
    max_length: usize,
    timeout: Option<std::time::Duration>,
    send: F,
) -> Result<SendProgress, (SendProgress, String)>
where
    F: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<Option<String>, String>>,
{
    let chunks = super::adapter::split_message(text, max_length);
    send_chunk_list(&chunks, timeout, send).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn deadline_retains_accepted_chunks_when_the_next_chunk_hangs() {
        let mut parts = 0;
        let result = send_chunks(
            "abcdefghij",
            4,
            Some(std::time::Duration::from_millis(10)),
            |_| {
                parts += 1;
                let first = parts == 1;
                async move {
                    if first {
                        Ok(Some("accepted-first".into()))
                    } else {
                        std::future::pending().await
                    }
                }
            },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(result.0.accepted, 1);
        assert_eq!(result.0.ids, vec!["accepted-first"]);
        assert_eq!(failure_status(&result.1), "unknown");
    }
    #[tokio::test]
    async fn chunk_receipts_distinguish_rejection_ambiguity_and_partial_acceptance() {
        let success = send_chunks("abcdefghij", 4, None, |_| async {
            Ok(Some("message-id".into()))
        })
        .await
        .unwrap_or_else(|_| panic!("send should succeed"));
        assert!(success.accepted > 1);
        assert_eq!(success.ids.len(), success.accepted);
        for (error, state) in [
            ("Feishu API error code 403", "failed"),
            ("Bot kicked from group", "failed"),
            ("Token unauthorized", "failed"),
            ("Rate limited, retry after 5s", "failed"),
            (
                "Bridge send-text returned 500 Internal Server Error: {\"ok\":false,\"error\":\"sendMessage ret=-2 errmsg=prepare failed\"}",
                "failed",
            ),
            (
                "Bridge send-text returned 400 Bad Request: invalid target",
                "failed",
            ),
            (
                "Bridge send-text returned 500 Internal Server Error: opaque upstream error",
                "unknown",
            ),
            ("Network timeout", "unknown"),
            ("request timed out", "unknown"),
            ("plugin returned malformed response", "unknown"),
        ] {
            let failure = send_chunks("hello", 100, None, |_| async { Err(error.into()) })
                .await
                .err()
                .unwrap();
            assert_eq!(failure.0.accepted, 0);
            assert_eq!(failure_status(&failure.1), state);
        }
        let (code, hint) = classify_delivery_failure(
            "Bridge send-text returned 500 Internal Server Error: {\"ok\":false,\"error\":\"sendMessage ret=-2 errmsg=prepare failed\"}",
        );
        assert_eq!(code, ERROR_CODE_WEIXIN_CONTEXT_TOKEN_EXPIRED);
        assert!(hint.is_some());
        let (code, hint) = classify_delivery_failure("Network timeout");
        assert_eq!(code, ERROR_CODE_DELIVERY_FAILED);
        assert!(hint.is_none());
        let mut parts = 0;
        let partial = send_chunks("abcdefghij", 4, None, |_| {
            parts += 1;
            let first = parts == 1;
            async move {
                if first {
                    Ok(Some("accepted".into()))
                } else {
                    Err("request timed out".into())
                }
            }
        })
        .await
        .err()
        .unwrap();
        assert_eq!(partial.0.accepted, 1);
        assert_eq!(partial.0.ids, vec!["accepted"]);
    }
}
