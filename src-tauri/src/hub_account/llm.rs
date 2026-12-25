//! Organization LLM catalog (`GET /v1/me/llm-catalog`) → local provider projection.
//!
//! The Hub grants an organization's models through the signed-in account. Rust
//! owns both the account and this projection: it fetches the catalog, then
//! writes one read-only synthetic provider file per organization into
//! `~/.agenteam/providers/`, which the Renderer and the Node Sidecar already
//! treat as ordinary custom providers. The provider id is fixed by the ISS-008
//! contract (`org:<slug>`) and the local base URL points at the Rust loopback
//! proxy (`/api/hub/llm/<slug>`), so no Hub bearer ever reaches a child process.
//!
//! Projection files are marked with `managedBy: "hub-org-llm"`; only files with
//! that marker are ever removed here, which keeps user-authored providers intact.
//!
//! Windows cannot name a file `org:<slug>.json` (`:` is an alternate-data-stream
//! separator), so files use `org-llm__<slug>.json` while the JSON `id` inside
//! stays `org:<slug>` — provider loading keys on the content, not the file name.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use super::org_icon;
use super::types::{AccountState, HubAccountError};

/// Provider ids for organization models are `org:<slug>` (contract §4).
pub const ORG_PROVIDER_PREFIX: &str = "org:";
const PROVIDER_FILE_PREFIX: &str = "org-llm__";
const PROVIDER_FILE_MARKER: &str = "hub-org-llm";
const CATALOG_PATH: &str = "/v1/me/llm-catalog";
const SYNC_MIN_INTERVAL: Duration = Duration::from_secs(60);
const BACKGROUND_SYNC_INTERVAL: Duration = Duration::from_secs(300);

static SYNC_LOCK: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

// ------------------------------------------------------------- Hub wire types

