//! Consent-gated "Downloads" folder auto-claim for Literature v2.0 (ISS-042 §3.3).
//!
//! Privacy & safety invariants:
//! - Disabled by default (`consented = false`). Never touches the user's
//!   Downloads directory without explicit consent AND an active waiting window.
//! - Snapshots pre-existing filenames when a waiting window starts so historical
//!   files in Downloads are NEVER scanned, read, or claimed.
//! - Ignores in-progress browser temp extensions (`.crdownload`, `.part`, `.tmp`,
//!   `.download`) and requires file-size stability + PDF/CAJ magic-byte verification.
//! - Copies (never moves or deletes) matched files into the target staging
//!   directory using atomic temp+rename, keeping the user's original file intact.

use crate::literature_host::login_window::{
    inspect_academic_document_file, sanitize_download_filename, AcademicDocumentKind,
    LiteratureDownloadEventPayload, EVENT_LITERATURE_DOWNLOAD_RECEIVED,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, EventTarget, Runtime};

const IGNORED_TEMP_EXTENSIONS: &[&str] = &["crdownload", "part", "tmp", "download", "opdownload"];
const ALLOWED_DOC_EXTENSIONS: &[&str] = &["pdf", "caj"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadClaimStatus {
    pub consented: bool,
    pub waiting: bool,
    pub downloads_dir: Option<String>,
    pub target_dir: Option<String>,
    pub claimed_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedDownloadFile {
    pub copied_path: PathBuf,
    pub file_name: String,
    pub kind: AcademicDocumentKind,
    pub size_bytes: u64,
}

struct ClaimMonitorInner {
    consented: bool,
    waiting: bool,
    downloads_dir: Option<PathBuf>,
    target_dir: Option<PathBuf>,
    started_at: Option<SystemTime>,
    baseline_files: HashSet<String>,
    claimed_files: HashSet<String>,
    observed_sizes: HashMap<String, u64>,
    settle_age: Duration,
}

impl Default for ClaimMonitorInner {
    fn default() -> Self {
        Self {
            consented: false,
            waiting: false,
            downloads_dir: dirs::download_dir(),
            target_dir: None,
            started_at: None,
            baseline_files: HashSet::new(),
            claimed_files: HashSet::new(),
            observed_sizes: HashMap::new(),
            settle_age: Duration::from_millis(400),
        }
    }
}

pub struct DownloadClaimMonitor {
    inner: Mutex<ClaimMonitorInner>,
}

impl Default for DownloadClaimMonitor {
    fn default() -> Self {
        Self {
            inner: Mutex::new(ClaimMonitorInner::default()),
        }
    }
}

static GLOBAL_CLAIM_MONITOR: OnceLock<DownloadClaimMonitor> = OnceLock::new();

pub fn global_claim_monitor() -> &'static DownloadClaimMonitor {
    GLOBAL_CLAIM_MONITOR.get_or_init(DownloadClaimMonitor::default)
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn snapshot_directory_names(dir: &Path) -> HashSet<String> {
    let mut names = HashSet::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return names;
    };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            names.insert(name.to_string());
        }
    }
    names
}

fn copy_file_atomic(src: &Path, dst_dir: &Path, safe_name: &str) -> Result<PathBuf, String> {
    fs::create_dir_all(dst_dir)
        .map_err(|e| format!("failed to create claim target directory: {e}"))?;
    let prefix = uuid::Uuid::new_v4().simple().to_string();
    let final_path = dst_dir.join(format!("{}-{safe_name}", &prefix[..8]));
    let tmp_path = dst_dir.join(format!(".claim-{}.tmp", &prefix[..8]));
    fs::copy(src, &tmp_path).map_err(|e| format!("failed to copy claimed document: {e}"))?;
    if let Err(err) = fs::rename(&tmp_path, &final_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("failed to finalize claimed document: {err}"));
    }
    Ok(final_path)
}

impl DownloadClaimMonitor {
    #[cfg(test)]
    pub fn new_for_test(downloads_dir: PathBuf, settle_age: Duration) -> Self {
        Self {
            inner: Mutex::new(ClaimMonitorInner {
                downloads_dir: Some(downloads_dir),
                settle_age,
                ..Default::default()
            }),
        }
    }

    pub fn status(&self) -> DownloadClaimStatus {
        let Ok(inner) = self.inner.lock() else {
            return DownloadClaimStatus {
                consented: false,
                waiting: false,
                downloads_dir: None,
                target_dir: None,
                claimed_count: 0,
            };
        };
        DownloadClaimStatus {
            consented: inner.consented,
            waiting: inner.waiting,
            downloads_dir: inner
                .downloads_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            target_dir: inner
                .target_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            claimed_count: inner.claimed_files.len(),
        }
    }

