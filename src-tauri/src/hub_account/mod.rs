//! AgenTeam Hub account (client side).
//!
//! Rust owns the whole fact "who is logged in to Hub": the URL, the credential
//! state and the tokens. The Renderer drives login through the commands below and
//! receives [`types::HubAccountStatus`] (never a token) via the
//! `hub-account:changed` event. See specs/tech_docs/hub_account.md.

mod manager;
pub mod skills;
mod store;
pub mod types;

#[cfg(test)]
pub(crate) mod tests;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

pub use manager::{speech, HubAccountManager};
use skills::{HubSkills, HubSkillsState};
use types::{codes, AccountState, CodeSentView, HubAccountError, HubAccountStatus, LoginKind};

pub const CHANGED_EVENT: &str = "hub-account:changed";
pub const SKILLS_CHANGED_EVENT: &str = "hub-skills:changed";
/// How often a signed-in client re-checks the team catalog.
const SKILLS_SYNC_INTERVAL: Duration = Duration::from_secs(6 * 3600);

static MANAGER: OnceLock<Arc<HubAccountManager>> = OnceLock::new();
static SKILLS: OnceLock<Arc<HubSkills>> = OnceLock::new();

fn build_manager() -> Result<HubAccountManager, HubAccountError> {
    let path = store::default_file_path()
        .ok_or_else(|| HubAccountError::new(codes::INTERNAL, "无法确定 AgenTeam 数据目录"))?;
    // Hub is an ordinary outgoing HTTPS service: it follows the user's general
    // proxy choice like other non-model traffic.
    // External host, not the local Sidecar: the localhost builder rule does not apply.
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder();
    let http = crate::proxy_config::build_client_with_proxy(
        builder
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30)),
    )
    .map_err(|_| HubAccountError::new(codes::INTERNAL, "无法创建网络客户端"))?;
    let on_change: Arc<dyn Fn(HubAccountStatus) + Send + Sync> = Arc::new(|status| {
        let signed_in = status.state == AccountState::SignedIn;
        if let Some(app) = crate::logger::get_app_handle() {
            use tauri::Emitter;
            let _ = app.emit(CHANGED_EVENT, status);
        }
        // A fresh login installs required team Skills right away.
        if signed_in {
            tauri::async_runtime::spawn(sync_required_skills());
        }
    });
    Ok(HubAccountManager::new(
        path,
        Arc::new(store::OsKeychainVault),
        http,
        manager::system_clock(),
        manager::device_name(),
        manager::platform(),
        Some(on_change),
    ))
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

#[tauri::command]
pub async fn cmd_hub_account_status() -> Result<HubAccountStatus, HubAccountError> {
    Ok(ready().await?.status().await)
}

#[tauri::command]
pub async fn cmd_hub_set_base_url(
    base_url: Option<String>,
) -> Result<HubAccountStatus, HubAccountError> {
    ready().await?.set_base_url(base_url.as_deref()).await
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
    ready().await?.logout().await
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

/// Install / update required team Skills if signed in; silent otherwise.
async fn sync_required_skills() {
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

/// Periodic catalog check while the app runs (first run shortly after start,
/// so startup never waits on the network or the keychain).
pub fn start_background_skill_sync() {
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(Duration::from_secs(30)).await;
        loop {
            sync_required_skills().await;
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
