//! Minimal MCP client (Streamable HTTP) for Plaud's official read tools.
//!
//! Only `tools/call` for the names in [`READ_TOOLS`] can leave this module:
//! the connector has no code path that names a write tool, so a bug elsewhere
//! cannot rename, move, trash or share a user's recording.

use serde_json::{json, Value};

use super::error::{err, PlaudError, PlaudErrorCode, PlaudResult};
use super::http::{Body, PlaudHttp, Request, Response};

pub const PROTOCOL_VERSION: &str = "2025-06-18";

/// The complete set of Plaud tools the connector calls.
pub const READ_TOOLS: &[&str] = &["list_recordings", "get_recording", "read_content"];

/// A tool call that reached Plaud and was refused for this item (Plaud's own
/// error code, e.g. `NOT_FOUND`, `CONTENT_CHANGED`), as opposed to a failure
/// that stops the whole sync.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CallError {
    Fatal(PlaudError),
    Tool(String),
}

impl From<PlaudError> for CallError {
    fn from(error: PlaudError) -> Self {
        Self::Fatal(error)
    }
}

pub type CallResult<T> = Result<T, CallError>;

pub struct McpSession<'a> {
    http: &'a dyn PlaudHttp,
    url: String,
    access_token: String,
    session_id: Option<String>,
    next_id: u64,
}

impl std::fmt::Debug for McpSession<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("McpSession(<redacted>)")
    }
}

fn request_error(response: &Response) -> PlaudError {
    match response.status {
        401 | 403 => err(
            PlaudErrorCode::AuthRequired,
            "the Plaud authorization expired or was revoked",
        ),
        429 => err(PlaudErrorCode::RateLimited, "Plaud is limiting requests"),
        500..=599 => err(PlaudErrorCode::NetworkUnreachable, "Plaud is unavailable"),
        _ => err(
            PlaudErrorCode::ProtocolError,
            "Plaud refused the MCP request",
        ),
    }
}

/// The JSON-RPC response with `id` from a JSON or SSE body.
pub fn parse_rpc_response(response: &Response, id: u64) -> PlaudResult<Value> {
    let bad = || {
        err(
            PlaudErrorCode::ProtocolError,
            "Plaud returned an unreadable MCP response",
        )
    };
    let text = std::str::from_utf8(&response.body).map_err(|_| bad())?;
    let is_sse = response
        .header("content-type")
        .is_some_and(|value| value.to_ascii_lowercase().contains("text/event-stream"));
    let candidates: Vec<Value> = if is_sse {
        text.replace("\r\n", "\n")
            .split("\n\n")
            .filter_map(|event| {
                let data: Vec<&str> = event
                    .lines()
                    .filter_map(|line| line.strip_prefix("data:"))
                    .map(|line| line.strip_prefix(' ').unwrap_or(line))
                    .collect();
                (!data.is_empty())
                    .then(|| serde_json::from_str::<Value>(&data.join("\n")).ok())
                    .flatten()
            })
            .collect()
    } else {
        vec![serde_json::from_str::<Value>(text).map_err(|_| bad())?]
    };
    let message = candidates
        .into_iter()
        .flat_map(|value| match value {
            Value::Array(items) => items,
            other => vec![other],
        })
        .find(|value| value.get("id").and_then(Value::as_u64) == Some(id))
        .ok_or_else(bad)?;
    if let Some(error) = message.get("error") {
        let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
        return Err(if code == -32001 || code == 401 {
            err(
                PlaudErrorCode::AuthRequired,
                "the Plaud authorization expired or was revoked",
            )
        } else {
            err(
                PlaudErrorCode::ProtocolError,
                "Plaud rejected the MCP request",
            )
        });
    }
    message.get("result").cloned().ok_or_else(bad)
}

/// Plaud's error code from a tool result with `isError: true`.
pub fn tool_error_code(result: &Value) -> String {
    let structured = result.get("structuredContent");
    let from_structured = structured
        .and_then(|value| {
            value
                .get("error")
                .and_then(|error| error.get("code"))
                .or_else(|| value.get("code"))
        })
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(code) = from_structured {
        return code;
    }
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Ok(Value::Object(object)) = serde_json::from_str::<Value>(text) {
        if let Some(code) = object
            .get("error")
            .and_then(|error| error.get("code"))
            .or_else(|| object.get("code"))
            .and_then(Value::as_str)
        {
            return code.to_string();
        }
    }
    let prefix: String = text
        .chars()
        .take_while(|c| c.is_ascii_uppercase() || *c == '_')
        .collect();
    if prefix.len() >= 3 {
        prefix
    } else {
        "UPSTREAM_ERROR".to_string()
    }
}

