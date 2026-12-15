use tauri::webview::ScrollBarStyle;

/// Resolve the one native scrollbar policy shared by every AgenTeam WebView.
///
/// WebView2 requires every WebView targeting the same data directory to use
/// the same scrollbar style. Keep that choice here instead of letting window
/// builders or Renderer CSS become competing appearance owners.
pub(crate) fn scroll_bar_style() -> ScrollBarStyle {
    #[cfg(target_os = "windows")]
    {
        ScrollBarStyle::FluentOverlay
    }

    #[cfg(not(target_os = "windows"))]
    {
        ScrollBarStyle::Default
    }
}

#[cfg(target_os = "macos")]
fn qa_webview_data_store_id(webview_dir: &std::path::Path) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(webview_dir.to_string_lossy().as_bytes());
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id
}

/// ISS-022 Q-05: Apply QA sandbox isolation (WebView data directory, macOS
/// WKWebView `data_store_identifier`, optional loopback-only WebView2 CDP port,
/// no-focus window mode, and `[QA]` title prefix) to every production
/// `WebviewWindowBuilder`. No-op in production.
pub(crate) fn apply_qa_sandbox_window_builder<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    mut builder: tauri::WebviewWindowBuilder<'a, R, M>,
    title: Option<&str>,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    if let Some(cfg) = crate::qa_sandbox::config() {
        builder = builder.data_directory(cfg.webview_dir.clone());
        #[cfg(target_os = "macos")]
        {
            builder = builder.data_store_identifier(qa_webview_data_store_id(&cfg.webview_dir));
        }
        #[cfg(target_os = "windows")]
        if let Some(port) = cfg.cdp_port {
            let args = format!("--remote-debugging-port={port} --remote-debugging-address=127.0.0.1");
            builder = builder.additional_browser_args(&args);
        }
        if cfg.no_focus {
            builder = builder.focused(false);
        }
        if let Some(base_title) = title {
            let qa_title = if base_title.starts_with("[QA]") {
                base_title.to_string()
            } else {
                format!("[QA] {base_title}")
            };
            builder = builder.title(&qa_title);
        }
    }
    builder
}

/// ISS-022 Q-05: Apply QA sandbox isolation (`data_directory`, macOS WKWebView
/// `data_store_identifier`, and optional loopback-only WebView2 CDP args) to
/// every production `WebviewBuilder`. No-op in production.
pub(crate) fn apply_qa_sandbox_webview_builder<R: tauri::Runtime>(
    mut builder: tauri::webview::WebviewBuilder<R>,
) -> tauri::webview::WebviewBuilder<R> {
    if let Some(cfg) = crate::qa_sandbox::config() {
        builder = builder.data_directory(cfg.webview_dir.clone());
        #[cfg(target_os = "macos")]
        {
            builder = builder.data_store_identifier(qa_webview_data_store_id(&cfg.webview_dir));
        }
        #[cfg(target_os = "windows")]
        if let Some(port) = cfg.cdp_port {
            let args = format!("--remote-debugging-port={port} --remote-debugging-address=127.0.0.1");
            builder = builder.additional_browser_args(&args);
        }
    }
    builder
}

/// Pure strategy selector for `show_window_respecting_qa_no_focus` so tests
/// can assert platform no-focus behavior without a live OS window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowShowStrategy {
    StandardShow,
    Win32ShowNoActivate,
    SkipShowNoFocus,
}

pub(crate) fn select_window_show_strategy(qa_no_focus: bool, is_windows: bool) -> WindowShowStrategy {
    if !qa_no_focus {
        WindowShowStrategy::StandardShow
    } else if is_windows {
        WindowShowStrategy::Win32ShowNoActivate
    } else {
        WindowShowStrategy::SkipShowNoFocus
    }
}

/// ISS-022: Show a `WebviewWindow` without stealing desktop focus when
/// `--qa-no-focus` is active.
/// - Production / normal QA: delegates to `window.show()`.
/// - Windows `--qa-no-focus`: calls Win32 `ShowWindow(hwnd, SW_SHOWNOACTIVATE)`
///   directly so repeated shows never fall back to activating `SW_SHOW`.
/// - macOS / Linux `--qa-no-focus`: skips `window.show()` (avoids macOS
///   `makeKeyAndOrderFront:` focus stealing while keeping the WebView usable).
pub(crate) fn show_window_respecting_qa_no_focus<R: tauri::Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> tauri::Result<()> {
    match select_window_show_strategy(crate::qa_sandbox::no_focus(), cfg!(windows)) {
        WindowShowStrategy::StandardShow => window.show(),
        WindowShowStrategy::Win32ShowNoActivate => {
            #[cfg(windows)]
            {
                use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
                let hwnd = window.hwnd()?;
                // SAFETY: `hwnd` is owned by the live Tauri window; `ShowWindow`
                // with `SW_SHOWNOACTIVATE` displays it without activating or
                // stealing foreground focus.
                unsafe {
                    ShowWindow(hwnd.0 as windows_sys::Win32::Foundation::HWND, SW_SHOWNOACTIVATE);
                }
            }
            Ok(())
        }
        WindowShowStrategy::SkipShowNoFocus => Ok(()),
    }
}

