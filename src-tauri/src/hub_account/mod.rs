//! The AgenTeam account (client side), served by the official AgenTeam Hub.
//!
//! Rust owns the whole fact "who is signed in": the fixed Hub URL, the credential
//! state, the tokens and the cached profile. The Renderer drives login through the
//! commands below and receives [`types::HubAccountStatus`] (never a token) via the
//! `hub-account:changed` event. See specs/tech_docs/hub_account.md.

mod avatar;
pub mod challenge;
pub mod device_key;
pub mod llm;
mod manager;
pub mod org_icon;
pub mod skills;
mod store;
pub mod team_bundles;
pub mod types;

#[cfg(test)]
pub(crate) mod tests;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

pub use manager::{speech, HubAccountManager, UpdaterHubSession};
use skills::{HubSkills, HubSkillsState};
use types::{
    codes, AccountState, CodeSentView, HubAccountError, HubAccountStatus, LoginKind,
    SendCodeResponse,
};

pub const CHANGED_EVENT: &str = "hub-account:changed";
/// The official AgenTeam Hub.
pub const OFFICIAL_HUB_URL: &str = "https://api.agenteamhub.com";
/// Developer override: compile-time for any build, runtime only in debug builds.
const HUB_URL_ENV: &str = "AGENTEAM_HUB_BASE_URL";
pub const SKILLS_CHANGED_EVENT: &str = "hub-skills:changed";
/// How often a signed-in client re-checks the team catalog.
const SKILLS_SYNC_INTERVAL: Duration = Duration::from_secs(6 * 3600);

static MANAGER: OnceLock<Arc<HubAccountManager>> = OnceLock::new();
static SKILLS: OnceLock<Arc<HubSkills>> = OnceLock::new();

/// The Hub this build talks to. An invalid override falls back to the official
/// Hub rather than leaving the account unusable.
fn resolve_hub_url() -> String {
    // ISS-022 Q-06: Only in `--qa-sandbox` mode with an explicit loopback
    // `--qa-mock-hub-url` override do we redirect Hub traffic to a local mock.
    // Production release builds stay strictly locked to the compile-time URL.
    if let Some(qa_mock) = crate::qa_sandbox::mock_hub_url() {
        crate::ulog_info!("[hub-account] using QA sandbox loopback Hub {}", qa_mock);
        return qa_mock.to_string();
    }
    let compiled = option_env!("AGENTEAM_HUB_BASE_URL").map(str::to_string);
    let runtime = if cfg!(debug_assertions) {
        std::env::var(HUB_URL_ENV).ok()
    } else {
        None
    };
    for candidate in [runtime, compiled].into_iter().flatten() {
        match manager::normalize_base_url(&candidate) {
            Ok(url) => {
                crate::ulog_info!("[hub-account] using Hub override {}", url);
                return url;
            }
            Err(_) => crate::ulog_warn!("[hub-account] ignoring invalid {}", HUB_URL_ENV),
        }
    }
    OFFICIAL_HUB_URL.to_string()
}

fn account_client() -> Result<reqwest::Client, HubAccountError> {
    // Hub is an ordinary outgoing HTTPS service: it follows the user's general
    // proxy choice like other non-model traffic.
    // External host, not the local Sidecar: the localhost builder rule does not apply.
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder();
    crate::proxy_config::build_client_with_proxy(
        builder
            .retry(reqwest::retry::never())
            .user_agent(format!(
                "AgenTeam/{} ({})",
                env!("CARGO_PKG_VERSION"),
                manager::platform()
            ))
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30)),
    )
    .map_err(|_| HubAccountError::new(codes::INTERNAL, "无法创建网络客户端"))
}