#[derive(Debug, Clone, Default, Deserialize)]
struct WireCatalog {
    #[serde(default)]
    orgs: Vec<WireOrg>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireOrg {
    #[serde(default)]
    team_id: String,
    #[serde(default)]
    slug: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    joined_at: String,
    #[serde(default)]
    icon_mode: Option<String>,
    #[serde(default)]
    icon_preset: Option<String>,
    #[serde(default)]
    icon_sha256: Option<String>,
    #[serde(default)]
    icon_content_type: Option<String>,
    #[serde(default)]
    quota: WireQuota,
    #[serde(default)]
    models: Vec<WireModel>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireQuota {
    #[serde(default)]
    currency: String,
    #[serde(default)]
    day: String,
    #[serde(default)]
    member_daily_used_pct: f64,
    #[serde(default)]
    team_daily_used_pct: f64,
    #[serde(default)]
    exhausted: bool,
    #[serde(default)]
    exhausted_scope: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireModel {
    #[serde(default)]
    model_id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    vendor: String,
    #[serde(default)]
    context_window: Option<i64>,
    #[serde(default)]
    max_output_tokens: Option<i64>,
    #[serde(default)]
    supports_vision: bool,
    #[serde(default)]
    supports_thinking: Option<bool>,
    #[serde(default)]
    hide_reasoning_effort: bool,
    #[serde(default)]
    supported_reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    default_reasoning_effort: Option<String>,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    sort_order: i32,
}

// ------------------------------------------------------------- provider files

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ProviderReasoningEffortOption {
    reasoning_effort: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderModel {
    model: String,
    model_name: String,
    model_series: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_length: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_modalities: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supports_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hide_reasoning_effort: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supported_reasoning_efforts: Option<Vec<ProviderReasoningEffortOption>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_modalities: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderConfig {
    base_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderQuota {
    day: String,
    currency: String,
    member_daily_used_pct: f64,
    team_daily_used_pct: f64,
    exhausted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    exhausted_scope: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderFile {
    id: String,
    name: String,
    vendor: String,
    cloud_provider: String,
    #[serde(rename = "type")]
    provider_type: &'static str,
    primary_model: String,
    is_builtin: bool,
    config: ProviderConfig,
    auth_type: &'static str,
    api_protocol: &'static str,
    models: Vec<ProviderModel>,
    managed_by: &'static str,
    org_slug: String,
    team_id: String,
    joined_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_preset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_content_type: Option<String>,
    org_quota: ProviderQuota,
}

fn vendor_display(vendor: &str) -> String {
    match vendor.trim().to_ascii_lowercase().as_str() {
        "deepseek" => "DeepSeek".to_string(),
        "qwen" | "bailian" | "dashscope" => "Qwen".to_string(),
        "" => "组织模型".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => "组织模型".to_string(),
            }
        }
    }
}

/// Slugs become path segments on both the loopback proxy and the Hub. Anything
/// outside this set is rejected rather than escaped — Hub slugs are lowercase
/// ASCII words.
fn slug_is_safe(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn provider_file_name(slug: &str) -> String {
    format!("{}{}.json", PROVIDER_FILE_PREFIX, slug)
}

fn provider_file_for(org: &WireOrg, mgmt_port: u16) -> Option<(String, ProviderFile)> {
    let slug = org.slug.trim();
    if !slug_is_safe(slug) {
        crate::ulog_warn!("[hub-llm] skipping organization with unsafe slug");
        return None;
    }
    let mut wire_models: Vec<&WireModel> = org
        .models
        .iter()
        .filter(|model| !model.model_id.trim().is_empty())
        .collect();
    wire_models.sort_by_key(|model| model.sort_order);
    if wire_models.is_empty() {
        return None;
    }
    let models: Vec<ProviderModel> = wire_models
        .iter()
        .map(|model| {
            let mut input_modalities = vec!["text".to_string()];
            if model.supports_vision {
                input_modalities.push("image".to_string());
            }
            let (hide_reasoning_effort, supported_reasoning_efforts, default_reasoning_effort) =
                if model.hide_reasoning_effort {
                    // Strip all selectable tiers and default tier so the UI never
                    // exposes or falls back to default effort levels.
                    (Some(true), Some(Vec::new()), None)
                } else {
                    let supported = model.supported_reasoning_efforts.as_ref().map(|levels| {
                        let mut seen = HashSet::new();
                        levels
                            .iter()
                            .filter_map(|level| {
                                let trimmed = level.trim();
                                if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                                    None
                                } else {
                                    Some(ProviderReasoningEffortOption {
                                        reasoning_effort: trimmed.to_string(),
                                    })
                                }
                            })
                            .collect::<Vec<_>>()
                    });
                    let raw_default_effort = model
                        .default_reasoning_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string);
                    let default_effort = match (&supported, raw_default_effort) {
                        (Some(list), Some(def)) if !list.is_empty() => {
                            if list.iter().any(|opt| opt.reasoning_effort == def) {
                                Some(def)
                            } else {
                                list.first().map(|opt| opt.reasoning_effort.clone())
                            }
                        }
                        (Some(list), _) if list.is_empty() => None,
                        (_, other) => other,
                    };
                    (None, supported, default_effort)
                };
            ProviderModel {
                model: model.model_id.trim().to_string(),
                model_name: {
                    let display = model.display_name.trim();
                    if display.is_empty() {
                        model.model_id.trim().to_string()
                    } else {
                        display.to_string()
                    }
                },
                model_series: model.vendor.trim().to_ascii_lowercase(),
                context_length: model.context_window.filter(|value| *value > 0),
                max_output_tokens: model.max_output_tokens.filter(|value| *value > 0),
                input_modalities: Some(input_modalities),
                supports_thinking: model.supports_thinking,
                hide_reasoning_effort,
                supported_reasoning_efforts,
                default_reasoning_effort,
                output_modalities: Some(vec!["text".to_string()]),
            }
        })
        .collect();
    let primary_model = wire_models
        .iter()
        .find(|model| model.is_default)
        .map(|model| model.model_id.trim().to_string())
        .unwrap_or_else(|| models[0].model.clone());
    let vendor = wire_models
        .iter()
        .find(|model| model.is_default)
        .or_else(|| wire_models.first())
        .map(|model| model.vendor.clone())
        .unwrap_or_default();
    let name = {
        let trimmed = org.name.trim();
        if trimmed.is_empty() {
            slug.to_string()
        } else {
            trimmed.to_string()
        }
    };
    let base_url = format!(
        "http://127.0.0.1:{mgmt_port}/api/hub/llm/{slug}"
    );
    Some((
        provider_file_name(slug),
        ProviderFile {
            id: format!("{}{}", ORG_PROVIDER_PREFIX, slug),
            name,
            vendor: vendor_display(&vendor),
            cloud_provider: "组织".to_string(),
            provider_type: "api",
            primary_model,
            is_builtin: false,
            config: ProviderConfig { base_url },
            auth_type: "api_key",
            api_protocol: "anthropic",
            models,
            managed_by: PROVIDER_FILE_MARKER,
            org_slug: slug.to_string(),
            team_id: org.team_id.clone(),
            joined_at: org.joined_at.clone(),
            icon_mode: org_icon::normalize_icon_mode(org.icon_mode.as_deref()),
            icon_preset: org_icon::normalize_icon_preset(org.icon_preset.as_deref()),
            icon_sha256: org_icon::normalize_icon_sha256(org.icon_sha256.as_deref()),
            icon_content_type: org_icon::normalize_icon_content_type(
                org.icon_content_type.as_deref(),
            ),
            org_quota: ProviderQuota {
                day: org.quota.day.clone(),
                currency: {
                    let currency = org.quota.currency.trim();
                    if currency.is_empty() {
                        "CNY".to_string()
                    } else {
                        currency.to_string()
                    }
                },
                member_daily_used_pct: org.quota.member_daily_used_pct,
                team_daily_used_pct: org.quota.team_daily_used_pct,
                exhausted: org.quota.exhausted,
                exhausted_scope: org.quota.exhausted_scope.clone(),
            },
        },
    ))
}

fn providers_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| dir.join("providers"))
}

fn write_atomic(dir: &Path, file_name: &str, file: &ProviderFile) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{file_name}.{}.tmp",
        std::process::id()
    ));
    let bytes = serde_json::to_vec_pretty(file).map_err(std::io::Error::other)?;
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, dir.join(file_name))?;
    crate::durable_fs::sync_directory(dir)
}

