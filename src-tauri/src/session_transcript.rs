//! Read-only product transcript V2 codec. SessionStore remains the only writer.
//! The raw wire fixtures are shared with Node; neither runtime's native history
//! nor the search index can repair or choose a different product history.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

const MAX_LINE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
type Result<T> = std::result::Result<T, String>;

#[derive(Debug, PartialEq, Eq)]
pub enum TranscriptFormat {
    Legacy,
    V2,
    Conflict,
    Unsupported,
    Unindexed,
}

pub fn resolve_format(
    metadata: Option<&Value>,
    legacy_exists: bool,
    v2_exists: bool,
) -> TranscriptFormat {
    let Some(metadata) = metadata else {
        return TranscriptFormat::Unindexed;
    };
    match metadata.get("transcriptFormat") {
        Some(value) if value.as_f64() == Some(2.0) => {
            if legacy_exists {
                TranscriptFormat::Conflict
            } else {
                TranscriptFormat::V2
            }
        }
        Some(_) => TranscriptFormat::Unsupported,
        None if v2_exists => TranscriptFormat::Conflict,
        None => TranscriptFormat::Legacy,
    }
}

pub fn session_format(
    data_dir: &Path,
    session_id: &str,
    metadata: Option<&Value>,
) -> Result<TranscriptFormat> {
    if !is_valid_session_id(session_id) {
        return Err("Invalid product session ID".into());
    }
    let legacy = data_dir.join("sessions");
    Ok(resolve_format(
        metadata,
        legacy.join(format!("{session_id}.jsonl")).exists()
            || legacy.join(format!("{session_id}.json")).exists(),
        data_dir
            .join("sessions-v2")
            .join(format!("{session_id}.jsonl"))
            .exists(),
    ))
}

pub fn is_valid_session_id(id: &str) -> bool {
    !id.is_empty() && id.len() < 100 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
enum TextField {
    Text,
    Thinking,
    InputJson,
    Result,
}

impl TextField {
    fn parse(value: &str) -> Result<Self> {
        match value {
            "text" => Ok(Self::Text),
            "thinking" => Ok(Self::Thinking),
            "inputJson" => Ok(Self::InputJson),
            "result" => Ok(Self::Result),
            _ => Err("Invalid text field".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Thinking => "thinking",
            Self::InputJson => "inputJson",
            Self::Result => "result",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TextSlotKey {
    block_id: Option<String>,
    subagent_tool_id: Option<String>,
    field: TextField,
}

#[derive(Default, Debug)]
pub struct Projection {
    pub messages: HashMap<String, Arc<Value>>,
    pub order: Vec<String>,
    pub turns: HashMap<String, Arc<Value>>,
    /// Cached UTF-16 code-unit lengths per (message_id -> text slot) so
    /// streaming `text-append` validation is O(|delta|) instead of O(|text|).
    utf16_lengths: HashMap<String, HashMap<TextSlotKey, u64>>,
}

impl Projection {
    fn invalidate_utf16_cache(&mut self, message_id: &str) {
        self.utf16_lengths.remove(message_id);
    }
}

/// Persisted multi-anchor fingerprint for a committed V2 transcript prefix.
/// Never relies on filesystem `mtime`; verifies file length + header hash +
/// last committed line offset/hash before skipping a cold fold.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSignature {
    pub generation: String,
    pub revision: u64,
    pub valid_bytes: u64,
    pub header_hash: String,
    pub last_line_start: u64,
    pub last_line_hash: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Tail {
    Clean,
    Incomplete,
    Invalid,
}

#[derive(Debug)]
pub struct Transcript {
    pub generation: String,
    pub revision: u64,
    pub last_batch_id: Option<String>,
    pub valid_bytes: u64,
    pub tail: Tail,
    pub projection: Projection,
    baseline_complete: bool,
    base_revision: u64,
    header_line: String,
    // The accepted last batch is checked before resuming the byte cursor. A
    // replacement, truncation or repaired tail cannot masquerade as append.
    last_line_start: u64,
    last_line: String,
}

fn string<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing string: {key}"))
}
fn integer(value: &Value, key: &str) -> Result<u64> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= MAX_SAFE_INTEGER as f64)
        .map(|n| n as u64)
        .ok_or_else(|| format!("Invalid integer: {key}"))
}
fn array<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>> {
    value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("Missing array: {key}"))
}
fn strings(value: &Value, key: &str) -> Result<Vec<String>> {
    array(value, key)?
        .iter()
        .map(|v| {
            v.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "Invalid string array".into())
        })
        .collect()
}
fn object<'a>(value: &'a Value, key: &str) -> Result<&'a Map<String, Value>> {
    value
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| format!("Missing object: {key}"))
}
fn content(value: &Value) -> bool {
    value.is_string()
        || value.as_array().is_some_and(|blocks| {
            blocks
                .iter()
                .all(|b| b.is_object() && string(b, "id").is_ok() && string(b, "type").is_ok())
        })
}
static MESSAGE_DETAILS: LazyLock<HashMap<String, ()>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../src/shared/session-transcript-message-details.json"
    ))
    .expect("shared transcript message detail fields")
});

