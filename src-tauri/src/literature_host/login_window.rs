//! User-driven Tauri institution login window with isolated `data_directory`
//! and `on_download` PDF/CAJ interception (ISS-042 §3.3).
//!
//! Security & compliance invariants:
//! - NEVER exposed as any LLM/Agent tool (no CLI / MCP / Sidecar tool hook).
//! - Window label `"literature-institution-login"` has ZERO Tauri IPC
//!   capabilities granted.
//! - Uses system default WebView identity (no UA spoofing, no auto-fill, no
//!   CAPTCHA bypass or anti-bot scripts). Human interacts directly in the
//!   visible window.
//! - Only HTTPS public hostnames are accepted (blocks `file://`, `javascript:`,
//!   `http://`, loopback, private/link-local IP literals, and embedded credentials).
//! - Isolated `data_directory` persists campus/institutional login state
//!   separately from the main app and sidebar browser, automatically inheriting
//!   `--qa-sandbox` isolation via `app_dirs::agenteam_data_dir()`.

use serde::{Deserialize, Serialize};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::webview::DownloadEvent;
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};
use url::Url;

pub const LITERATURE_LOGIN_WINDOW_LABEL: &str = "literature-institution-login";
pub const EVENT_LITERATURE_DOWNLOAD_RECEIVED: &str = "literature:download-received";

/// Maximum accepted academic document size (200 MiB).
pub const MAX_ACADEMIC_DOC_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcademicDocumentKind {
    Pdf,
    Caj,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteratureDownloadEventPayload {
    pub path: String,
    pub file_name: String,
    pub kind: AcademicDocumentKind,
    pub size_bytes: u64,
    pub source: String,
    pub received_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiteratureLoginSessionStatus {
    pub window_open: bool,
    pub profile_ready: bool,
    pub profile_dir: Option<String>,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn institution_profile_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| {
        dir.join("plugins")
            .join("literature")
            .join("institution-webview-profile")
    })
}

pub fn default_incoming_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| {
        dir.join("plugins")
            .join("literature")
            .join("incoming")
    })
}

/// Inspect file magic bytes to verify a downloaded file is a real PDF or CAJ
/// academic document (rejects HTML login pages, empty files, or executables).
pub fn detect_academic_document_kind(header: &[u8]) -> Option<AcademicDocumentKind> {
    if header.len() >= 5 && &header[0..5] == b"%PDF-" {
        return Some(AcademicDocumentKind::Pdf);
    }
    // CAJ / NH / KDH / HN headers used by CNKI academic readers.
    if header.len() >= 4
        && (&header[0..4] == b"CAJ\0"
            || &header[0..4] == b"KDH "
            || &header[0..3] == b"CAJ"
            || &header[0..2] == b"HN"
            || &header[0..2] == b"NH")
    {
        return Some(AcademicDocumentKind::Caj);
    }
    None
}

pub fn inspect_academic_document_file(path: &Path) -> Option<(AcademicDocumentKind, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_ACADEMIC_DOC_BYTES {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let mut buf = [0u8; 16];
    use std::io::Read;
    let n = file.read(&mut buf).ok()?;
    let kind = detect_academic_document_kind(&buf[..n])?;
    Some((kind, meta.len()))
}

fn is_disallowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Strictly validate the initial URL opened in the isolated school login window.
/// Only public HTTPS publisher/library URLs are allowed.
pub fn validate_institution_login_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("institution login URL is required".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "invalid institution login URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("institution login window only permits https:// URLs".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("embedded URL credentials are not permitted".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "institution login URL must include a host".to_string())?;
    let lower = host.to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return Err("local/internal hosts are not permitted in institution login window".to_string());
    }
    if let Ok(ip) = lower
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
    {
        if is_disallowed_ip(ip) {
            return Err("private or loopback IP addresses are not permitted".to_string());
        }
    }
    Ok(parsed)
}

