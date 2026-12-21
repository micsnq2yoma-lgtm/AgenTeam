//! Plaud sign-in: MCP authorization (OAuth 2.1) as a public desktop client.
//!
//! Discovery follows the MCP authorization spec: protected-resource metadata
//! names the authorization server, whose issuer must be the region's fixed
//! issuer (a spoofed discovery document cannot redirect a credential to
//! another region or host). The client registers dynamically (RFC 7591) with
//! a loopback redirect, signs in with PKCE S256 and a `state`, and asks only
//! for the text read scopes. The `resource` indicator binds tokens to the
//! region's MCP endpoint.
//!
//! The loopback listener, PKCE and `state` helpers are the mail connector's;
//! there is one implementation of the redirect page in the product.
//!
//! Tokens live only in [`super::vault`]. No token, code or response body is
//! ever put in an error, a log or the redirect page.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use url::Url;

use super::error::{err, PlaudErrorCode, PlaudResult};
use super::http::{Body, PlaudHttp, Request, Response};
use super::region::{PlaudRegion, READ_SCOPES};
use super::vault::PlaudCredential;
use crate::mail_service::error::{MailError, MailErrorCode};
use crate::mail_service::oauth::{random_state, LoopbackReceiver, Pkce};

/// How long a sign-in waits for the browser redirect.
pub const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Renew an access token this long before it expires.
pub const REFRESH_MARGIN_MS: u64 = 5 * 60 * 1000;
const CLIENT_NAME: &str = "AgenTeam Desktop";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthServer {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub registration_endpoint: String,
}

/// `scheme://host/path/` with a single trailing slash, host lowercased.
pub fn normalize_issuer(raw: &str) -> Option<String> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    let port = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
    let path = parsed.path().trim_end_matches('/');
    Some(format!("https://{host}{port}{path}/"))
}

fn trusted_endpoint(region: PlaudRegion, text: &str) -> Option<String> {
    let url = Url::parse(text.trim()).ok()?;
    (url.scheme() == "https"
        && url.origin().ascii_serialization() == region.origin()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
        .then(|| url.to_string())
}

fn get_json(http: &dyn PlaudHttp, url: &str) -> PlaudResult<Option<Value>> {
    let response = http.send(Request {
        method: "GET",
        url: url.to_string(),
        headers: vec![("Accept".into(), "application/json".into())],
        body: Body::None,
    })?;
    if response.status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&response.status) {
        return Err(status_error(&response, "Plaud discovery failed"));
    }
    Ok(Some(response.json().ok_or_else(|| {
        err(
            PlaudErrorCode::ProtocolError,
            "Plaud discovery returned an unreadable document",
        )
    })?))
}

fn status_error(response: &Response, detail: &'static str) -> super::error::PlaudError {
    match response.status {
        401 | 403 => err(PlaudErrorCode::AuthRequired, detail),
        429 => err(PlaudErrorCode::RateLimited, "Plaud is limiting requests"),
        500..=599 => err(PlaudErrorCode::NetworkUnreachable, "Plaud is unavailable"),
        _ => err(PlaudErrorCode::ProtocolError, detail),
    }
}

