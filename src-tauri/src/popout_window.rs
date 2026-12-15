use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{
    webview::PageLoadEvent, AppHandle, Emitter, Manager, Runtime, Theme, Url, WebviewUrl,
    WebviewWindowBuilder,
};

use crate::sidecar::{schedule_release_session_sidecar, ManagedSidecarManager, SidecarOwner};
use crate::sse_proxy::{stop_sse_proxy_by_key, SseProxyState};
use crate::{
    app_dirs, browser, classify_navigation, config_io, theme_bootstrap_paper,
    theme_bootstrap_script, tray, ulog_error, ulog_info, ulog_warn, NavDecision,
    THEME_BOOTSTRAP_LIGHT_PAPER,
};

pub const POPOUT_WINDOW_LABEL_PREFIX: &str = "chat-popout-";
pub const POPOUT_DEFAULT_WIDTH: f64 = 480.0;
pub const POPOUT_DEFAULT_HEIGHT: f64 = 640.0;
pub const POPOUT_MIN_WIDTH: f64 = 340.0;
pub const POPOUT_MIN_HEIGHT: f64 = 360.0;
pub const EVENT_FOCUS_MAIN_SESSION: &str = "session-popout:focus-main";
pub const EVENT_POPOUT_STATE_CHANGED: &str = "session-popout:state-changed";

const MAX_SAFE_ID_LEN: usize = 48;
const QUERY_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PopoutWindowEntry {
    pub session_id: String,
    pub tab_id: String,
}

#[derive(Debug, Default)]
pub struct PopoutWindowRegistry {
    entries: HashMap<String, PopoutWindowEntry>,
}

impl PopoutWindowRegistry {
    pub fn register(&mut self, label: String, session_id: String) -> PopoutWindowEntry {
        let entry = PopoutWindowEntry {
            session_id,
            tab_id: label.clone(),
        };
        self.entries.insert(label, entry.clone());
        entry
    }

    pub fn remove(&mut self, label: &str) -> Option<PopoutWindowEntry> {
        self.entries.remove(label)
    }

    pub fn open_session_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.entries.values().map(|e| e.session_id.clone()).collect();
        ids.sort();
        ids.dedup();
        ids
    }
}

pub type ManagedPopoutWindowRegistry = Arc<Mutex<PopoutWindowRegistry>>;

pub fn create_registry() -> ManagedPopoutWindowRegistry {
    Arc::new(Mutex::new(PopoutWindowRegistry::default()))
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenSessionWindowResult {
    pub label: String,
    pub reused: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FocusMainSessionPayload {
    pub session_id: String,
    pub project_id: Option<String>,
    pub agent_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PopoutStateChangedPayload {
    pub session_ids: Vec<String>,
}

/// Stable 64-bit FNV-1a hash used to disambiguate sanitized/truncated window labels.
fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Build a deterministic, Tauri-safe window label (`chat-popout-<safeId>`) for a session ID.
pub fn build_popout_window_label(session_id: &str) -> Result<String, String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return Err("Session ID must not be empty".to_string());
    }

    let mut sanitized = String::with_capacity(trimmed.len().min(MAX_SAFE_ID_LEN));
    let mut modified = trimmed.len() != session_id.len();
    for ch in trimmed.chars() {
        if sanitized.len() >= MAX_SAFE_ID_LEN {
            modified = true;
            break;
        }
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            sanitized.push(ch);
        } else {
            sanitized.push('_');
            modified = true;
        }
    }

    if sanitized.is_empty() {
        modified = true;
    }

    if modified {
        let suffix = format!("{:08x}", (fnv1a_64(trimmed) & 0xffff_ffff) as u32);
        if sanitized.is_empty() {
            Ok(format!("{POPOUT_WINDOW_LABEL_PREFIX}{suffix}"))
        } else {
            Ok(format!("{POPOUT_WINDOW_LABEL_PREFIX}{sanitized}-{suffix}"))
        }
    } else {
        Ok(format!("{POPOUT_WINDOW_LABEL_PREFIX}{sanitized}"))
    }
}

pub fn is_popout_window_label(label: &str) -> bool {
    label.starts_with(POPOUT_WINDOW_LABEL_PREFIX)
}

/// Build the relative WebView app path with URL-encoded query parameters for popout mode.
pub fn build_popout_webview_path(
    session_id: &str,
    project_id: Option<&str>,
    agent_dir: Option<&str>,
) -> String {
    let mut query = format!(
        "index.html?popout=1&sessionId={}",
        utf8_percent_encode(session_id.trim(), QUERY_ENCODE_SET)
    );
    if let Some(pid) = project_id.map(str::trim).filter(|v| !v.is_empty()) {
        query.push_str("&projectId=");
        query.push_str(&utf8_percent_encode(pid, QUERY_ENCODE_SET).to_string());
    }
    if let Some(dir) = agent_dir.map(str::trim).filter(|v| !v.is_empty()) {
        query.push_str("&agentDir=");
        query.push_str(&utf8_percent_encode(dir, QUERY_ENCODE_SET).to_string());
    }
    query
}