fn build_manager() -> Result<HubAccountManager, HubAccountError> {
    let path = store::default_file_path()
        .ok_or_else(|| HubAccountError::new(codes::INTERNAL, "无法确定 AgenTeam 数据目录"))?;
    let on_change: Arc<dyn Fn(HubAccountStatus) + Send + Sync> = Arc::new(|status| {
        let signed_in = status.state == AccountState::SignedIn;
        // Synchronous, lock-order-safe coordinator hook: bumps account_epoch
        // and drops cross-account beta cache references before renderers see
        // the new account state. Must never re-enter the Hub account manager.
        crate::updater::on_hub_account_changed(&status);
        if let Some(app) = crate::logger::get_app_handle() {
            use tauri::Emitter;
            let _ = app.emit(CHANGED_EVENT, status.clone());
        }
        // A fresh login installs required team Skills right away and pulls the
        // organization model catalogue (throttled: profile refreshes reuse it).
        if !crate::qa_sandbox::is_qa_sandbox() {
            llm::retain_memberships(&status);
        }
        if signed_in && !crate::qa_sandbox::is_qa_sandbox() {
            tauri::async_runtime::spawn(sync_required_skills());
            llm::spawn_sync();
        } else if !signed_in {
            tauri::async_runtime::spawn(reconcile_skills());
        }
    });
    let manager = HubAccountManager::new(
        path,
        Arc::new(store::OsKeychainVault),
        None::<reqwest::Client>,
        manager::system_clock(),
        resolve_hub_url(),
        manager::DeviceInfo {
            name: manager::device_name(),
            platform: manager::platform(),
            // Without a stable id the login still works; Hub just cannot fold
            // this installation's earlier devices into one.
            client_id: crate::device_identity::get_or_create_device_id().ok(),
        },
        Some(on_change),
    );
    Ok(match org_icon::default_cache_dir() {
        Some(cache_dir) => manager.with_org_icon_cache_dir(cache_dir),
        None => manager,
    })
}

/// Non-secret persisted Hub identity used by the updater at startup to decide
/// whether a local beta preference still belongs to the signed-in account.
/// Keychain tokens are intentionally never read here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PersistedHubIdentity {
    pub signed_in: bool,
    pub base_url: Option<String>,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
}

pub(crate) fn persisted_hub_identity() -> Option<PersistedHubIdentity> {
    let path = store::default_file_path()?;
    let file = store::load_file(&path);
    Some(PersistedHubIdentity {
        signed_in: file.state == AccountState::SignedIn,
        base_url: file.base_url,
        user_id: file.user_id,
        device_id: file.device_id,
    })
}

/// The process-wide manager, created on first use (keychain is read lazily so
/// app startup never waits on it).
pub fn manager() -> Result<Arc<HubAccountManager>, HubAccountError> {
    if let Some(m) = MANAGER.get() {
        return Ok(Arc::clone(m));
    }
    let built = Arc::new(build_manager()?);
    let _ = MANAGER.set(Arc::clone(&built));
    Ok(MANAGER.get().map(Arc::clone).unwrap_or(built))
}

/// First use reads the keychain, which may block; do it off the executor.
async fn ready() -> Result<Arc<HubAccountManager>, HubAccountError> {
    tauri::async_runtime::spawn_blocking(manager)
        .await
        .map_err(|_| HubAccountError::new(codes::INTERNAL, "Hub 账号服务内部错误"))?
}

/// After the updater has restored its startup state from the non-secret
/// account file, reconcile against the authoritative manager (keychain state
/// can downgrade to NeedsRelogin or be signed out even when the file says
/// SignedIn). The updater's account-key dedup makes this a no-op when nothing
/// changed and a cross-account reset otherwise.
pub(crate) async fn reconcile_updater_account_on_startup() {
    let Ok(account) = ready().await else {
        return;
    };
    let status = account.status().await;
    crate::updater::on_hub_account_changed(&status);
}

#[tauri::command]
pub async fn cmd_hub_account_status() -> Result<HubAccountStatus, HubAccountError> {
    Ok(ready().await?.status().await)
}

#[tauri::command]
pub async fn cmd_hub_send_code(
    kind: LoginKind,
    identifier: String,
) -> Result<CodeSentView, HubAccountError> {
    ready().await?.send_code(kind, &identifier).await
}

#[tauri::command]
pub async fn cmd_hub_verify_code(
    kind: LoginKind,
    identifier: String,
    code: String,
) -> Result<HubAccountStatus, HubAccountError> {
    ready().await?.verify_code(kind, &identifier, &code).await
}

#[tauri::command]
pub async fn cmd_hub_logout() -> Result<HubAccountStatus, HubAccountError> {
    let status = ready().await?.logout().await?;
    // Organization model providers are grants from the signed-in account.
    llm::clear_projections();
    reconcile_skills().await;
    Ok(status)
}

/// Re-read identities and profile (e.g. when the account menu opens).
#[tauri::command]
pub async fn cmd_hub_refresh_profile() -> Result<HubAccountStatus, HubAccountError> {
    let status = ready().await?.refresh_profile().await?;
    reconcile_skills().await;
    Ok(status)
}

#[tauri::command]
pub async fn cmd_hub_update_profile(
    display_name: Option<String>,
) -> Result<HubAccountStatus, HubAccountError> {
    ready()
        .await?
        .update_display_name(display_name.as_deref())
        .await
}

