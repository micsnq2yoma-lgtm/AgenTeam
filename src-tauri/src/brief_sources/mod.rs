//! Industry Brief credentialed sources (brief v2, P2).
//!
//! Paid data providers (TikHub, twitterapi.io, Brave, ...) need API keys, but
//! the collector runs as a command Detector whose environment is cleared
//! (`task_trigger::apply_detector_environment`), and handing keys to a script
//! the Agent can read or rewrite would leak them. So Rust owns the keys and
//! performs every credentialed request itself:
//!
//! - Keys live in the OS keychain (`AgenTeam.BriefSources.v1`, key
//!   `provider:<id>`), falling back to a 0600 file like the MCP vault.
//! - Each Detector run of a task tagged `industry-brief` gets a one-run grant
//!   in its stdin JSON (`sourceGrant`). The script POSTs
//!   `{provider, endpoint, params}` to `/api/brief-sources/fetch` with the
//!   grant header; Rust checks the grant, maps `endpoint` through the compiled
//!   whitelist in `providers.json`, injects the key, sends the request only to
//!   that provider's fixed base URL, and counts it against a daily budget.
//! - Provider error text is never echoed back: only a status code and a fixed
//!   error code, so a key fragment in an error body cannot reach the Agent.
//! - Status, usage and budgets live in `~/.agenteam/plugins/industry-brief/sources.json`,
//!   written only here. The renderer reads and changes them through the
//!   `cmd_brief_sources_*` Tauri commands (no Sidecar involved).
//!
//! Residual risk, accepted on purpose: an Agent can create a task tagged
//! `industry-brief` and spend quota. That is bounded by the per-provider daily
//! budget and by the read-only endpoint whitelist. See
//! `specs/tech_docs/industry_brief.md`.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::mcp_credentials::SecretStore;

const KEYCHAIN_SERVICE: &str = "AgenTeam.BriefSources.v1";
/// Request header carrying a Detector source grant.
pub const GRANT_HEADER: &str = "x-agenteam-source-grant";
/// TaskStore tag that marks Industry Brief collector tasks.
pub const INDUSTRY_BRIEF_TAG: &str = "industry-brief";
const MAX_SECRET_BYTES: usize = 4096;
const MAX_PARAMS: usize = 16;
const MAX_PARAM_CHARS: usize = 1000;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const GRANT_SLACK_MS: u64 = 30_000;
const MAX_DAILY_BUDGET: u32 = 10_000;
const USER_AGENT: &str = "AgenTeam-IndustryBrief/2.0";

// ----------------------------------------------------------------- catalog

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    #[allow(dead_code)]
    version: u32,
    providers: Vec<ProviderDef>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderDef {
    id: String,
    name: String,
    base_url: String,
    auth: AuthDef,
    platforms: Vec<String>,
    signup_url: String,
    default_daily_budget: u32,
    validate: ValidateDef,
    endpoints: BTreeMap<String, EndpointDef>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "in", rename_all = "camelCase")]
enum AuthDef {
    Header {
        name: String,
        #[serde(default)]
        prefix: String,
    },
    Query {
        name: String,
    },
    Body {
        name: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateDef {
    endpoint: String,
    #[serde(default)]
    params: Map<String, Value>,
    #[serde(default)]
    balance_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
enum HttpMethod {
    GET,
    POST,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
enum ParamsIn {
    #[default]
    Query,
    Body,
    Variables,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndpointDef {
    method: HttpMethod,
    path: String,
    #[serde(default)]
    params: Vec<String>,
    #[serde(default)]
    params_in: ParamsIn,
    #[serde(default)]
    fixed_body: Option<Map<String, Value>>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("providers.json"))
            .expect("brief_sources/providers.json is compiled in and covered by tests")
    })
}

fn provider_def(id: &str) -> Option<&'static ProviderDef> {
    catalog().providers.iter().find(|p| p.id == id)
}

fn base_url(def: &ProviderDef) -> String {
    #[cfg(test)]
    if let Some(url) = tests::base_override(&def.id) {
        return url;
    }
    def.base_url.clone()
}

// ------------------------------------------------------------------- vault

fn vault() -> Option<&'static dyn SecretStore> {
    #[cfg(test)]
    {
        Some(tests::memory_vault())
    }
    #[cfg(not(test))]
    {
        static STORE: OnceLock<Option<Box<dyn SecretStore>>> = OnceLock::new();
        STORE
            .get_or_init(|| {
                crate::mcp_credentials::select_store(
                    KEYCHAIN_SERVICE,
                    "brief_sources_vault.json",
                    "brief-sources",
                )
            })
            .as_deref()
    }
}