fn validate_operation(op: &Value) -> Result<()> {
    match string(op, "kind")? {
        "message-create" => {
            let message = op.get("message").ok_or("Missing message")?;
            string(message, "id")?;
            string(message, "timestamp")?;
            if !matches!(string(message, "role")?, "user" | "assistant")
                || !message.get("content").is_some_and(content)
            {
                return Err("Invalid message".into());
            }
        }
        "message-update" => {
            string(op, "messageId")?;
            if !object(op, "details")?
                .keys()
                .all(|k| MESSAGE_DETAILS.contains_key(k))
            {
                return Err("Invalid message details".into());
            }
            if op.get("clear").is_some()
                && !strings(op, "clear")?
                    .iter()
                    .all(|k| MESSAGE_DETAILS.contains_key(k))
            {
                return Err("Invalid cleared fields".into());
            }
        }
        "content-confirm" => {
            string(op, "messageId")?;
            if !op.get("content").is_some_and(content) {
                return Err("Invalid content".into());
            }
        }
        "block-upsert" => {
            string(op, "messageId")?;
            let block = op.get("block").ok_or("Missing block")?;
            string(block, "id")?;
            string(block, "type")?;
        }
        "blocks-remove" => {
            string(op, "messageId")?;
            strings(op, "blockIds")?;
        }
        "block-update" => {
            string(op, "messageId")?;
            string(op, "blockId")?;
            let target = string(op, "target")?;
            if !matches!(target, "block" | "tool")
                || object(op, "details")?
                    .keys()
                    .any(|k| ["id", "type", "tool"].contains(&k.as_str()))
            {
                return Err("Invalid block update".into());
            }
            if op.get("subagentToolId").is_some() {
                string(op, "subagentToolId")?;
                if target != "tool" {
                    return Err("Invalid nested target".into());
                }
            }
        }
        "subagents-remove" => {
            string(op, "messageId")?;
            string(op, "blockId")?;
            strings(op, "toolIds")?;
        }
        "subagent-upsert" => {
            string(op, "messageId")?;
            string(op, "blockId")?;
            string(op.get("call").ok_or("Missing call")?, "id")?;
        }
        "text-append" => {
            string(op, "messageId")?;
            string(op, "text")?;
            integer(op, "offset")?;
            if !matches!(
                string(op, "field")?,
                "text" | "thinking" | "inputJson" | "result"
            ) {
                return Err("Invalid text field".into());
            }
            for key in ["blockId", "subagentToolId"] {
                if op.get(key).is_some() {
                    string(op, key)?;
                }
            }
        }
        "messages-remove" => {
            strings(op, "messageIds")?;
        }
        "turn-update" => {
            let turn = op.get("turn").ok_or("Missing turn")?;
            string(turn, "id")?;
            if !(turn.get("rootUserMessageId").is_none()
                && turn.get("origin").and_then(Value::as_str) == Some("collaboration"))
            {
                string(turn, "rootUserMessageId")?;
            }
            string(turn, "startedAt")?;
            if !matches!(
                string(turn, "status")?,
                "running" | "complete" | "stopped" | "error" | "interrupted"
            ) {
                return Err("Invalid turn status".into());
            }
        }
        _ => return Err("Unknown transcript operation".into()),
    }
    Ok(())
}

fn require_message<'a>(projection: &'a mut Projection, op: &Value) -> Result<&'a mut Value> {
    projection
        .messages
        .get_mut(string(op, "messageId")?)
        .map(Arc::make_mut)
        .ok_or_else(|| "Unknown transcript message".into())
}
fn blocks(message: &mut Value) -> Result<&mut Vec<Value>> {
    message
        .get_mut("content")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "Message has no blocks".into())
}
fn block_by_id<'a>(message: &'a mut Value, id: &str) -> Result<&'a mut Value> {
    blocks(message)?
        .iter_mut()
        .find(|b| b.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| "Unknown transcript block".into())
}
fn block<'a>(message: &'a mut Value, op: &Value) -> Result<&'a mut Value> {
    block_by_id(message, string(op, "blockId")?)
}
fn tool_by_id<'a>(
    block: &'a mut Value,
    subagent_tool_id: Option<&str>,
) -> Result<&'a mut Map<String, Value>> {
    let tool = block
        .get_mut("tool")
        .and_then(Value::as_object_mut)
        .ok_or("Block has no tool")?;
    if let Some(id) = subagent_tool_id.filter(|s| !s.is_empty()) {
        tool.get_mut("subagentCalls")
            .and_then(Value::as_array_mut)
            .ok_or("No nested calls")?
            .iter_mut()
            .find(|call| call.get("id").and_then(Value::as_str) == Some(id))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| "Unknown nested tool".into())
    } else {
        Ok(tool)
    }
}
fn tool<'a>(block: &'a mut Value, op: &Value) -> Result<&'a mut Map<String, Value>> {
    let subagent_id = op
        .get("subagentToolId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    tool_by_id(block, subagent_id)
}

