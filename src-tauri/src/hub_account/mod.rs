//! AgenTeam Hub account (client side).
//!
//! Rust owns the whole fact "who is logged in to Hub": the URL, the credential
//! state and the tokens. The Renderer drives login through the commands below and
//! receives [`types::HubAccountStatus`] (never a token) via the
//! `hub-account:changed` event. See specs/tech_docs/hub_account.md.

mod manager;
mod store;
pub mod types;

#[cfg(test)]
mod tests;

use std::sync::{Arc, OnceLock};
use std::time::Duration;

pub use manager::HubAccountManager;
use types::{codes, CodeSentView, HubAccountError, HubAccountStatus, LoginKind};

pub const CHANGED_EVENT: &str = "hub-account:changed";

static MANAGER: OnceLock<Arc<HubAccountManager>> = OnceLock::new();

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
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30)),
    )
    .map_err(|_| HubAccountError::new(codes::INTERNAL, "无法创建网络客户端"))?;
    let on_change: Arc<dyn Fn(HubAccountStatus) + Send + Sync> = Arc::new(|status| {
        if let Some(app) = crate::logger::get_app_handle() {
            use tauri::Emitter;
            let _ = app.emit(CHANGED_EVENT, status);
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