fn vault_key(provider: &str) -> String {
    format!("provider:{provider}")
}

fn load_secret(provider: &str) -> Result<Option<Zeroizing<String>>, &'static str> {
    let store = vault().ok_or("vault_unavailable")?;
    let Some(bytes) = store
        .load(&vault_key(provider))
        .map_err(|_| "vault_unavailable")?
    else {
        return Ok(None);
    };
    Ok(std::str::from_utf8(&bytes)
        .ok()
        .map(|s| Zeroizing::new(s.to_string())))
}

fn validate_secret(secret: &str) -> Result<(), &'static str> {
    let trimmed = secret.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SECRET_BYTES
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err("invalid_secret");
    }
    Ok(())
}

// ------------------------------------------------------------------- state

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateFile {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    providers: BTreeMap<String, ProviderState>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderState {
    #[serde(default)]
    connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    connected_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    daily_budget: Option<u32>,
    #[serde(default)]
    usage: Usage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_check: Option<CheckResult>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    #[serde(default)]
    date: String,
    #[serde(default)]
    count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub at: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
}

fn state_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn state_path() -> Option<PathBuf> {
    #[cfg(test)]
    {
        Some(tests::state_path())
    }
    #[cfg(not(test))]
    {
        crate::app_dirs::agenteam_data_dir().map(|d| {
            d.join("plugins")
                .join("industry-brief")
                .join("sources.json")
        })
    }
}

fn read_state() -> StateFile {
    state_path()
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_state(state: &StateFile) -> Result<(), &'static str> {
    let path = state_path().ok_or("state_unavailable")?;
    let dir = path.parent().ok_or("state_unavailable")?;
    std::fs::create_dir_all(dir).map_err(|_| "state_unavailable")?;
    let tmp = dir.join(format!(".sources.{}.tmp", std::process::id()));
    let mut out = state.clone();
    out.version = 1;
    let bytes = serde_json::to_vec_pretty(&out).map_err(|_| "state_unavailable")?;
    std::fs::write(&tmp, bytes).map_err(|_| "state_unavailable")?;
    std::fs::rename(&tmp, &path).map_err(|_| "state_unavailable")
}

/// Read-modify-write under the module lock (the only writer of sources.json).
fn update_state<T>(
    f: impl FnOnce(&mut StateFile) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let _guard = state_lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut state = read_state();
    let out = f(&mut state)?;
    write_state(&state)?;
    Ok(out)
}

fn today() -> String {
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn effective_budget(def: &ProviderDef, state: &ProviderState) -> u32 {
    state.daily_budget.unwrap_or(def.default_daily_budget)
}

fn used_today(state: &ProviderState) -> u32 {
    if state.usage.date == today() {
        state.usage.count
    } else {
        0
    }
}

/// Count one call; refuse once today's budget is spent.
fn reserve_budget(def: &ProviderDef) -> Result<(), &'static str> {
    update_state(|state| {
        let entry = state.providers.entry(def.id.clone()).or_default();
        let date = today();
        if entry.usage.date != date {
            entry.usage = Usage { date, count: 0 };
        }
        if entry.usage.count >= effective_budget(def, entry) {
            return Err("budget_exhausted");
        }
        entry.usage.count += 1;
        Ok(())
    })
}

// ------------------------------------------------------------------ grants

struct GrantRecord {
    providers: Vec<String>,
    expires_at: Instant,
}

fn grants() -> &'static Mutex<HashMap<[u8; 32], GrantRecord>> {
    static GRANTS: OnceLock<Mutex<HashMap<[u8; 32], GrantRecord>>> = OnceLock::new();
    GRANTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn digest(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

/// Revokes its grant when dropped (the Detector run ended).
pub struct GrantGuard {
    digest: [u8; 32],
}

impl Drop for GrantGuard {
    fn drop(&mut self) {
        grants()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.digest);
    }
}

/// The `sourceGrant` object written into a Detector's stdin JSON.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceGrantInput {
    pub endpoint: String,
    pub token: String,
    pub providers: Vec<String>,
    pub expires_at: String,
}