fn emit_popout_state_changed<R: Runtime>(
    app: &AppHandle<R>,
    registry: &ManagedPopoutWindowRegistry,
) {
    let session_ids = registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .open_session_ids();
    let payload = PopoutStateChangedPayload { session_ids };
    let _ = app.emit_to("main", EVENT_POPOUT_STATE_CHANGED, payload);
}

/// Clean up per-window SSE proxy and Tab sidecar owner when a popout window is destroyed.
/// Never touches app-wide shutdown or other owners (main window, background completion, etc.).
pub fn handle_popout_window_destroyed<R: Runtime>(window: &tauri::Window<R>) {
    let label = window.label().to_string();
    if !is_popout_window_label(&label) {
        return;
    }

    let app = window.app_handle().clone();
    let removed = window
        .try_state::<ManagedPopoutWindowRegistry>()
        .and_then(|registry| {
            let entry = registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&label);
            emit_popout_state_changed(&app, registry.inner());
            entry
        });

    if let Some(sse_state) = window.try_state::<Arc<SseProxyState>>() {
        let sse_state = sse_state.inner().clone();
        let connection_key = removed
            .as_ref()
            .map(|e| e.tab_id.clone())
            .unwrap_or_else(|| label.clone());
        tauri::async_runtime::spawn(async move {
            stop_sse_proxy_by_key(&sse_state, &connection_key).await;
        });
    }

    if let (Some(entry), Some(sidecar_manager)) = (
        removed,
        window.try_state::<ManagedSidecarManager>(),
    ) {
        schedule_release_session_sidecar(
            sidecar_manager.inner().clone(),
            entry.session_id,
            SidecarOwner::Tab(entry.tab_id),
        );
    }
}

#[tauri::command]
pub async fn cmd_open_session_window(
    app: AppHandle,
    registry: tauri::State<'_, ManagedPopoutWindowRegistry>,
    session_id: String,
    project_id: Option<String>,
    agent_dir: Option<String>,
    title: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<OpenSessionWindowResult, String> {
    let trimmed_session_id = session_id.trim().to_string();
    let label = build_popout_window_label(&trimmed_session_id)?;

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = crate::webview_policy::show_window_respecting_qa_no_focus(&existing);
        if !crate::qa_sandbox::no_focus() {
            let _ = existing.unminimize();
            let _ = existing.set_focus();
        }
        ulog_info!(
            "[popout] Reused existing session window label={} session_id={}",
            label,
            trimmed_session_id
        );
        return Ok(OpenSessionWindowResult {
            label,
            reused: true,
        });
    }

    let theme_bootstrap_selection = app_dirs::agenteam_data_dir()
        .map(|dir| config_io::read_theme_bootstrap_selection(&dir.join("config.json")))
        .unwrap_or_default();
    let preferred_native_theme = match theme_bootstrap_selection.appearance_mode.as_str() {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    let initial_paper = preferred_native_theme
        .map(theme_bootstrap_paper)
        .unwrap_or(THEME_BOOTSTRAP_LIGHT_PAPER);
    let theme_bootstrap_run_id = uuid::Uuid::new_v4().to_string();

    let url_path = build_popout_webview_path(
        &trimmed_session_id,
        project_id.as_deref(),
        agent_dir.as_deref(),
    );
    let window_title = title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| "AgenTeam".to_string());

    let mut builder = crate::webview_policy::apply_qa_sandbox_window_builder(
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(PathBuf::from(url_path)))
            .scroll_bar_style(crate::webview_policy::scroll_bar_style())
            .title(&window_title),
        Some(&window_title),
    )
        .inner_size(POPOUT_DEFAULT_WIDTH, POPOUT_DEFAULT_HEIGHT)
        .min_inner_size(POPOUT_MIN_WIDTH, POPOUT_MIN_HEIGHT)
        .resizable(true)
        .fullscreen(false)
        .decorations(false)
        .visible(false)
        .background_color(initial_paper)
        .initialization_script(theme_bootstrap_script(
            &theme_bootstrap_selection,
            &theme_bootstrap_run_id,
            &label,
        ))
        .on_page_load(|window, payload| {
            let stage = match payload.event() {
                PageLoadEvent::Started => "native-page-load-started",
                PageLoadEvent::Finished => "native-page-load-finished",
            };
            ulog_info!(
                "[popout] stage={} window={} url={}",
                stage,
                window.label(),
                payload.url()
            );
        })
        .on_navigation(|url: &Url| match classify_navigation(url) {
            NavDecision::Allow => true,
            NavDecision::OpenExternally => {
                ulog_info!(
                    "[popout-window] BLOCKED external nav -> system browser: {}",
                    url
                );
                browser::spawn_external_open(url.as_str());
                false
            }
            NavDecision::BlockSilently => {
                ulog_warn!(
                    "[popout-window] BLOCKED nav with scheme {}: {}",
                    url.scheme(),
                    url
                );
                false
            }
        });

    if let (Some(pos_x), Some(pos_y)) = (x, y) {
        if pos_x.is_finite() && pos_y.is_finite() {
            builder = builder.position(pos_x, pos_y);
        } else {
            builder = builder.center();
        }
    } else {
        builder = builder.center();
    }

    let popout_window = builder.build().map_err(|error| {
        ulog_error!(
            "[popout] Failed to build session window label={}: {}",
            label,
            error
        );
        format!("Failed to open session window: {error}")
    })?;

    if preferred_native_theme.is_none() {
        if let Ok(resolved_theme) = popout_window.theme() {
            let _ = popout_window.set_background_color(Some(theme_bootstrap_paper(resolved_theme)));
        }
    }

    {
        let mut guard = registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.register(label.clone(), trimmed_session_id.clone());
    }
    emit_popout_state_changed(&app, registry.inner());

    let _ = crate::webview_policy::show_window_respecting_qa_no_focus(&popout_window);
    if !crate::qa_sandbox::no_focus() {
        let _ = popout_window.set_focus();
    }

    ulog_info!(
        "[popout] Opened session window label={} session_id={}",
        label,
        trimmed_session_id
    );

    Ok(OpenSessionWindowResult {
        label,
        reused: false,
    })
}

