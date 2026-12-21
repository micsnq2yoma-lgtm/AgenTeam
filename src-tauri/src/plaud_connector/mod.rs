//! Plaud recording connector.
//!
//! Plaud is a recording *source*: summaries and transcripts of recordings in
//! the user's Plaud account are synced into the Record library as text
//! Records, where search, AI discussion and every other Record feature
//! already work. There is no Agent tool for Plaud: Agents read the imported
//! Records like any other.
//!
//! Owner of every Plaud fact is this module, in the Rust app process:
//! - credential: [`vault`] (OS keychain only), never elsewhere;
//! - region, last sync, Plaud recording → Record mapping: [`state`];
//! - the Records themselves: `RecordStore`, written through its public API.
//!
//! Access is official only: MCP authorization (OAuth 2.1, dynamic client
//! registration, PKCE, loopback redirect) and Plaud's MCP read tools
//! `list_recordings` / `get_recording` / `read_content`. No web-session
//! scraping, no audio scope, no write tool. See
//! `specs/tech_docs/plaud_connector.md`.

pub mod commands;
pub mod error;
pub mod http;
pub mod mcp;
pub mod oauth;
pub mod region;
pub mod state;
pub mod sync;
pub mod vault;

#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use self::error::{err, PlaudErrorCode, PlaudResult};
use self::http::{PlaudHttp, ReqwestHttp};
use self::mcp::McpSession;
use self::oauth::{PendingAuthorization, AUTHORIZATION_TIMEOUT, REFRESH_MARGIN_MS};
use self::region::PlaudRegion;
use self::state::{ConnectorState, StateFile};
use self::sync::{Labels, RecordSink, SyncReport, LABELS_EN, LABELS_ZH};
use self::vault::{OsPlaudVault, PlaudCredential, PlaudVault};
use crate::record::{ImportedTextRecordInput, RecordStore, TextRecordUpdateInput};
use crate::{ulog_info, ulog_warn};

/// Renderer event fired whenever [`PlaudStatus`] may have changed.
pub const STATE_EVENT: &str = "plaud-connector:changed";
const SYNC_INTERVAL: Duration = Duration::from_secs(30 * 60);
const FIRST_SYNC_DELAY: Duration = Duration::from_secs(60);

/// What the Plaud drawer shows. No credential, account identifier or token field
/// exists on this type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaudStatus {
    pub connected: bool,
    pub region: Option<PlaudRegion>,
    pub connected_at_ms: Option<u64>,
    pub reauthorization_required: bool,
    pub syncing: bool,
    pub last_sync_at_ms: Option<u64>,
    pub last_error: Option<String>,
    /// Recordings currently held as Records.
    pub imported_count: u32,
}

pub fn now_ms() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp_millis()).unwrap_or(0)
}

/// `RecordStore` as the sync's sink. Runs on a blocking worker; each call
/// enters the async store through the runtime handle captured beforehand.
pub struct StoreSink {
    pub store: Arc<RecordStore>,
    pub runtime: tokio::runtime::Handle,
}

impl RecordSink for StoreSink {
    fn import(&self, id: uuid::Uuid, content: &str, created_at_ms: i64) -> Result<(String, u64), String> {
        let record = self
            .runtime
            .block_on(self.store.import_text(id, ImportedTextRecordInput {
                content: crate::privacy::hard(content),
                created_at: created_at_ms,
            }))?;
        Ok((record.id, record.revision))
    }

    fn revision(&self, id: &str) -> Option<u64> {
        self.runtime
            .block_on(self.store.get(id))
            .map(|record| record.revision)
    }

    fn update(&self, id: &str, content: &str, expected_revision: u64) -> Result<u64, String> {
        let record = self.runtime.block_on(self.store.update_text_if_revision(
            TextRecordUpdateInput {
                id: id.to_string(),
                content: Some(crate::privacy::hard(content)),
                images: None,
                converted_task_ids: None,
            },
            Some(expected_revision),
        ))?;
        Ok(record.revision)
    }
}

