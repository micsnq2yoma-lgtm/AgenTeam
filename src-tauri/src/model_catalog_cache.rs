//! Model catalog cache (single-owner background refresh for community model
//! metadata).
//!
//! Two catalogs are fetched raw into `~/.agenteam/cache/` and parsed by the
//! Node sidecar in `model-capabilities.ts`:
//!
//! | Source     | File                         | Sidecar priority                         |
//! |------------|------------------------------|------------------------------------------|
//! | models.dev | `models_dev_api.json`        | below custom / discovered / preset       |
//! | LiteLLM    | `litellm_model_prices.json`  | lowest (only fills gaps models.dev left) |
//!
//! models.dev (`https://models.dev/api.json`) is organised provider → model and
//! carries display names, release dates, reasoning options, modalities,
//! context / input / output limits and per-million-token prices. LiteLLM's
//! `model_prices_and_context_window.json` stays as a second fallback until the
//! models.dev path has proven itself; it will be removed in a separate change.
//!
//! Why Rust (not the sidecar): the Tauri process is the single always-alive
//! owner. Sidecars are per-Tab and ephemeral; running the fetch there would mean
//! N concurrent downloads racing the same file. This mirrors `updater.rs`'s
//! startup-check + background-loop pattern.
//!
//! Every source shares the same mechanics: a startup conditional check (after a
//! short delay) + a 24h interval, HTTP ETag / `If-None-Match` so an unchanged
//! catalog costs only response headers (both GitHub raw and models.dev return
//! an ETag and honour If-None-Match), a hard byte cap enforced while
//! streaming, a shape check before the body may replace the cache, and
//! tmp + rename atomic writes so a sidecar never reads a half-written file.
//!
//! Gated by `config.json::modelCatalogRefresh` (default true; toggled in the
//! Settings → developer section). The pre-models.dev key
//! `liteLLMModelDataRefresh` is still honoured when the new key is absent so a
//! user's opt-out survives the rename (the Renderer migrates it on load).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::{ulog_info, ulog_warn};

/// One remote catalog. All sources share the refresh mechanics; only the
/// location, file names, size cap and shape check differ.
struct CatalogSource {
    /// Log label.
    label: &'static str,
    url: &'static str,
    data_file: &'static str,
    meta_file: &'static str,
    /// Reject an absurd/poisoned download before it ever reaches the sidecar
    /// parser.
    max_bytes: u64,
    /// Reject a 200 whose JSON is not this catalog's shape (captive portal,
    /// error document, API change) so it can't replace a good cache.
    validate: fn(&serde_json::Value) -> Result<(), String>,
}

const MODELS_DEV: CatalogSource = CatalogSource {
    label: "models.dev",
    url: "https://models.dev/api.json",
    data_file: "models_dev_api.json",
    meta_file: "models_dev_api.json.meta",
    // ~6.7MB at the end of 2026 and growing with every provider added.
    max_bytes: 48 * 1024 * 1024,
    validate: validate_models_dev,
};

const LITELLM: CatalogSource = CatalogSource {
    label: "litellm",
    url: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
    data_file: "litellm_model_prices.json",
    meta_file: "litellm_model_prices.json.meta",
    // ~1.5MB today; 24MB is generous headroom.
    max_bytes: 24 * 1024 * 1024,
    validate: validate_litellm,
};

/// Refresh order. models.dev first: it is the higher-priority source, so a
/// slow LiteLLM download must not delay it.
const SOURCES: [&CatalogSource; 2] = [&MODELS_DEV, &LITELLM];

/// Delay before the first check, so the updater HTTPS round-trip and the user's
/// first action aren't racing a cold start (mirrors `updater.rs`'s 60s).
const STARTUP_DELAY_SECS: u64 = 90;
/// Re-ask the server "changed?" once a day. Cheap (304) when unchanged.
const REFRESH_INTERVAL_SECS: u64 = 24 * 60 * 60;
/// Don't re-hit the network if we already checked within this window — guards
/// against request spam on rapid app restarts (the in-process loop spaces calls
/// 24h apart; this only matters across launches).
const MIN_RECHECK_SECS: u64 = 60 * 60;
const HTTP_TIMEOUT_SECS: u64 = 60;

const ENABLED_KEY: &str = "modelCatalogRefresh";
const LEGACY_ENABLED_KEY: &str = "liteLLMModelDataRefresh";