/// Remove projection files we wrote earlier that are no longer in the catalog.
/// Files without our marker are never touched.
fn remove_stale_projections(dir: &Path, keep: &HashSet<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            continue;
        };
        if value.get("managedBy").and_then(|v| v.as_str()) != Some(PROVIDER_FILE_MARKER) {
            continue;
        }
        let Some(id) = value.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        if !keep.contains(id) {
            if let Err(error) = fs::remove_file(&path) {
                crate::ulog_warn!("[hub-llm] failed to remove stale projection: {}", error);
            }
        }
    }
}

fn apply_projections(orgs: &[WireOrg], mgmt_port: u16) {
    let Some(dir) = providers_dir() else {
        crate::ulog_warn!("[hub-llm] AgenTeam data directory unavailable");
        return;
    };
    let mut keep = HashSet::new();
    let mut written = 0usize;
    for org in orgs {
        let Some((file_name, file)) = provider_file_for(org, mgmt_port) else {
            continue;
        };
        keep.insert(file.id.clone());
        match write_atomic(&dir, &file_name, &file) {
            Ok(()) => written += 1,
            Err(error) => {
                crate::ulog_warn!("[hub-llm] failed to write provider projection: {}", error)
            }
        }
    }
    remove_stale_projections(&dir, &keep);
    crate::ulog_info!(
        "[hub-llm] projected {} of {} organization model catalogues",
        written,
        orgs.len()
    );
}

fn emit_providers_changed() {
    let Some(app) = crate::logger::get_app_handle() else {
        return;
    };
    use tauri::Emitter;
    if let Err(error) = app.emit("app:config-changed", ()) {
        crate::ulog_warn!("[hub-llm] failed to emit provider refresh: {}", error);
    }
}

