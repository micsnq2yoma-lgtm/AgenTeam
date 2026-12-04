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

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
    let home = dirs::home_dir().ok_or("Cannot determine home directory")?;
    Ok(home.join(".agenteam").join("cache"))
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
    let Some(home) = dirs::home_dir() else {
        return true;
    };
    let path = home.join(".agenteam").join("config.json");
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
}

/// Background loop: one check shortly after startup, then every 24h. Spawned
/// from `lib.rs` setup via `tauri::async_runtime::spawn`.
pub async fn start_periodic_refresh() {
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
}