/// Local cache file for folded official `agy` CLI model families & readiness.
pub const ANTIGRAVITY_CATALOG_FILE: &str = "antigravity_models.json";
const ANTIGRAVITY_CLI_TIMEOUT: Duration = Duration::from_secs(15);
const ANTIGRAVITY_EFFORT_ORDER: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Non-invasive readiness state of the local official `agy` binary.
/// Never reads, copies, or modifies `~/.gemini/antigravity-cli` OAuth files.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AntigravityReadinessState {
    NotInstalled,
    ProtocolOutdated,
    AuthRequired,
    Unavailable,
    Ready,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityModelFamily {
    pub id: String,
    pub display_name: String,
    pub supported_reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    pub raw_slugs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityReadinessReport {
    pub state: AntigravityReadinessState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub supports_process_per_session: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityCatalogSnapshot {
    pub readiness: AntigravityReadinessReport,
    pub families: Vec<AntigravityModelFamily>,
    pub updated_at_secs: u64,
}

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct CacheMeta {
    #[serde(default)]
    etag: Option<String>,
    #[serde(default)]
    fetched_at_secs: u64,
}

#[derive(Debug, PartialEq, Eq)]
enum RefreshOutcome {
    Throttled,
    NotModified,
    Updated,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn cache_dir() -> Result<PathBuf, String> {
    let data_dir = crate::app_dirs::agenteam_data_dir()
        .ok_or("Cannot determine AgenTeam data directory")?;
    Ok(data_dir.join("cache"))
}

/// models.dev: `{ "<provider id>": { "id", "name", "models": { "<model id>": {...} } } }`.
/// At least one provider must carry a non-empty `models` object.
fn validate_models_dev(value: &serde_json::Value) -> Result<(), String> {
    let providers = value
        .as_object()
        .ok_or("models.dev catalog is not a JSON object")?;
    let has_models = providers.values().any(|provider| {
        provider
            .get("models")
            .and_then(|models| models.as_object())
            .is_some_and(|models| !models.is_empty())
    });
    if has_models {
        Ok(())
    } else {
        Err("models.dev catalog has no provider with models".to_string())
    }
}

/// LiteLLM: `{ "<model key>": {...} }` — a non-empty object.
fn validate_litellm(value: &serde_json::Value) -> Result<(), String> {
    match value.as_object() {
        Some(entries) if !entries.is_empty() => Ok(()),
        _ => Err("LiteLLM catalog is not a non-empty JSON object".to_string()),
    }
}

/// Parse the refresh toggle out of a config.json string. PURE — testable.
/// The current key wins; the legacy key is honoured only when the current one
/// is absent. Returns None when the file is unparseable or neither key is a
/// boolean (caller defaults to enabled). BOM-tolerant (Windows editors inject
/// it).
fn parse_enabled_flag(config_json: &str) -> Option<bool> {
    let trimmed = config_json.trim_start_matches('\u{feff}');
    let parsed: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let object = parsed.as_object()?;
    object
        .get(ENABLED_KEY)
        .and_then(serde_json::Value::as_bool)
        .or_else(|| {
            object
                .get(LEGACY_ENABLED_KEY)
                .and_then(serde_json::Value::as_bool)
        })
}

/// Read the toggle from `~/.agenteam/config.json`. Default ON: a missing file,
/// missing key, or parse error all mean "enabled" — the feature opts users IN.
fn is_enabled() -> bool {
    let Some(data_dir) = crate::app_dirs::agenteam_data_dir() else {
        return true;
    };
    let path = data_dir.join("config.json");
    match fs::read_to_string(&path) {
        Ok(content) => parse_enabled_flag(&content).unwrap_or(true),
        Err(_) => true,
    }
}

fn parse_meta(content: &str) -> Option<CacheMeta> {
    serde_json::from_str(content.trim_start_matches('\u{feff}')).ok()
}

fn read_meta(meta_path: &Path) -> Option<CacheMeta> {
    fs::read_to_string(meta_path)
        .ok()
        .as_deref()
        .and_then(parse_meta)
}

/// Decide whether to hit the network. PURE — testable.
/// Throttle on the last ATTEMPT timestamp (meta is written on success AND
/// failure), regardless of whether a cache body exists — otherwise a
/// persistently-blocked host (no proxy, offline) would re-hit the network on
/// every launch because "no data → always fetch". Missing/zeroed meta → fetch.
fn should_fetch(meta: Option<&CacheMeta>, now: u64, min_recheck_secs: u64) -> bool {
    match meta {
        Some(m) if m.fetched_at_secs > 0 => {
            now.saturating_sub(m.fetched_at_secs) >= min_recheck_secs
        }
        _ => true,
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes).map_err(|e| format!("write tmp failed: {e}"))?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp); // don't leave a stale tmp behind (mirrors updater.rs)
        return Err(format!("rename failed: {e}"));
    }
    Ok(())
}

fn write_meta(meta_path: &Path, meta: &CacheMeta) -> Result<(), String> {
    let json = serde_json::to_vec(meta).map_err(|e| format!("serialize meta failed: {e}"))?;
    write_atomic(meta_path, &json)
}

fn build_client() -> Result<reqwest::Client, String> {
    // External hosts (models.dev / GitHub) — `local_http` is localhost-only, so
    // we build a normal proxy-aware client. Per clippy.toml the bare builder
    // needs an explicit allow at external-host call sites (R2 / updater do the
    // same).
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(HTTP_TIMEOUT_SECS))
        .user_agent(concat!("AgenTeam/", env!("CARGO_PKG_VERSION")));
    crate::proxy_config::build_client_with_proxy(builder)
}

