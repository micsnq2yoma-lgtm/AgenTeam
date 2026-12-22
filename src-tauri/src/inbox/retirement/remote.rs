//! AgentNet owns route authority and in-flight replay. This outbox owns only
//! the synthetic terminal event, never the original operation or a local turn.
use super::{failure_reply, PendingInboxMessage};
use crate::agent_network::{actor::ManagedAgentNetwork, NetworkError};
use crate::inbox::types::NetworkReturnReference;
use agenteam_agent_network_protocol::{budget, ReturnSettlement};
use std::{
    collections::HashSet,
    future::Future,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tauri::Manager;

const DIR: &str = "inbox-network-returns";
static ACTIVE: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub(super) struct Receipt {
    pub reference: NetworkReturnReference,
    pub session: String,
    pub event: serde_json::Value,
    expires_ms: i64,
}

impl Receipt {
    fn name(&self) -> String {
        format!(
            "{}-{}.json",
            self.reference.op_id, self.reference.return_route_id
        )
    }
}

pub(super) fn persist(
    root: &Path,
    request: PendingInboxMessage,
    code: &str,
) -> io::Result<PathBuf> {
    let event = failure_reply(&request, code)
        .and_then(|r| r.session_event)
        .ok_or(io::ErrorKind::InvalidInput)?;
    let receipt = Receipt {
        reference: request.network_return.ok_or(io::ErrorKind::InvalidInput)?,
        session: request.to_session_id,
        event,
        expires_ms: chrono::Utc::now().timestamp_millis() + budget("returnRecoveryMs") as i64,
    };
    let dir = root.join(DIR);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(receipt.name());
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(&serde_json::to_vec(&receipt)?)?;
    file.as_file().sync_all()?;
    // Repeated retirement must reuse the first event ID and payload.
    if let Err(err) = file.persist_noclobber(&path) {
        if err.error.kind() != io::ErrorKind::AlreadyExists {
            return Err(err.error);
        }
    }
    Ok(path)
}

async fn send(receipt: Receipt) -> Result<ReturnSettlement, NetworkError> {
    let owner = crate::logger::get_app_handle()
        .and_then(|app| app.try_state::<ManagedAgentNetwork>())
        .ok_or_else(|| NetworkError::new("NETWORK_UNAVAILABLE"))?;
    let id = receipt
        .reference
        .connection_id
        .as_deref()
        .ok_or_else(|| NetworkError::new("NETWORK_SCOPE_MISMATCH"))?;
    owner
        .connection(id)?
        .return_event(receipt.session, receipt.reference, receipt.event)
        .await
}

pub(super) async fn drain<F: Future<Output = Result<ReturnSettlement, NetworkError>>>(
    path: &Path,
    mut attempt: impl FnMut(Receipt) -> F,
) -> io::Result<()> {
    let receipt: Receipt = serde_json::from_slice(&tokio::fs::read(path).await?)?;
    if path.file_name() != Some(std::ffi::OsStr::new(&receipt.name()))
        || receipt.event["type"] != "send.result"
        || receipt.event["status"] != "error"
        || receipt.event["sourceSessionId"] != receipt.session
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let op = receipt.reference.op_id;
    let mut delay = 1;
    loop {
        if chrono::Utc::now().timestamp_millis() >= receipt.expires_ms {
            crate::ulog_error!("[inbox] remote retirement recovery expired op_id={}", op);
            break;
        }
        let reason = match attempt(receipt.clone()).await {
            Ok(ReturnSettlement::Delivered) => break,
            Ok(ReturnSettlement::Unconfirmed) => "unconfirmed".to_owned(),
            Ok(ReturnSettlement::Dropped) => "dropped".to_owned(),
            Err(e) => e.code,
        };
        crate::ulog_warn!(
            "[inbox] remote retirement op_id={} retry={}s reason={}",
            op,
            delay,
            reason
        );
        tokio::time::sleep(Duration::from_secs(delay)).await;
        delay = (delay * 2).min(60);
    }
    tokio::fs::remove_file(path).await
}

pub(super) fn schedule(path: PathBuf) {
    if !ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(path.clone())
    {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = drain(&path, send).await {
            crate::ulog_error!("[inbox] remote retirement outbox failed: {}", e);
        }
        ACTIVE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&path);
    });
}

pub(crate) fn resume() {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(root) = crate::app_dirs::agenteam_data_dir() else {
            return;
        };
        let entries = match std::fs::read_dir(root.join(DIR)) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return,
            Err(e) => {
                crate::ulog_error!("[inbox] remote retirement scan failed: {}", e);
                return;
            }
        };
        for entry in entries {
            match entry {
                Ok(file) if file.path().extension().is_some_and(|ext| ext == "json") => {
                    schedule(file.path())
                }
                Ok(_) => {}
                Err(e) => crate::ulog_error!("[inbox] remote retirement entry unavailable: {}", e),
            }
        }
    });
}