/// Upload the image at `path` (a file the user picked) as the avatar. Rust reads
/// and normalizes it; the Renderer never handles image bytes.
#[tauri::command]
pub async fn cmd_hub_set_avatar(path: String) -> Result<HubAccountStatus, HubAccountError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::PathBuf::from(path);
        let too_large = std::fs::metadata(&path)
            .map(|m| m.len() > avatar::MAX_SOURCE_BYTES)
            .unwrap_or(false);
        if too_large {
            return Err(HubAccountError::new(
                codes::INVALID_AVATAR,
                "图片太大（上限 20 MB）",
            ));
        }
        std::fs::read(&path)
            .map_err(|_| HubAccountError::new(codes::INVALID_AVATAR, "无法读取这张图片"))
    })
    .await
    .map_err(|_| HubAccountError::new(codes::INTERNAL, "头像处理失败"))??;
    ready().await?.set_avatar_from_image(bytes).await
}

/// Upload cropped/encoded image bytes (base64, optionally with a `data:` URL prefix)
/// as the user's avatar. Validates size <= `MAX_SOURCE_BYTES` and normalizes via
/// the same `avatar::normalize` pipeline as `cmd_hub_set_avatar`.
#[tauri::command]
pub async fn cmd_hub_set_avatar_bytes(
    base64_data: String,
) -> Result<HubAccountStatus, HubAccountError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        let payload = base64_data
            .trim()
            .split_once(";base64,")
            .map(|(_, rest)| rest)
            .unwrap_or_else(|| base64_data.trim());
        // Rough pre-check before allocating the decoded buffer.
        if (payload.len() as u64).saturating_mul(3) / 4 > avatar::MAX_SOURCE_BYTES {
            return Err(HubAccountError::new(
                codes::PAYLOAD_TOO_LARGE,
                "图片体积过大，请换一张更小的图片",
            ));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload)
            .map_err(|_| {
                HubAccountError::new(
                    codes::INVALID_AVATAR,
                    "无法读取这张图片，请换一张 PNG、JPEG 或 WebP",
                )
            })?;
        if decoded.len() as u64 > avatar::MAX_SOURCE_BYTES {
            return Err(HubAccountError::new(
                codes::PAYLOAD_TOO_LARGE,
                "图片体积过大，请换一张更小的图片",
            ));
        }
        Ok::<Vec<u8>, HubAccountError>(decoded)
    })
    .await
    .map_err(|_| HubAccountError::new(codes::INTERNAL, "头像处理失败"))??;
    ready().await?.set_avatar_from_image(bytes).await
}

#[tauri::command]
pub async fn cmd_hub_clear_avatar() -> Result<HubAccountStatus, HubAccountError> {
    ready().await?.clear_avatar().await
}

/// The current avatar as a `data:` URL, or `null` when there is none.
#[tauri::command]
pub async fn cmd_hub_avatar() -> Result<Option<String>, HubAccountError> {
    ready().await?.avatar_data_url().await
}

/// An organization's uploaded icon as a verified `data:image/png|webp;base64,...`
/// URL from the private local cache, or `null` when unavailable. When
/// `revalidate` is true and a cached copy exists, sends `If-None-Match` and
/// reuses the local cache on `304 Not Modified`.
#[tauri::command]
pub async fn cmd_hub_org_icon(
    team_id: String,
    revalidate: Option<bool>,
) -> Result<Option<String>, HubAccountError> {
    ready()
        .await?
        .org_icon_data_url_with_options(&team_id, revalidate.unwrap_or(false))
        .await
}

/// Join a team with a rotatable join code and trigger a Hub skills refresh.
#[tauri::command]
pub async fn cmd_hub_join_team(code: String) -> Result<HubAccountStatus, HubAccountError> {
    let status = ready().await?.join_team(&code).await?;
    if !crate::qa_sandbox::is_qa_sandbox() {
        tauri::async_runtime::spawn(sync_required_skills());
        // Joining may unlock an organization model catalogue; refresh immediately.
        if let Err(error) = llm::sync(true).await {
            crate::ulog_info!("[hub-llm] join sync failed code={}", error.code);
        }
    }
    Ok(status)
}

/// Leave a team and trigger a Hub skills refresh.
#[tauri::command]
pub async fn cmd_hub_leave_team(team_id: String) -> Result<HubAccountStatus, HubAccountError> {
    let status = ready().await?.leave_team(&team_id).await?;
    if !crate::qa_sandbox::is_qa_sandbox() {
        reconcile_skills().await;
        // Leaving revokes the organization's models; drop the projection now.
        if let Err(error) = llm::sync(true).await {
            crate::ulog_info!("[hub-llm] leave sync failed code={}", error.code);
        }
    }
    Ok(status)
}