pub struct PlaudConnector {
    http: Arc<dyn PlaudHttp>,
    vault: Arc<dyn PlaudVault>,
    state: Arc<Mutex<StateFile>>,
    pending: Mutex<Option<PendingAuthorization>>,
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    sync_lock: tokio::sync::Mutex<()>,
    syncing: AtomicBool,
    app: OnceLock<AppHandle>,
}

impl PlaudConnector {
    pub fn new(http: Arc<dyn PlaudHttp>, vault: Arc<dyn PlaudVault>, state: StateFile) -> Self {
        Self {
            http,
            vault,
            state: Arc::new(Mutex::new(state)),
            pending: Mutex::new(None),
            cancel: Mutex::new(None),
            sync_lock: tokio::sync::Mutex::new(()),
            syncing: AtomicBool::new(false),
            app: OnceLock::new(),
        }
    }

    fn load_state(&self) -> PlaudResult<ConnectorState> {
        self.state.lock().unwrap().load()
    }

    fn update_state(&self, change: impl FnOnce(&mut ConnectorState)) -> PlaudResult<()> {
        let file = self.state.lock().unwrap();
        let mut state = file.load()?;
        change(&mut state);
        file.save(&state)
    }

    fn notify(&self) {
        if let Some(app) = self.app.get() {
            let _ = app.emit(STATE_EVENT, ());
        }
    }

    pub async fn status(&self) -> PlaudResult<PlaudStatus> {
        let state = self.load_state()?;
        let vault = self.vault.clone();
        let has_credential = tokio::task::spawn_blocking(move || vault.load())
            .await
            .map_err(|_| err(PlaudErrorCode::Internal, "keychain worker failed"))??
            .is_some();
        let store = crate::record::get_record_store().cloned();
        let mut imported_count = 0u32;
        if let Some(store) = store {
            for item in state.items.values() {
                if let Some(id) = &item.record_id {
                    if !item.dismissed && store.get(id).await.is_some() {
                        imported_count += 1;
                    }
                }
            }
        }
        Ok(PlaudStatus {
            connected: has_credential && state.region.is_some(),
            region: state.region,
            connected_at_ms: state.connected_at_ms,
            reauthorization_required: state.reauthorization_required,
            syncing: self.syncing.load(Ordering::SeqCst),
            last_sync_at_ms: state.last_sync_at_ms,
            last_error: state.last_error,
            imported_count,
        })
    }

    /// Start a sign-in and return the URL the Renderer opens. A previous
    /// unfinished sign-in is cancelled.
    pub async fn begin(&self, region: PlaudRegion) -> PlaudResult<String> {
        region.ensure_enabled()?;
        self.load_state()?;
        self.cancel();
        let http = self.http.clone();
        let pending = tokio::task::spawn_blocking(move || oauth::begin(http.as_ref(), region))
            .await
            .map_err(|_| err(PlaudErrorCode::Internal, "sign-in worker failed"))??;
        let url = pending.authorization_url().to_string();
        *self.cancel.lock().unwrap() = Some(pending.canceller());
        *self.pending.lock().unwrap() = Some(pending);
        Ok(url)
    }

    /// Wait for the browser redirect, store the credential and start a sync.
    pub async fn complete(&'static self) -> PlaudResult<PlaudStatus> {
        let pending = self.pending.lock().unwrap().take().ok_or_else(|| {
            err(
                PlaudErrorCode::InvalidRequest,
                "no Plaud sign-in is in progress",
            )
        })?;
        let region = pending.region;
        region.ensure_enabled()?;
        self.load_state()?;
        let http = self.http.clone();
        let credential = tokio::task::spawn_blocking(move || {
            pending.complete(http.as_ref(), AUTHORIZATION_TIMEOUT, now_ms)
        })
        .await
        .map_err(|_| err(PlaudErrorCode::Internal, "sign-in worker failed"))??;
        region.ensure_enabled()?;
        *self.cancel.lock().unwrap() = None;
        let vault = self.vault.clone();
        let account = credential.account_id.clone();
        tokio::task::spawn_blocking(move || vault.save(&credential))
            .await
            .map_err(|_| err(PlaudErrorCode::Internal, "keychain worker failed"))??;
        self.update_state(|state| {
            state.account_id = account;
            state.region = Some(region);
            state.connected_at_ms = Some(now_ms());
            state.reauthorization_required = false;
            state.last_error = None;
        })?;
        ulog_info!("[plaud] connected region={}", region.as_str());
        self.notify();
        tauri::async_runtime::spawn(async move {
            let _ = self.sync_now().await;
        });
        self.status().await
    }