// ---------------------------------------------------------------- sync driver

async fn fetch_and_project() -> Result<(), HubAccountError> {
    let manager = super::ready().await?;
    let status = manager.status().await;
    if status.state != AccountState::SignedIn {
        if let Some(dir) = providers_dir() {
            remove_stale_projections(&dir, &HashSet::new());
        }
        emit_providers_changed();
        return Ok(());
    }
    let catalog: WireCatalog = match manager
        .authorized(Method::GET, CATALOG_PATH, None)
        .await
    {
        Ok(catalog) => catalog,
        Err(error) => {
            // An older Hub without the catalogue endpoint must not erase a
            // working projection; simply keep what is on disk.
            crate::ulog_info!("[hub-llm] catalogue sync failed code={}", error.code);
            return Err(error);
        }
    };
    let port = crate::management_api::get_management_port();
    let current = manager.status().await;
    if current.generation != status.generation || current.state != AccountState::SignedIn {
        return Ok(());
    }
    let orgs: Vec<_> = catalog
        .orgs
        .into_iter()
        .filter_map(|mut org| {
            let matched = current.teams.iter().find(|team| {
                team.slug == org.slug && (org.team_id.is_empty() || org.team_id == team.id)
            })?;
            if org.team_id.is_empty() {
                org.team_id = matched.id.clone();
            }
            if org.icon_mode.is_none() {
                org.icon_mode = matched.icon_mode.clone();
            }
            if org.icon_preset.is_none() {
                org.icon_preset = matched.icon_preset.clone();
            }
            if org.icon_sha256.is_none() {
                org.icon_sha256 = matched.icon_sha256.clone();
            }
            if org.icon_content_type.is_none() {
                org.icon_content_type = matched.icon_content_type.clone();
            }
            Some(org)
        })
        .collect();
    let projected = tauri::async_runtime::spawn_blocking(move || {
        if port > 0 {
            apply_projections(&orgs, port);
        } else {
            crate::ulog_warn!("[hub-llm] management port unavailable; deferring projection");
        }
    })
    .await;
    if projected.is_err() {
        crate::ulog_warn!("[hub-llm] projection task failed");
    }
    retain_memberships(&manager.status().await);
    Ok(())
}

/// Fetch the catalogue and refresh local projections. `force` bypasses the
/// minimum interval; concurrent callers share one in-flight sync.
pub async fn sync(force: bool) -> Result<(), HubAccountError> {
    let lock = SYNC_LOCK.get_or_init(|| Mutex::new(None));
    let mut last = lock.lock().await;
    if !force {
        if let Some(at) = *last {
            if at.elapsed() < SYNC_MIN_INTERVAL {
                return Ok(());
            }
        }
    }
    let result = fetch_and_project().await;
    if result.is_ok() {
        *last = Some(Instant::now());
    }
    result
}

/// Best-effort background sync used by account transitions.
pub fn spawn_sync() {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    tauri::async_runtime::spawn(async {
        if let Err(error) = sync(false).await {
            crate::ulog_info!("[hub-llm] background sync failed code={}", error.code);
        }
    });
}

/// Membership revocation must not depend on a successful catalogue request.
pub(super) fn retain_memberships(status: &super::types::HubAccountStatus) {
    let keep = status.teams.iter()
        .filter(|_| status.state == AccountState::SignedIn)
        .map(|team| format!("{ORG_PROVIDER_PREFIX}{}", team.slug))
        .collect();
    if let Some(dir) = providers_dir() {
        remove_stale_projections(&dir, &keep);
    }
    emit_providers_changed();
}

/// Drop every projected organization provider (logout / account switch).
pub fn clear_projections() {
    if let Some(dir) = providers_dir() {
        remove_stale_projections(&dir, &HashSet::new());
    }
    emit_providers_changed();
}

