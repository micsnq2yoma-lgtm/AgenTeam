//! The connector's only network seam. OAuth and MCP logic speak to this trait
//! so tests can run the whole sign-in and sync flow against an in-memory
//! Plaud without sockets, proxies or the system keychain.

use std::time::Duration;

use super::error::{err, PlaudErrorCode, PlaudResult};
use super::region::PROXY_PROVIDER_ID;

/// Upper bound for one response body. A content page is at most 64 KiB; an
/// MCP envelope with SSE framing stays well under this.
pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub enum Body {
    None,
    Json(serde_json::Value),
    Form(Vec<(String, String)>),
}

#[derive(Debug, Clone)]
pub struct Request {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Body,
}

#[derive(Debug, Clone)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&self.body).ok()
    }
}

pub trait PlaudHttp: Send + Sync {
    fn send(&self, request: Request) -> PlaudResult<Response>;
}

/// Production transport: blocking reqwest through the product proxy and the
/// restricted-mode egress gate. Redirects are never followed, so a token is
/// never forwarded to a host the region did not name.
pub struct ReqwestHttp;

impl ReqwestHttp {
    fn client() -> PlaudResult<reqwest::blocking::Client> {
        // External host: the localhost-only builder rule does not apply.
        #[allow(clippy::disallowed_methods)]
        let builder = reqwest::blocking::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none());
        crate::proxy_config::build_blocking_client_with_proxy_for_provider(
            builder,
            PROXY_PROVIDER_ID,
        )
        .map_err(|_| {
            if crate::proxy_config::ensure_model_egress_admitted().is_err() {
                err(
                    PlaudErrorCode::EgressBlocked,
                    "Plaud traffic was not admitted by restricted mode",
                )
            } else {
                err(
                    PlaudErrorCode::NetworkUnreachable,
                    "the network client could not be created",
                )
            }
        })
    }
}

impl PlaudHttp for ReqwestHttp {
    fn send(&self, request: Request) -> PlaudResult<Response> {
        let client = Self::client()?;
        let mut builder = match request.method {
            "GET" => client.get(&request.url),
            "POST" => client.post(&request.url),
            "DELETE" => client.delete(&request.url),
            _ => return Err(err(PlaudErrorCode::Internal, "unsupported HTTP method")),
        };
        for (name, value) in &request.headers {
            builder = builder.header(name, value);
        }
        builder = match request.body {
            Body::None => builder,
            Body::Json(value) => builder.json(&value),
            Body::Form(form) => builder.form(&form),
        };
        let mut response = builder.send().map_err(|error| {
            if error.is_timeout() {
                err(PlaudErrorCode::Timeout, "Plaud took too long to answer")
            } else {
                err(PlaudErrorCode::NetworkUnreachable, "could not reach Plaud")
            }
        })?;
        let status = response.status().as_u16();
        let headers = response
            .headers()
            .iter()
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.as_str().to_string(), value.to_string()))
            })
            .collect();
        let mut body = Vec::new();
        use std::io::Read;
        let mut limited = (&mut response).take(MAX_RESPONSE_BYTES as u64 + 1);
        limited.read_to_end(&mut body).map_err(|_| {
            err(
                PlaudErrorCode::NetworkUnreachable,
                "the Plaud response was interrupted",
            )
        })?;
        if body.len() > MAX_RESPONSE_BYTES {
            return Err(err(
                PlaudErrorCode::ProtocolError,
                "the Plaud response was too large",
            ));
        }
        Ok(Response {
            status,
            headers,
            body,
        })
    }
}
