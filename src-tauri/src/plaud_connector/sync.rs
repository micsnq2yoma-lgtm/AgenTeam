//! One incremental sync: Plaud recordings → text Records.
//!
//! Pipeline: list → select changed → read inventory → read text → compose →
//! write Record → persist state. Progress is saved after every recording, so
//! an interrupted sync resumes without duplicates.
//!
//! Rules that protect the user's own work:
//! - a Record the user deleted is never imported again;
//! - a Record the user edited (its revision moved) is never overwritten;
//! - audio is never requested or stored; only the summary and transcript.

use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::error::{err, PlaudErrorCode, PlaudResult};
use super::mcp::{CallError, McpSession};
use super::region::PlaudRegion;
use super::state::{item_key, ConnectorState, SyncedItem};

const LIST_PAGE_LIMIT: u64 = 100;
/// Safety bound on one listing (pages of 100).
const MAX_LIST_PAGES: usize = 100;
/// Safety bound on pages read for one content object.
const MAX_CONTENT_PAGES: usize = 400;
/// Matches the text Record limit used by `agenteam record create`.
pub const MAX_RECORD_BYTES: usize = 1024 * 1024;
/// A recording with no readable text yet is re-checked at most this often
/// while its Plaud version stays the same.
const EMPTY_RECHECK: Duration = Duration::from_secs(6 * 60 * 60);

/// Where imported text goes. Production is the app's `RecordStore`.
pub trait RecordSink {
    /// New text Record; returns its id and revision.
    fn import(
        &self,
        id: uuid::Uuid,
        content: &str,
        created_at_ms: i64,
    ) -> Result<(String, u64), String>;
    /// Current revision, or `None` when the Record no longer exists.
    fn revision(&self, id: &str) -> Option<u64>;
    /// Replace the content of an untouched imported Record; returns the new revision.
    fn update(&self, id: &str, content: &str, expected_revision: u64) -> Result<u64, String>;
}

#[derive(Debug, Clone, Copy)]
pub struct Labels {
    pub summary: &'static str,
    pub transcript: &'static str,
    pub untitled: &'static str,
    pub minutes: &'static str,
    pub truncated: &'static str,
}

pub const LABELS_ZH: Labels = Labels {
    summary: "摘要",
    transcript: "转写",
    untitled: "Plaud 录音",
    minutes: "分钟",
    truncated: "（内容过长，其余部分请在 Plaud 中查看）",
};

pub const LABELS_EN: Labels = Labels {
    summary: "Summary",
    transcript: "Transcript",
    untitled: "Plaud recording",
    minutes: "min",
    truncated: "(Too long; read the rest in Plaud.)",
};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub imported: u32,
    pub updated: u32,
    /// Recordings that could not be read this time; retried next sync.
    pub failed: u32,
}

#[derive(Debug, Clone)]
struct Listed {
    file_id: String,
    name: String,
    version_ms: Option<i64>,
    created_at_ms: Option<i64>,
    duration_ms: Option<i64>,
}

fn int(value: Option<&Value>) -> Option<i64> {
    value.and_then(Value::as_i64)
}

fn text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn fatal(error: CallError) -> super::error::PlaudError {
    match error {
        CallError::Fatal(error) => error,
        CallError::Tool(_) => err(
            PlaudErrorCode::ProtocolError,
            "Plaud refused to list recordings",
        ),
    }
}

fn list_all(session: &mut McpSession<'_>) -> PlaudResult<Vec<Listed>> {
    let mut out = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..MAX_LIST_PAGES {
        let mut args = json!({ "limit": LIST_PAGE_LIMIT });
        if let Some(cursor) = &cursor {
            args["cursor"] = Value::String(cursor.clone());
        }
        let page = session.call("list_recordings", args).map_err(fatal)?;
        let rows = page
            .get("recordings")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                err(
                    PlaudErrorCode::ProtocolError,
                    "Plaud returned an unreadable recording list",
                )
            })?;
        for row in rows {
            let Some(file_id) = text(row.get("file_id")) else {
                continue;
            };
            if file_id.len() > 256 {
                continue;
            }
            out.push(Listed {
                file_id,
                name: text(row.get("name")).unwrap_or_default(),
                version_ms: int(row.get("version_ms")),
                created_at_ms: int(row.get("created_at_ms")),
                duration_ms: int(row.get("duration_ms")),
            });
        }
        match text(page.get("next_cursor")) {
            Some(next) if Some(&next) != cursor.as_ref() => cursor = Some(next),
            _ => return Ok(out),
        }
    }
    Ok(out)
}

