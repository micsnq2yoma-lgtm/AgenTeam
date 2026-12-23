//! Assistant egress only. See src/shared/assistantChannelText.ts for the twin scanner.
use regex::Regex;
use std::sync::LazyLock;

static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`+[^`]*`+").unwrap());
static OPEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:<|&lt;)(system-reminder|agenteam-session-event|CHANNEL_CONTEXT|ADDITIONAL_METADATA)(?:\s|>|&gt;|$)").unwrap()
});
static INTERNAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:<|&lt;)(?:agenteam-session-event|CHANNEL_CONTEXT|QUOTED_MESSAGE)\b").unwrap()
});

fn close_end(view: &str, tag: &str) -> Option<usize> {
    ["<", "&lt;"]
        .into_iter()
        .flat_map(|start| [">", "&gt;"].map(|end| format!("{start}/{tag}{end}")))
        .filter_map(|token| view.find(&token).map(|pos| pos + token.len()))
        .min()
}

fn plain(s: &str) -> &str {
    let s = s.trim();
    let s = s
        .strip_prefix("&lt;")
        .or_else(|| s.strip_prefix('<'))
        .unwrap_or(s);
    s.strip_suffix("&gt;")
        .or_else(|| s.strip_suffix('>'))
        .unwrap_or(s)
}

pub(crate) fn sanitize_assistant_channel_text(text: &str) -> String {
    if !text.contains('<') && !text.contains("&lt;") && !text.contains("NO_REPLY") {
        return text.to_owned();
    }
    let mut kept: Vec<String> = Vec::new();
    let mut fence = "";
    let mut closing = String::new();
    let mut changed = false;
    'lines: for line in text.split('\n') {
        let trimmed = line.trim();
        if closing.is_empty() {
            let width = match trimmed.as_bytes().first() {
                Some(c @ (b'`' | b'~')) => trimmed.bytes().take_while(|b| b == c).count(),
                _ => 0,
            };
            if !fence.is_empty() || width >= 3 {
                if fence.is_empty() {
                    fence = &trimmed[..width];
                } else if trimmed.starts_with(fence) && width == trimmed.len() {
                    fence = "";
                }
                kept.push(line.to_owned());
                continue;
            }
            if matches!(
                trimmed,
                "<USER_REQUEST>"
                    | "&lt;USER_REQUEST>"
                    | "<USER_REQUEST&gt;"
                    | "&lt;USER_REQUEST&gt;"
            ) {
                while kept.last().is_some_and(|s| s.trim().is_empty()) {
                    kept.pop();
                }
                if kept.last().is_some_and(|s| s.trim() == "user") {
                    kept.pop();
                }
                changed = true;
                break;
            }
        }
        let scan = INLINE.replace_all(line, |m: &regex::Captures<'_>| " ".repeat(m[0].len()));
        let mut view = scan.as_ref();
        let mut rest = line;
        let mut visible = String::new();
        let mut removed = !closing.is_empty();
        while !view.is_empty() {
            if !closing.is_empty() {
                let Some(end) = close_end(view, &closing) else {
                    rest = "";
                    break;
                };
                rest = &rest[end..];
                view = &view[end..];
                closing.clear();
                continue;
            }
            let Some(m) = OPEN.captures(view) else {
                break;
            };
            let start = m.get(0).unwrap().start();
            let tag = &m[1];
            let tail = &view[start..];
            let standalone = rest[..start].trim().is_empty();
            let literal =
                tag == "system-reminder" && !INTERNAL.is_match(tail) && plain(tail) != tag;
            if literal || (!standalone && close_end(tail, tag).is_none()) {
                let end = m.get(1).unwrap().end();
                visible.push_str(&rest[..end]);
                rest = &rest[end..];
                view = &view[end..];
                continue;
            }
            changed = true;
            removed = true;
            if standalone && tag == "ADDITIONAL_METADATA" && plain(tail) == tag {
                break 'lines;
            }
            visible.push_str(&rest[..start]);
            closing.push_str(tag);
            rest = &rest[start..];
            view = tail;
        }
        visible.push_str(rest);
        if !removed || !visible.trim().is_empty() {
            kept.push(visible);
        }
    }
    // Only remove a contiguous suffix outside fenced code. An open fence
    // protects the entire suffix, including shorter nested marker runs.
    if fence.is_empty() {
        while let Some(line) = kept.last() {
            match line.trim() {
                "" => {}
                "<NO_REPLY>" | "NO_REPLY" => changed = true,
                _ => break,
            }
            kept.pop();
        }
    }
    if changed {
        kept.join("\n").trim_end().to_owned()
    } else {
        text.to_owned()
    }
}

pub(crate) fn channel_body(text: &str) -> String {
    let mut body = sanitize_assistant_channel_text(text);
    if super::session_delivery::is_silent_assistant_reply_text(&body) {
        body.clear();
    }
    if body != text {
        crate::ulog_warn!(
            "[im-outbound] reason={} before={} after={}",
            if body.is_empty() {
                "suppressed"
            } else {
                "protocol_removed"
            },
            text.len(),
            body.len()
        );
    }
    body
}

#[cfg(test)]
mod tests {
    #[test]
    fn protocol_leak_parity() {
        let cases: Vec<(String, String)> = serde_json::from_str(include_str!(
            "../../../src/shared/assistantChannelCases.json"
        ))
        .unwrap();
        for (input, expected) in cases {
            assert_eq!(super::channel_body(&input), expected);
        }
    }
}
