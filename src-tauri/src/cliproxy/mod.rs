//! App-owned CLIProxy component and Antigravity account lifecycle.
//! Required reading before changes: specs/tech_docs/managed_cliproxy.md.
mod callback;
mod client;
mod component;
#[cfg(test)]
mod credentialed;
mod manager;
mod manifest;
mod models;
mod operations;
#[cfg(test)]
mod oauth_tests;
mod process;
mod store;
pub mod types;

use manager::CliProxyManager;
use serde_json::Value;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use types::{Error, Result};

// Construction failure is a completed result, not an indefinitely pending boot.
static MANAGER: OnceLock<Result<Arc<CliProxyManager>>> = OnceLock::new();

// Bundling is not user consent. A retained active account is the only
// opt-in while the subscription provider is hidden. Never inspect credentials.
fn legacy_enabled(store: &store::Store) -> bool {
    store.read_accounts().is_ok_and(|a| a.active.is_some() && !a.disconnecting)
}

pub(crate) fn initialize(app: tauri::AppHandle, had_prior_instance: bool) {
    if manifest::platform().is_none() {
        return;
    }
    let Some(data) = crate::app_dirs::agenteam_data_dir() else { return };
    if !legacy_enabled(&store::Store { root: data.join("providers/cliproxy") }) {
        return;
    }
    if MANAGER.set(CliProxyManager::new(app)).is_err() {
        return;
    }
    let manager = match manager() {
        Ok(manager) => Arc::clone(manager),
        Err(error) => {
            crate::ulog_warn!("[cliproxy] initialize failed code={} reason={}", error.code, error.message);
            return;
        }
    };
    tauri::async_runtime::spawn(async move {
        if let Err(error) = manager.initialize_serialized(had_prior_instance).await {
            manager.set_error(error).await;
        } else if let Err(error) = manager.prewarm().await {
            manager.set_error(error).await;
        }
        loop {
            let _ = manager.check_updates(false).await;
            if !manager
                .wait_for_next_update(Duration::from_secs(15 * 60))
                .await
            {
                break;
            }
        }
    });
}

fn manager() -> Result<&'static Arc<CliProxyManager>> {
    initialized_manager(&MANAGER)
}

fn initialized_manager(slot: &OnceLock<Result<Arc<CliProxyManager>>>) -> Result<&Arc<CliProxyManager>> {
    slot
        .get()
        .ok_or_else(|| Error::new("initializing", "模型组件尚未初始化"))
        .and_then(|result| result.as_ref().map_err(Clone::clone))
}

pub(crate) async fn acquire_binding(
    request: types::BindingRequest,
    generation: u64,
) -> Result<types::Binding> {
    manager()?.acquire(request, generation).await
}
pub(crate) async fn check_binding(request: types::LeaseRequest, generation: u64) -> Result<()> {
    manager()?.check_lease(&request, generation).await
}
pub(crate) async fn release_binding(request: types::LeaseRequest, generation: u64) -> Result<()> {
    manager()?.release(&request, generation).await
}
pub(crate) async fn reconcile_sidecar_deaths() {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.reconcile_dead_leases().await;
    }
}
pub(crate) fn reconcile_proxy() {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.schedule_proxy_reconcile();
    }
}
pub(crate) async fn shutdown() -> Result<()> {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.shutdown().await?;
    }
    Ok(())
}

pub(crate) async fn quiesce_for_update() -> Result<()> {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.quiesce_for_update().await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_cliproxy_status() -> Result<Value> {
    Ok(manager()?.status().await)
}
#[tauri::command]
pub async fn cmd_cliproxy_connect() -> Result<Value> {
    manager()?.connect().await
}
#[tauri::command]
pub async fn cmd_cliproxy_cancel(attempt_id: String) -> Result<Value> {
    manager()?.cancel(&attempt_id).await
}
#[tauri::command]
pub async fn cmd_cliproxy_disconnect() -> Result<Value> {
    manager()?.disconnect().await
}
#[tauri::command]
pub async fn cmd_cliproxy_retry_cleanup() -> Result<Value> {
    manager()?.retry_cleanup().await
}
#[tauri::command]
pub async fn cmd_cliproxy_models(account_generation: String) -> Result<Vec<Value>> {
    manager()?.refresh(&account_generation).await
}
#[tauri::command]
pub async fn cmd_cliproxy_check_update() -> Result<Value> {
    manager()?.check_updates(true).await?;
    Ok(manager()?.status().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn construction_failure_is_not_reported_as_pending_initialization() {
        let slot = OnceLock::new();
        assert!(slot.set(Err(Error::new("state_format", "Invalid component state"))).is_ok());
        let error = initialized_manager(&slot).err().unwrap();
        assert_eq!(error.code, "state_format");
        assert_eq!(error.message, "Invalid component state");
    }
}

#[cfg(test)]
mod retirement {
    use super::{legacy_enabled, store::{AccountRef, Accounts, Store}};
    use std::fs;

    #[test]
    fn empty_install_skips_legacy_boot() {
        let root = tempfile::tempdir().unwrap();
        let store = Store { root: root.path().join("providers/cliproxy") };
        assert!(!legacy_enabled(&store));
        assert!(!store.root.exists());
    }

    #[test]
    fn candidate_and_credentials_are_not_consent_or_modified() {
        let root = tempfile::tempdir().unwrap();
        let store = Store { root: root.path().to_owned() };
        let account = AccountRef::candidate();
        let auth = store.create_account(&account.id).unwrap().join("fixture");
        fs::write(&auth, b"untouched").unwrap();
        let mut a = Accounts { candidate: Some(account), ..Accounts::default() };
        store.write_accounts(&a).unwrap();
        let path = store.account_root().join("account-state.json");
        let before = fs::read(&path).unwrap();
        assert!(!legacy_enabled(&store));
        assert_eq!(before, fs::read(&path).unwrap());
        assert_eq!(fs::read(auth).unwrap(), b"untouched");
        a.active = a.candidate.take();
        store.write_accounts(&a).unwrap();
        assert!(legacy_enabled(&store));
        a.disconnecting = true;
        store.write_accounts(&a).unwrap();
        assert!(!legacy_enabled(&store));
    }

    #[tokio::test]
    async fn dormant_manager_cannot_poll_or_start_a_process() {
        assert!(super::cmd_cliproxy_check_update().await.is_err());
        assert!(super::cmd_cliproxy_connect().await.is_err());
        assert!(super::MANAGER.get().is_none());
    }

    #[test]
    fn windows_rollback_bundle_keeps_the_signed_pin() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../../tauri.windows.conf.json")).unwrap();
        assert_eq!(config["bundle"]["resources"]["../src-tauri/resources/cliproxy"], "cliproxy");
        let manifest: serde_json::Value = serde_json::from_str(include_str!("../../../.github/cliproxy/manifest-v1.json")).unwrap();
        assert!(manifest["releases"].as_array().unwrap().iter().any(|r|
            r["artifacts"]["win32-x64"]["sha256"].as_str().is_some_and(|s| s.len() == 64)));
    }

    #[tokio::test]
    async fn dormant_exit_needs_no_manager() {
        assert!(super::MANAGER.get().is_none());
        super::shutdown().await.unwrap();
        super::quiesce_for_update().await.unwrap();
    }
}