/// Resolve and validate the region's authorization server.
pub fn discover(http: &dyn PlaudHttp, region: PlaudRegion) -> PlaudResult<AuthServer> {
    let expected = normalize_issuer(region.issuer()).expect("region issuers are valid");
    let resource_path = Url::parse(region.mcp_url())
        .expect("region MCP URLs are valid")
        .path()
        .to_string();
    let candidates = [
        format!(
            "{}/.well-known/oauth-protected-resource{}",
            region.origin(),
            resource_path
        ),
        format!("{}/.well-known/oauth-protected-resource", region.origin()),
    ];
    let mut issuer: Option<String> = None;
    for url in &candidates {
        if let Some(doc) = get_json(http, url)? {
            issuer = doc
                .get("authorization_servers")
                .and_then(Value::as_array)
                .and_then(|servers| servers.first())
                .and_then(Value::as_str)
                .map(str::to_string);
            break;
        }
    }
    // Servers predating protected-resource metadata are their own issuer.
    let issuer = issuer.unwrap_or_else(|| region.issuer().to_string());
    if normalize_issuer(&issuer).as_deref() != Some(expected.as_str()) {
        return Err(err(
            PlaudErrorCode::ProtocolError,
            "Plaud named an authorization server outside this region",
        ));
    }

    let issuer_url = Url::parse(&expected).expect("normalized issuer is a URL");
    let origin = format!(
        "https://{}{}",
        issuer_url.host_str().unwrap_or_default(),
        issuer_url
            .port()
            .map(|p| format!(":{p}"))
            .unwrap_or_default()
    );
    let issuer_path = issuer_url.path().trim_end_matches('/');
    let metadata_urls = [
        format!("{origin}/.well-known/oauth-authorization-server{issuer_path}"),
        format!("{origin}/.well-known/openid-configuration{issuer_path}"),
    ];
    for url in &metadata_urls {
        let Some(doc) = get_json(http, url)? else {
            continue;
        };
        let declared = doc.get("issuer").and_then(Value::as_str).unwrap_or("");
        if normalize_issuer(declared).as_deref() != Some(expected.as_str()) {
            return Err(err(
                PlaudErrorCode::ProtocolError,
                "Plaud authorization metadata names another issuer",
            ));
        }
        let pkce_ok = doc
            .get("code_challenge_methods_supported")
            .and_then(Value::as_array)
            .is_none_or(|methods| methods.iter().any(|m| m.as_str() == Some("S256")));
        if !pkce_ok {
            return Err(err(
                PlaudErrorCode::ProtocolError,
                "Plaud authorization does not support PKCE S256",
            ));
        }
        let field = |name: &str| trusted_endpoint(region, doc.get(name)?.as_str()?);
        return match (
            field("authorization_endpoint"),
            field("token_endpoint"),
            field("registration_endpoint"),
        ) {
            (Some(authorization_endpoint), Some(token_endpoint), Some(registration_endpoint)) => {
                Ok(AuthServer {
                    issuer: expected,
                    authorization_endpoint,
                    token_endpoint,
                    registration_endpoint,
                })
            }
            _ => Err(err(
                PlaudErrorCode::ProtocolError,
                "Plaud authorization metadata is incomplete",
            )),
        };
    }
    Err(err(
        PlaudErrorCode::ProtocolError,
        "Plaud published no authorization metadata",
    ))
}

/// RFC 7591 registration as a public client bound to one loopback redirect.
pub fn register_client(
    http: &dyn PlaudHttp,
    server: &AuthServer,
    redirect_uri: &str,
) -> PlaudResult<String> {
    let response = http.send(Request {
        method: "POST",
        url: server.registration_endpoint.clone(),
        headers: vec![("Accept".into(), "application/json".into())],
        body: Body::Json(json!({
            "client_name": CLIENT_NAME,
            "redirect_uris": [redirect_uri],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "scope": READ_SCOPES.join(" "),
        })),
    })?;
    if !(200..300).contains(&response.status) {
        return Err(status_error(
            &response,
            "Plaud refused the client registration",
        ));
    }
    response
        .json()
        .and_then(|doc| {
            doc.get("client_id")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|id| !id.is_empty() && id.len() <= 512)
        .ok_or_else(|| {
            err(
                PlaudErrorCode::ProtocolError,
                "Plaud registration returned no client id",
            )
        })
}

pub fn authorization_url(
    server: &AuthServer,
    region: PlaudRegion,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    challenge: &str,
) -> PlaudResult<String> {
    let mut url = Url::parse(&server.authorization_endpoint).map_err(|_| {
        err(
            PlaudErrorCode::ProtocolError,
            "invalid authorization endpoint",
        )
    })?;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("scope", &READ_SCOPES.join(" "))
        .append_pair("state", state)
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("resource", region.mcp_url());
    Ok(url.into())
}

fn token_request(
    http: &dyn PlaudHttp,
    token_endpoint: &str,
    form: Vec<(String, String)>,
    now_ms: u64,
) -> PlaudResult<(String, Option<String>, u64, Option<String>)> {
    let response = http.send(Request {
        method: "POST",
        url: token_endpoint.to_string(),
        headers: vec![("Accept".into(), "application/json".into())],
        body: Body::Form(form),
    })?;
    let body = response.json().unwrap_or(Value::Null);
    if !(200..300).contains(&response.status) {
        // Only the standard OAuth error code is looked at; the body is never
        // copied into the error.
        return Err(match body.get("error").and_then(Value::as_str) {
            Some("invalid_grant") | Some("invalid_client") | Some("unauthorized_client") => err(
                PlaudErrorCode::AuthRequired,
                "the Plaud authorization expired or was revoked",
            ),
            _ => status_error(&response, "Plaud refused the token request"),
        });
    }
    let access = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| {
            err(
                PlaudErrorCode::ProtocolError,
                "Plaud returned no access token",
            )
        })?
        .to_string();
    let refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600)
        .clamp(60, 7 * 86_400);
    // Use only the authenticated token response. No decoded JWT, email or device id.
    let account = body.get("account_id").and_then(Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= 128 &&
            id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)))
        .map(str::to_owned);
    Ok((access, refresh, now_ms + expires_in * 1000, account))
}