/// One conditional refresh of one source. Returns the outcome or an error
/// string (logged by the caller; never panics — a bad refresh must not take
/// down the app). `url` is a parameter so tests can point at a loopback
/// server; production passes `source.url`.
async fn refresh_source(
    client: &reqwest::Client,
    source: &CatalogSource,
    url: &str,
    dir: &Path,
    now: u64,
) -> Result<RefreshOutcome, String> {
    fs::create_dir_all(dir).map_err(|e| format!("create cache dir failed: {e}"))?;
    let data_path = dir.join(source.data_file);
    let meta_path = dir.join(source.meta_file);

    let meta = read_meta(&meta_path);
    if !should_fetch(meta.as_ref(), now, MIN_RECHECK_SECS) {
        return Ok(RefreshOutcome::Throttled);
    }

    let prev_etag = meta.and_then(|m| m.etag);
    let result = fetch_and_store(
        client,
        source,
        url,
        &data_path,
        &meta_path,
        prev_etag.clone(),
        now,
    )
    .await;
    if result.is_err() {
        // Record the ATTEMPT so the throttle covers failures too — otherwise a
        // blocked/offline host (common without a proxy) gets re-hit on every
        // launch. Preserve the prior etag so a later success can still 304.
        let _ = write_meta(
            &meta_path,
            &CacheMeta {
                etag: prev_etag,
                fetched_at_secs: now,
            },
        );
    }
    result
}

/// Network half: conditional GET → handle 304 / 200, bounded read, validate,
/// store. Writes meta on success (304 and 200). Errors propagate to the caller,
/// which records the attempt timestamp. A rejected body never touches the
/// existing data file.
async fn fetch_and_store(
    client: &reqwest::Client,
    source: &CatalogSource,
    url: &str,
    data_path: &Path,
    meta_path: &Path,
    prev_etag: Option<String>,
    now: u64,
) -> Result<RefreshOutcome, String> {
    let mut req = client.get(url);
    // Only send If-None-Match when we actually have the matching body on disk.
    if data_path.exists() {
        if let Some(tag) = prev_etag.as_deref() {
            req = req.header(reqwest::header::IF_NONE_MATCH, tag);
        }
    }

    let mut resp = req
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    let status = resp.status();

    if status == reqwest::StatusCode::NOT_MODIFIED {
        // Unchanged — keep the body untouched (its mtime is the sidecar's
        // cache key), just record that we checked so the 24h / restart
        // throttle advances. Preserve the existing etag.
        write_meta(
            meta_path,
            &CacheMeta {
                etag: prev_etag,
                fetched_at_secs: now,
            },
        )?;
        return Ok(RefreshOutcome::NotModified);
    }
    if !status.is_success() {
        return Err(format!("upstream HTTP {status}"));
    }

    let max_bytes = source.max_bytes;
    // Fast reject when the length is advertised…
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(format!("oversize body: content-length {len} > {max_bytes}"));
        }
    }
    let new_etag = resp
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    // …and a hard bound while streaming, so a chunked response with no
    // Content-Length (captive portal / hostile proxy) can't OOM us before the
    // check. Abort as soon as the accumulator would exceed the cap.
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("read body failed: {e}"))?
    {
        if body.len() as u64 + chunk.len() as u64 > max_bytes {
            return Err(format!("oversize body: exceeds {max_bytes} bytes"));
        }
        body.extend_from_slice(&chunk);
    }
    // Validate it's actually this catalog before we let the sidecar trust it —
    // a captive portal / error page returned with 200 would otherwise poison
    // the cache.
    let value = serde_json::from_slice::<serde_json::Value>(&body)
        .map_err(|e| format!("upstream returned non-JSON: {e}"))?;
    (source.validate)(&value)?;
    drop(value);

    write_atomic(data_path, &body)?;
    write_meta(
        meta_path,
        &CacheMeta {
            etag: new_etag,
            fetched_at_secs: now,
        },
    )?;
    ulog_info!(
        "[model-catalog] {} cache updated ({} bytes)",
        source.label,
        body.len()
    );
    Ok(RefreshOutcome::Updated)
}

/// Split a cold `agy models` slug into `(family_id, optional_effort)`.
/// Models without a trailing `-(low|medium|high|xhigh|max)` suffix (such as
/// `gemini-pro-orchestrator*`) keep their full ID with `None`.
pub fn split_antigravity_model_slug(slug: &str) -> (String, Option<String>) {
    let trimmed = slug.trim();
    let lower = trimmed.to_ascii_lowercase();
    for effort in ["xhigh", "medium", "high", "low", "max"] {
        let suffix = format!("-{effort}");
        if lower.ends_with(&suffix) && trimmed.len() > suffix.len() {
            let family = &trimmed[..trimmed.len() - suffix.len()];
            return (family.to_string(), Some(effort.to_string()));
        }
    }
    (trimmed.to_string(), None)
}

fn strip_antigravity_effort_display_suffix(display_name: Option<&str>, fallback: &str) -> String {
    let raw = display_name.unwrap_or("").trim();
    if raw.is_empty() {
        return fallback.to_string();
    }
    if let Some(without_close) = raw.strip_suffix(')') {
        if let Some(open_idx) = without_close.rfind('(') {
            let inner = without_close[open_idx + 1..].trim().to_ascii_lowercase();
            if matches!(
                inner.as_str(),
                "low" | "medium" | "high" | "extra" | "xhigh" | "max"
            ) {
                let prefix = without_close[..open_idx].trim();
                if !prefix.is_empty() {
                    return prefix.to_string();
                }
            }
        }
    }
    raw.to_string()
}