/// Refresh the organization model catalogue on demand (session open, settings).
#[tauri::command]
pub async fn cmd_hub_llm_catalog_sync(force: Option<bool>) -> Result<(), HubAccountError> {
    llm::sync(force.unwrap_or(true)).await
}

/// Send a step-up verification code before account deletion (`kind`: `"sms"` | `"email"`).
#[tauri::command]
pub async fn cmd_hub_send_delete_code(kind: String) -> Result<SendCodeResponse, HubAccountError> {
    let kind = LoginKind::parse_str(&kind)?;
    ready().await?.send_delete_code(kind).await
}

/// Permanently delete the signed-in account and clear local credentials.
#[tauri::command]
pub async fn cmd_hub_delete_account(kind: String, code: String) -> Result<(), HubAccountError> {
    let kind = LoginKind::parse_str(&kind)?;
    ready().await?.delete_account(kind, &code).await?;
    reconcile_skills().await;
    Ok(())
}

fn build_skills() -> Result<HubSkills, HubAccountError> {
    let record = skills::default_record_path()
        .ok_or_else(|| HubAccountError::new(codes::INTERNAL, "无法确定 AgenTeam 数据目录"))?;
    let on_change: Arc<dyn Fn(HubSkillsState) + Send + Sync> = Arc::new(|state| {
        if let Some(app) = crate::logger::get_app_handle() {
            use tauri::Emitter;
            let _ = app.emit(SKILLS_CHANGED_EVENT, state);
        }
    });
    Ok(HubSkills::new(
        manager()?,
        Arc::new(skills::SidecarSkillInstaller),
        skills::TrustedKeys::pinned(),
        record,
        manager::system_clock(),
        Some(on_change),
    ))
}

pub fn hub_skills() -> Result<Arc<HubSkills>, HubAccountError> {
    if let Some(s) = SKILLS.get() {
        return Ok(Arc::clone(s));
    }
    let built = Arc::new(build_skills()?);
    let _ = SKILLS.set(Arc::clone(&built));
    Ok(SKILLS.get().map(Arc::clone).unwrap_or(built))
}

async fn skills_ready() -> Result<Arc<HubSkills>, HubAccountError> {
    tauri::async_runtime::spawn_blocking(hub_skills)
        .await
        .map_err(|_| HubAccountError::new(codes::INTERNAL, "Hub 账号服务内部错误"))?
}

async fn reconcile_skills() {
    if !crate::qa_sandbox::is_qa_sandbox() {
        if let Ok(skills) = skills_ready().await {
            skills.reconcile_membership().await;
        }
    }
}

/// Install / update required team Skills if signed in; silent otherwise.
async fn sync_required_skills() {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    reconcile_skills().await;
    let Ok(account) = ready().await else { return };
    if account.status().await.state != AccountState::SignedIn {
        return;
    }
    match skills_ready().await {
        Ok(skills) => {
            if let Err(e) = skills.sync(true).await {
                crate::ulog_info!("[hub-skills] background sync failed code={}", e.code);
            }
        }
        Err(e) => crate::ulog_warn!("[hub-skills] unavailable: {}", e),
    }
}

/// Periodic organization model catalogue refresh (today's quota percentages
/// live in the catalogue, so it follows a short cadence).
pub fn start_background_llm_catalog_sync() {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    llm::start_background_sync();
}

/// Periodic catalog check while the app runs (first run shortly after start,
/// so startup never waits on the network or the keychain).
pub fn start_background_skill_sync() {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    tauri::async_runtime::spawn(async {
        loop {
            reconcile_skills().await;
            if let Ok(account) = ready().await {
                let status = account.status().await;
                llm::retain_memberships(&status);
                // A successful refresh publishes membership and starts skill sync.
                if status.state == AccountState::SignedIn && account.refresh_profile().await.is_err() {
                    sync_required_skills().await;
                }
            }
            tokio::time::sleep(SKILLS_SYNC_INTERVAL).await;
        }
    });
}

#[tauri::command]
pub async fn cmd_hub_skills_state() -> Result<HubSkillsState, HubAccountError> {
    Ok(skills_ready().await?.state().await)
}

/// Refresh the catalog and apply required Skills now.
#[tauri::command]
pub async fn cmd_hub_skills_sync() -> Result<HubSkillsState, HubAccountError> {
    skills_ready().await?.sync(true).await
}

/// Install or update one team Skill (recommended / optional ones, or a retry).
#[tauri::command]
pub async fn cmd_hub_skill_install(name: String) -> Result<HubSkillsState, HubAccountError> {
    skills_ready().await?.install(&name).await
}