struct TextAppendUndo {
    message_id: String,
    slot_key: TextSlotKey,
    is_message_content: bool,
    prev_byte_len: usize,
    prev_utf16_len: Option<u64>,
    created_field: bool,
}

fn apply_text_append(projection: &mut Projection, op: &Value) -> Result<TextAppendUndo> {
    let message_id = string(op, "messageId")?;
    let field = TextField::parse(string(op, "field")?)?;
    let expected_offset = integer(op, "offset")?;
    let delta = string(op, "text")?;
    let block_id_opt = op
        .get("blockId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let subagent_id_opt = op
        .get("subagentToolId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let Projection {
        messages,
        utf16_lengths,
        ..
    } = projection;
    let message = messages
        .get_mut(message_id)
        .map(Arc::make_mut)
        .ok_or_else(|| "Unknown transcript message".to_string())?;

    let is_message_content =
        block_id_opt.is_none() && field == TextField::Text && message["content"].is_string();
    let slot_key = TextSlotKey {
        block_id: if is_message_content {
            None
        } else {
            block_id_opt.map(str::to_owned)
        },
        subagent_tool_id: if is_message_content || matches!(field, TextField::Text | TextField::Thinking) {
            None
        } else {
            subagent_id_opt.map(str::to_owned)
        },
        field,
    };

    let cached_utf16 = utf16_lengths
        .get(message_id)
        .and_then(|slots| slots.get(&slot_key))
        .copied();

    let (value, created_field) = if is_message_content {
        (message.get_mut("content").ok_or("No content")?, false)
    } else {
        let blk = block_by_id(message, string(op, "blockId")?)?;
        let container = if matches!(field, TextField::Text | TextField::Thinking) {
            blk.as_object_mut().ok_or("Invalid block")?
        } else {
            tool_by_id(blk, subagent_id_opt)?
        };
        let key_str = field.as_str();
        let existed = container.contains_key(key_str);
        let val = container
            .entry(key_str)
            .or_insert_with(|| Value::String(String::new()));
        (val, !existed)
    };

    let Value::String(text) = value else {
        return Err("Append target is not text".into());
    };
    let current_utf16 = cached_utf16.unwrap_or_else(|| text.encode_utf16().count() as u64);
    if current_utf16 != expected_offset {
        if created_field && !is_message_content {
            if let Ok(blk) = block_by_id(message, string(op, "blockId")?) {
                let container = if matches!(field, TextField::Text | TextField::Thinking) {
                    blk.as_object_mut()
                } else {
                    tool_by_id(blk, subagent_id_opt).ok()
                };
                if let Some(container) = container {
                    container.remove(field.as_str());
                }
            }
        }
        return Err("Non-contiguous transcript text".into());
    }

    let prev_byte_len = text.len();
    text.push_str(delta);
    let new_utf16 = current_utf16 + delta.encode_utf16().count() as u64;
    utf16_lengths
        .entry(message_id.to_owned())
        .or_default()
        .insert(slot_key.clone(), new_utf16);

    Ok(TextAppendUndo {
        message_id: message_id.to_owned(),
        slot_key,
        is_message_content,
        prev_byte_len,
        prev_utf16_len: cached_utf16,
        created_field,
    })
}

fn rollback_text_append(projection: &mut Projection, undo: TextAppendUndo) {
    let Projection {
        messages,
        utf16_lengths,
        ..
    } = projection;
    if let Some(message_arc) = messages.get_mut(&undo.message_id) {
        let message = Arc::make_mut(message_arc);
        if undo.is_message_content {
            if let Some(Value::String(text)) = message.get_mut("content") {
                text.truncate(undo.prev_byte_len);
            }
        } else if let Some(ref blk_id) = undo.slot_key.block_id {
            if let Ok(blk) = block_by_id(message, blk_id) {
                let container = if matches!(undo.slot_key.field, TextField::Text | TextField::Thinking) {
                    blk.as_object_mut()
                } else {
                    tool_by_id(blk, undo.slot_key.subagent_tool_id.as_deref()).ok()
                };
                if let Some(container) = container {
                    if undo.created_field {
                        container.remove(undo.slot_key.field.as_str());
                    } else if let Some(Value::String(text)) =
                        container.get_mut(undo.slot_key.field.as_str())
                    {
                        text.truncate(undo.prev_byte_len);
                    }
                }
            }
        }
    }
    if let Some(slots) = utf16_lengths.get_mut(&undo.message_id) {
        match undo.prev_utf16_len {
            Some(prev) => {
                slots.insert(undo.slot_key, prev);
            }
            None => {
                slots.remove(&undo.slot_key);
            }
        }
    }
}

fn apply_operation(projection: &mut Projection, op: &Value) -> Result<()> {
    match string(op, "kind")? {
        "message-create" => {
            let message = &op["message"];
            let id = string(message, "id")?;
            if projection.messages.contains_key(id) {
                return Err("Duplicate transcript message".into());
            }
            projection.invalidate_utf16_cache(id);
            projection.order.push(id.to_owned());
            projection
                .messages
                .insert(id.to_owned(), Arc::new(message.clone()));
        }
        "message-update" => {
            let message = require_message(projection, op)?
                .as_object_mut()
                .ok_or("Invalid message")?;
            message.extend(object(op, "details")?.clone());
            if op.get("clear").is_some() {
                for key in strings(op, "clear")? {
                    message.remove(&key);
                }
            }
        }
        "content-confirm" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            require_message(projection, op)?["content"] = op["content"].clone();
        }
        "block-upsert" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            let message = require_message(projection, op)?;
            if message["content"].as_str() == Some("") {
                message["content"] = Value::Array(Vec::new());
            }
            let content = blocks(message)?;
            let value = &op["block"];
            if let Some(old) = content.iter_mut().find(|b| b["id"] == value["id"]) {
                *old = value.clone();
            } else {
                content.push(value.clone());
            }
        }
        "blocks-remove" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            let removed = strings(op, "blockIds")?;
            blocks(require_message(projection, op)?)?
                .retain(|b| !removed.iter().any(|id| b["id"] == *id));
        }
        "block-update" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            let block = block(require_message(projection, op)?, op)?;
            let target = if string(op, "target")? == "block" {
                block.as_object_mut().ok_or("Invalid block")?
            } else {
                tool(block, op)?
            };
            target.extend(object(op, "details")?.clone());
        }
        "subagents-remove" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            let removed = strings(op, "toolIds")?;
            let parent = tool(block(require_message(projection, op)?, op)?, op)?;
            parent
                .get_mut("subagentCalls")
                .and_then(Value::as_array_mut)
                .ok_or("Nested removal has no calls")?
                .retain(|call| !removed.iter().any(|id| call["id"] == *id));
        }
        "subagent-upsert" => {
            let id = string(op, "messageId")?;
            projection.invalidate_utf16_cache(id);
            let block = block(require_message(projection, op)?, op)?;
            let tool = block
                .get_mut("tool")
                .and_then(Value::as_object_mut)
                .ok_or("No parent tool")?;
            let calls = tool
                .entry("subagentCalls")
                .or_insert_with(|| Value::Array(Vec::new()));
            if !calls.is_array() {
                *calls = Value::Array(Vec::new());
            }
            let calls = calls.as_array_mut().ok_or("Invalid calls")?;
            let call = &op["call"];
            if let Some(old) = calls.iter_mut().find(|c| c["id"] == call["id"]) {
                *old = call.clone();
            } else {
                calls.push(call.clone());
            }
        }
        "text-append" => {
            apply_text_append(projection, op)?;
        }
        "messages-remove" => {
            let ids: HashSet<String> = strings(op, "messageIds")?.into_iter().collect();
            for id in &ids {
                projection.invalidate_utf16_cache(id);
            }
            projection.messages.retain(|id, _| !ids.contains(id));
            projection.order.retain(|id| !ids.contains(id));
            projection.turns.retain(|_, turn| {
                !turn
                    .get("rootUserMessageId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| ids.contains(id))
            });
        }
        "turn-update" => {
            let turn = &op["turn"];
            projection
                .turns
                .insert(string(turn, "id")?.to_owned(), Arc::new(turn.clone()));
        }
        _ => return Err("Unknown transcript operation".into()),
    }
    Ok(())
}

