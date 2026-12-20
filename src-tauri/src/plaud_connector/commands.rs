//! The Plaud card drawer in the plugin hub. The only surface that manages the Plaud
//! connection; Agents have no route to these commands. Sign-in is two calls
//! so the Renderer opens the browser itself: `begin` returns the URL,
//! `complete` waits for the loopback redirect. Nothing here opens a browser,
//! so an expired authorization never pops up unasked.

use serde::Serialize;

use super::error::{err, PlaudError, PlaudErrorCode, PlaudResult};
use super::region::PlaudRegion;
use super::sync::SyncReport;
use super::{global, PlaudConnector, PlaudStatus};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaudAuthorizationStart {
    pub authorization_url: String,
}

fn connector() -> PlaudResult<&'static PlaudConnector> {
    global().ok_or_else(|| {
        err(
            PlaudErrorCode::Internal,
            "the AgenTeam data directory is unavailable",
        )
    })
}

#[tauri::command]
pub async fn cmd_plaud_status() -> Result<PlaudStatus, PlaudError> {
    Ok(connector()?.status().await)
}

#[tauri::command]
pub async fn cmd_plaud_connect_begin(
    region: String,
) -> Result<PlaudAuthorizationStart, PlaudError> {
    let region = PlaudRegion::parse(&region)
        .ok_or_else(|| err(PlaudErrorCode::InvalidRequest, "unknown Plaud region"))?;
    let authorization_url = connector()?.begin(region).await?;
    Ok(PlaudAuthorizationStart { authorization_url })
}

#[tauri::command]
pub async fn cmd_plaud_connect_complete() -> Result<PlaudStatus, PlaudError> {
    connector()?.complete().await
}

#[tauri::command]
pub async fn cmd_plaud_connect_cancel() -> Result<(), PlaudError> {
    connector()?.cancel();
    Ok(())
}

#[tauri::command]
pub async fn cmd_plaud_sync_now() -> Result<SyncReport, PlaudError> {
    connector()?.sync_now().await
}

#[tauri::command]
pub async fn cmd_plaud_disconnect() -> Result<PlaudStatus, PlaudError> {
    connector()?.disconnect().await
}