fn is_valid_agy_slug(slug: &str) -> bool {
    let mut chars = slug.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

fn effort_rank(effort: &str) -> usize {
    ANTIGRAVITY_EFFORT_ORDER
        .iter()
        .position(|candidate| *candidate == effort)
        .unwrap_or(ANTIGRAVITY_EFFORT_ORDER.len())
}

/// Fold raw `agy models` stdout into deduplicated model families with exact
/// per-family `supported_reasoning_efforts` (verified against Phase 0 PoC-4).
pub fn fold_antigravity_models_output(raw_output: &str) -> Vec<AntigravityModelFamily> {
    struct MutableFamily {
        id: String,
        display_name: String,
        efforts: Vec<String>,
        default_effort: Option<String>,
        raw_slugs: Vec<String>,
    }

    let mut seen_slugs: HashSet<String> = HashSet::new();
    let mut order: Vec<String> = Vec::new();
    let mut families: HashMap<String, MutableFamily> = HashMap::new();

    for raw_line in raw_output.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (slug, display_name) = if let Some((left, right)) = line.split_once('\t') {
            let display = right.trim();
            (
                left.trim(),
                if display.is_empty() {
                    None
                } else {
                    Some(display)
                },
            )
        } else if line.chars().any(char::is_whitespace) {
            // Skip progress/status lines like "Fetching available models...".
            continue;
        } else {
            (line, None)
        };

        if !is_valid_agy_slug(slug) || !seen_slugs.insert(slug.to_string()) {
            continue;
        }

        let (family_id, effort) = split_antigravity_model_slug(slug);
        if family_id.is_empty() {
            continue;
        }

        let entry = families.entry(family_id.clone()).or_insert_with(|| {
            order.push(family_id.clone());
            MutableFamily {
                id: family_id.clone(),
                display_name: strip_antigravity_effort_display_suffix(display_name, &family_id),
                efforts: Vec::new(),
                default_effort: None,
                raw_slugs: Vec::new(),
            }
        });

        if entry.display_name == entry.id {
            if let Some(name) = display_name {
                entry.display_name = strip_antigravity_effort_display_suffix(Some(name), &entry.id);
            }
        }
        entry.raw_slugs.push(slug.to_string());

        if let Some(level) = effort {
            if entry.default_effort.is_none() {
                entry.default_effort = Some(level.clone());
            }
            if !entry.efforts.iter().any(|existing| existing == &level) {
                entry.efforts.push(level);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|id| families.remove(&id))
        .map(|mut family| {
            family.efforts.sort_by_key(|level| effort_rank(level));
            let default_reasoning_effort = if family.efforts.is_empty() {
                None
            } else {
                family.default_effort
            };
            AntigravityModelFamily {
                id: family.id,
                display_name: family.display_name,
                supported_reasoning_efforts: family.efforts,
                default_reasoning_effort,
                raw_slugs: family.raw_slugs,
            }
        })
        .collect()
}

pub fn is_antigravity_auth_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "not authenticated",
        "authentication required",
        "not logged in",
        "please sign in",
        "sign in required",
        "authentication failed",
        "login required",
        "unauthenticated",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Evaluate non-invasive `agy` readiness from CLI probe results.
pub fn evaluate_antigravity_readiness(
    installed: bool,
    binary_path: Option<String>,
    version: Option<String>,
    acp_help_output: Option<&str>,
    models_succeeded: bool,
    models_error_text: Option<&str>,
) -> AntigravityReadinessReport {
    if !installed {
        return AntigravityReadinessReport {
            state: AntigravityReadinessState::NotInstalled,
            binary_path: None,
            version: None,
            supports_process_per_session: false,
            reason: Some("agy binary not found in PATH".to_string()),
        };
    }

    let supports_process_per_session = acp_help_output
        .is_some_and(|help| help.contains("--process-per-session"));
    if !supports_process_per_session {
        return AntigravityReadinessReport {
            state: AntigravityReadinessState::ProtocolOutdated,
            binary_path,
            version,
            supports_process_per_session: false,
            reason: Some("agy acp does not support --process-per-session".to_string()),
        };
    }

    if models_succeeded {
        return AntigravityReadinessReport {
            state: AntigravityReadinessState::Ready,
            binary_path,
            version,
            supports_process_per_session: true,
            reason: None,
        };
    }

    let (state, reason) = if models_error_text.is_some_and(is_antigravity_auth_error) {
        (AntigravityReadinessState::AuthRequired, "agy CLI is not authenticated")
    } else {
        (AntigravityReadinessState::Unavailable, "agy models returned no usable catalog")
    };
    AntigravityReadinessReport {
        state,
        binary_path,
        version,
        supports_process_per_session: true,
        reason: Some(reason.to_string()),
    }
}

fn run_agy_cli_command(path: &Path, args: &[&str], timeout: Duration) -> Option<(bool, String, String)> {
    let mut cmd = crate::process_cmd::new(path);
    cmd.args(args)
        .env("PATH", crate::system_binary::augmented_path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    crate::proxy_config::apply_to_subprocess(&mut cmd);

    let start = Instant::now();
    let mut child = cmd.spawn().ok()?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().ok()?;
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                return Some((status.success(), stdout, stderr));
            }
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return None,
        }
    }
}