/// Periodic refresh while the app runs. The catalogue carries today's quota
/// percentages, so a short cadence keeps the settings card honest.
pub fn start_background_sync() {
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(Duration::from_secs(5)).await;
        loop {
            if let Ok(manager) = super::ready().await {
                manager.pre_refresh().await;
            }
            if let Err(error) = sync(false).await {
                crate::ulog_info!("[hub-llm] periodic sync failed code={}", error.code);
            }
            tokio::time::sleep(BACKGROUND_SYNC_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn org(slug: &str, models: Vec<WireModel>) -> WireOrg {
        WireOrg {
            team_id: "team-1".into(),
            slug: slug.into(),
            name: "EENT 麻醉科".into(),
            joined_at: "2026-12-06T10:00:00Z".into(),
            icon_mode: None,
            icon_preset: None,
            icon_sha256: None,
            icon_content_type: None,
            quota: WireQuota {
                currency: "CNY".into(),
                day: "2026-12-08".into(),
                member_daily_used_pct: 12.5,
                team_daily_used_pct: 4.0,
                exhausted: false,
                exhausted_scope: None,
            },
            models,
        }
    }

    fn model(id: &str, vendor: &str, is_default: bool, sort: i32) -> WireModel {
        WireModel {
            model_id: id.into(),
            display_name: "DeepSeek Chat".into(),
            vendor: vendor.into(),
            context_window: Some(131_072),
            max_output_tokens: Some(8_192),
            supports_vision: false,
            supports_thinking: Some(false),
            hide_reasoning_effort: false,
            supported_reasoning_efforts: None,
            default_reasoning_effort: None,
            is_default,
            sort_order: sort,
        }
    }

    #[test]
    fn projects_contract_provider_id_and_base_url() {
        let (file_name, file) = provider_file_for(
            &org("eentmzk", vec![model("deepseek-chat", "deepseek", true, 0)]),
            43123,
        )
        .expect("projection");
        assert_eq!(file_name, "org-llm__eentmzk.json");
        assert_eq!(file.id, "org:eentmzk");
        assert_eq!(file.name, "EENT 麻醉科");
        assert_eq!(file.vendor, "DeepSeek");
        assert_eq!(
            file.config.base_url,
            "http://127.0.0.1:43123/api/hub/llm/eentmzk"
        );
        assert_eq!(file.primary_model, "deepseek-chat");
        assert_eq!(file.auth_type, "api_key");
        assert_eq!(file.api_protocol, "anthropic");
        assert_eq!(file.models[0].model_series, "deepseek");
        assert_eq!(file.models[0].supports_thinking, Some(false));
        assert_eq!(file.org_quota.member_daily_used_pct, 12.5);
    }

    #[test]
    fn rejects_unsafe_slugs_and_empty_model_lists() {
        assert!(provider_file_for(&org("bad/slug", vec![model("m", "deepseek", true, 0)]), 1).is_none());
        assert!(provider_file_for(&org("ok", vec![]), 1).is_none());
    }

    #[test]
    fn primary_model_prefers_default_flag() {
        let (_name, file) = provider_file_for(
            &org(
                "eentmzk",
                vec![
                    model("deepseek-chat", "deepseek", false, 2),
                    model("deepseek-reasoner", "deepseek", true, 1),
                ],
            ),
            1,
        )
        .expect("projection");
        assert_eq!(file.primary_model, "deepseek-reasoner");
        assert_eq!(file.models[0].model, "deepseek-reasoner");
    }

    #[test]
    fn projects_icon_metadata_and_sanitizes_svg_content_type() {
        let mut o = org("eentmzk", vec![model("deepseek-chat", "deepseek", true, 0)]);
        o.icon_mode = Some("uploaded".into());
        o.icon_preset = Some("hospital".into());
        o.icon_sha256 = Some("A".repeat(64));
        o.icon_content_type = Some("image/svg+xml".into());

        let (_name, file) = provider_file_for(&o, 43123).expect("projection");
        assert_eq!(file.icon_mode.as_deref(), Some("uploaded"));
        assert_eq!(file.icon_preset.as_deref(), Some("hospital"));
        assert_eq!(file.icon_sha256.as_deref(), Some("a".repeat(64).as_str()));
        assert_eq!(file.icon_content_type, None, "SVG content type must be dropped");
    }

    #[test]
    fn projects_hidden_reasoning_effort_strips_choices_and_default() {
        let mut hidden_model = model("deepseek-reasoner", "deepseek", true, 0);
        hidden_model.supports_thinking = Some(true);
        hidden_model.hide_reasoning_effort = true;
        hidden_model.supported_reasoning_efforts = Some(vec!["low".into(), "high".into()]);
        hidden_model.default_reasoning_effort = Some("high".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![hidden_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, Some(true));
        assert_eq!(projected.supported_reasoning_efforts, Some(Vec::new()));
        assert_eq!(projected.default_reasoning_effort, None);

        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert_eq!(serialized["hideReasoningEffort"], serde_json::json!(true));
        assert_eq!(serialized["supportedReasoningEfforts"], serde_json::json!([]));
        assert!(serialized.get("defaultReasoningEffort").is_none());
    }

    #[test]
    fn projects_restricted_reasoning_effort_allowlist_and_default() {
        let mut restricted_model = model("claude-sonnet", "anthropic", true, 0);
        restricted_model.supports_thinking = Some(true);
        restricted_model.hide_reasoning_effort = false;
        restricted_model.supported_reasoning_efforts =
            Some(vec!["low".into(), " medium ".into(), "".into(), "low".into()]);
        restricted_model.default_reasoning_effort = Some(" medium ".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![restricted_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, None);
        assert_eq!(
            projected.supported_reasoning_efforts,
            Some(vec![
                ProviderReasoningEffortOption {
                    reasoning_effort: "low".into(),
                },
                ProviderReasoningEffortOption {
                    reasoning_effort: "medium".into(),
                },
            ])
        );
        assert_eq!(projected.default_reasoning_effort.as_deref(), Some("medium"));

        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert!(serialized.get("hideReasoningEffort").is_none());
        assert_eq!(
            serialized["supportedReasoningEfforts"],
            serde_json::json!([
                { "reasoningEffort": "low" },
                { "reasoningEffort": "medium" }
            ])
        );
        assert_eq!(serialized["defaultReasoningEffort"], serde_json::json!("medium"));
    }

    #[test]
    fn legacy_hub_catalog_omitting_effort_fields_remains_backward_compatible() {
        let legacy_json = serde_json::json!({
            "orgs": [
                {
                    "team_id": "team-1",
                    "slug": "eentmzk",
                    "name": "EENT 麻醉科",
                    "joined_at": "2026-12-06T10:00:00Z",
                    "quota": { "currency": "CNY", "day": "2026-12-08" },
                    "models": [
                        {
                            "model_id": "deepseek-chat",
                            "display_name": "DeepSeek Chat",
                            "vendor": "deepseek",
                            "supports_thinking": true,
                            "is_default": true
                        }
                    ]
                }
            ]
        });
        let catalog: WireCatalog =
            serde_json::from_value(legacy_json).expect("deserialize legacy catalog");
        let (_name, file) = provider_file_for(&catalog.orgs[0], 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, None);
        assert_eq!(projected.supported_reasoning_efforts, None);
        assert_eq!(projected.default_reasoning_effort, None);
        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert!(serialized.get("hideReasoningEffort").is_none());
        assert!(serialized.get("supportedReasoningEfforts").is_none());
        assert!(serialized.get("defaultReasoningEffort").is_none());
    }

    #[test]
    fn projects_out_of_allowlist_default_reasoning_effort_falls_back_to_first_allowed() {
        let mut restricted_model = model("claude-sonnet", "anthropic", true, 0);
        restricted_model.supports_thinking = Some(true);
        restricted_model.hide_reasoning_effort = false;
        restricted_model.supported_reasoning_efforts = Some(vec!["low".into(), "medium".into()]);
        restricted_model.default_reasoning_effort = Some("xhigh".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![restricted_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.default_reasoning_effort.as_deref(), Some("low"));
    }
}