/// Industry Brief collector tasks are the only Detector runs that get a grant.
pub fn detector_eligible(tags: &[String]) -> bool {
    tags.iter().any(|t| t == INDUSTRY_BRIEF_TAG)
}

fn connected_providers() -> Vec<String> {
    let state = read_state();
    catalog()
        .providers
        .iter()
        .filter(|p| state.providers.get(&p.id).is_some_and(|s| s.connected))
        .map(|p| p.id.clone())
        .collect()
}

/// Mint a grant for one Detector run. `None` when nothing is connected or the
/// management API is not listening (nothing for the script to call).
pub fn issue_grant(timeout_ms: u64) -> Option<(SourceGrantInput, GrantGuard)> {
    let port = crate::management_api::get_management_port();
    issue_grant_on_port(port, timeout_ms)
}

fn issue_grant_on_port(port: u16, timeout_ms: u64) -> Option<(SourceGrantInput, GrantGuard)> {
    if port == 0 {
        return None;
    }
    let providers = connected_providers();
    if providers.is_empty() {
        return None;
    }
    Some(mint_grant(port, providers, timeout_ms))
}

fn mint_grant(
    port: u16,
    providers: Vec<String>,
    timeout_ms: u64,
) -> (SourceGrantInput, GrantGuard) {
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let lifetime = Duration::from_millis(timeout_ms.saturating_add(GRANT_SLACK_MS));
    let digest = digest(&token);
    grants().lock().unwrap_or_else(|e| e.into_inner()).insert(
        digest,
        GrantRecord {
            providers: providers.clone(),
            expires_at: Instant::now() + lifetime,
        },
    );
    let expires_at = (chrono::Utc::now()
        + chrono::Duration::from_std(lifetime).unwrap_or(chrono::Duration::zero()))
    .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    (
        SourceGrantInput {
            endpoint: format!("http://127.0.0.1:{port}/api/brief-sources/fetch"),
            token,
            providers,
            expires_at,
        },
        GrantGuard { digest },
    )
}

#[cfg(test)]
pub(crate) fn issue_test_grant(
    port: u16,
    providers: Vec<String>,
    timeout_ms: u64,
) -> (SourceGrantInput, GrantGuard) {
    mint_grant(port, providers, timeout_ms)
}

fn check_grant(token: &str, provider: &str) -> Result<(), &'static str> {
    if token.is_empty() {
        return Err("forbidden");
    }
    let mut map = grants().lock().unwrap_or_else(|e| e.into_inner());
    let key = digest(token);
    match map.get(&key) {
        None => Err("forbidden"),
        Some(record) if record.expires_at <= Instant::now() => {
            map.remove(&key);
            Err("forbidden")
        }
        Some(record) if !record.providers.iter().any(|p| p == provider) => {
            Err("credential_missing")
        }
        Some(_) => Ok(()),
    }
}

// ------------------------------------------------------------- HTTP calls