/// Non-invasive local `agy` readiness probe and model family discovery.
/// Only invokes the user's installed official `agy` binary (`--version`,
/// `acp --help`, `models`); never touches `~/.gemini/antigravity-cli`.
pub fn probe_and_collect_antigravity_catalog(now_secs: u64) -> AntigravityCatalogSnapshot {
    let Some(path) = crate::system_binary::find("agy") else {
        return AntigravityCatalogSnapshot {
            readiness: evaluate_antigravity_readiness(false, None, None, None, false, None),
            families: Vec::new(),
            updated_at_secs: now_secs,
        };
    };

    let binary_path = Some(path.to_string_lossy().to_string());
    let version = run_agy_cli_command(&path, &["--version"], ANTIGRAVITY_CLI_TIMEOUT).and_then(
        |(ok, stdout, stderr)| {
            if !ok {
                return None;
            }
            let text = if stdout.is_empty() { stderr } else { stdout };
            (!text.is_empty()).then_some(text)
        },
    );
    let acp_help = run_agy_cli_command(&path, &["acp", "--help"], ANTIGRAVITY_CLI_TIMEOUT)
        .and_then(|(ok, stdout, stderr)| {
            if !ok {
                return None;
            }
            let combined = if stdout.is_empty() {
                stderr
            } else if stderr.is_empty() {
                stdout
            } else {
                format!("{stdout}\n{stderr}")
            };
            (!combined.is_empty()).then_some(combined)
        });

    let supports_protocol = acp_help
        .as_deref()
        .is_some_and(|help| help.contains("--process-per-session"));

    if !supports_protocol {
        return AntigravityCatalogSnapshot {
            readiness: evaluate_antigravity_readiness(
                true,
                binary_path,
                version,
                acp_help.as_deref(),
                false,
                None,
            ),
            families: Vec::new(),
            updated_at_secs: now_secs,
        };
    }

    let (models_ok, models_out, models_err) =
        match run_agy_cli_command(&path, &["models"], ANTIGRAVITY_CLI_TIMEOUT) {
            Some(result) => result,
            None => (false, String::new(), String::new()),
        };

    let families = if models_ok {
        fold_antigravity_models_output(&models_out)
    } else {
        Vec::new()
    };
    let err_combined = format!("{models_err}\n{models_out}");
    let readiness = evaluate_antigravity_readiness(
        true,
        binary_path,
        version,
        acp_help.as_deref(),
        models_ok && !families.is_empty(),
        Some(&err_combined),
    );

    AntigravityCatalogSnapshot {
        readiness,
        families,
        updated_at_secs: now_secs,
    }
}

pub fn write_antigravity_catalog_cache(
    dir: &Path,
    snapshot: &AntigravityCatalogSnapshot,
) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("create cache dir failed: {e}"))?;
    let json = serde_json::to_vec(snapshot)
        .map_err(|e| format!("serialize antigravity catalog failed: {e}"))?;
    write_atomic(&dir.join(ANTIGRAVITY_CATALOG_FILE), &json)
}