#[tauri::command]
pub fn cmd_focus_main_session(
    app: AppHandle,
    session_id: String,
    project_id: Option<String>,
    agent_dir: Option<String>,
) -> Result<(), String> {
    let trimmed_session_id = session_id.trim().to_string();
    if trimmed_session_id.is_empty() {
        return Err("Session ID must not be empty".to_string());
    }

    tray::show_main_window(&app);

    let payload = FocusMainSessionPayload {
        session_id: trimmed_session_id,
        project_id: project_id.filter(|v| !v.trim().is_empty()),
        agent_dir: agent_dir.filter(|v| !v.trim().is_empty()),
    };

    app.emit_to("main", EVENT_FOCUS_MAIN_SESSION, payload)
        .map_err(|error| format!("Failed to notify main window: {error}"))?;

    Ok(())
}

#[tauri::command]
pub fn cmd_list_popout_sessions(
    registry: tauri::State<'_, ManagedPopoutWindowRegistry>,
) -> Vec<String> {
    registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .open_session_ids()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_popout_window_label_keeps_clean_ascii_ids_deterministic() {
        assert_eq!(
            build_popout_window_label("session-123_abc").unwrap(),
            "chat-popout-session-123_abc"
        );
        assert!(is_popout_window_label("chat-popout-session-123_abc"));
        assert!(!is_popout_window_label("main"));
    }

    #[test]
    fn build_popout_window_label_rejects_empty_ids() {
        assert!(build_popout_window_label("").is_err());
        assert!(build_popout_window_label("   ").is_err());
    }

    #[test]
    fn build_popout_window_label_sanitizes_special_chars_without_collisions() {
        let a = build_popout_window_label("sess:a/b").unwrap();
        let b = build_popout_window_label("sess:a\\b").unwrap();
        assert!(a.starts_with(POPOUT_WINDOW_LABEL_PREFIX));
        assert!(b.starts_with(POPOUT_WINDOW_LABEL_PREFIX));
        assert_ne!(a, b);
        assert!(a
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'));
    }

    #[test]
    fn build_popout_window_label_truncates_long_ids_with_hash_suffix() {
        let long_a = format!("{}a", "x".repeat(80));
        let long_b = format!("{}b", "x".repeat(80));
        let label_a = build_popout_window_label(&long_a).unwrap();
        let label_b = build_popout_window_label(&long_b).unwrap();
        assert_ne!(label_a, label_b);
        assert!(label_a.len() <= POPOUT_WINDOW_LABEL_PREFIX.len() + MAX_SAFE_ID_LEN + 9);
    }

    #[test]
    fn build_popout_webview_path_encodes_query_parameters() {
        let path = build_popout_webview_path(
            "sess 1/2",
            Some("proj&id"),
            Some("C:\\Users\\demo\\my project"),
        );
        assert!(path.starts_with("index.html?popout=1&sessionId=sess%201%2F2"));
        assert!(path.contains("&projectId=proj%26id"));
        assert!(path.contains("&agentDir=C%3A%5CUsers%5Cdemo%5Cmy%20project"));
    }

    #[test]
    fn build_popout_webview_path_omits_blank_optional_params() {
        let path = build_popout_webview_path("sess-1", Some("  "), None);
        assert_eq!(path, "index.html?popout=1&sessionId=sess-1");
    }

    #[test]
    fn registry_tracks_and_deduplicates_open_sessions() {
        let mut reg = PopoutWindowRegistry::default();
        reg.register("chat-popout-s2".to_string(), "s2".to_string());
        reg.register("chat-popout-s1".to_string(), "s1".to_string());
        assert_eq!(reg.open_session_ids(), vec!["s1", "s2"]);

        let removed = reg.remove("chat-popout-s1").expect("entry exists");
        assert_eq!(removed.session_id, "s1");
        assert_eq!(removed.tab_id, "chat-popout-s1");
        assert_eq!(reg.open_session_ids(), vec!["s2"]);
    }
}