/// Same as [`show_window_respecting_qa_no_focus`] for a raw `tauri::Window`.
pub(crate) fn show_raw_window_respecting_qa_no_focus<R: tauri::Runtime>(
    window: &tauri::Window<R>,
) -> tauri::Result<()> {
    match select_window_show_strategy(crate::qa_sandbox::no_focus(), cfg!(windows)) {
        WindowShowStrategy::StandardShow => window.show(),
        WindowShowStrategy::Win32ShowNoActivate => {
            #[cfg(windows)]
            {
                use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
                let hwnd = window.hwnd()?;
                // SAFETY: `hwnd` is owned by the live Tauri window; `ShowWindow`
                // with `SW_SHOWNOACTIVATE` displays it without activating or
                // stealing foreground focus.
                unsafe {
                    ShowWindow(hwnd.0 as windows_sys::Win32::Foundation::HWND, SW_SHOWNOACTIVATE);
                }
            }
            Ok(())
        }
        WindowShowStrategy::SkipShowNoFocus => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    #[test]
    #[cfg(target_os = "windows")]
    fn windows_uses_fluent_overlay_scrollbars() {
        assert!(matches!(scroll_bar_style(), ScrollBarStyle::FluentOverlay));
    }

    #[test]
    #[cfg(not(target_os = "windows"))]
    fn non_windows_keeps_the_platform_default_scrollbars() {
        assert!(matches!(scroll_bar_style(), ScrollBarStyle::Default));
    }

    #[test]
    fn qa_no_focus_show_strategy_avoids_activation_across_platforms() {
        assert_eq!(
            select_window_show_strategy(false, true),
            WindowShowStrategy::StandardShow
        );
        assert_eq!(
            select_window_show_strategy(false, false),
            WindowShowStrategy::StandardShow
        );
        assert_eq!(
            select_window_show_strategy(true, true),
            WindowShowStrategy::Win32ShowNoActivate
        );
        assert_eq!(
            select_window_show_strategy(true, false),
            WindowShowStrategy::SkipShowNoFocus
        );
    }

    #[test]
    fn every_webview_builder_uses_the_shared_scrollbar_policy() {
        fn rust_sources(dir: &Path, files: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).expect("read Rust source directory") {
                let path = entry.expect("read Rust source entry").path();
                if path.is_dir() {
                    rust_sources(&path, files);
                } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                    files.push(path);
                }
            }
        }

        let source_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let policy_path = source_root.join("webview_policy.rs");
        let mut files = Vec::new();
        rust_sources(&source_root, &mut files);

        let mut total_builders = 0;
        for path in files {
            if path == policy_path {
                continue;
            }
            let source = fs::read_to_string(&path).expect("read Rust source file");
            let builder_count = source.matches("WebviewWindowBuilder::new").count()
                + source.matches("WebviewWindowBuilder::from_config").count()
                + source.matches("WebviewBuilder::new").count();
            if builder_count == 0 {
                continue;
            }

            let policy_count = source
                .matches(".scroll_bar_style(crate::webview_policy::scroll_bar_style())")
                .count();
            assert_eq!(
                builder_count,
                policy_count,
                "every WebView builder in {} must use the shared native scrollbar policy",
                path.display()
            );

            // Also verify every production WebView builder (outside test-only
            // modules) wires the shared QA sandbox WebView UDF isolation helper.
            let is_test_only_file = path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.contains("test") || n == "chunking.rs");
            let prod_source = source.split("#[cfg(test)]").next().unwrap_or(&source);
            let prod_builders = prod_source.matches("WebviewWindowBuilder::new").count()
                + prod_source.matches("WebviewWindowBuilder::from_config").count()
                + prod_source.matches("WebviewBuilder::new").count();
            if !is_test_only_file && prod_builders > 0 {
                let qa_policy_count = prod_source
                    .matches("crate::webview_policy::apply_qa_sandbox_window_builder")
                    .count()
                    + prod_source
                        .matches("crate::webview_policy::apply_qa_sandbox_webview_builder")
                        .count()
                    + prod_source
                        .matches("webview_policy::apply_qa_sandbox_window_builder")
                        .count()
                    + prod_source
                        .matches("webview_policy::apply_qa_sandbox_webview_builder")
                        .count();
                assert!(
                    qa_policy_count >= prod_builders,
                    "every production WebView builder in {} must apply QA sandbox isolation ({} builders, {} guards)",
                    path.display(),
                    prod_builders,
                    qa_policy_count
                );
            }
            total_builders += builder_count;
        }

        assert!(
            total_builders > 0,
            "the builder policy guard must inspect production builders"
        );
    }
}