    pub fn cancel(&self) {
        if let Some(flag) = self.cancel.lock().unwrap().take() {
            flag.store(true, Ordering::SeqCst);
        }
        self.pending.lock().unwrap().take();
    }

    /// Forget the credential. Imported Records stay; the mapping stays too,
    /// so reconnecting the same account does not import duplicates.
    pub async fn disconnect(&self) -> PlaudResult<PlaudStatus> {
        self.cancel();
        let _guard = self.sync_lock.lock().await;
        let vault = self.vault.clone();
        tokio::task::spawn_blocking(move || vault.clear())
            .await
            .map_err(|_| err(PlaudErrorCode::Internal, "keychain worker failed"))??;
        self.update_state(|state| {
            state.account_id = None;
            state.region = None;
            state.connected_at_ms = None;
            state.reauthorization_required = false;
            state.last_error = None;
        })?;
        ulog_info!("[plaud] disconnected");
        self.notify();
        self.status().await
    }

    /// Run one sync now. Returns `busy` when one is already running.
    pub async fn sync_now(&self) -> PlaudResult<SyncReport> {
        let Ok(_guard) = self.sync_lock.try_lock() else {
            return Err(err(PlaudErrorCode::Busy, "a Plaud sync is already running"));
        };
        let store = crate::record::get_record_store()
            .cloned()
            .ok_or_else(|| err(PlaudErrorCode::Internal, "the Record library is not ready"))?;
        self.syncing.store(true, Ordering::SeqCst);
        self.notify();
        let result = self.run_sync(store).await;
        self.syncing.store(false, Ordering::SeqCst);
        let finished = now_ms();
        let _ = self.update_state(|state| match &result {
            Ok(_) => {
                state.last_sync_at_ms = Some(finished);
                state.last_error = None;
            }
            Err(error) => {
                state.last_error = Some(error.code.as_str().to_string());
                if error.code == PlaudErrorCode::AuthRequired {
                    state.reauthorization_required = true;
                }
            }
        });
        match &result {
            Ok(report) => ulog_info!(
                "[plaud] sync done imported={} updated={} failed={}",
                report.imported,
                report.updated,
                report.failed
            ),
            Err(error) => ulog_warn!("[plaud] sync failed code={}", error.code.as_str()),
        }
        self.notify();
        result
    }

    async fn run_sync(&self, store: Arc<RecordStore>) -> PlaudResult<SyncReport> {
        let state = self.load_state()?;
        let Some(region) = state.region else {
            return Err(err(
                PlaudErrorCode::NotConnected,
                "no Plaud account is connected",
            ));
        };
        if state.reauthorization_required {
            return Err(err(
                PlaudErrorCode::AuthRequired,
                "reconnect Plaud to resume syncing",
            ));
        }
        let http = self.http.clone();
        let vault = self.vault.clone();
        let state_file = self.state.clone();
        let runtime = tokio::runtime::Handle::current();
        let labels: &'static Labels = match crate::i18n::current_locale() {
            crate::i18n::SupportedLocale::ZhCn => &LABELS_ZH,
            crate::i18n::SupportedLocale::EnUs => &LABELS_EN,
        };
        tokio::task::spawn_blocking(move || {
            let sink = StoreSink { store, runtime };
            run_sync_blocking(
                http.as_ref(),
                vault.as_ref(),
                &state_file,
                &sink,
                region,
                labels,
            )
        })
        .await
        .map_err(|_| err(PlaudErrorCode::Internal, "sync worker failed"))?
    }
}