fn client() -> Result<reqwest::Client, &'static str> {
    #[cfg(test)]
    {
        crate::local_http::builder()
            .build()
            .map_err(|_| "provider_unavailable")
    }
    #[cfg(not(test))]
    {
        static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
        CLIENT
            .get_or_init(|| {
                // External provider hosts only (fixed base URLs below), so the
                // localhost pit-of-success rule does not apply here.
                #[allow(clippy::disallowed_methods)]
                let builder = reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(10))
                    .user_agent(USER_AGENT);
                crate::proxy_config::build_client_with_proxy(builder).ok()
            })
            .clone()
            .ok_or("provider_unavailable")
    }
}

fn validate_params(
    endpoint: &EndpointDef,
    params: &Map<String, Value>,
) -> Result<(), &'static str> {
    if params.len() > MAX_PARAMS {
        return Err("invalid_params");
    }
    for (key, value) in params {
        if !endpoint.params.iter().any(|p| p == key) {
            return Err("invalid_params");
        }
        match value {
            Value::String(s) if s.chars().count() <= MAX_PARAM_CHARS => {}
            Value::Number(_) | Value::Bool(_) => {}
            _ => return Err("invalid_params"),
        }
    }
    Ok(())
}

fn query_value(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn map_status(status: u16) -> &'static str {
    match status {
        401 | 403 => "credential_invalid",
        402 => "quota_exhausted",
        429 => "rate_limited",
        _ => "provider_unavailable",
    }
}

/// One credentialed request. Returns the provider's HTTP status and JSON body.
async fn call(
    def: &'static ProviderDef,
    endpoint_id: &str,
    params: &Map<String, Value>,
    secret: &str,
) -> Result<(u16, Value), &'static str> {
    let endpoint = def.endpoints.get(endpoint_id).ok_or("unknown_endpoint")?;
    validate_params(endpoint, params)?;
    let mut url = reqwest::Url::parse(&format!("{}{}", base_url(def), endpoint.path))
        .map_err(|_| "provider_unavailable")?;
    {
        let mut pairs = url.query_pairs_mut();
        if endpoint.params_in == ParamsIn::Query {
            for (k, v) in params {
                pairs.append_pair(k, &query_value(v));
            }
        }
        if let AuthDef::Query { name } = &def.auth {
            pairs.append_pair(name, secret);
        }
    }
    if url.query() == Some("") {
        url.set_query(None);
    }
    let http = client()?;
    let mut request = match endpoint.method {
        HttpMethod::GET => http.get(url),
        HttpMethod::POST => http.post(url),
    };
    request = request
        .timeout(Duration::from_millis(
            endpoint.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS),
        ))
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::USER_AGENT, USER_AGENT);
    if let AuthDef::Header { name, prefix } = &def.auth {
        let value = Zeroizing::new(format!("{prefix}{secret}"));
        let mut header =
            reqwest::header::HeaderValue::from_str(&value).map_err(|_| "credential_invalid")?;
        header.set_sensitive(true);
        request = request.header(name.as_str(), header);
    }
    if endpoint.method == HttpMethod::POST {
        let mut body = endpoint.fixed_body.clone().unwrap_or_default();
        match endpoint.params_in {
            ParamsIn::Body => body.extend(params.clone()),
            ParamsIn::Variables => {
                body.insert("variables".into(), Value::Object(params.clone()));
            }
            ParamsIn::Query => {}
        }
        // Some providers (dajiala) take the key as a JSON body field instead of
        // a header or query parameter. Insert it last so neither caller params
        // nor fixedBody can override it.
        if let AuthDef::Body { name } = &def.auth {
            body.insert(name.clone(), Value::String(secret.to_string()));
        }
        request = request.json(&Value::Object(body));
    }
    let mut response = request.send().await.map_err(|_| "provider_unavailable")?;
    let status = response.status().as_u16();
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "provider_unavailable")? {
        if bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("response_too_large");
        }
        bytes.extend_from_slice(&chunk);
    }
    if !(200..300).contains(&status) {
        return Err(map_status(status));
    }
    let body = serde_json::from_slice::<Value>(&bytes).map_err(|_| "provider_unavailable")?;
    Ok((status, body))
}