/// Undo only touched rows; a bad batch never leaks half its operations.
/// Pure `text-append` batches mutate in place (Arc refcount stays 1, avoiding
/// O(N^2) deep clones of multi-MB messages) and roll back by truncating bytes.
fn apply_batch(projection: &mut Projection, operations: &[Value]) -> Result<HashSet<String>> {
    let mut touched = HashSet::new();
    let mut turn_ids = HashSet::new();
    let mut removes = false;
    let mut all_text_appends = !operations.is_empty();
    for op in operations {
        validate_operation(op)?;
        let kind = string(op, "kind")?;
        if kind != "text-append" {
            all_text_appends = false;
        }
        match kind {
            "message-create" => {
                touched.insert(string(&op["message"], "id")?.to_owned());
            }
            "messages-remove" => {
                removes = true;
                let removed: HashSet<String> = strings(op, "messageIds")?.into_iter().collect();
                for (id, turn) in &projection.turns {
                    if turn
                        .get("rootUserMessageId")
                        .and_then(Value::as_str)
                        .is_some_and(|id| removed.contains(id))
                    {
                        turn_ids.insert(id.clone());
                    }
                }
                touched.extend(removed);
            }
            "turn-update" => {
                turn_ids.insert(string(&op["turn"], "id")?.to_owned());
            }
            _ => {
                touched.insert(string(op, "messageId")?.to_owned());
            }
        }
    }
    if all_text_appends {
        let mut undo_log = Vec::with_capacity(operations.len());
        for op in operations {
            match apply_text_append(projection, op) {
                Ok(undo) => undo_log.push(undo),
                Err(error) => {
                    for undo in undo_log.into_iter().rev() {
                        rollback_text_append(projection, undo);
                    }
                    return Err(error);
                }
            }
        }
        return Ok(touched);
    }
    let before: Vec<_> = touched
        .iter()
        .map(|id| (id.clone(), projection.messages.get(id).cloned()))
        .collect();
    let turns: Vec<_> = turn_ids
        .iter()
        .map(|id| (id.clone(), projection.turns.get(id).cloned()))
        .collect();
    let previous_order = removes.then(|| projection.order.clone());
    let previous_len = projection.order.len();
    for op in operations {
        if let Err(error) = apply_operation(projection, op) {
            for (id, message) in before {
                projection.invalidate_utf16_cache(&id);
                match message {
                    Some(m) => {
                        projection.messages.insert(id, m);
                    }
                    None => {
                        projection.messages.remove(&id);
                    }
                }
            }
            for (id, turn) in turns {
                match turn {
                    Some(t) => {
                        projection.turns.insert(id, t);
                    }
                    None => {
                        projection.turns.remove(&id);
                    }
                }
            }
            if let Some(order) = previous_order {
                projection.order = order;
            } else {
                projection.order.truncate(previous_len);
            }
            return Err(error);
        }
    }
    Ok(touched)
}