#[allow(dead_code)]
pub fn read_antigravity_catalog_cache(dir: &Path) -> Option<AntigravityCatalogSnapshot> {
    let text = fs::read_to_string(dir.join(ANTIGRAVITY_CATALOG_FILE)).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

pub fn refresh_antigravity_catalog_cache(
    dir: &Path,
    now_secs: u64,
) -> Result<AntigravityCatalogSnapshot, String> {
    let snapshot = probe_and_collect_antigravity_catalog(now_secs);
    write_antigravity_catalog_cache(dir, &snapshot)?;
    Ok(snapshot)
}

/// Refresh every source once. A failing source never blocks the others.
async fn refresh_all() {
    if !is_enabled() {
        ulog_info!("[model-catalog] refresh disabled by config");
        return;
    }
    let dir = match cache_dir() {
        Ok(dir) => dir,
        Err(e) => {
            ulog_warn!("[model-catalog] refresh skipped: {e}");
            return;
        }
    };
    let client = match build_client() {
        Ok(client) => client,
        Err(e) => {
            ulog_warn!("[model-catalog] refresh skipped: {e}");
            return;
        }
    };
    for source in SOURCES {
        match refresh_source(&client, source, source.url, &dir, now_secs()).await {
            Ok(outcome) => ulog_info!("[model-catalog] {} refresh: {outcome:?}", source.label),
            Err(e) => ulog_warn!("[model-catalog] {} refresh failed: {e}", source.label),
        }
    }

    let agy_dir = dir.clone();
    let agy_now = now_secs();
    match tauri::async_runtime::spawn_blocking(move || {
        refresh_antigravity_catalog_cache(&agy_dir, agy_now)
    })
    .await
    {
        Ok(Ok(snapshot)) => ulog_info!(
            "[model-catalog] antigravity refresh: state={:?}, families={}",
            snapshot.readiness.state,
            snapshot.families.len()
        ),
        Ok(Err(e)) => ulog_warn!("[model-catalog] antigravity refresh failed: {e}"),
        Err(e) => ulog_warn!("[model-catalog] antigravity refresh task failed: {e}"),
    }
}

/// Background loop: one check shortly after startup, then every 24h. Spawned
/// from `lib.rs` setup via `tauri::async_runtime::spawn`.
pub async fn start_periodic_refresh() {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    tokio::time::sleep(Duration::from_secs(STARTUP_DELAY_SECS)).await;
    loop {
        refresh_all().await;
        tokio::time::sleep(Duration::from_secs(REFRESH_INTERVAL_SECS)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use axum::extract::State;
    use axum::http::{header, HeaderMap, StatusCode};
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use axum::Router;
    use tokio::net::TcpListener;

    const ETAG_V1: &str = "\"v1\"";
    const MODELS_DEV_BODY: &str = r#"{"anthropic":{"id":"anthropic","name":"Anthropic","models":{"claude-x":{"id":"claude-x","limit":{"context":200000,"output":64000}}}}}"#;

    #[derive(Clone, Default)]
    struct ServerState {
        hits: Arc<AtomicUsize>,
    }

    /// Loopback stand-in for models.dev: honours If-None-Match on `/ok` and
    /// serves deliberately broken payloads on the other routes.
    async fn spawn_catalog_server() -> (String, ServerState) {
        async fn ok(State(state): State<ServerState>, headers: HeaderMap) -> Response {
            state.hits.fetch_add(1, Ordering::SeqCst);
            if headers
                .get(header::IF_NONE_MATCH)
                .and_then(|value| value.to_str().ok())
                == Some(ETAG_V1)
            {
                return StatusCode::NOT_MODIFIED.into_response();
            }
            ([(header::ETAG, ETAG_V1)], MODELS_DEV_BODY).into_response()
        }
        let router = Router::new()
            .route("/ok", get(ok))
            .route(
                "/html",
                get(|| async { "<html>captive portal</html>".into_response() }),
            )
            .route("/array", get(|| async { "[1,2,3]".into_response() }))
            .route(
                "/no-models",
                get(|| async { r#"{"anthropic":{"id":"anthropic"}}"#.into_response() }),
            )
            .route("/big", get(|| async { "x".repeat(4096).into_response() }))
            .route(
                "/error",
                get(|| async { StatusCode::BAD_GATEWAY.into_response() }),
            );
        let state = ServerState::default();
        let router = router.with_state(state.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), state)
    }

    fn client() -> reqwest::Client {
        crate::local_http::json_client(Duration::from_secs(10))
    }

    const SMALL_CAP_SOURCE: CatalogSource = CatalogSource {
        max_bytes: 1024,
        ..MODELS_DEV
    };

    #[test]
    fn parse_enabled_flag_prefers_the_current_key_and_honours_the_legacy_one() {
        assert_eq!(
            parse_enabled_flag(r#"{"modelCatalogRefresh": false}"#),
            Some(false)
        );
        assert_eq!(
            parse_enabled_flag(r#"{"modelCatalogRefresh": true}"#),
            Some(true)
        );
        // Legacy key alone still opts out (rename must not re-enable).
        assert_eq!(
            parse_enabled_flag(r#"{"liteLLMModelDataRefresh": false}"#),
            Some(false)
        );
        // Current key wins over the legacy one.
        assert_eq!(
            parse_enabled_flag(
                r#"{"modelCatalogRefresh": true, "liteLLMModelDataRefresh": false}"#
            ),
            Some(true)
        );
        // absent key → None (caller defaults to enabled)
        assert_eq!(parse_enabled_flag(r#"{"theme":"dark"}"#), None);
        // non-boolean → ignored
        assert_eq!(parse_enabled_flag(r#"{"modelCatalogRefresh":"no"}"#), None);
        // BOM-prefixed config still parses
        assert_eq!(
            parse_enabled_flag("\u{feff}{\"modelCatalogRefresh\": false}"),
            Some(false)
        );
        // garbage → None
        assert_eq!(parse_enabled_flag("not json"), None);
    }

    #[test]
    fn parse_meta_roundtrips() {
        let m = parse_meta(r#"{"etag":"\"abc\"","fetched_at_secs":1700000000}"#).unwrap();
        assert_eq!(m.etag.as_deref(), Some("\"abc\""));
        assert_eq!(m.fetched_at_secs, 1_700_000_000);
        assert!(parse_meta("garbage").is_none());
    }

    #[test]
    fn validators_reject_wrong_shapes() {
        let parse = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();
        assert!(validate_models_dev(&parse(MODELS_DEV_BODY)).is_ok());
        assert!(validate_models_dev(&parse("[1]")).is_err());
        assert!(validate_models_dev(&parse(r#"{"a":{"id":"a","models":{}}}"#)).is_err());
        assert!(validate_litellm(&parse(r#"{"gpt-x":{"max_tokens":1}}"#)).is_ok());
        assert!(validate_litellm(&parse("{}")).is_err());
        assert!(validate_litellm(&parse("[]")).is_err());
    }

    #[test]
    fn sources_use_distinct_files() {
        let mut names: Vec<&str> = SOURCES
            .iter()
            .flat_map(|s| [s.data_file, s.meta_file])
            .collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), SOURCES.len() * 2);
        // The sidecar reads these exact names (model-capabilities.ts).
        assert_eq!(MODELS_DEV.data_file, "models_dev_api.json");
        assert_eq!(LITELLM.data_file, "litellm_model_prices.json");
    }

    #[test]
    fn should_fetch_throttles_on_last_attempt_even_without_a_cache_body() {
        // A recent ATTEMPT (success OR failure writes meta) throttles regardless
        // of whether data exists — so offline/blocked hosts aren't re-hit every
        // launch. This is the #277-review fix (Codex finding #4).
        let recent = CacheMeta {
            etag: Some("x".into()),
            fetched_at_secs: 1_000_000,
        };
        assert!(!should_fetch(
            Some(&recent),
            1_000_000 + 10,
            MIN_RECHECK_SECS
        ));
        // zeroed/garbage timestamp → fetch
        let zero = CacheMeta {
            etag: None,
            fetched_at_secs: 0,
        };
        assert!(should_fetch(Some(&zero), 1_000_000, MIN_RECHECK_SECS));
    }

    #[test]
    fn should_fetch_respects_recheck_floor() {
        let meta = CacheMeta {
            etag: Some("x".into()),
            fetched_at_secs: 1_000_000,
        };
        // within the floor → skip
        assert!(!should_fetch(Some(&meta), 1_000_000 + 10, MIN_RECHECK_SECS));
        // past the floor → fetch
        assert!(should_fetch(
            Some(&meta),
            1_000_000 + MIN_RECHECK_SECS,
            MIN_RECHECK_SECS
        ));
        // never attempted → fetch
        assert!(should_fetch(None, 1_000_000, MIN_RECHECK_SECS));
    }

    #[tokio::test]
    async fn fresh_download_is_stored_with_its_etag_and_a_304_leaves_the_body_untouched() {
        let (base, state) = spawn_catalog_server().await;
        let dir = tempfile::tempdir().unwrap();
        let url = format!("{base}/ok");
        let now = 1_000_000;

        let outcome = refresh_source(&client(), &MODELS_DEV, &url, dir.path(), now)
            .await
            .unwrap();
        assert_eq!(outcome, RefreshOutcome::Updated);
        let data_path = dir.path().join(MODELS_DEV.data_file);
        assert_eq!(fs::read_to_string(&data_path).unwrap(), MODELS_DEV_BODY);
        let meta = read_meta(&dir.path().join(MODELS_DEV.meta_file)).unwrap();
        assert_eq!(meta.etag.as_deref(), Some(ETAG_V1));
        assert_eq!(meta.fetched_at_secs, now);

        // Within the recheck floor nothing hits the network.
        let throttled = refresh_source(&client(), &MODELS_DEV, &url, dir.path(), now + 10)
            .await
            .unwrap();
        assert_eq!(throttled, RefreshOutcome::Throttled);
        assert_eq!(state.hits.load(Ordering::SeqCst), 1);

        // Mark the body so a rewrite would be visible; a 304 must not touch it.
        fs::write(&data_path, "sentinel").unwrap();
        let later = now + MIN_RECHECK_SECS;
        let outcome = refresh_source(&client(), &MODELS_DEV, &url, dir.path(), later)
            .await
            .unwrap();
        assert_eq!(outcome, RefreshOutcome::NotModified);
        assert_eq!(fs::read_to_string(&data_path).unwrap(), "sentinel");
        let meta = read_meta(&dir.path().join(MODELS_DEV.meta_file)).unwrap();
        assert_eq!(meta.etag.as_deref(), Some(ETAG_V1));
        assert_eq!(meta.fetched_at_secs, later);
        assert_eq!(state.hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn invalid_or_oversize_bodies_never_replace_the_cache() {
        let (base, _state) = spawn_catalog_server().await;
        let dir = tempfile::tempdir().unwrap();
        let data_path = dir.path().join(MODELS_DEV.data_file);
        let meta_path = dir.path().join(MODELS_DEV.meta_file);
        fs::write(&data_path, MODELS_DEV_BODY).unwrap();
        write_meta(
            &meta_path,
            &CacheMeta {
                etag: Some("\"old\"".into()),
                fetched_at_secs: 1,
            },
        )
        .unwrap();

        let mut now = 10_000_000;
        for (route, source, expected) in [
            ("/html", &MODELS_DEV, "non-JSON"),
            ("/array", &MODELS_DEV, "not a JSON object"),
            ("/no-models", &MODELS_DEV, "no provider with models"),
            ("/big", &SMALL_CAP_SOURCE, "oversize"),
            ("/error", &MODELS_DEV, "HTTP 502"),
        ] {
            let url = format!("{base}{route}");
            let err = refresh_source(&client(), source, &url, dir.path(), now)
                .await
                .unwrap_err();
            assert!(err.contains(expected), "{route}: {err}");
            // The good cache survives and no tmp file is left behind.
            assert_eq!(fs::read_to_string(&data_path).unwrap(), MODELS_DEV_BODY);
            assert!(!dir.path().join("models_dev_api.tmp").exists());
            // The attempt is recorded (throttle) while the etag is preserved.
            let meta = read_meta(&meta_path).unwrap();
            assert_eq!(meta.etag.as_deref(), Some("\"old\""), "{route}");
            assert_eq!(meta.fetched_at_secs, now, "{route}");
            now += MIN_RECHECK_SECS;
        }
    }

    #[tokio::test]
    async fn oversize_body_without_a_cache_writes_nothing() {
        let (base, _state) = spawn_catalog_server().await;
        let dir = tempfile::tempdir().unwrap();
        let url = format!("{base}/big");
        assert!(
            refresh_source(&client(), &SMALL_CAP_SOURCE, &url, dir.path(), 5)
                .await
                .is_err()
        );
        assert!(!dir.path().join(MODELS_DEV.data_file).exists());
    }

    const POC4_AGY_MODELS_RAW: &str = "\
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gemini-pro-orchestrator-argon\tOrchestrator (Argon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)
";

    #[test]
    fn fold_antigravity_models_maps_all_20_poc4_slugs_to_8_families() {
        let families = fold_antigravity_models_output(POC4_AGY_MODELS_RAW);
        assert_eq!(families.len(), 8);

        assert_eq!(families[0].id, "gemini-4-neon");
        assert_eq!(families[0].display_name, "Gemini 4 Neon");
        assert_eq!(
            families[0].supported_reasoning_efforts,
            vec!["low", "medium", "high", "xhigh"]
        );
        assert_eq!(families[0].default_reasoning_effort.as_deref(), Some("high"));

        assert_eq!(families[1].id, "gemini-4-carbon");
        assert_eq!(families[1].display_name, "Gemini 4 Carbon");
        assert_eq!(
            families[1].supported_reasoning_efforts,
            vec!["low", "medium", "high"]
        );

        assert_eq!(families[2].id, "gemini-4-hydrogen");
        assert_eq!(
            families[2].supported_reasoning_efforts,
            vec!["low", "medium", "high", "xhigh"]
        );

        assert_eq!(families[3].id, "gemini-pro-orchestrator-neon");
        assert_eq!(families[3].display_name, "Orchestrator (Neon)");
        assert!(families[3].supported_reasoning_efforts.is_empty());
        assert_eq!(families[3].default_reasoning_effort, None);

        assert_eq!(families[4].id, "gemini-pro-orchestrator");
        assert_eq!(families[4].display_name, "Orchestrator (Carbon)");
        assert!(families[4].supported_reasoning_efforts.is_empty());

        assert_eq!(families[5].id, "gemini-pro-orchestrator-argon");
        assert_eq!(families[5].display_name, "Orchestrator (Argon)");
        assert!(families[5].supported_reasoning_efforts.is_empty());

        assert_eq!(families[6].id, "claude-opus-5-5");
        assert_eq!(families[6].display_name, "Claude Opus 5.5");
        assert_eq!(
            families[6].supported_reasoning_efforts,
            vec!["low", "medium", "high"]
        );

        assert_eq!(families[7].id, "claude-sonnet-5-5");
        assert_eq!(families[7].display_name, "Claude Sonnet 5.5");
        assert_eq!(
            families[7].supported_reasoning_efforts,
            vec!["low", "medium", "high"]
        );
    }

    #[test]
    fn antigravity_readiness_evaluation_covers_probe_failures() {
        for error in [None, Some(""), Some("network timeout"), Some("sign in service unreachable")] {
            let report = evaluate_antigravity_readiness(
                true, None, None, Some("--process-per-session"), false, error,
            );
            assert_eq!(serde_json::to_value(report.state).unwrap(), "unavailable");
        }

        let missing = evaluate_antigravity_readiness(false, None, None, None, false, None);
        assert_eq!(missing.state, AntigravityReadinessState::NotInstalled);
        assert!(!missing.supports_process_per_session);

        let outdated = evaluate_antigravity_readiness(
            true,
            Some("/usr/local/bin/agy".into()),
            Some("1.0.0".into()),
            Some("Usage: agy acp --stdio"),
            false,
            None,
        );
        assert_eq!(outdated.state, AntigravityReadinessState::ProtocolOutdated);
        assert!(!outdated.supports_process_per_session);

        let unauth = evaluate_antigravity_readiness(
            true,
            Some("/usr/local/bin/agy".into()),
            Some("1.5.25".into()),
            Some("Usage: agy acp --process-per-session --stdio"),
            false,
            Some("Error: Not authenticated. Please sign in."),
        );
        assert_eq!(unauth.state, AntigravityReadinessState::AuthRequired);
        assert!(unauth.supports_process_per_session);

        let ready = evaluate_antigravity_readiness(
            true,
            Some("/usr/local/bin/agy".into()),
            Some("1.5.25".into()),
            Some("Usage: agy acp --process-per-session --stdio"),
            true,
            None,
        );
        assert_eq!(ready.state, AntigravityReadinessState::Ready);
        assert!(ready.supports_process_per_session);
    }

    #[test]
    fn antigravity_catalog_cache_roundtrips_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = AntigravityCatalogSnapshot {
            readiness: evaluate_antigravity_readiness(
                true,
                Some("C:\\agy\\agy.exe".into()),
                Some("1.5.25".into()),
                Some("--process-per-session"),
                true,
                None,
            ),
            families: fold_antigravity_models_output(POC4_AGY_MODELS_RAW),
            updated_at_secs: 1_765_000_000,
        };
        write_antigravity_catalog_cache(dir.path(), &snapshot).unwrap();
        let loaded = read_antigravity_catalog_cache(dir.path()).unwrap();
        assert_eq!(loaded, snapshot);
    }
}