/// The id `read_content` accepts for an inventory entry.
fn content_selector(entry: &Value) -> Option<String> {
    text(entry.get("content_id")).or_else(|| text(entry.get("object_id")))
}

fn readable(entry: &Value, kind: &str) -> bool {
    entry.get("content_type").and_then(Value::as_str) == Some(kind)
        && entry.get("availability").and_then(Value::as_str) == Some("available")
        && entry.get("processing_state").and_then(Value::as_str) != Some("processing")
}

fn pick<'v>(contents: &'v [Value], kinds: &[&str]) -> Option<&'v Value> {
    kinds
        .iter()
        .find_map(|kind| contents.iter().find(|entry| readable(entry, kind)))
}

fn format_clock(ms: i64) -> String {
    let total = ms.max(0) / 1000;
    format!(
        "{:02}:{:02}:{:02}",
        total / 3600,
        (total % 3600) / 60,
        total % 60
    )
}

/// One transcript segment as Markdown. Plaud segments carry a speaker label,
/// a start offset in milliseconds and the spoken text; unknown shapes are
/// kept as their JSON so no content is silently dropped.
pub fn render_item(item: &Value) -> String {
    let Some(object) = item.as_object() else {
        return item
            .as_str()
            .map(str::to_string)
            .unwrap_or_else(|| item.to_string());
    };
    let body = ["content", "text", "sentence"]
        .iter()
        .find_map(|key| text(object.get(*key)));
    let Some(body) = body else {
        return item.to_string();
    };
    let speaker = ["speaker", "original_speaker", "speaker_name"]
        .iter()
        .find_map(|key| text(object.get(*key)));
    let start = ["start_time", "start_ms", "start"]
        .iter()
        .find_map(|key| int(object.get(*key)));
    match (speaker, start) {
        (Some(speaker), Some(start)) => format!("**{speaker}** {}\n{body}", format_clock(start)),
        (Some(speaker), None) => format!("**{speaker}**\n{body}"),
        (None, Some(start)) => format!("{}\n{body}", format_clock(start)),
        (None, None) => body,
    }
}

enum Body {
    Text(String),
    Missing,
}

fn read_body(
    session: &mut McpSession<'_>,
    file_id: &str,
    selector: &str,
) -> Result<Body, CallError> {
    'restart: for _attempt in 0..2 {
        let mut parts: Vec<String> = Vec::new();
        let mut text_run = String::new();
        let mut bytes = 0usize;
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_CONTENT_PAGES {
            let mut args = json!({ "file_id": file_id, "content_id": selector });
            if let Some(cursor) = &cursor {
                args["cursor"] = Value::String(cursor.clone());
            }
            let page = match session.call("read_content", args) {
                Ok(page) => page,
                Err(CallError::Tool(code))
                    if code == "CONTENT_CHANGED" || code == "INVALID_CURSOR" =>
                {
                    continue 'restart;
                }
                Err(other) => return Err(other),
            };
            if let Some(chunk) = page.get("text").and_then(Value::as_str) {
                text_run.push_str(chunk);
                bytes += chunk.len();
            } else if let Some(items) = page.get("items").and_then(Value::as_array) {
                for item in items {
                    let line = render_item(item);
                    bytes += line.len() + 2;
                    parts.push(line);
                }
            }
            if bytes > MAX_RECORD_BYTES {
                break;
            }
            match text(page.get("next_cursor")) {
                Some(next) if page.get("complete").and_then(Value::as_bool) != Some(true) => {
                    cursor = Some(next)
                }
                _ => break,
            }
        }
        if !text_run.trim().is_empty() {
            parts.insert(0, text_run.trim().to_string());
        }
        let joined = parts.join("\n\n");
        return Ok(if joined.trim().is_empty() {
            Body::Missing
        } else {
            Body::Text(joined)
        });
    }
    Err(CallError::Tool("CONTENT_CHANGED".to_string()))
}