impl Transcript {
    pub fn from_header(line: &str, session_id: &str) -> Result<Self> {
        let header: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        if header["kind"] != "session-transcript"
            || header["version"].as_f64() != Some(2.0)
            || header["sessionId"] != session_id
            || string(&header, "generation")?.is_empty()
        {
            return Err("Invalid or unsupported transcript header".into());
        }
        let base_revision = integer(&header, "baseRevision")?;
        let baseline = header["baseline"]
            .as_bool()
            .ok_or("Invalid baseline header")?;
        Ok(Self {
            generation: string(&header, "generation")?.into(),
            revision: base_revision,
            base_revision,
            last_batch_id: None,
            valid_bytes: line.len() as u64 + 1,
            tail: Tail::Clean,
            projection: Projection::default(),
            baseline_complete: !baseline,
            header_line: line.into(),
            last_line_start: 0,
            last_line: line.into(),
        })
    }

    fn apply_line(&mut self, line: &str) -> Result<HashSet<String>> {
        if line.len() as u64 > MAX_LINE_BYTES {
            return Err("Transcript line exceeds limit".into());
        }
        let (body, suffix) = line
            .strip_prefix("{\"batch\":")
            .and_then(|s| s.rsplit_once(",\"checksum\":\""))
            .ok_or("Invalid batch envelope")?;
        let expected = suffix.strip_suffix("\"}").ok_or("Invalid checksum")?;
        if expected != format!("{:x}", Sha256::digest(body.as_bytes())) {
            return Err("Invalid batch checksum".into());
        }
        let batch: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
        let id = string(&batch, "id")?;
        let revision = integer(&batch, "revision")?;
        let from = integer(&batch, "fromRevision")?;
        match string(&batch, "mode")? {
            "baseline"
                if !self.baseline_complete && revision == self.base_revision && from == 0 => {}
            "delta" if self.baseline_complete && from == self.revision + 1 && revision >= from => {}
            _ => return Err("Non-contiguous transcript revision".into()),
        }
        let touched = apply_batch(&mut self.projection, array(&batch, "operations")?)?;
        if batch["mode"] == "baseline" && batch.get("baselineEnd").is_some_and(json_truthy) {
            self.baseline_complete = true;
        }
        self.revision = revision;
        self.last_batch_id = Some(id.into());
        self.last_line_start = self.valid_bytes;
        self.valid_bytes += line.len() as u64 + 1;
        self.last_line = line.into();
        Ok(touched)
    }