/// The structured payload of a successful tool result.
pub fn tool_payload(result: &Value) -> PlaudResult<Value> {
    if let Some(value) = result.get("structuredContent").filter(|v| v.is_object()) {
        return Ok(value.clone());
    }
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| items.iter().find_map(|item| item.get("text")?.as_str()))
        .unwrap_or("");
    serde_json::from_str::<Value>(text)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| {
            err(
                PlaudErrorCode::ProtocolError,
                "Plaud returned a tool result without structured content",
            )
        })
}

impl<'a> McpSession<'a> {
    pub fn new(http: &'a dyn PlaudHttp, url: &str, access_token: &str) -> Self {
        Self {
            http,
            url: url.to_string(),
            access_token: access_token.to_string(),
            session_id: None,
            next_id: 1,
        }
    }

    fn post(&mut self, body: Value) -> PlaudResult<Response> {
        let mut headers = vec![
            (
                "Authorization".to_string(),
                format!("Bearer {}", self.access_token),
            ),
            (
                "Accept".to_string(),
                "application/json, text/event-stream".to_string(),
            ),
            (
                "MCP-Protocol-Version".to_string(),
                PROTOCOL_VERSION.to_string(),
            ),
        ];
        if let Some(session) = &self.session_id {
            headers.push(("Mcp-Session-Id".to_string(), session.clone()));
        }
        self.http.send(Request {
            method: "POST",
            url: self.url.clone(),
            headers,
            body: Body::Json(body),
        })
    }

    fn rpc(&mut self, method: &str, params: Value) -> PlaudResult<Value> {
        let id = self.next_id;
        self.next_id += 1;
        let response = self.post(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))?;
        if !(200..300).contains(&response.status) {
            return Err(request_error(&response));
        }
        if method == "initialize" {
            self.session_id = response
                .header("mcp-session-id")
                .filter(|value| !value.is_empty() && value.len() <= 256)
                .map(str::to_string);
        }
        parse_rpc_response(&response, id)
    }

    pub fn initialize(&mut self) -> PlaudResult<()> {
        self.session_id = None;
        self.rpc(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "AgenTeam", "version": env!("CARGO_PKG_VERSION") },
            }),
        )?;
        let response = self.post(json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
        }))?;
        if !(200..300).contains(&response.status) {
            return Err(request_error(&response));
        }
        Ok(())
    }

    /// Call one read tool. A session the server forgot (HTTP 404 on a
    /// session id) is re-initialized once.
    pub fn call(&mut self, name: &'static str, arguments: Value) -> CallResult<Value> {
        if !READ_TOOLS.contains(&name) {
            return Err(CallError::Fatal(err(
                PlaudErrorCode::Internal,
                "only Plaud read tools may be called",
            )));
        }
        let params = json!({ "name": name, "arguments": arguments });
        let result = match self.rpc("tools/call", params.clone()) {
            Err(error)
                if error.code == PlaudErrorCode::ProtocolError && self.session_id.is_some() =>
            {
                // Possibly an expired session; one fresh session, one retry.
                self.initialize()?;
                self.rpc("tools/call", params)?
            }
            other => other?,
        };
        if result.get("isError").and_then(Value::as_bool) == Some(true) {
            let code = tool_error_code(&result);
            return Err(match code.as_str() {
                "AUTH_REQUIRED" => CallError::Fatal(err(
                    PlaudErrorCode::AuthRequired,
                    "the Plaud authorization expired or was revoked",
                )),
                "RATE_LIMITED" => CallError::Fatal(err(
                    PlaudErrorCode::RateLimited,
                    "Plaud is limiting requests",
                )),
                "CONFIGURATION_REQUIRED" | "UNSUPPORTED" if name == "list_recordings" => {
                    CallError::Fatal(err(
                        PlaudErrorCode::ProtocolError,
                        "this Plaud account cannot list recordings yet",
                    ))
                }
                _ => CallError::Tool(code),
            });
        }
        Ok(tool_payload(&result)?)
    }
}