fn truncate_utf8(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The imported Record's Markdown. The first line is the title (the Record
/// list derives it from there) and `#Plaud` makes all imports one tag.
pub fn compose(
    title: &str,
    recorded_at: Option<&str>,
    duration_ms: Option<i64>,
    summary: Option<&str>,
    transcript: Option<&str>,
    labels: &Labels,
) -> String {
    let title: String = title
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_start_matches('#')
        .trim()
        .chars()
        .take(80)
        .collect();
    let title = if title.is_empty() {
        labels.untitled.to_string()
    } else {
        title
    };
    let mut meta = vec!["#Plaud".to_string()];
    if let Some(when) = recorded_at {
        meta.push(when.to_string());
    }
    if let Some(ms) = duration_ms.filter(|ms| *ms > 0) {
        meta.push(format!("{} {}", (ms + 59_999) / 60_000, labels.minutes));
    }
    let mut out = format!("# {title}\n\n{}\n", meta.join(" · "));
    if let Some(summary) = summary {
        out.push_str(&format!("\n## {}\n\n{}\n", labels.summary, summary.trim()));
    }
    if let Some(transcript) = transcript {
        out.push_str(&format!("\n## {}\n\n", labels.transcript));
        let room = MAX_RECORD_BYTES.saturating_sub(out.len() + labels.truncated.len() + 8);
        let kept = truncate_utf8(transcript.trim(), room);
        out.push_str(kept);
        if kept.len() < transcript.trim().len() {
            out.push_str("\n\n");
            out.push_str(labels.truncated);
        }
        out.push('\n');
    }
    if out.len() > MAX_RECORD_BYTES {
        out = truncate_utf8(&out, MAX_RECORD_BYTES).to_string();
    }
    out
}

fn local_time(ms: i64) -> Option<String> {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|time| time.format("%Y-%m-%d %H:%M").to_string())
}

pub fn fingerprint(content: &str) -> String {
    format!("{:x}", Sha256::digest(content.as_bytes()))
}

struct Fetched {
    content: String,
    recorded_at_ms: Option<i64>,
}

enum Fetch {
    Ready(Fetched),
    NoText,
    Failed,
}

fn fetch(session: &mut McpSession<'_>, listed: &Listed, labels: &Labels) -> PlaudResult<Fetch> {
    let detail = match session.call("get_recording", json!({ "file_id": listed.file_id })) {
        Ok(detail) => detail,
        Err(CallError::Fatal(error)) => return Err(error),
        Err(CallError::Tool(_)) => return Ok(Fetch::Failed),
    };
    let contents = detail
        .get("contents")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let metadata = detail.get("metadata");
    let mut read = |kinds: &[&str]| -> PlaudResult<Option<String>> {
        let Some(selector) = pick(&contents, kinds).and_then(content_selector) else {
            return Ok(None);
        };
        match read_body(session, &listed.file_id, &selector) {
            Ok(Body::Text(text)) => Ok(Some(text)),
            Ok(Body::Missing) => Ok(None),
            Err(CallError::Fatal(error)) => Err(error),
            Err(CallError::Tool(_)) => Ok(None),
        }
    };
    let summary = read(&["SUMMARY"])?;
    let transcript = read(&["POLISHED_TRANSCRIPT", "TRANSCRIPT"])?;
    if summary.is_none() && transcript.is_none() {
        return Ok(Fetch::NoText);
    }
    let name = metadata
        .and_then(|m| text(m.get("name")))
        .unwrap_or_else(|| listed.name.clone());
    let recorded_at_ms = metadata
        .and_then(|m| int(m.get("start_at_ms")).or_else(|| int(m.get("created_at_ms"))))
        .or(listed.created_at_ms);
    let duration = metadata
        .and_then(|m| int(m.get("duration_ms")))
        .or(listed.duration_ms);
    let content = compose(
        &name,
        recorded_at_ms.and_then(local_time).as_deref(),
        duration,
        summary.as_deref(),
        transcript.as_deref(),
        labels,
    );
    Ok(Fetch::Ready(Fetched {
        content,
        recorded_at_ms,
    }))
}