/// A usable credential for `region`, renewed when close to expiry.
fn fresh_credential(
    http: &dyn PlaudHttp,
    vault: &dyn PlaudVault,
    region: PlaudRegion,
    force_refresh: bool,
) -> PlaudResult<PlaudCredential> {
    let credential = vault
        .load()?
        .filter(|credential| credential.region == region)
        .ok_or_else(|| {
            err(
                PlaudErrorCode::NotConnected,
                "no Plaud account is connected",
            )
        })?;
    let now = now_ms();
    if !force_refresh && credential.expires_at_ms > now + REFRESH_MARGIN_MS {
        return Ok(credential);
    }
    let renewed = oauth::refresh(http, &credential, now)?;
    vault.save(&renewed)?;
    Ok(renewed)
}

/// The blocking body of a sync: credential, MCP session, pipeline. One
/// retry with a renewed token when Plaud rejects the current one.
pub fn run_sync_blocking(
    http: &dyn PlaudHttp,
    vault: &dyn PlaudVault,
    state_file: &Mutex<StateFile>,
    sink: &dyn RecordSink,
    region: PlaudRegion,
    labels: &Labels,
) -> PlaudResult<SyncReport> {
    let attempt = |force_refresh: bool| -> PlaudResult<SyncReport> {
        region.ensure_enabled()?;
        let mut state = state_file.lock().unwrap().load()?;
        let credential = fresh_credential(http, vault, region, force_refresh)?;
        if state.account_id != credential.account_id {
            if state.account_id.is_some() {
                return Err(err(PlaudErrorCode::AuthRequired, "Plaud account changed"));
            }
            state.account_id = credential.account_id.clone();
            state_file.lock().unwrap().save(&state)?;
        }
        let mut session = McpSession::new(http, region.mcp_url(), &credential.access_token);
        let mut persist = |state: &ConnectorState| -> PlaudResult<()> {
            // Merge only the item map: region / connection fields may have
            // changed concurrently (a disconnect waits for this sync, but a
            // fresh load keeps the rule simple and local).
            let file = state_file.lock().unwrap();
            let mut current = file.load()?;
            current.items = state.items.clone();
            file.save(&current)
        };
        sync::sync_once(
            &mut session,
            sink,
            &mut state,
            region,
            now_ms(),
            labels,
            &mut persist,
        )
    };
    match attempt(false) {
        Err(error) if error.code == PlaudErrorCode::AuthRequired => attempt(true),
        other => other,
    }
}

static CONNECTOR: OnceLock<Option<PlaudConnector>> = OnceLock::new();

/// `None` only when the AgenTeam data directory cannot be determined.
pub fn global() -> Option<&'static PlaudConnector> {
    CONNECTOR
        .get_or_init(|| {
            let path = crate::app_dirs::agenteam_data_dir()?.join("plaud_connector.json");
            Some(PlaudConnector::new(
                Arc::new(ReqwestHttp),
                Arc::new(OsPlaudVault),
                StateFile::new(path),
            ))
        })
        .as_ref()
}

/// Periodic sync while the app runs and an account is connected.
pub fn start_background_sync(app: AppHandle) {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    let Some(connector) = global() else {
        return;
    };
    let _ = connector.app.set(app);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_SYNC_DELAY).await;
        loop {
            match connector.load_state() {
                Ok(state) if !state.reauthorization_required
                    && state.region.is_some_and(|region| region.ensure_enabled().is_ok()) =>
                {
                    let _ = connector.sync_now().await;
                }
                Err(error) => ulog_warn!("[plaud] sync paused code={}", error.code.as_str()),
                Ok(_) => {}
            }
            tokio::time::sleep(SYNC_INTERVAL).await;
        }
    });
}