    pub fn set_consent(&self, consented: bool) -> DownloadClaimStatus {
        if let Ok(mut inner) = self.inner.lock() {
            inner.consented = consented;
            if !consented {
                inner.waiting = false;
                inner.started_at = None;
                inner.baseline_files.clear();
                inner.observed_sizes.clear();
            }
        }
        crate::ulog_info!(
            "[literature_host] downloads auto-claim consent updated (consented={})",
            consented
        );
        self.status()
    }

    pub fn start_waiting(&self, target_dir: PathBuf) -> Result<DownloadClaimStatus, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "download claim monitor lock poisoned".to_string())?;
        if !inner.consented {
            return Err("explicit user consent is required before watching Downloads".to_string());
        }
        let downloads_dir = inner
            .downloads_dir
            .clone()
            .ok_or_else(|| "system Downloads directory unavailable".to_string())?;
        inner.baseline_files = snapshot_directory_names(&downloads_dir);
        inner.claimed_files.clear();
        inner.observed_sizes.clear();
        inner.target_dir = Some(target_dir);
        inner.started_at = Some(SystemTime::now());
        inner.waiting = true;
        drop(inner);
        crate::ulog_info!("[literature_host] downloads auto-claim waiting window started");
        Ok(self.status())
    }

    pub fn stop_waiting(&self) -> DownloadClaimStatus {
        if let Ok(mut inner) = self.inner.lock() {
            inner.waiting = false;
            inner.started_at = None;
            inner.baseline_files.clear();
            inner.observed_sizes.clear();
        }
        crate::ulog_info!("[literature_host] downloads auto-claim waiting window stopped");
        self.status()
    }

    /// Perform a single non-blocking poll of the Downloads directory for newly
    /// added, write-settled PDF/CAJ files. Never reads historical baseline files.
    pub fn poll_once(&self) -> Result<Vec<ClaimedDownloadFile>, String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "download claim monitor lock poisoned".to_string())?;
        if !inner.consented || !inner.waiting {
            return Ok(Vec::new());
        }
        let (Some(downloads_dir), Some(target_dir), Some(started_at)) = (
            inner.downloads_dir.clone(),
            inner.target_dir.clone(),
            inner.started_at,
        ) else {
            return Ok(Vec::new());
        };

        let entries = match fs::read_dir(&downloads_dir) {
            Ok(rd) => rd,
            Err(_) => return Ok(Vec::new()),
        };

        let now = SystemTime::now();
        let mut claimed = Vec::new();

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(raw_name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if inner.baseline_files.contains(&raw_name) || inner.claimed_files.contains(&raw_name) {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
                .unwrap_or_default();
            if IGNORED_TEMP_EXTENSIONS.contains(&ext.as_str())
                || !ALLOWED_DOC_EXTENSIONS.contains(&ext.as_str())
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() || meta.len() == 0 {
                continue;
            }
            let Ok(modified) = meta.modified() else {
                continue;
            };
            // Allow 2s slack for coarse filesystem mtime granularity (Linux ext4/tmpfs
            // kernel tick quantization and FAT32 2s resolution); pre-existing files are
            // already strictly excluded by `baseline_files`.
            let mtime_cutoff = started_at
                .checked_sub(Duration::from_secs(2))
                .unwrap_or(UNIX_EPOCH);
            if modified < mtime_cutoff {
                continue;
            }

            // Anti-race stability check: require either age >= settle_age OR
            // identical non-zero byte length across two consecutive polls.
            let prev_size = inner.observed_sizes.insert(raw_name.clone(), meta.len());
            let age_settled = now
                .duration_since(modified)
                .map(|d| d >= inner.settle_age)
                .unwrap_or(false);
            let size_stable = prev_size == Some(meta.len());
            if !age_settled && !size_stable {
                continue;
            }

            let Some((kind, size_bytes)) = inspect_academic_document_file(&path) else {
                // Not a valid PDF/CAJ header: do not read further and skip.
                continue;
            };

            let safe_name = sanitize_download_filename(&raw_name);
            let copied_path = copy_file_atomic(&path, &target_dir, &safe_name)?;
            inner.claimed_files.insert(raw_name.clone());
            inner.observed_sizes.remove(&raw_name);
            claimed.push(ClaimedDownloadFile {
                copied_path,
                file_name: safe_name,
                kind,
                size_bytes,
            });
        }

        Ok(claimed)
    }
}