/// Run one sync. `persist` is called after every recording that changed the
/// state, so progress survives an interrupted run.
pub fn sync_once(
    session: &mut McpSession<'_>,
    sink: &dyn RecordSink,
    state: &mut ConnectorState,
    region: PlaudRegion,
    now_ms: u64,
    labels: &Labels,
    persist: &mut dyn FnMut(&ConnectorState) -> PlaudResult<()>,
) -> PlaudResult<SyncReport> {
    session.initialize()?;
    let listed = list_all(session)?;
    let mut report = SyncReport::default();
    for recording in listed {
        let key = match &state.account_id {
            Some(account) => format!("{}@{account}:{}", region.as_str(), recording.file_id),
            None => item_key(region, &recording.file_id),
        };
        let mut item: SyncedItem = state.items.get(&key).cloned().unwrap_or_default();
        item.account_id = state.account_id.clone();
        if item.record_revision == 0
            && item
                .record_id
                .as_ref()
                .is_some_and(|id| sink.revision(id).is_none())
        {
            item.record_id = None;
        }
        if item.record_revision == 0 && item.record_id.is_some() {
            item.record_revision = 1;
        }
        if item.dismissed {
            continue;
        }
        let same_version =
            recording.version_ms.is_some() && item.version_ms == recording.version_ms;
        if let Some(record_id) = item.record_id.clone() {
            if sink.revision(&record_id).is_none() {
                item.dismissed = true;
                state.items.insert(key, item);
                persist(state)?;
                continue;
            }
            if same_version {
                continue;
            }
        } else if same_version
            && item
                .empty_checked_at_ms
                .is_some_and(|at| now_ms.saturating_sub(at) < EMPTY_RECHECK.as_millis() as u64)
        {
            continue;
        }

        let fetched = match fetch(session, &recording, labels)? {
            Fetch::Failed => {
                report.failed += 1;
                continue;
            }
            Fetch::NoText => {
                item.version_ms = recording.version_ms;
                item.empty_checked_at_ms = Some(now_ms);
                state.items.insert(key, item);
                persist(state)?;
                continue;
            }
            Fetch::Ready(fetched) => fetched,
        };
        let print = fingerprint(&fetched.content);
        match item.record_id.clone() {
            Some(record_id) => {
                let current = sink.revision(&record_id);
                match current {
                    None => item.dismissed = true,
                    Some(revision)
                        if revision == item.record_revision
                            && item.fingerprint.as_deref() != Some(print.as_str()) =>
                    {
                        match sink.update(&record_id, &fetched.content, revision) {
                            Ok(revision) => {
                                item.record_revision = revision;
                                item.fingerprint = Some(print);
                                report.updated += 1;
                            }
                            Err(_) => {
                                report.failed += 1;
                                continue;
                            }
                        }
                    }
                    // Unchanged text, or the user edited the Record.
                    Some(_) => {}
                }
            }
            None => {
                // Publish the link first so the Record event cannot race ahead of its aliases.
                let id = uuid::Uuid::new_v4();
                item.record_id = Some(id.to_string());
                state.items.insert(key.clone(), item.clone());
                persist(state)?;
                match sink.import(id, &fetched.content, fetched.recorded_at_ms.unwrap_or(0)) {
                    Ok((record_id, revision)) => {
                        item.record_id = Some(record_id);
                        item.record_revision = revision;
                        item.fingerprint = Some(print);
                        report.imported += 1;
                    }
                    Err(_) => {
                        report.failed += 1;
                        continue;
                    }
                }
            }
        }
        item.version_ms = recording.version_ms;
        item.empty_checked_at_ms = None;
        state.items.insert(key, item);
        persist(state)?;
    }
    Ok(report)
}