#[derive(Debug, Deserialize)]
pub struct FetchRequest {
    pub provider: String,
    pub endpoint: String,
    #[serde(default)]
    pub params: Map<String, Value>,
}

/// Management API entry: one grant-checked, budget-counted provider call.
pub async fn proxy_fetch(grant_token: &str, request: FetchRequest) -> Result<Value, &'static str> {
    check_grant(grant_token, &request.provider)?;
    let def = provider_def(&request.provider).ok_or("unknown_provider")?;
    let endpoint = def
        .endpoints
        .get(&request.endpoint)
        .ok_or("unknown_endpoint")?;
    validate_params(endpoint, &request.params)?;
    let provider_id = def.id.clone();
    let secret = tauri::async_runtime::spawn_blocking(move || load_secret(&provider_id))
        .await
        .map_err(|_| "vault_unavailable")??
        .ok_or("credential_missing")?;
    reserve_budget(def)?;
    let result = call(def, &request.endpoint, &request.params, &secret).await;
    if let Err(code @ ("credential_invalid" | "quota_exhausted")) = result {
        record_check(def, false, Some(code), None);
    }
    let (status, data) = result?;
    Ok(serde_json::json!({ "ok": true, "status": status, "data": data }))
}

fn json_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(value, |cur, key| cur.get(key))
}

fn record_check(def: &ProviderDef, ok: bool, code: Option<&str>, balance: Option<String>) {
    let _ = update_state(|state| {
        let entry = state.providers.entry(def.id.clone()).or_default();
        entry.last_check = Some(CheckResult {
            at: now_iso(),
            ok,
            code: code.map(str::to_string),
            balance,
        });
        Ok(())
    });
}

/// Validate a key with the provider's cheapest endpoint. Counts against the budget
/// when that endpoint is a real search (most providers have no free probe).
async fn check_key(def: &'static ProviderDef, secret: &str) -> CheckResult {
    let result = call(def, &def.validate.endpoint, &def.validate.params, secret).await;
    let _ = update_state(|state| {
        let entry = state.providers.entry(def.id.clone()).or_default();
        let date = today();
        if entry.usage.date != date {
            entry.usage = Usage { date, count: 0 };
        }
        entry.usage.count = entry.usage.count.saturating_add(1);
        Ok(())
    });
    match result {
        Ok((_, body)) => {
            // TikHub-style envelopes report failures in a 200 body.
            let envelope_failed = body
                .get("code")
                .and_then(Value::as_i64)
                .is_some_and(|c| c != 0 && c != 200);
            let balance = def
                .validate
                .balance_path
                .as_deref()
                .and_then(|p| json_path(&body, p))
                .map(|v| match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                });
            if envelope_failed {
                CheckResult {
                    at: now_iso(),
                    ok: false,
                    code: Some("credential_invalid".into()),
                    balance: None,
                }
            } else {
                CheckResult {
                    at: now_iso(),
                    ok: true,
                    code: None,
                    balance,
                }
            }
        }
        Err(code) => CheckResult {
            at: now_iso(),
            ok: false,
            code: Some(code.to_string()),
            balance: None,
        },
    }
}

// --------------------------------------------------------------- commands

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    pub id: String,
    pub name: String,
    pub platforms: Vec<String>,
    pub signup_url: String,
    pub connected: bool,
    pub daily_budget: u32,
    pub used_today: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_check: Option<CheckResult>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BriefSourcesState {
    pub providers: Vec<ProviderView>,
}

fn snapshot() -> BriefSourcesState {
    let state = read_state();
    let providers = catalog()
        .providers
        .iter()
        .map(|def| {
            let entry = state.providers.get(&def.id).cloned().unwrap_or_default();
            ProviderView {
                id: def.id.clone(),
                name: def.name.clone(),
                platforms: def.platforms.clone(),
                signup_url: def.signup_url.clone(),
                connected: entry.connected,
                daily_budget: effective_budget(def, &entry),
                used_today: used_today(&entry),
                last_check: entry.last_check.clone(),
            }
        })
        .collect();
    BriefSourcesState { providers }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    // Keychain calls may block on an OS prompt; keep them off async workers.
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "vault_unavailable")?
}