    fn read_tail(&mut self, reader: &mut impl BufRead) -> Result<HashSet<String>> {
        self.tail = Tail::Clean;
        let mut touched = HashSet::new();
        loop {
            match read_line(reader)? {
                Line::Complete(line) => match self.apply_line(&line) {
                    Ok(ids) => touched.extend(ids),
                    Err(_) => {
                        self.tail = Tail::Invalid;
                        break;
                    }
                },
                Line::End => break,
                Line::Incomplete => {
                    self.tail = Tail::Incomplete;
                    break;
                }
                Line::Invalid => {
                    self.tail = Tail::Invalid;
                    break;
                }
            }
        }
        if !self.baseline_complete {
            return Err("Incomplete transcript baseline".into());
        }
        Ok(touched)
    }

    /// Return None when the cached prefix no longer belongs to this file. The
    /// caller must discard the derived projection and perform a cold fold.
    pub fn extend_file(&mut self, file: &mut File) -> Result<Option<HashSet<String>>> {
        if file.metadata().map_err(|e| e.to_string())?.len() < self.valid_bytes {
            return Ok(None);
        }
        file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(&mut *file);
        if !matches!(read_line(&mut reader)?, Line::Complete(ref line) if line == &self.header_line)
        {
            return Ok(None);
        }
        reader
            .seek(SeekFrom::Start(self.last_line_start))
            .map_err(|e| e.to_string())?;
        if !matches!(read_line(&mut reader)?, Line::Complete(ref line) if line == &self.last_line) {
            return Ok(None);
        }
        reader
            .seek(SeekFrom::Start(self.valid_bytes))
            .map_err(|e| e.to_string())?;
        self.read_tail(&mut reader).map(Some)
    }

    /// Produce a persisted multi-anchor fingerprint for this committed prefix.
    pub fn signature(&self) -> TranscriptSignature {
        TranscriptSignature {
            generation: self.generation.clone(),
            revision: self.revision,
            valid_bytes: self.valid_bytes,
            header_hash: sha256_hex(self.header_line.as_bytes()),
            last_line_start: self.last_line_start,
            last_line_hash: sha256_hex(self.last_line.as_bytes()),
        }
    }

    /// Estimate the in-memory footprint of the folded projection instead of
    /// using the raw JSONL byte size (`valid_bytes`), which can be 10x larger
    /// than the folded messages because of streaming `text-append` envelopes.
    pub fn estimated_memory_bytes(&self) -> u64 {
        let mut total = (self.header_line.len() + self.last_line.len()) as u64;
        for (id, msg) in &self.projection.messages {
            total = total.saturating_add(id.len() as u64 + estimate_json_bytes(msg));
        }
        total
    }
}

fn estimate_json_bytes(value: &Value) -> u64 {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 16,
        Value::String(s) => 24 + s.len() as u64,
        Value::Array(items) => {
            24 + items
                .iter()
                .fold(0u64, |acc, item| acc.saturating_add(estimate_json_bytes(item)))
        }
        Value::Object(map) => {
            48 + map.iter().fold(0u64, |acc, (k, v)| {
                acc.saturating_add(24 + k.len() as u64 + estimate_json_bytes(v))
            })
        }
    }
}

