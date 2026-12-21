//! Non-secret connector state: which region is connected, the last sync's
//! outcome, and which Plaud recording became which Record.
//!
//! The file `~/.agenteam/plaud_connector.json` is owned by this module alone
//! (it is not user configuration, so it does not live in `config.json`).
//! Writes go to a temporary file in the same directory and are renamed over
//! the old one, so a crash leaves either the old or the new state.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::error::{err, PlaudErrorCode, PlaudResult};
use super::region::PlaudRegion;

/// One Plaud recording the connector has looked at.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncedItem {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// The Record holding this recording's text, once imported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
    /// The Record revision the connector last wrote. A different revision
    /// means the user edited the Record, and the connector leaves it alone.
    #[serde(default)]
    pub record_revision: u64,
    /// Plaud's `version_ms` when last read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_ms: Option<i64>,
    /// SHA-256 of the imported Markdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// The user deleted the imported Record: never import it again.
    #[serde(default)]
    pub dismissed: bool,
    /// When a recording without readable text was last checked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub empty_checked_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<PlaudRegion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_at_ms: Option<u64>,
    /// Plaud refused the stored credential; sync stops until reconnect.
    #[serde(default)]
    pub reauthorization_required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_at_ms: Option<u64>,
    /// Error code of the last failed sync, cleared by a successful one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// Keyed by `<region>:<file_id>`.
    pub items: BTreeMap<String, SyncedItem>,
}

pub fn item_key(region: PlaudRegion, file_id: &str) -> String {
    format!("{}:{file_id}", region.as_str())
}

pub struct StateFile {
    path: PathBuf,
}

impl StateFile {
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }

    #[cfg(test)]
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }

    pub fn load(&self) -> PlaudResult<ConnectorState> {
        let invalid = || err(PlaudErrorCode::StateCorrupt, "cannot read Plaud sync state");
        match std::fs::read(&self.path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| invalid()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(ConnectorState::default()),
            Err(_) => Err(invalid()),
        }
    }

    pub fn save(&self, state: &ConnectorState) -> PlaudResult<()> {
        let fail = || {
            err(
                PlaudErrorCode::Internal,
                "the connector state could not be saved",
            )
        };
        let dir = self.path.parent().ok_or_else(fail)?;
        std::fs::create_dir_all(dir).map_err(|_| fail())?;
        let bytes = serde_json::to_vec_pretty(state).map_err(|_| fail())?;
        let tmp = dir.join(format!(
            ".plaud_connector.{}.{}.tmp",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let written = (|| {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            std::fs::rename(&tmp, &self.path)
        })();
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
            return Err(fail());
        }
        Ok(())
    }
}