pub fn poll_and_emit<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<Vec<LiteratureDownloadEventPayload>, String> {
    let claimed = global_claim_monitor().poll_once()?;
    let mut events = Vec::with_capacity(claimed.len());
    for item in claimed {
        let payload = LiteratureDownloadEventPayload {
            path: item.copied_path.to_string_lossy().to_string(),
            file_name: item.file_name,
            kind: item.kind,
            size_bytes: item.size_bytes,
            source: "downloads_claim".to_string(),
            received_at_ms: now_unix_ms(),
        };
        crate::ulog_info!(
            "[literature_host] claimed {:?} from Downloads ({} bytes)",
            item.kind,
            item.size_bytes
        );
        let _ = app.emit_to(
            EventTarget::webview_window("main"),
            EVENT_LITERATURE_DOWNLOAD_RECEIVED,
            &payload,
        );
        events.push(payload);
    }
    Ok(events)
}

#[tauri::command]
pub fn cmd_literature_claim_status() -> DownloadClaimStatus {
    global_claim_monitor().status()
}

#[tauri::command]
pub fn cmd_literature_claim_set_consent(consented: bool) -> DownloadClaimStatus {
    global_claim_monitor().set_consent(consented)
}

#[tauri::command]
pub fn cmd_literature_claim_start_wait(target_dir: String) -> Result<DownloadClaimStatus, String> {
    let trimmed = target_dir.trim();
    if trimmed.is_empty() {
        return Err("target_dir is required".to_string());
    }
    global_claim_monitor().start_waiting(PathBuf::from(trimmed))
}

#[tauri::command]
pub fn cmd_literature_claim_stop_wait() -> DownloadClaimStatus {
    global_claim_monitor().stop_waiting()
}

#[tauri::command]
pub fn cmd_literature_claim_poll_once(
    app: AppHandle,
) -> Result<Vec<LiteratureDownloadEventPayload>, String> {
    poll_and_emit(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_to_watch_downloads_without_explicit_consent() {
        let dl = tempfile::tempdir().expect("downloads tempdir");
        let target = tempfile::tempdir().expect("target tempdir");
        let monitor = DownloadClaimMonitor::new_for_test(dl.path().to_path_buf(), Duration::ZERO);

        assert!(!monitor.status().consented);
        assert!(monitor.start_waiting(target.path().to_path_buf()).is_err());
        assert!(monitor.poll_once().expect("poll").is_empty());
    }

    #[test]
    fn ignores_historical_files_and_temp_partials_and_copies_new_pdf_and_caj() {
        let dl = tempfile::tempdir().expect("downloads tempdir");
        let target = tempfile::tempdir().expect("target tempdir");

        // Pre-existing historical PDF MUST NEVER be claimed.
        let old_pdf = dl.path().join("old-tax-return.pdf");
        fs::write(&old_pdf, b"%PDF-1.7\nhistorical content").expect("write old pdf");

        let monitor =
            DownloadClaimMonitor::new_for_test(dl.path().to_path_buf(), Duration::from_millis(5));
        monitor.set_consent(true);
        monitor
            .start_waiting(target.path().to_path_buf())
            .expect("start waiting");

        // Partial browser download and fake HTML disguised as .pdf MUST be ignored.
        fs::write(dl.path().join("paper.pdf.crdownload"), b"%PDF-1.7\npartial")
            .expect("write partial");
        fs::write(dl.path().join("login-wall.pdf"), b"<html>Please sign in</html>")
            .expect("write fake html pdf");

        // Genuine newly downloaded PDF and CAJ files.
        let new_pdf = dl.path().join("nejm-2026.pdf");
        let new_caj = dl.path().join("cnki-2026.caj");
        fs::write(&new_pdf, b"%PDF-1.7\nreal paper bytes").expect("write new pdf");
        fs::write(&new_caj, b"CAJ\0real cnki bytes").expect("write new caj");
        std::thread::sleep(Duration::from_millis(20));

        let claimed = monitor.poll_once().expect("poll");
        assert_eq!(claimed.len(), 2);
        assert!(claimed.iter().any(|c| c.kind == AcademicDocumentKind::Pdf));
        assert!(claimed.iter().any(|c| c.kind == AcademicDocumentKind::Caj));

        // Original files in Downloads MUST remain untouched (copied, never moved).
        assert!(new_pdf.exists());
        assert!(new_caj.exists());
        assert!(old_pdf.exists());

        // Second poll does not duplicate already-claimed files.
        assert!(monitor.poll_once().expect("second poll").is_empty());
    }
}