/// Renew the access token. Plaud may rotate the refresh token; when it does
/// not return one, the old one stays.
pub fn refresh(
    http: &dyn PlaudHttp,
    credential: &PlaudCredential,
    now_ms: u64,
) -> PlaudResult<PlaudCredential> {
    let endpoint = trusted_endpoint(credential.region, &credential.token_endpoint)
        .ok_or_else(|| err(PlaudErrorCode::ProtocolError, "untrusted Plaud token endpoint"))?;
    let Some(refresh_token) = credential.refresh_token.as_deref() else {
        return Err(err(
            PlaudErrorCode::AuthRequired,
            "the Plaud authorization cannot be renewed",
        ));
    };
    let (access, refresh, expires_at_ms, account_id) = token_request(
        http,
        &endpoint,
        vec![
            ("grant_type".into(), "refresh_token".into()),
            ("refresh_token".into(), refresh_token.to_string()),
            ("client_id".into(), credential.client_id.clone()),
            ("resource".into(), credential.region.mcp_url().into()),
        ],
        now_ms,
    )?;
    if matches!((&credential.account_id, &account_id), (Some(a), Some(b)) if a != b) {
        return Err(err(PlaudErrorCode::AuthRequired, "Plaud account changed"));
    }
    Ok(PlaudCredential {
        account_id: account_id.or_else(|| credential.account_id.clone()),
        region: credential.region,
        client_id: credential.client_id.clone(),
        token_endpoint: credential.token_endpoint.clone(),
        access_token: access,
        refresh_token: refresh.or_else(|| credential.refresh_token.clone()),
        expires_at_ms,
    })
}

/// A sign-in waiting for the browser redirect. Created by [`begin`], finished
/// by [`PendingAuthorization::complete`] on a blocking worker.
pub struct PendingAuthorization {
    pub region: PlaudRegion,
    server: AuthServer,
    client_id: String,
    receiver: LoopbackReceiver,
    redirect_uri: String,
    state: String,
    verifier: String,
    authorization_url: String,
    cancel: Arc<AtomicBool>,
}

impl std::fmt::Debug for PendingAuthorization {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PendingAuthorization(<redacted>)")
    }
}

fn from_listener(error: MailError) -> super::error::PlaudError {
    match error.code {
        MailErrorCode::Cancelled => err(PlaudErrorCode::Cancelled, "sign-in was cancelled"),
        MailErrorCode::Timeout => err(PlaudErrorCode::Timeout, "sign-in was not completed in time"),
        MailErrorCode::AuthFailed => err(
            PlaudErrorCode::AuthRequired,
            "Plaud authorization was not granted",
        ),
        _ => err(
            PlaudErrorCode::Internal,
            "the local sign-in listener failed",
        ),
    }
}

pub fn begin(http: &dyn PlaudHttp, region: PlaudRegion) -> PlaudResult<PendingAuthorization> {
    let server = discover(http, region)?;
    let receiver = LoopbackReceiver::bind().map_err(from_listener)?;
    let redirect_uri = receiver.redirect_uri();
    let client_id = register_client(http, &server, &redirect_uri)?;
    let pkce = Pkce::generate();
    let state = random_state();
    let authorization_url = authorization_url(
        &server,
        region,
        &client_id,
        &redirect_uri,
        &state,
        &pkce.challenge,
    )?;
    Ok(PendingAuthorization {
        region,
        server,
        client_id,
        receiver,
        redirect_uri,
        state,
        verifier: pkce.verifier,
        authorization_url,
        cancel: Arc::new(AtomicBool::new(false)),
    })
}

impl PendingAuthorization {
    pub fn authorization_url(&self) -> &str {
        &self.authorization_url
    }

    pub fn canceller(&self) -> Arc<AtomicBool> {
        self.cancel.clone()
    }

    /// Wait for the redirect and exchange the code. Blocks.
    pub fn complete(
        self,
        http: &dyn PlaudHttp,
        timeout: Duration,
        now_ms: impl Fn() -> u64,
    ) -> PlaudResult<PlaudCredential> {
        let code = self
            .receiver
            .wait_for_code_until(&self.state, timeout, &self.cancel)
            .map_err(from_listener)?;
        self.region.ensure_enabled()?;
        let (access, refresh, expires_at_ms, account_id) = token_request(
            http,
            &self.server.token_endpoint,
            vec![
                ("grant_type".into(), "authorization_code".into()),
                ("code".into(), code),
                ("code_verifier".into(), self.verifier.clone()),
                ("redirect_uri".into(), self.redirect_uri.clone()),
                ("client_id".into(), self.client_id.clone()),
                ("resource".into(), self.region.mcp_url().into()),
            ],
            now_ms(),
        )?;
        Ok(PlaudCredential {
            account_id,
            region: self.region,
            client_id: self.client_id,
            token_endpoint: self.server.token_endpoint,
            access_token: access,
            refresh_token: refresh,
            expires_at_ms,
        })
    }
}