async fn connect(provider: String, secret: String) -> Result<BriefSourcesState, &'static str> {
    let def = provider_def(&provider).ok_or("unknown_provider")?;
    let secret = Zeroizing::new(secret.trim().to_string());
    validate_secret(&secret)?;
    let check = check_key(def, &secret).await;
    if !check.ok {
        let code = check.code.clone();
        record_check(def, false, code.as_deref(), None);
        return Err(match code.as_deref() {
            Some("quota_exhausted") => "quota_exhausted",
            Some("rate_limited") => "rate_limited",
            Some("credential_invalid") => "credential_invalid",
            _ => "provider_unavailable",
        });
    }
    let key = vault_key(&def.id);
    let stored = Zeroizing::new(secret.as_bytes().to_vec());
    blocking(move || {
        vault()
            .ok_or("vault_unavailable")?
            .save(&key, &stored)
            .map_err(|_| "vault_unavailable")
    })
    .await?;
    update_state(|state| {
        let entry = state.providers.entry(def.id.clone()).or_default();
        entry.connected = true;
        entry.connected_at = Some(now_iso());
        entry.last_check = Some(check);
        Ok(())
    })?;
    Ok(snapshot())
}

async fn test(provider: String) -> Result<BriefSourcesState, &'static str> {
    let def = provider_def(&provider).ok_or("unknown_provider")?;
    let id = def.id.clone();
    let secret = blocking(move || load_secret(&id))
        .await?
        .ok_or("credential_missing")?;
    let check = check_key(def, &secret).await;
    update_state(|state| {
        state
            .providers
            .entry(def.id.clone())
            .or_default()
            .last_check = Some(check);
        Ok(())
    })?;
    Ok(snapshot())
}

fn set_budget(provider: &str, budget: u32) -> Result<BriefSourcesState, &'static str> {
    let def = provider_def(provider).ok_or("unknown_provider")?;
    if budget == 0 || budget > MAX_DAILY_BUDGET {
        return Err("invalid_budget");
    }
    update_state(|state| {
        state
            .providers
            .entry(def.id.clone())
            .or_default()
            .daily_budget = Some(budget);
        Ok(())
    })?;
    Ok(snapshot())
}

async fn disconnect(provider: String) -> Result<BriefSourcesState, &'static str> {
    let def = provider_def(&provider).ok_or("unknown_provider")?;
    let key = vault_key(&def.id);
    blocking(move || {
        vault()
            .ok_or("vault_unavailable")?
            .delete(&key)
            .map_err(|_| "vault_unavailable")
    })
    .await?;
    update_state(|state| {
        if let Some(entry) = state.providers.get_mut(&def.id) {
            entry.connected = false;
            entry.connected_at = None;
            entry.last_check = None;
        }
        Ok(())
    })?;
    Ok(snapshot())
}

#[tauri::command]
pub async fn cmd_brief_sources_state() -> Result<BriefSourcesState, String> {
    Ok(snapshot())
}

#[tauri::command]
pub async fn cmd_brief_sources_connect(
    provider: String,
    secret: String,
) -> Result<BriefSourcesState, String> {
    connect(provider, secret).await.map_err(str::to_string)
}

#[tauri::command]
pub async fn cmd_brief_sources_test(provider: String) -> Result<BriefSourcesState, String> {
    test(provider).await.map_err(str::to_string)
}

#[tauri::command]
pub async fn cmd_brief_sources_set_budget(
    provider: String,
    budget: u32,
) -> Result<BriefSourcesState, String> {
    set_budget(&provider, budget).map_err(str::to_string)
}

#[tauri::command]
pub async fn cmd_brief_sources_disconnect(provider: String) -> Result<BriefSourcesState, String> {
    disconnect(provider).await.map_err(str::to_string)
}

#[cfg(test)]
mod tests;