/// Sanitize a download filename from a remote server or browser suggestion to
/// prevent path traversal or invalid Windows filename characters.
pub fn sanitize_download_filename(raw_name: &str) -> String {
    let leaf = Path::new(raw_name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("paper.pdf");
    let cleaned: String = leaf
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "paper.pdf".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

pub fn build_staged_download_path(incoming_dir: &Path, suggested: &Path) -> PathBuf {
    let suggested_name = suggested
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("paper.pdf");
    let safe_name = sanitize_download_filename(suggested_name);
    let prefix = uuid::Uuid::new_v4().simple().to_string();
    incoming_dir.join(format!("{}-{safe_name}", &prefix[..8]))
}

pub fn is_profile_dir_populated(profile_dir: &Path) -> bool {
    let Ok(mut entries) = fs::read_dir(profile_dir) else {
        return false;
    };
    entries.next().is_some()
}

pub fn open_institution_login_window<R: Runtime>(
    app: &AppHandle<R>,
    raw_url: &str,
    target_dir: Option<&str>,
) -> Result<LiteratureLoginSessionStatus, String> {
    let url = validate_institution_login_url(raw_url)?;
    let profile_dir = institution_profile_dir()
        .ok_or_else(|| "AgenTeam data directory unavailable".to_string())?;
    fs::create_dir_all(&profile_dir)
        .map_err(|e| format!("failed to prepare institution profile dir: {e}"))?;

    let incoming_dir = match target_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => PathBuf::from(custom),
        None => default_incoming_dir()
            .ok_or_else(|| "AgenTeam incoming directory unavailable".to_string())?,
    };
    fs::create_dir_all(&incoming_dir)
        .map_err(|e| format!("failed to prepare literature incoming dir: {e}"))?;

    if let Some(existing) = app.get_webview_window(LITERATURE_LOGIN_WINDOW_LABEL) {
        let _ = existing.navigate(url);
        let _ = existing.show();
        let _ = existing.set_focus();
        crate::ulog_info!("[literature_host] navigated existing institution login window");
        return Ok(LiteratureLoginSessionStatus {
            window_open: true,
            profile_ready: is_profile_dir_populated(&profile_dir),
            profile_dir: Some(profile_dir.to_string_lossy().to_string()),
        });
    }

    let app_for_download = app.clone();
    let incoming_for_download = incoming_dir.clone();
    let builder = WebviewWindowBuilder::new(
        app,
        LITERATURE_LOGIN_WINDOW_LABEL,
        WebviewUrl::External(url),
    )
    .title("学校 / 机构登录 — AgenTeam")
    .inner_size(1080.0, 760.0)
    .center()
    .resizable(true)
    .visible(true)
    .focused(true)
    .data_directory(profile_dir.clone())
    .scroll_bar_style(crate::webview_policy::scroll_bar_style())
    .on_download(move |_webview, event| match event {
        DownloadEvent::Requested { destination, .. } => {
            let staged = build_staged_download_path(&incoming_for_download, destination);
            *destination = staged;
            true
        }
        DownloadEvent::Finished { path, success, .. } => {
            if success {
                if let Some(file_path) = path {
                    if let Some((kind, size_bytes)) = inspect_academic_document_file(&file_path) {
                        let file_name = file_path
                            .file_name()
                            .and_then(|s| s.to_str())
                            .unwrap_or("paper.pdf")
                            .to_string();
                        let payload = LiteratureDownloadEventPayload {
                            path: file_path.to_string_lossy().to_string(),
                            file_name,
                            kind,
                            size_bytes,
                            source: "institution_window".to_string(),
                            received_at_ms: now_unix_ms(),
                        };
                        crate::ulog_info!(
                            "[literature_host] institution window received {:?} ({} bytes)",
                            kind,
                            size_bytes
                        );
                        let _ = app_for_download.emit_to(
                            EventTarget::webview_window("main"),
                            EVENT_LITERATURE_DOWNLOAD_RECEIVED,
                            &payload,
                        );
                    } else {
                        crate::ulog_warn!(
                            "[literature_host] ignored non-PDF/CAJ download from institution window"
                        );
                    }
                }
            }
            true
        }
        _ => true,
    });

    let builder = crate::webview_policy::apply_qa_sandbox_window_builder(
        builder,
        Some("学校 / 机构登录 — AgenTeam"),
    );

    builder
        .build()
        .map_err(|e| format!("failed to open institution login window: {e}"))?;

    crate::ulog_info!("[literature_host] opened isolated institution login window");
    Ok(LiteratureLoginSessionStatus {
        window_open: true,
        profile_ready: is_profile_dir_populated(&profile_dir),
        profile_dir: Some(profile_dir.to_string_lossy().to_string()),
    })
}

#[tauri::command]
pub fn cmd_literature_open_login_window(
    app: AppHandle,
    url: String,
    target_dir: Option<String>,
) -> Result<LiteratureLoginSessionStatus, String> {
    open_institution_login_window(&app, &url, target_dir.as_deref())
}

#[tauri::command]
pub fn cmd_literature_close_login_window(app: AppHandle) -> LiteratureLoginSessionStatus {
    if let Some(win) = app.get_webview_window(LITERATURE_LOGIN_WINDOW_LABEL) {
        let _ = win.close();
        crate::ulog_info!("[literature_host] closed institution login window");
    }
    let profile_dir = institution_profile_dir();
    LiteratureLoginSessionStatus {
        window_open: false,
        profile_ready: profile_dir
            .as_deref()
            .map(is_profile_dir_populated)
            .unwrap_or(false),
        profile_dir: profile_dir.map(|p| p.to_string_lossy().to_string()),
    }
}

#[tauri::command]
pub fn cmd_literature_login_session_status(app: AppHandle) -> LiteratureLoginSessionStatus {
    let profile_dir = institution_profile_dir();
    LiteratureLoginSessionStatus {
        window_open: app.get_webview_window(LITERATURE_LOGIN_WINDOW_LABEL).is_some(),
        profile_ready: profile_dir
            .as_deref()
            .map(is_profile_dir_populated)
            .unwrap_or(false),
        profile_dir: profile_dir.map(|p| p.to_string_lossy().to_string()),
    }
}

#[tauri::command]
pub fn cmd_literature_clear_login_session(
    app: AppHandle,
) -> Result<LiteratureLoginSessionStatus, String> {
    if let Some(win) = app.get_webview_window(LITERATURE_LOGIN_WINDOW_LABEL) {
        let _ = win.destroy();
    }
    let profile_dir = institution_profile_dir();
    if let Some(dir) = profile_dir.as_ref() {
        if dir.exists() {
            fs::remove_dir_all(dir)
                .map_err(|e| format!("failed to clear institution login profile: {e}"))?;
        }
    }
    crate::ulog_info!("[literature_host] cleared isolated institution login session");
    Ok(LiteratureLoginSessionStatus {
        window_open: false,
        profile_ready: false,
        profile_dir: profile_dir.map(|p| p.to_string_lossy().to_string()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_institution_login_urls_strictly() {
        assert!(validate_institution_login_url("https://www.sciencedirect.com/science/article/pii/S0001").is_ok());
        assert!(validate_institution_login_url("https://idp.university.edu/sso").is_ok());

        // Non-HTTPS, local, private IP, and embedded credentials MUST be rejected.
        assert!(validate_institution_login_url("http://www.sciencedirect.com/paper").is_err());
        assert!(validate_institution_login_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_institution_login_url("javascript:alert(1)").is_err());
        assert!(validate_institution_login_url("https://localhost:8443/login").is_err());
        assert!(validate_institution_login_url("https://127.0.0.1/login").is_err());
        assert!(validate_institution_login_url("https://192.168.1.10/login").is_err());
        assert!(validate_institution_login_url("https://user:pass@sciencedirect.com").is_err());
    }

    #[test]
    fn detects_pdf_and_caj_magic_bytes_and_rejects_html_login_pages() {
        assert_eq!(
            detect_academic_document_kind(b"%PDF-1.7\n..."),
            Some(AcademicDocumentKind::Pdf)
        );
        assert_eq!(
            detect_academic_document_kind(b"CAJ\0\x01\x02"),
            Some(AcademicDocumentKind::Caj)
        );
        assert_eq!(
            detect_academic_document_kind(b"HN\x00\x01"),
            Some(AcademicDocumentKind::Caj)
        );
        assert_eq!(
            detect_academic_document_kind(b"<!DOCTYPE html><html>Login</html>"),
            None
        );
        assert_eq!(detect_academic_document_kind(b""), None);
    }

    #[test]
    fn sanitizes_download_filenames_against_path_traversal() {
        let safe = sanitize_download_filename("../../evil:name?.pdf");
        assert!(!safe.contains(".."));
        assert!(!safe.contains('/'));
        assert!(!safe.contains('\\'));
        assert!(!safe.contains(':'));
        assert!(safe.ends_with(".pdf"));
    }
}