/// Fast O(1)-IO verification that an on-disk V2 file still matches a persisted
/// `TranscriptSignature`: exact file size, header line SHA-256, and last
/// committed line offset + SHA-256. Never trusts filesystem `mtime`.
pub fn verify_file_signature(file: &mut File, signature: &TranscriptSignature) -> Result<bool> {
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    if file_len != signature.valid_bytes || signature.last_line_start >= signature.valid_bytes {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(&mut *file);
    let Line::Complete(header_line) = read_line(&mut reader)? else {
        return Ok(false);
    };
    if sha256_hex(header_line.as_bytes()) != signature.header_hash {
        return Ok(false);
    }
    reader
        .seek(SeekFrom::Start(signature.last_line_start))
        .map_err(|e| e.to_string())?;
    let Line::Complete(last_line) = read_line(&mut reader)? else {
        return Ok(false);
    };
    let expected_end = signature
        .last_line_start
        .saturating_add(last_line.len() as u64)
        .saturating_add(1);
    if expected_end != signature.valid_bytes {
        return Ok(false);
    }
    Ok(sha256_hex(last_line.as_bytes()) == signature.last_line_hash)
}

fn json_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
enum Line {
    Complete(String),
    End,
    Incomplete,
    Invalid,
}
fn read_line(reader: &mut impl BufRead) -> Result<Line> {
    let mut bytes = Vec::new();
    // A corrupt file without a newline cannot allocate unbounded memory.
    reader
        .take(MAX_LINE_BYTES + 2)
        .read_until(b'\n', &mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.is_empty() {
        return Ok(Line::End);
    }
    if bytes.last() != Some(&b'\n') {
        return Ok(if bytes.len() as u64 > MAX_LINE_BYTES {
            Line::Invalid
        } else {
            Line::Incomplete
        });
    }
    bytes.pop();
    if bytes.len() as u64 > MAX_LINE_BYTES {
        return Ok(Line::Invalid);
    }
    Ok(match String::from_utf8(bytes) {
        Ok(line) => Line::Complete(line),
        Err(_) => Line::Invalid,
    })
}

pub fn read_transcript(reader: impl Read, session_id: &str) -> Result<Transcript> {
    let mut reader = BufReader::new(reader);
    let Line::Complete(line) = read_line(&mut reader)? else {
        return Err("Incomplete transcript header".into());
    };
    let mut transcript = Transcript::from_header(&line, session_id)?;
    transcript.read_tail(&mut reader)?;
    Ok(transcript)
}

pub fn read_file(path: &Path, session_id: &str) -> Result<Transcript> {
    read_transcript(
        File::open(path).map_err(|e| format!("Open product transcript: {e}"))?,
        session_id,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn fixtures() -> Value {
        serde_json::from_str(include_str!(
            "../../src/shared/fixtures/session-transcript-v2.json"
        ))
        .unwrap()
    }

    #[test]
    #[ignore = "Run against synthetic files from scripts/benchmark-session-transcript.mjs --keep-fixtures"]
    fn benchmark_cold_fold() {
        let root = std::env::var("AGENTEAM_TRANSCRIPT_BENCH_DIR")
            .expect("synthetic fixture directory required");
        for mib in [10, 100] {
            let id = format!("cold{mib}");
            let path = Path::new(&root).join(format!("{id}.jsonl"));
            let mut samples = Vec::new();
            for _ in 0..5 {
                let start = std::time::Instant::now();
                let transcript = read_file(&path, &id).unwrap();
                assert_eq!(transcript.projection.order.len(), mib);
                assert_eq!(transcript.tail, Tail::Clean);
                samples.push(start.elapsed().as_millis());
            }
            eprintln!("V2 Rust cold {mib} MiB: samples_ms={samples:?}");
        }
    }

    #[test]
    fn node_rust_wire_parity() {
        for case in fixtures()["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let result =
                read_transcript(case["wire"].as_str().unwrap().as_bytes(), "fixture-session");
            if case["error"] == true {
                assert!(result.is_err(), "{name}");
                continue;
            }
            let result = result.unwrap_or_else(|e| panic!("{name}: {e}"));
            let messages: Vec<&Value> = result
                .projection
                .order
                .iter()
                .map(|id| &*result.projection.messages[id])
                .collect();
            let turns: Vec<&Value> = result.projection.turns.values().map(|t| &**t).collect();
            let actual = json!({"messages":messages, "turns":turns, "revision":result.revision,
                "lastBatchId":result.last_batch_id,"validBytes":result.valid_bytes,
                "tail":match result.tail { Tail::Clean=>"clean", Tail::Incomplete=>"incomplete",Tail::Invalid=>"invalid" }});
            assert_eq!(actual, case["expected"], "{name}");
        }
    }

    #[test]
    fn node_rust_format_parity() {
        for case in fixtures()["formats"].as_array().unwrap() {
            let result = resolve_format(
                case.get("metadata"),
                case["legacyFileExists"].as_bool().unwrap(),
                case["v2FileExists"].as_bool().unwrap(),
            );
            assert_eq!(
                format!("{result:?}").to_lowercase(),
                case["expected"].as_str().unwrap(),
                "{case}"
            );
        }
    }

    #[test]
    fn cursor_checks_generation_and_last_committed_batch_before_tail() {
        let cases = fixtures();
        let find = |name| {
            cases["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|c| c["name"] == name)
                .unwrap()["wire"]
                .as_str()
                .unwrap()
        };
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("fixture-session.jsonl");
        std::fs::write(&path, find("interrupted-open-turn")).unwrap();
        let mut transcript = read_file(&path, "fixture-session").unwrap();
        std::fs::write(&path, find("utf16-offset")).unwrap();
        let changed = transcript
            .extend_file(&mut File::open(&path).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(changed, HashSet::from(["a1".into()]));
        assert_eq!(transcript.revision, 4);
        // Same-size replacement also invalidates the generation-bound cursor.
        std::fs::write(&path, find("utf16-offset").replace("\"g1\"", "\"g2\"")).unwrap();
        assert!(transcript
            .extend_file(&mut File::open(&path).unwrap())
            .unwrap()
            .is_none());
        // Retaining the header while replacing an accepted batch also fails.
        std::fs::write(&path, find("utf16-offset").replace("\"b2\"", "\"xx\"")).unwrap();
        assert!(transcript
            .extend_file(&mut File::open(&path).unwrap())
            .unwrap()
            .is_none());
    }

    fn make_batch_line(revision: u64, operations: Value) -> String {
        let body = json!({
            "id": format!("b-{revision}"),
            "mode": "delta",
            "fromRevision": revision,
            "revision": revision,
            "operations": operations,
        })
        .to_string();
        format!(
            "{{\"batch\":{body},\"checksum\":\"{:x}\"}}\n",
            Sha256::digest(body.as_bytes())
        )
    }

    #[test]
    fn streaming_text_appends_preserve_utf16_cache_and_rollback_atomically() {
        let header = json!({
            "kind": "session-transcript",
            "version": 2,
            "sessionId": "stream-session",
            "generation": "g1",
            "baseRevision": 0,
            "baseline": false
        });
        let mut wire = format!("{header}\n");
        wire.push_str(&make_batch_line(
            1,
            json!([{
                "kind": "message-create",
                "message": {
                    "id": "m1",
                    "role": "assistant",
                    "timestamp": "2026-12-12T00:00:00Z",
                    "content": [{"id": "b1", "type": "text", "text": ""}]
                }
            }]),
        ));
        let mut expected = String::new();
        let mut utf16_offset: u64 = 0;
        let chunks = ["你好", "🚀", "world!", "流畅度100x"];
        for i in 0..200u64 {
            let chunk = chunks[(i as usize) % chunks.len()];
            wire.push_str(&make_batch_line(
                i + 2,
                json!([{
                    "kind": "text-append",
                    "messageId": "m1",
                    "blockId": "b1",
                    "field": "text",
                    "offset": utf16_offset,
                    "text": chunk
                }]),
            ));
            expected.push_str(chunk);
            utf16_offset += chunk.encode_utf16().count() as u64;
        }
        // Append a malformed multi-op text-append batch: first op succeeds,
        // second op has a wrong offset -> entire batch must roll back cleanly.
        wire.push_str(&make_batch_line(
            202,
            json!([
                {
                    "kind": "text-append",
                    "messageId": "m1",
                    "blockId": "b1",
                    "field": "text",
                    "offset": utf16_offset,
                    "text": "SHOULD_ROLL_BACK"
                },
                {
                    "kind": "text-append",
                    "messageId": "m1",
                    "blockId": "b1",
                    "field": "text",
                    "offset": 999_999,
                    "text": "BAD"
                }
            ]),
        ));

        let transcript = read_transcript(wire.as_bytes(), "stream-session").unwrap();
        assert_eq!(transcript.tail, Tail::Invalid);
        assert_eq!(transcript.revision, 201);
        assert_eq!(
            transcript.projection.messages["m1"]["content"][0]["text"].as_str(),
            Some(expected.as_str())
        );
        // Folded memory estimate should be much smaller than the raw streaming wire size.
        assert!(transcript.estimated_memory_bytes() < transcript.valid_bytes);
    }

    #[test]
    fn verify_file_signature_rejects_same_size_replacement_and_appends() {
        let cases = fixtures();
        let wire = cases["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "utf16-offset")
            .unwrap()["wire"]
            .as_str()
            .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sig-session.jsonl");
        std::fs::write(&path, wire).unwrap();

        let transcript = read_file(&path, "fixture-session").unwrap();
        let sig = transcript.signature();
        assert!(verify_file_signature(&mut File::open(&path).unwrap(), &sig).unwrap());

        // Same-size header replacement must fail.
        std::fs::write(&path, wire.replace("\"g1\"", "\"g2\"")).unwrap();
        assert!(!verify_file_signature(&mut File::open(&path).unwrap(), &sig).unwrap());

        // Same-size last-line replacement must fail.
        std::fs::write(&path, wire.replace("\"b2\"", "\"xx\"")).unwrap();
        assert!(!verify_file_signature(&mut File::open(&path).unwrap(), &sig).unwrap());

        // Trailing bytes (append) must fail.
        std::fs::write(&path, format!("{wire}\n")).unwrap();
        assert!(!verify_file_signature(&mut File::open(&path).unwrap(), &sig).unwrap());

        // Truncated file must fail.
        std::fs::write(&path, &wire[..wire.len() - 5]).unwrap();
        assert!(!verify_file_signature(&mut File::open(&path).unwrap(), &sig).unwrap());
    }
}
