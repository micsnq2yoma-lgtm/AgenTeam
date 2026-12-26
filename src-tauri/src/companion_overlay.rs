//! ISS-038 Wave 0-1 Track 3: Least-privilege, permanently click-through,
//! non-activating V1 desktop companion overlay foundation.
//!
//! Security & architecture invariants (per ISS-038 advisory consensus):
//! - Default hidden pilot gate (`enabled = false`): never auto-shows until
//!   explicitly enabled by the host.
//! - Permanent click-through & non-activating window styles on Windows:
//!   `WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`, verified by
//!   re-reading `GWL_EXSTYLE` after `SetWindowPos(..., SWP_NOACTIVATE)`.
//! - Single stop authority: stop/revoke flows exclusively through Host Tray,
//!   Host Main UI, or session-scoped Global Emergency Hotkey. The overlay
//!   window itself never intercepts pointer/focus or renders hover buttons.
//! - Dedicated native OS thread (`companion-overlay-native`, PMv2 DPI aware on
//!   Windows) executes signed `i32` virtual-desktop physical coordinate
//!   avoidance / hiding without waiting on JS animations or holding locks across
//!   callbacks, returning monotonic settle timestamps so fullscreen captures can
//!   discard stale frames.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    webview::PageLoadEvent, AppHandle, Emitter, EventTarget, Manager, Runtime, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

/// Dedicated Tauri window label bound to `capabilities/companion-overlay.json`.
pub const COMPANION_OVERLAY_WINDOW_LABEL: &str = "companion-overlay";

/// Read-only event emitted by the Rust host to update the V1 companion view.
pub const EVENT_COMPANION_STATE: &str = "companion-overlay:state";

/// Query route rendered by the lightweight `CompanionOverlayApp` entry.
pub const COMPANION_OVERLAY_URL_QUERY: &str = "index.html?companionOverlay=1";

/// Default logical size of the compact V1 single-protagonist workstation overlay.
pub const COMPANION_OVERLAY_WIDTH: i32 = 220;
pub const COMPANION_OVERLAY_HEIGHT: i32 = 188;

/// Default safety margin (physical pixels) around an active target rectangle.
pub const DEFAULT_AVOIDANCE_MARGIN_PX: i32 = 24;

/// Default inset (physical pixels) from a monitor work-area corner.
pub const DEFAULT_CORNER_INSET_PX: i32 = 16;

/// Win32 extended window style bits that MUST remain locked on the overlay HWND:
/// - `WS_EX_LAYERED`     (0x0008_0000): layered presentation with explicit `LWA_ALPHA=255`
/// - `WS_EX_TRANSPARENT` (0x0000_0020): permanently click-through
/// - `WS_EX_TOOLWINDOW`  (0x0000_0080): excluded from taskbar / Alt-Tab
/// - `WS_EX_NOACTIVATE`  (0x0800_0000): never steals foreground focus
pub const WIN32_WS_EX_LAYERED: u32 = 0x0008_0000;
pub const WIN32_WS_EX_TRANSPARENT: u32 = 0x0000_0020;
pub const WIN32_WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
pub const WIN32_WS_EX_NOACTIVATE: u32 = 0x0800_0000;
pub const REQUIRED_WIN32_EX_STYLES: u32 = WIN32_WS_EX_LAYERED
    | WIN32_WS_EX_TRANSPARENT
    | WIN32_WS_EX_TOOLWINDOW
    | WIN32_WS_EX_NOACTIVATE;

/// Verify that a read-back `GWL_EXSTYLE` bitmask contains every mandatory
/// permanent click-through / non-activating / toolwindow bit.
pub fn verify_required_ex_styles(actual_ex_style: u32) -> bool {
    (actual_ex_style & REQUIRED_WIN32_EX_STYLES) == REQUIRED_WIN32_EX_STYLES
}

/// Pilot configuration gate. Defaults to hidden (`enabled = false`) so normal
/// desktop sessions are completely unaffected until explicitly opted in.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionOverlayConfig {
    pub enabled: bool,
}

/// The only authorized host sources that may trigger an immediate stop/revoke.
/// The overlay window itself is intentionally NOT a variant here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompanionStopSource {
    HostTray,
    HostMainUi,
    GlobalEmergencyHotkey,
}

/// Visual state of the V1 companion overlay.
///
/// Per ISS-038 decision `5A`, sensitive input and general pause share a single
/// unified `Paused` posture ("已暂停 · 等待接管") without a separate eye-cover
/// branch or any field/password metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompanionOverlayMode {
    Hidden,
    Idle,
    Working,
    Dodging,
    Paused,
}

impl CompanionOverlayMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hidden => "hidden",
            Self::Idle => "idle",
            Self::Working => "working",
            Self::Dodging => "dodging",
            Self::Paused => "paused",
        }
    }
}

fn whitelisted_phase_query_value(phase: &str) -> Option<&'static str> {
    match phase {
        "hidden" => Some("hidden"),
        "idle" => Some("idle"),
        "observing" => Some("observing"),
        "acting" => Some("acting"),
        "handover" => Some("handover"),
        "emergency_stopped" => Some("emergency_stopped"),
        _ => None,
    }
}

/// Build the least-privilege companion overlay URL with optional whitelisted
/// enum query parameters so frame 0 renders immediately without requiring
/// `core:event:allow-emit` or any free-text/PII query values.
pub fn companion_overlay_url_for_snapshot(
    initial_snapshot: Option<&CompanionVisualSnapshot>,
) -> String {
    let Some(snapshot) = initial_snapshot else {
        return COMPANION_OVERLAY_URL_QUERY.to_string();
    };
    let mode = snapshot.mode.as_str();
    match snapshot
        .phase
        .as_deref()
        .and_then(whitelisted_phase_query_value)
    {
        Some(phase) => format!("{COMPANION_OVERLAY_URL_QUERY}&mode={mode}&phase={phase}"),
        None => format!("{COMPANION_OVERLAY_URL_QUERY}&mode={mode}"),
    }
}

/// Minimal read-only visual snapshot pushed from Rust to the companion WebView.
/// Contains zero user text, window titles, keystrokes, or field metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionVisualSnapshot {
    pub mode: CompanionOverlayMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub generation: u64,
    pub layout_version: u64,
    pub updated_at_ms: i64,
}

/// Signed Win32 Per-Monitor-V2 (`PMv2`) physical pixel rectangle.
/// Supports negative `x` / `y` coordinates on left or top secondary monitors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl PhysicalRect {
    pub const fn new(x: i32, y: i32, width: i32, height: i32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// Reject zero/negative extents or i32 overflow. A degenerate `(0,0,0,0)`
    /// rect is strictly invalid and never allowed to fall back to origin `(0,0)`.
    pub fn is_valid(&self) -> bool {
        self.width > 0
            && self.height > 0
            && self.x.checked_add(self.width).is_some()
            && self.y.checked_add(self.height).is_some()
    }

    pub fn right(&self) -> Option<i32> {
        self.x.checked_add(self.width)
    }

    pub fn bottom(&self) -> Option<i32> {
        self.y.checked_add(self.height)
    }

    pub fn intersects(&self, other: &Self) -> bool {
        if !self.is_valid() || !other.is_valid() {
            return false;
        }
        let (Some(r1), Some(b1), Some(r2), Some(b2)) =
            (self.right(), self.bottom(), other.right(), other.bottom())
        else {
            return false;
        };
        self.x < r2 && r1 > other.x && self.y < b2 && b1 > other.y
    }

    pub fn expanded(&self, margin: i32) -> Option<Self> {
        if !self.is_valid() || margin < 0 {
            return None;
        }
        let x = self.x.saturating_sub(margin);
        let y = self.y.saturating_sub(margin);
        let double = margin.saturating_mul(2);
        let width = self.width.saturating_add(double);
        let height = self.height.saturating_add(double);
        let rect = Self {
            x,
            y,
            width,
            height,
        };
        rect.is_valid().then_some(rect)
    }

    pub fn contains_rect(&self, inner: &Self) -> bool {
        if !self.is_valid() || !inner.is_valid() {
            return false;
        }
        let (Some(r1), Some(b1), Some(r2), Some(b2)) =
            (self.right(), self.bottom(), inner.right(), inner.bottom())
        else {
            return false;
        };
        inner.x >= self.x && inner.y >= self.y && r2 <= r1 && b2 <= b1
    }

    pub fn manhattan_distance_to(&self, other: &Self) -> i64 {
        (i64::from(self.x) - i64::from(other.x)).abs()
            + (i64::from(self.y) - i64::from(other.y)).abs()
    }
}

/// One monitor work area in signed `PMv2` physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorWorkArea {
    pub work_rect: PhysicalRect,
    pub dpi_scale: f32,
}

/// Virtual desktop bounding box in signed `PMv2` physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDesktopBounds {
    pub rect: PhysicalRect,
}

impl VirtualDesktopBounds {
    pub fn is_valid(&self) -> bool {
        self.rect.is_valid()
    }
}

/// Deterministic pure avoidance plan computed before any Win32 move/hide call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AvoidancePlan {
    /// Current overlay placement does not intersect the expanded target rect.
    Clear { rect: PhysicalRect },
    /// Move overlay atomically to a non-overlapping physical coordinate rect.
    Moved { rect: PhysicalRect },
    /// Hide overlay (e.g., fullscreen capture, invalid bounds, or no safe corner).
    Hidden { reason: HideReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HideReason {
    PilotDisabled,
    FullscreenCapture,
    InvalidGeometry,
    NoSafeCorner,
    EmergencyStop,
    StaleGeneration,
    NativeError,
    NativeTimeout,
}

/// Pure `PMv2` signed-coordinate avoidance planner.
///
/// Guarantees:
/// - Never fabricates a `(0, 0)` fallback when target or virtual bounds are invalid.
/// - Fully supports negative `x`/`y` coordinates on left or upper secondary monitors.
/// - Prefers staying put (`Clear`) when safe; otherwise picks the nearest safe
///   corner inside a monitor work area; otherwise returns `Hidden`.
pub fn compute_avoidance_plan(
    current_rect: PhysicalRect,
    target_rect: Option<PhysicalRect>,
    margin_px: i32,
    monitors: &[MonitorWorkArea],
    virtual_bounds: VirtualDesktopBounds,
    force_hide_for_fullscreen: bool,
) -> AvoidancePlan {
    if force_hide_for_fullscreen {
        return AvoidancePlan::Hidden {
            reason: HideReason::FullscreenCapture,
        };
    }
    if !current_rect.is_valid() || !virtual_bounds.is_valid() || monitors.is_empty() {
        return AvoidancePlan::Hidden {
            reason: HideReason::InvalidGeometry,
        };
    }
    let Some(target) = target_rect else {
        if virtual_bounds.rect.contains_rect(&current_rect) {
            return AvoidancePlan::Clear { rect: current_rect };
        }
        return AvoidancePlan::Hidden {
            reason: HideReason::InvalidGeometry,
        };
    };
    if !target.is_valid() {
        return AvoidancePlan::Hidden {
            reason: HideReason::InvalidGeometry,
        };
    }
    let Some(guarded_target) = target.expanded(margin_px.max(0)) else {
        return AvoidancePlan::Hidden {
            reason: HideReason::InvalidGeometry,
        };
    };

    if virtual_bounds.rect.contains_rect(&current_rect) && !current_rect.intersects(&guarded_target)
    {
        return AvoidancePlan::Clear { rect: current_rect };
    }

    let mut best_same_monitor: Option<(i64, PhysicalRect)> = None;
    let mut best_other_monitor: Option<(i64, PhysicalRect)> = None;
    for monitor in monitors {
        if !monitor.work_rect.is_valid() {
            continue;
        }
        let work = monitor.work_rect;
        let same_monitor = work.contains_rect(&current_rect);
        let inset = DEFAULT_CORNER_INSET_PX
            .min((work.width - current_rect.width).max(0) / 2)
            .min((work.height - current_rect.height).max(0) / 2);

        let (Some(work_r), Some(work_b)) = (work.right(), work.bottom()) else {
            continue;
        };
        let left_x = work.x.saturating_add(inset);
        let right_x = work_r
            .saturating_sub(current_rect.width)
            .saturating_sub(inset);
        let top_y = work.y.saturating_add(inset);
        let bottom_y = work_b
            .saturating_sub(current_rect.height)
            .saturating_sub(inset);

        let candidates = [
            PhysicalRect::new(right_x, bottom_y, current_rect.width, current_rect.height),
            PhysicalRect::new(left_x, bottom_y, current_rect.width, current_rect.height),
            PhysicalRect::new(right_x, top_y, current_rect.width, current_rect.height),
            PhysicalRect::new(left_x, top_y, current_rect.width, current_rect.height),
        ];

        let slot = if same_monitor {
            &mut best_same_monitor
        } else {
            &mut best_other_monitor
        };
        for candidate in candidates {
            if !candidate.is_valid()
                || !work.contains_rect(&candidate)
                || !virtual_bounds.rect.contains_rect(&candidate)
                || candidate.intersects(&guarded_target)
            {
                continue;
            }
            let dist = current_rect.manhattan_distance_to(&candidate);
            if slot.is_none_or(|(best_dist, _)| dist < best_dist) {
                *slot = Some((dist, candidate));
            }
        }
    }

    match best_same_monitor.or(best_other_monitor) {
        Some((_, rect)) => AvoidancePlan::Moved { rect },
        None => AvoidancePlan::Hidden {
            reason: HideReason::NoSafeCorner,
        },
    }
}

/// Request sent by Track 2 (action gate / capture coordinator) before a physical
/// desktop action or fullscreen capture.
#[derive(Debug, Clone)]
pub struct AvoidanceRequest {
    pub generation: u64,
    pub step_seq: u64,
    pub layout_version: u64,
    pub target_rect: Option<PhysicalRect>,
    pub margin_px: i32,
    pub monitors: Vec<MonitorWorkArea>,
    pub virtual_bounds: VirtualDesktopBounds,
    pub force_hide_for_fullscreen: bool,
    pub timeout: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayActionOutcome {
    Clear,
    Moved,
    Hidden,
    Rejected,
    Failed,
}

/// Synchronous acknowledgment returned by the native overlay thread.
///
/// Fullscreen capture callers MUST discard any frame whose capture timestamp
/// is earlier than `settled_at_mono_ns` when `outcome == Hidden`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlayActionAck {
    pub generation: u64,
    pub step_seq: u64,
    pub layout_version: u64,
    pub outcome: OverlayActionOutcome,
    pub applied_rect: Option<PhysicalRect>,
    pub hide_reason: Option<HideReason>,
    pub settled_at_mono_ns: u64,
    pub settled_at_unix_ms: i64,
}

/// Native window operation sink injected into the dedicated OS worker thread.
/// Production Windows uses real Win32 `SetWindowPos` / `ShowWindow` + style check;
/// unit tests inject a deterministic mock sink without requiring a live HWND.
pub trait NativeOverlaySink: Send + 'static {
    fn move_no_activate(&mut self, rect: PhysicalRect) -> Result<(), String>;
    fn hide_window(&mut self) -> Result<(), String>;
    fn verify_clickthrough_styles(&self) -> bool;
    /// Query whether the underlying native window is currently visible so an
    /// externally hidden HWND can be detected and re-shown on the next heartbeat.
    fn is_window_visible(&self) -> bool {
        true
    }
}

/// No-op native sink used when the pilot overlay window has not been spawned yet
/// (or on non-Windows targets).
#[derive(Debug, Default)]
pub struct HeadlessOverlaySink {
    pub last_rect: Option<PhysicalRect>,
    pub hidden: bool,
}

impl NativeOverlaySink for HeadlessOverlaySink {
    fn move_no_activate(&mut self, rect: PhysicalRect) -> Result<(), String> {
        self.last_rect = Some(rect);
        self.hidden = false;
        Ok(())
    }

    fn hide_window(&mut self) -> Result<(), String> {
        self.hidden = true;
        Ok(())
    }

    fn verify_clickthrough_styles(&self) -> bool {
        true
    }

    fn is_window_visible(&self) -> bool {
        !self.hidden
    }
}

#[cfg(target_os = "windows")]
pub struct Win32OverlaySink {
    hwnd_raw: isize,
}

#[cfg(target_os = "windows")]
impl Win32OverlaySink {
    pub fn new(hwnd_raw: isize) -> Result<Self, String> {
        if hwnd_raw == 0 {
            return Err("invalid null HWND".to_string());
        }
        let sink = Self { hwnd_raw };
        sink.enforce_styles()?;
        Ok(sink)
    }

    pub fn enforce_styles(&self) -> Result<(), String> {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetLayeredWindowAttributes, GetWindowDisplayAffinity, GetWindowLongPtrW,
            SetLayeredWindowAttributes, SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos,
            GWL_EXSTYLE, HWND_TOPMOST, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, WDA_NONE,
        };
        let hwnd = self.hwnd_raw as HWND;
        // SAFETY: `hwnd` is a verified non-null overlay window handle owned by
        // this process. Setting `WS_EX_LAYERED | WS_EX_TRANSPARENT |
        // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` MUST be paired with
        // `SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA)`: on Windows
        // DWM, a top-level `WS_EX_LAYERED` window whose layered attributes were
        // never initialized (`GetLayeredWindowAttributes == FALSE, alpha=0`)
        // composites zero pixels on physical displays even while
        // `IsWindowVisible(hwnd) == TRUE`.
        //
        // Display affinity stays `WDA_NONE` (0) so screen sharing, remote
        // desktop, and screenshots can see the companion; fullscreen capture
        // avoidance relies on synchronous native `hide_window()` on
        // `CaptureStart`.
        unsafe {
            let current = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            let desired = current | REQUIRED_WIN32_EX_STYLES;
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired as isize);
            if SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA) == 0 {
                return Err(
                    "SetLayeredWindowAttributes(LWA_ALPHA, 255) failed on companion overlay"
                        .to_string(),
                );
            }
            let _ = SetWindowDisplayAffinity(hwnd, WDA_NONE);
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_FRAMECHANGED,
            );
            let verified = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            if !verify_required_ex_styles(verified) {
                return Err(format!(
                    "overlay ex-style verification failed: expected mask {REQUIRED_WIN32_EX_STYLES:#x}, got {verified:#x}"
                ));
            }
            let mut alpha: u8 = 0;
            let mut flags: u32 = 0;
            if GetLayeredWindowAttributes(hwnd, std::ptr::null_mut(), &mut alpha, &mut flags) == 0
                || (flags & LWA_ALPHA) == 0
                || alpha != 255
            {
                return Err(format!(
                    "overlay layered-alpha verification failed: alpha={alpha}, flags={flags:#x}"
                ));
            }
            let mut affinity: u32 = WDA_NONE;
            if GetWindowDisplayAffinity(hwnd, &mut affinity) != 0 && affinity != WDA_NONE {
                return Err(format!(
                    "overlay display-affinity verification failed: expected WDA_NONE (0), got {affinity:#x}"
                ));
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub fn verify_win32_presentation_and_clickthrough(hwnd_raw: isize) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetLayeredWindowAttributes, GetWindowDisplayAffinity, GetWindowLongPtrW, GWL_EXSTYLE,
        LWA_ALPHA, WDA_NONE,
    };
    if hwnd_raw == 0 {
        return false;
    }
    let hwnd = hwnd_raw as HWND;
    // SAFETY: read-only Win32 style, layered-attribute, and display-affinity inspection.
    unsafe {
        let actual = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if !verify_required_ex_styles(actual) {
            return false;
        }
        if (actual & WIN32_WS_EX_LAYERED) != 0 {
            let mut alpha: u8 = 0;
            let mut flags: u32 = 0;
            if GetLayeredWindowAttributes(hwnd, std::ptr::null_mut(), &mut alpha, &mut flags) == 0 {
                return false;
            }
            if (flags & LWA_ALPHA) == 0 || alpha != 255 {
                return false;
            }
        }
        let mut affinity: u32 = WDA_NONE;
        if GetWindowDisplayAffinity(hwnd, &mut affinity) != 0 && affinity != WDA_NONE {
            return false;
        }
        true
    }
}

#[cfg(target_os = "windows")]
impl NativeOverlaySink for Win32OverlaySink {
    fn move_no_activate(&mut self, rect: PhysicalRect) -> Result<(), String> {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IsWindow, IsWindowVisible, SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW,
        };
        if !rect.is_valid() {
            return Err("refusing to move overlay to invalid rect".to_string());
        }
        let hwnd = self.hwnd_raw as HWND;
        // SAFETY: read-only HWND liveness check before styling/moving.
        if unsafe { IsWindow(hwnd) == 0 } {
            return Err("companion overlay HWND is no longer valid".to_string());
        }
        self.enforce_styles()?;
        // SAFETY: `hwnd` is non-null; `SWP_NOACTIVATE` guarantees focus is never stolen.
        let ok = unsafe {
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                rect.x,
                rect.y,
                rect.width,
                rect.height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
        };
        if ok == 0 {
            return Err("SetWindowPos failed while moving companion overlay".to_string());
        }
        reveal_child_hwnds_no_activate(self.hwnd_raw);
        // SAFETY: read-only Win32 visibility verification after SWP_SHOWWINDOW.
        if unsafe { IsWindowVisible(hwnd) == 0 } {
            return Err("companion overlay remained hidden after SWP_SHOWWINDOW".to_string());
        }
        Ok(())
    }

    fn hide_window(&mut self) -> Result<(), String> {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IsWindow, IsWindowVisible, SetWindowPos, SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_NOZORDER,
        };
        let hwnd = self.hwnd_raw as HWND;
        // SAFETY: `hwnd` is verified with `IsWindow`, hidden via `SetWindowPos`
        // without activation, and read back with `IsWindowVisible`.
        unsafe {
            if IsWindow(hwnd) == 0 {
                return Err("companion overlay HWND is no longer valid".to_string());
            }
            let ok = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            );
            if ok == 0 {
                return Err("SetWindowPos(SWP_HIDEWINDOW) failed".to_string());
            }
            if IsWindowVisible(hwnd) != 0 {
                return Err("companion overlay remained visible after SWP_HIDEWINDOW".to_string());
            }
        }
        Ok(())
    }

    fn verify_clickthrough_styles(&self) -> bool {
        verify_win32_presentation_and_clickthrough(self.hwnd_raw)
    }

    fn is_window_visible(&self) -> bool {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, IsWindowVisible};
        let hwnd = self.hwnd_raw as HWND;
        // SAFETY: read-only Win32 visibility inspection on a valid process HWND.
        unsafe { IsWindow(hwnd) != 0 && IsWindowVisible(hwnd) != 0 }
    }
}

enum NativeCommand {
    AvoidOrHide {
        req: AvoidanceRequest,
        reply: SyncSender<OverlayActionAck>,
    },
    SetEnabled {
        enabled: bool,
        reply: SyncSender<Result<OverlayActionAck, String>>,
    },
    EmergencyStop {
        source: CompanionStopSource,
        generation: u64,
        reply: SyncSender<OverlayActionAck>,
    },
    ResumeAfterStop {
        reply: SyncSender<u64>,
    },
    Shutdown,
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn elapsed_mono_ns(origin: Instant) -> u64 {
    origin.elapsed().as_nanos().min(u128::from(u64::MAX)) as u64
}

/// Host controller managing the dedicated native overlay thread, pilot gate,
/// generation counter, and single-authority emergency stop.
pub struct CompanionOverlayController {
    enabled: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
    generation: Arc<AtomicU64>,
    mode: Arc<Mutex<CompanionOverlayMode>>,
    last_stop_source: Arc<Mutex<Option<CompanionStopSource>>>,
    tx: SyncSender<NativeCommand>,
    mono_origin: Instant,
}

impl CompanionOverlayController {
    /// Spawn the dedicated native OS thread for PMv2 coordinate avoidance and
    /// hiding. Never waits on JS animations and never holds locks across callbacks.
    pub fn spawn<S: NativeOverlaySink>(
        config: CompanionOverlayConfig,
        initial_rect: PhysicalRect,
        mut sink: S,
    ) -> Result<Self, String> {
        let (tx, rx) = mpsc::sync_channel::<NativeCommand>(32);
        let enabled = Arc::new(AtomicBool::new(config.enabled));
        let stopped = Arc::new(AtomicBool::new(false));
        let generation = Arc::new(AtomicU64::new(1));
        let mode = Arc::new(Mutex::new(if config.enabled {
            CompanionOverlayMode::Idle
        } else {
            CompanionOverlayMode::Hidden
        }));
        let last_stop_source = Arc::new(Mutex::new(None));
        let mono_origin = Instant::now();

        let thread_enabled = Arc::clone(&enabled);
        let thread_stopped = Arc::clone(&stopped);
        let thread_mode = Arc::clone(&mode);
        let thread_stop = Arc::clone(&last_stop_source);
        let thread_gen = Arc::clone(&generation);

        std::thread::Builder::new()
            .name("companion-overlay-native".to_string())
            .spawn(move || {
                #[cfg(target_os = "windows")]
                {
                    use windows_sys::Win32::UI::HiDpi::{
                        SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                    };
                    // SAFETY: Locks this dedicated worker thread to PMv2 so all
                    // Win32 physical coordinates stay unscaled across monitors.
                    let prev_dpi = unsafe {
                        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)
                    };
                    if prev_dpi.is_null() {
                        crate::ulog_warn!(
                            "[companion_overlay] SetThreadDpiAwarenessContext(PMv2) returned null"
                        );
                    }
                }

                let mut current_rect = initial_rect;
                // The overlay window is built with `.visible(false)` and
                // `Win32OverlaySink::new` never passes `SWP_SHOWWINDOW`, so the
                // native surface always starts hidden until the first `Clear`/`Moved`
                // action calls `move_no_activate(rect)` to reveal it.
                let mut is_hidden = true;

                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        NativeCommand::AvoidOrHide { req, reply } => {
                            let active_gen = thread_gen.load(Ordering::Acquire);
                            let is_stopped = thread_stopped.load(Ordering::Acquire);
                            if is_stopped || req.generation != active_gen {
                                if !is_hidden {
                                    if sink.hide_window().is_err() {
                                        let ack = OverlayActionAck {
                                            generation: active_gen,
                                            step_seq: req.step_seq,
                                            layout_version: req.layout_version,
                                            outcome: OverlayActionOutcome::Failed,
                                            applied_rect: None,
                                            hide_reason: Some(HideReason::NativeError),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        };
                                        let _ = reply.send(ack);
                                        continue;
                                    }
                                    is_hidden = true;
                                }
                                let ack = OverlayActionAck {
                                    generation: active_gen,
                                    step_seq: req.step_seq,
                                    layout_version: req.layout_version,
                                    outcome: OverlayActionOutcome::Rejected,
                                    applied_rect: None,
                                    hide_reason: Some(if is_stopped {
                                        HideReason::EmergencyStop
                                    } else {
                                        HideReason::StaleGeneration
                                    }),
                                    settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                    settled_at_unix_ms: now_unix_ms(),
                                };
                                let _ = reply.send(ack);
                                continue;
                            }

                            if !thread_enabled.load(Ordering::Acquire) {
                                if !is_hidden {
                                    if sink.hide_window().is_err() {
                                        let ack = OverlayActionAck {
                                            generation: req.generation,
                                            step_seq: req.step_seq,
                                            layout_version: req.layout_version,
                                            outcome: OverlayActionOutcome::Failed,
                                            applied_rect: None,
                                            hide_reason: Some(HideReason::NativeError),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        };
                                        let _ = reply.send(ack);
                                        continue;
                                    }
                                    is_hidden = true;
                                }
                                let ack = OverlayActionAck {
                                    generation: req.generation,
                                    step_seq: req.step_seq,
                                    layout_version: req.layout_version,
                                    outcome: OverlayActionOutcome::Hidden,
                                    applied_rect: None,
                                    hide_reason: Some(HideReason::PilotDisabled),
                                    settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                    settled_at_unix_ms: now_unix_ms(),
                                };
                                let _ = reply.send(ack);
                                continue;
                            }

                            let plan = compute_avoidance_plan(
                                current_rect,
                                req.target_rect,
                                req.margin_px,
                                &req.monitors,
                                req.virtual_bounds,
                                req.force_hide_for_fullscreen,
                            );

                            let ack = match plan {
                                AvoidancePlan::Clear { rect } => {
                                    let externally_hidden = !is_hidden && !sink.is_window_visible();
                                    if is_hidden || externally_hidden {
                                        let recheck_stopped =
                                            thread_stopped.load(Ordering::Acquire);
                                        let recheck_gen = thread_gen.load(Ordering::Acquire);
                                        if recheck_stopped || req.generation != recheck_gen {
                                            OverlayActionAck {
                                                generation: recheck_gen,
                                                step_seq: req.step_seq,
                                                layout_version: req.layout_version,
                                                outcome: OverlayActionOutcome::Rejected,
                                                applied_rect: None,
                                                hide_reason: Some(if recheck_stopped {
                                                    HideReason::EmergencyStop
                                                } else {
                                                    HideReason::StaleGeneration
                                                }),
                                                settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                                settled_at_unix_ms: now_unix_ms(),
                                            }
                                        } else {
                                            let show_ok = sink.move_no_activate(rect).is_ok()
                                                && sink.verify_clickthrough_styles();
                                            if show_ok && externally_hidden {
                                                crate::ulog_info!(
                                                    "[companion_overlay] recovered externally hidden companion overlay window at ({},{})",
                                                    rect.x,
                                                    rect.y
                                                );
                                            }
                                            if !show_ok {
                                                is_hidden = sink.hide_window().is_ok();
                                                if let Ok(mut m) = thread_mode.lock() {
                                                    if is_hidden {
                                                        if !thread_stopped.load(Ordering::Acquire) {
                                                            *m = CompanionOverlayMode::Hidden;
                                                        }
                                                    } else if *m == CompanionOverlayMode::Hidden {
                                                        *m = CompanionOverlayMode::Paused;
                                                    }
                                                }
                                                OverlayActionAck {
                                                    generation: req.generation,
                                                    step_seq: req.step_seq,
                                                    layout_version: req.layout_version,
                                                    outcome: OverlayActionOutcome::Failed,
                                                    applied_rect: None,
                                                    hide_reason: Some(HideReason::NativeError),
                                                    settled_at_mono_ns: elapsed_mono_ns(
                                                        mono_origin,
                                                    ),
                                                    settled_at_unix_ms: now_unix_ms(),
                                                }
                                            } else {
                                                // Post-move TOCTOU guard under the same mode lock:
                                                // if an emergency stop or generation change landed
                                                // while move_no_activate ran, never overwrite Paused
                                                // and immediately roll back with hide_window().
                                                let post_invalid = {
                                                    let mode_guard = thread_mode.lock();
                                                    let post_stopped =
                                                        thread_stopped.load(Ordering::Acquire);
                                                    let post_gen =
                                                        thread_gen.load(Ordering::Acquire);
                                                    if post_stopped || req.generation != post_gen {
                                                        Some((post_stopped, post_gen))
                                                    } else {
                                                        if let Ok(mut m) = mode_guard {
                                                            *m = CompanionOverlayMode::Working;
                                                        }
                                                        None
                                                    }
                                                };
                                                if let Some((post_stopped, post_gen)) = post_invalid
                                                {
                                                    is_hidden = sink.hide_window().is_ok();
                                                    if is_hidden {
                                                        OverlayActionAck {
                                                            generation: post_gen,
                                                            step_seq: req.step_seq,
                                                            layout_version: req.layout_version,
                                                            outcome: OverlayActionOutcome::Rejected,
                                                            applied_rect: None,
                                                            hide_reason: Some(if post_stopped {
                                                                HideReason::EmergencyStop
                                                            } else {
                                                                HideReason::StaleGeneration
                                                            }),
                                                            settled_at_mono_ns: elapsed_mono_ns(
                                                                mono_origin,
                                                            ),
                                                            settled_at_unix_ms: now_unix_ms(),
                                                        }
                                                    } else {
                                                        OverlayActionAck {
                                                            generation: post_gen,
                                                            step_seq: req.step_seq,
                                                            layout_version: req.layout_version,
                                                            outcome: OverlayActionOutcome::Failed,
                                                            applied_rect: None,
                                                            hide_reason: Some(
                                                                HideReason::NativeError,
                                                            ),
                                                            settled_at_mono_ns: elapsed_mono_ns(
                                                                mono_origin,
                                                            ),
                                                            settled_at_unix_ms: now_unix_ms(),
                                                        }
                                                    }
                                                } else {
                                                    is_hidden = false;
                                                    OverlayActionAck {
                                                        generation: req.generation,
                                                        step_seq: req.step_seq,
                                                        layout_version: req.layout_version,
                                                        outcome: OverlayActionOutcome::Clear,
                                                        applied_rect: Some(rect),
                                                        hide_reason: None,
                                                        settled_at_mono_ns: elapsed_mono_ns(
                                                            mono_origin,
                                                        ),
                                                        settled_at_unix_ms: now_unix_ms(),
                                                    }
                                                }
                                            }
                                        }
                                    } else {
                                        let post_invalid = {
                                            let mode_guard = thread_mode.lock();
                                            let post_stopped =
                                                thread_stopped.load(Ordering::Acquire);
                                            let post_gen = thread_gen.load(Ordering::Acquire);
                                            if post_stopped || req.generation != post_gen {
                                                Some((post_stopped, post_gen))
                                            } else {
                                                if let Ok(mut m) = mode_guard {
                                                    *m = CompanionOverlayMode::Working;
                                                }
                                                None
                                            }
                                        };
                                        if let Some((post_stopped, post_gen)) = post_invalid {
                                            is_hidden = sink.hide_window().is_ok();
                                            if is_hidden {
                                                OverlayActionAck {
                                                    generation: post_gen,
                                                    step_seq: req.step_seq,
                                                    layout_version: req.layout_version,
                                                    outcome: OverlayActionOutcome::Rejected,
                                                    applied_rect: None,
                                                    hide_reason: Some(if post_stopped {
                                                        HideReason::EmergencyStop
                                                    } else {
                                                        HideReason::StaleGeneration
                                                    }),
                                                    settled_at_mono_ns: elapsed_mono_ns(
                                                        mono_origin,
                                                    ),
                                                    settled_at_unix_ms: now_unix_ms(),
                                                }
                                            } else {
                                                OverlayActionAck {
                                                    generation: post_gen,
                                                    step_seq: req.step_seq,
                                                    layout_version: req.layout_version,
                                                    outcome: OverlayActionOutcome::Failed,
                                                    applied_rect: None,
                                                    hide_reason: Some(HideReason::NativeError),
                                                    settled_at_mono_ns: elapsed_mono_ns(
                                                        mono_origin,
                                                    ),
                                                    settled_at_unix_ms: now_unix_ms(),
                                                }
                                            }
                                        } else {
                                            OverlayActionAck {
                                                generation: req.generation,
                                                step_seq: req.step_seq,
                                                layout_version: req.layout_version,
                                                outcome: OverlayActionOutcome::Clear,
                                                applied_rect: Some(rect),
                                                hide_reason: None,
                                                settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                                settled_at_unix_ms: now_unix_ms(),
                                            }
                                        }
                                    }
                                }
                                AvoidancePlan::Moved { rect } => {
                                    let recheck_stopped = thread_stopped.load(Ordering::Acquire);
                                    let recheck_gen = thread_gen.load(Ordering::Acquire);
                                    if recheck_stopped || req.generation != recheck_gen {
                                        OverlayActionAck {
                                            generation: recheck_gen,
                                            step_seq: req.step_seq,
                                            layout_version: req.layout_version,
                                            outcome: OverlayActionOutcome::Rejected,
                                            applied_rect: None,
                                            hide_reason: Some(if recheck_stopped {
                                                HideReason::EmergencyStop
                                            } else {
                                                HideReason::StaleGeneration
                                            }),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        }
                                    } else {
                                        let move_ok = sink.move_no_activate(rect).is_ok()
                                            && sink.verify_clickthrough_styles();
                                        if move_ok {
                                            // Post-move TOCTOU guard under the same mode lock.
                                            let post_invalid = {
                                                let mode_guard = thread_mode.lock();
                                                let post_stopped =
                                                    thread_stopped.load(Ordering::Acquire);
                                                let post_gen = thread_gen.load(Ordering::Acquire);
                                                if post_stopped || req.generation != post_gen {
                                                    Some((post_stopped, post_gen))
                                                } else {
                                                    if let Ok(mut m) = mode_guard {
                                                        *m = CompanionOverlayMode::Dodging;
                                                    }
                                                    None
                                                }
                                            };
                                            if let Some((post_stopped, post_gen)) = post_invalid {
                                                is_hidden = sink.hide_window().is_ok();
                                                if is_hidden {
                                                    OverlayActionAck {
                                                        generation: post_gen,
                                                        step_seq: req.step_seq,
                                                        layout_version: req.layout_version,
                                                        outcome: OverlayActionOutcome::Rejected,
                                                        applied_rect: None,
                                                        hide_reason: Some(if post_stopped {
                                                            HideReason::EmergencyStop
                                                        } else {
                                                            HideReason::StaleGeneration
                                                        }),
                                                        settled_at_mono_ns: elapsed_mono_ns(
                                                            mono_origin,
                                                        ),
                                                        settled_at_unix_ms: now_unix_ms(),
                                                    }
                                                } else {
                                                    OverlayActionAck {
                                                        generation: post_gen,
                                                        step_seq: req.step_seq,
                                                        layout_version: req.layout_version,
                                                        outcome: OverlayActionOutcome::Failed,
                                                        applied_rect: None,
                                                        hide_reason: Some(HideReason::NativeError),
                                                        settled_at_mono_ns: elapsed_mono_ns(
                                                            mono_origin,
                                                        ),
                                                        settled_at_unix_ms: now_unix_ms(),
                                                    }
                                                }
                                            } else {
                                                current_rect = rect;
                                                is_hidden = false;
                                                OverlayActionAck {
                                                    generation: req.generation,
                                                    step_seq: req.step_seq,
                                                    layout_version: req.layout_version,
                                                    outcome: OverlayActionOutcome::Moved,
                                                    applied_rect: Some(rect),
                                                    hide_reason: None,
                                                    settled_at_mono_ns: elapsed_mono_ns(
                                                        mono_origin,
                                                    ),
                                                    settled_at_unix_ms: now_unix_ms(),
                                                }
                                            }
                                        } else {
                                            is_hidden = sink.hide_window().is_ok();
                                            if let Ok(mut m) = thread_mode.lock() {
                                                if is_hidden {
                                                    if !thread_stopped.load(Ordering::Acquire) {
                                                        *m = CompanionOverlayMode::Hidden;
                                                    }
                                                } else if *m == CompanionOverlayMode::Hidden {
                                                    *m = CompanionOverlayMode::Paused;
                                                }
                                            }
                                            OverlayActionAck {
                                                generation: req.generation,
                                                step_seq: req.step_seq,
                                                layout_version: req.layout_version,
                                                outcome: OverlayActionOutcome::Failed,
                                                applied_rect: None,
                                                hide_reason: Some(HideReason::NativeError),
                                                settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                                settled_at_unix_ms: now_unix_ms(),
                                            }
                                        }
                                    }
                                }
                                AvoidancePlan::Hidden { reason } => {
                                    if sink.hide_window().is_err() {
                                        OverlayActionAck {
                                            generation: req.generation,
                                            step_seq: req.step_seq,
                                            layout_version: req.layout_version,
                                            outcome: OverlayActionOutcome::Failed,
                                            applied_rect: None,
                                            hide_reason: Some(HideReason::NativeError),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        }
                                    } else {
                                        is_hidden = true;
                                        if let Ok(mut m) = thread_mode.lock() {
                                            *m = CompanionOverlayMode::Hidden;
                                        }
                                        OverlayActionAck {
                                            generation: req.generation,
                                            step_seq: req.step_seq,
                                            layout_version: req.layout_version,
                                            outcome: OverlayActionOutcome::Hidden,
                                            applied_rect: None,
                                            hide_reason: Some(reason),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        }
                                    }
                                }
                            };
                            let _ = reply.send(ack);
                        }
                        NativeCommand::SetEnabled { enabled, reply } => {
                            thread_enabled.store(enabled, Ordering::Release);
                            let cur_gen = thread_gen.load(Ordering::Acquire);
                            if !enabled {
                                match sink.hide_window() {
                                    Ok(()) => {
                                        is_hidden = true;
                                        if let Ok(mut m) = thread_mode.lock() {
                                            *m = CompanionOverlayMode::Hidden;
                                        }
                                        let _ = reply.send(Ok(OverlayActionAck {
                                            generation: cur_gen,
                                            step_seq: 0,
                                            layout_version: 0,
                                            outcome: OverlayActionOutcome::Hidden,
                                            applied_rect: None,
                                            hide_reason: Some(HideReason::PilotDisabled),
                                            settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                            settled_at_unix_ms: now_unix_ms(),
                                        }));
                                    }
                                    Err(err) => {
                                        let _ = reply.send(Err(err));
                                    }
                                }
                            } else {
                                if !thread_stopped.load(Ordering::Acquire) {
                                    if let Ok(mut m) = thread_mode.lock() {
                                        *m = CompanionOverlayMode::Idle;
                                    }
                                }
                                let _ = reply.send(Ok(OverlayActionAck {
                                    generation: cur_gen,
                                    step_seq: 0,
                                    layout_version: 0,
                                    outcome: OverlayActionOutcome::Clear,
                                    applied_rect: None,
                                    hide_reason: None,
                                    settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                    settled_at_unix_ms: now_unix_ms(),
                                }));
                            }
                        }
                        NativeCommand::EmergencyStop {
                            source,
                            generation: stop_gen,
                            reply,
                        } => {
                            thread_stopped.store(true, Ordering::Release);
                            if let Ok(mut s) = thread_stop.lock() {
                                *s = Some(source);
                            }
                            if let Ok(mut m) = thread_mode.lock() {
                                *m = CompanionOverlayMode::Paused;
                            }
                            let ack = match sink.hide_window() {
                                Ok(()) => {
                                    is_hidden = true;
                                    OverlayActionAck {
                                        generation: stop_gen,
                                        step_seq: 0,
                                        layout_version: 0,
                                        outcome: OverlayActionOutcome::Hidden,
                                        applied_rect: None,
                                        hide_reason: Some(HideReason::EmergencyStop),
                                        settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                        settled_at_unix_ms: now_unix_ms(),
                                    }
                                }
                                Err(_) => OverlayActionAck {
                                    generation: stop_gen,
                                    step_seq: 0,
                                    layout_version: 0,
                                    outcome: OverlayActionOutcome::Failed,
                                    applied_rect: None,
                                    hide_reason: Some(HideReason::NativeError),
                                    settled_at_mono_ns: elapsed_mono_ns(mono_origin),
                                    settled_at_unix_ms: now_unix_ms(),
                                },
                            };
                            let _ = reply.send(ack);
                        }
                        NativeCommand::ResumeAfterStop { reply } => {
                            thread_stopped.store(false, Ordering::Release);
                            let cur_gen = thread_gen.load(Ordering::Acquire);
                            if let Ok(mut m) = thread_mode.lock() {
                                *m = if thread_enabled.load(Ordering::Acquire) {
                                    CompanionOverlayMode::Idle
                                } else {
                                    CompanionOverlayMode::Hidden
                                };
                            }
                            let _ = reply.send(cur_gen);
                        }
                        NativeCommand::Shutdown => break,
                    }
                }
            })
            .map_err(|e| format!("failed to spawn companion-overlay-native thread: {e}"))?;

        Ok(Self {
            enabled,
            stopped,
            generation,
            mode,
            last_stop_source,
            tx,
            mono_origin,
        })
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    /// Sample at acquisition, never when an already buffered frame is delivered.
    pub fn capture_clock_ns(&self) -> u64 {
        elapsed_mono_ns(self.mono_origin)
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    /// Toggle the pilot gate synchronously on the native thread.
    /// Turning off (`enabled = false`) immediately hides the native window and
    /// propagates any Win32 hide error (fail-closed).
    pub fn set_enabled(&self, enabled: bool) -> Result<OverlayActionAck, String> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.tx
            .try_send(NativeCommand::SetEnabled {
                enabled,
                reply: reply_tx,
            })
            .map_err(|_| "companion overlay native thread is unavailable".to_string())?;
        reply_rx
            .recv_timeout(Duration::from_millis(250))
            .map_err(|_| "companion overlay set_enabled timed out".to_string())?
    }

    /// Explicitly clear emergency-stop lock after human approval/takeover and
    /// return the active generation required for subsequent requests.
    pub fn resume_after_stop(&self) -> Result<u64, String> {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        self.tx
            .try_send(NativeCommand::ResumeAfterStop { reply: reply_tx })
            .map_err(|_| "companion overlay native thread is unavailable".to_string())?;
        reply_rx
            .recv_timeout(Duration::from_millis(250))
            .map_err(|_| "companion overlay resume_after_stop timed out".to_string())
    }

    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub fn current_mode(&self) -> CompanionOverlayMode {
        self.mode
            .lock()
            .map(|m| *m)
            .unwrap_or(CompanionOverlayMode::Hidden)
    }

    pub fn last_stop_source(&self) -> Option<CompanionStopSource> {
        self.last_stop_source.lock().ok().and_then(|s| *s)
    }

    pub fn visual_snapshot(&self, layout_version: u64) -> CompanionVisualSnapshot {
        CompanionVisualSnapshot {
            mode: self.current_mode(),
            phase: None,
            generation: self.current_generation(),
            layout_version,
            updated_at_ms: now_unix_ms(),
        }
    }

    /// Synchronous Track-2 hook: avoid target rectangle or hide for fullscreen
    /// capture on the dedicated native thread with bounded timeout.
    pub fn request_avoid_or_hide(&self, req: AvoidanceRequest) -> OverlayActionAck {
        let timeout = req.timeout;
        let gen_id = req.generation;
        let step_seq = req.step_seq;
        let layout_version = req.layout_version;
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);

        if self
            .tx
            .try_send(NativeCommand::AvoidOrHide {
                req,
                reply: reply_tx,
            })
            .is_err()
        {
            return OverlayActionAck {
                generation: gen_id,
                step_seq,
                layout_version,
                outcome: OverlayActionOutcome::Failed,
                applied_rect: None,
                hide_reason: Some(HideReason::NativeTimeout),
                settled_at_mono_ns: elapsed_mono_ns(self.mono_origin),
                settled_at_unix_ms: now_unix_ms(),
            };
        }

        match reply_rx.recv_timeout(timeout) {
            Ok(ack) => ack,
            Err(_) => OverlayActionAck {
                generation: gen_id,
                step_seq,
                layout_version,
                outcome: OverlayActionOutcome::Failed,
                applied_rect: None,
                hide_reason: Some(HideReason::NativeTimeout),
                settled_at_mono_ns: elapsed_mono_ns(self.mono_origin),
                settled_at_unix_ms: now_unix_ms(),
            },
        }
    }

    /// Single-authority emergency stop invoked only by Host Tray, Host Main UI,
    /// or session-scoped Global Emergency Hotkey.
    ///
    /// Latches `stopped = true` and increments `generation` immediately before
    /// dispatching to the native thread so no queued/in-flight request can ever
    /// re-show the overlay. Channel send failure or timeout fails closed
    /// (`OverlayActionOutcome::Failed`, never `Hidden`).
    pub fn request_emergency_stop(&self, source: CompanionStopSource) -> OverlayActionAck {
        self.stopped.store(true, Ordering::Release);
        let next_gen = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        if let Ok(mut s) = self.last_stop_source.lock() {
            *s = Some(source);
        }
        if let Ok(mut m) = self.mode.lock() {
            *m = CompanionOverlayMode::Paused;
        }
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if self
            .tx
            .try_send(NativeCommand::EmergencyStop {
                source,
                generation: next_gen,
                reply: reply_tx,
            })
            .is_err()
        {
            return OverlayActionAck {
                generation: next_gen,
                step_seq: 0,
                layout_version: 0,
                outcome: OverlayActionOutcome::Failed,
                applied_rect: None,
                hide_reason: Some(HideReason::NativeTimeout),
                settled_at_mono_ns: elapsed_mono_ns(self.mono_origin),
                settled_at_unix_ms: now_unix_ms(),
            };
        }
        reply_rx
            .recv_timeout(Duration::from_millis(120))
            .unwrap_or_else(|_| OverlayActionAck {
                generation: next_gen,
                step_seq: 0,
                layout_version: 0,
                outcome: OverlayActionOutcome::Failed,
                applied_rect: None,
                hide_reason: Some(HideReason::NativeTimeout),
                settled_at_mono_ns: elapsed_mono_ns(self.mono_origin),
                settled_at_unix_ms: now_unix_ms(),
            })
    }
}

impl Drop for CompanionOverlayController {
    fn drop(&mut self) {
        let _ = self.tx.try_send(NativeCommand::Shutdown);
    }
}

#[cfg(target_os = "windows")]
fn prime_companion_overlay_window_windows<R: Runtime>(
    window: &WebviewWindow<R>,
) -> Result<(), String> {
    let hwnd = window
        .hwnd()
        .map_err(|e| format!("failed to read companion overlay HWND: {e}"))?;
    let top_hwnd_raw = hwnd.0 as isize;
    let sink = Win32OverlaySink::new(top_hwnd_raw)?;
    if !sink.verify_clickthrough_styles() {
        return Err("companion overlay failed Win32 click-through style self-check".to_string());
    }
    // P0-1: wry builds `.visible(false)` WebView2 with `IsVisible = FALSE` and
    // non-visible child HWNDs. Because we run on the Tauri main thread via
    // `build_and_prime_companion_overlay_on_main_thread`, `with_webview` runs
    // synchronously inline BEFORE the native thread ever calls `SetWindowPos`.
    if let Err(err) = window.with_webview(move |wv| {
        // SAFETY: Standard WebView2 controller visibility setter on UI thread.
        if let Err(vis_err) = unsafe { wv.controller().SetIsVisible(true) } {
            crate::ulog_warn!("[companion_overlay] WebView2 SetIsVisible(true) failed: {vis_err}");
        }
        reveal_child_hwnds_no_activate(top_hwnd_raw);
    }) {
        crate::ulog_warn!("[companion_overlay] with_webview visibility prime failed: {err}");
    }
    Ok(())
}

/// Build the least-privilege, permanently click-through, non-activating
/// companion overlay WebviewWindow.
///
/// Strictly follows `webview_policy.rs` (`scroll_bar_style` + QA sandbox UDF
/// isolation) and remains hidden by default (`visible(false)`, `focused(false)`).
/// MUST be invoked on the Tauri main thread when priming WebView2 visibility on
/// Windows so `with_webview` executes synchronously before the native worker
/// calls `SetWindowPos(SWP_SHOWWINDOW)`.
pub fn build_companion_overlay_window<R: Runtime>(
    app: &AppHandle<R>,
    config: CompanionOverlayConfig,
    initial_snapshot: Option<&CompanionVisualSnapshot>,
) -> Result<Option<WebviewWindow<R>>, String> {
    if !config.enabled {
        return Ok(None);
    }
    if let Some(existing) = app.get_webview_window(COMPANION_OVERLAY_WINDOW_LABEL) {
        #[cfg(target_os = "windows")]
        prime_companion_overlay_window_windows(&existing)?;
        return Ok(Some(existing));
    }

    let url = WebviewUrl::App(companion_overlay_url_for_snapshot(initial_snapshot).into());
    let app_for_load = app.clone();
    let builder = WebviewWindowBuilder::new(app, COMPANION_OVERLAY_WINDOW_LABEL, url)
        .title("AgenTeam Companion")
        .inner_size(
            f64::from(COMPANION_OVERLAY_WIDTH),
            f64::from(COMPANION_OVERLAY_HEIGHT),
        )
        .transparent(true)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        .visible(false)
        .scroll_bar_style(crate::webview_policy::scroll_bar_style())
        .on_page_load(move |_window, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                if let Some(snapshot) =
                    crate::desktop_control_runtime::global_coordinator().last_snapshot()
                {
                    if let Err(err) = app_for_load.emit_to(
                        EventTarget::webview_window(COMPANION_OVERLAY_WINDOW_LABEL),
                        EVENT_COMPANION_STATE,
                        &snapshot,
                    ) {
                        crate::ulog_warn!(
                            "[companion_overlay] on_page_load targeted snapshot replay failed: {err}"
                        );
                    }
                }
            }
        });
    let builder =
        crate::webview_policy::apply_qa_sandbox_window_builder(builder, Some("AgenTeam Companion"));

    let window = builder
        .build()
        .map_err(|e| format!("failed to build companion overlay window: {e}"))?;

    if let Err(err) = window.set_ignore_cursor_events(true) {
        crate::ulog_warn!("[companion_overlay] set_ignore_cursor_events failed: {err}");
    }

    #[cfg(target_os = "windows")]
    if let Err(err) = prime_companion_overlay_window_windows(&window) {
        let _ = window.destroy();
        return Err(err);
    }

    Ok(Some(window))
}

/// Dispatch companion overlay window construction, Win32 click-through style
/// enforcement, and synchronous WebView2 visibility priming onto the Tauri main
/// thread without holding any coordinator lock, waiting up to 3 seconds for
/// completion. Returns the overlay HWND on Windows (or `Ok(None)` on non-Windows).
pub fn build_and_prime_companion_overlay_on_main_thread<R: Runtime>(
    app: &AppHandle<R>,
    config: CompanionOverlayConfig,
    initial_snapshot: Option<CompanionVisualSnapshot>,
) -> Result<Option<isize>, String> {
    if !config.enabled {
        return Ok(None);
    }
    let (tx, rx) = mpsc::sync_channel::<Result<Option<isize>, String>>(1);
    let abandoned = Arc::new(AtomicBool::new(false));
    let abandoned_for_main = Arc::clone(&abandoned);
    let app_for_main = app.clone();
    app.run_on_main_thread(move || {
        if abandoned_for_main.load(Ordering::Acquire) {
            destroy_companion_overlay_window(&app_for_main);
            return;
        }
        let outcome = (|| -> Result<Option<isize>, String> {
            let maybe_window = build_companion_overlay_window(
                &app_for_main,
                config,
                initial_snapshot.as_ref(),
            )?;
            if abandoned_for_main.load(Ordering::Acquire) {
                if let Some(window) = maybe_window {
                    let _ = window.destroy();
                }
                return Err("companion overlay initialization abandoned after timeout".to_string());
            }
            #[cfg(target_os = "windows")]
            {
                if let Some(window) = maybe_window {
                    match window.hwnd() {
                        Ok(hwnd) => return Ok(Some(hwnd.0 as isize)),
                        Err(e) => {
                            let _ = window.destroy();
                            return Err(format!("failed to read companion overlay HWND: {e}"));
                        }
                    }
                }
                Ok(None)
            }
            #[cfg(not(target_os = "windows"))]
            {
                let _ = maybe_window;
                Ok(None)
            }
        })();
        if tx.send(outcome).is_err() {
            destroy_companion_overlay_window(&app_for_main);
        }
    })
    .map_err(|e| format!("failed to schedule companion overlay init on main thread: {e}"))?;

    match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(res) => res,
        Err(_) => {
            abandoned.store(true, Ordering::Release);
            Err("timed out waiting for main-thread companion overlay initialization".to_string())
        }
    }
}

#[cfg(target_os = "windows")]
fn reveal_child_hwnds_no_activate(top_hwnd_raw: isize) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindow, SetWindowPos, GW_CHILD, GW_HWNDNEXT, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SWP_NOZORDER, SWP_SHOWWINDOW,
    };
    if top_hwnd_raw == 0 {
        return;
    }
    // SAFETY: Enumerates direct child HWNDs (WebView2 container) owned by this
    // process's overlay window and marks them visible without stealing focus.
    unsafe {
        let mut child = GetWindow(top_hwnd_raw as HWND, GW_CHILD);
        while !child.is_null() {
            let _ = SetWindowPos(
                child,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            );
            child = GetWindow(child, GW_HWNDNEXT);
        }
    }
}

/// Emit a targeted read-only visual state update strictly to the companion
/// overlay window (never broadcast globally to the main window).
pub fn emit_visual_snapshot<R: Runtime>(
    app: &AppHandle<R>,
    snapshot: &CompanionVisualSnapshot,
) -> Result<(), String> {
    if app.get_webview_window(COMPANION_OVERLAY_WINDOW_LABEL).is_some() {
        app.emit_to(
            EventTarget::webview_window(COMPANION_OVERLAY_WINDOW_LABEL),
            EVENT_COMPANION_STATE,
            snapshot,
        )
        .map_err(|e| format!("failed to emit companion overlay state: {e}"))?;
    }
    Ok(())
}

/// Destroy the companion overlay window if it exists (called during app shutdown).
pub fn destroy_companion_overlay_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(COMPANION_OVERLAY_WINDOW_LABEL) {
        let _ = window.destroy();
    }
}

fn sanitize_dpi_scale(dpi_scale: f32) -> f32 {
    if dpi_scale.is_finite() && dpi_scale > 0.0 {
        dpi_scale.clamp(0.5, 4.0)
    } else {
        1.0
    }
}

/// Convert logical companion overlay size & corner inset into physical pixels
/// for a single monitor work area and DPI scale factor (P1-4).
pub fn compute_dock_layout_for_work_area(
    work_rect: PhysicalRect,
    dpi_scale: f32,
) -> (PhysicalRect, Vec<MonitorWorkArea>, VirtualDesktopBounds) {
    let monitor = MonitorWorkArea {
        work_rect,
        dpi_scale: sanitize_dpi_scale(dpi_scale),
    };
    compute_multi_monitor_dock_layout(vec![monitor], 0)
}

/// Pure multi-monitor PMv2 dock & virtual desktop union planner (P1-4).
///
/// Computes the signed `i32` bounding union across all valid monitors (preserving
/// negative left/top secondary-monitor coordinates) and scales the compact V1
/// overlay size (`220x188`) and corner inset (`16px`) by the primary monitor's
/// DPI scale factor.
pub fn compute_multi_monitor_dock_layout(
    monitors: Vec<MonitorWorkArea>,
    primary_index: usize,
) -> (PhysicalRect, Vec<MonitorWorkArea>, VirtualDesktopBounds) {
    let mut valid_monitors: Vec<MonitorWorkArea> = Vec::with_capacity(monitors.len());
    let mut mapped_primary_index: Option<usize> = None;

    for (orig_idx, m) in monitors.into_iter().enumerate() {
        if !m.work_rect.is_valid() {
            continue;
        }
        if orig_idx == primary_index {
            mapped_primary_index = Some(valid_monitors.len());
        }
        valid_monitors.push(MonitorWorkArea {
            work_rect: m.work_rect,
            dpi_scale: sanitize_dpi_scale(m.dpi_scale),
        });
    }

    if valid_monitors.is_empty() {
        valid_monitors.push(MonitorWorkArea {
            work_rect: PhysicalRect::new(0, 0, 1920, 1040),
            dpi_scale: 1.0,
        });
    }

    let primary = mapped_primary_index
        .and_then(|idx| valid_monitors.get(idx))
        .copied()
        .unwrap_or(valid_monitors[0]);

    let scale = primary.dpi_scale;
    let width = ((COMPANION_OVERLAY_WIDTH as f32) * scale)
        .round()
        .max(1.0) as i32;
    let height = ((COMPANION_OVERLAY_HEIGHT as f32) * scale)
        .round()
        .max(1.0) as i32;
    let inset = ((DEFAULT_CORNER_INSET_PX as f32) * scale)
        .round()
        .max(0.0) as i32;

    let work = primary.work_rect;
    let dock_x = (work.x + work.width - width - inset).max(work.x);
    let dock_y = (work.y + work.height - height - inset).max(work.y);
    let dock = PhysicalRect::new(dock_x, dock_y, width, height);

    let mut min_x = work.x;
    let mut min_y = work.y;
    let mut max_r = work.right().unwrap_or(work.x.saturating_add(work.width));
    let mut max_b = work.bottom().unwrap_or(work.y.saturating_add(work.height));

    for m in &valid_monitors {
        min_x = min_x.min(m.work_rect.x);
        min_y = min_y.min(m.work_rect.y);
        if let Some(r) = m.work_rect.right() {
            max_r = max_r.max(r);
        }
        if let Some(b) = m.work_rect.bottom() {
            max_b = max_b.max(b);
        }
    }

    let union_rect = PhysicalRect::new(
        min_x,
        min_y,
        max_r.saturating_sub(min_x).max(1),
        max_b.saturating_sub(min_y).max(1),
    );
    let bounds = VirtualDesktopBounds {
        rect: if union_rect.is_valid() {
            union_rect
        } else {
            work
        },
    };
    (dock, valid_monitors, bounds)
}

#[cfg(target_os = "windows")]
struct ScopedPmV2DpiGuard {
    prev: windows_sys::Win32::UI::HiDpi::DPI_AWARENESS_CONTEXT,
}

#[cfg(target_os = "windows")]
impl ScopedPmV2DpiGuard {
    fn enter() -> Self {
        use windows_sys::Win32::UI::HiDpi::{
            SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        };
        // SAFETY: Temporarily switches the calling thread to PMv2 so monitor
        // work areas and per-monitor DPI queries return unvirtualized physical
        // coordinates; restored unconditionally in `Drop`.
        let prev =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        Self { prev }
    }
}

#[cfg(target_os = "windows")]
impl Drop for ScopedPmV2DpiGuard {
    fn drop(&mut self) {
        if !self.prev.is_null() {
            use windows_sys::Win32::UI::HiDpi::SetThreadDpiAwarenessContext;
            // SAFETY: Restores the thread's original DPI awareness context.
            unsafe {
                let _ = SetThreadDpiAwarenessContext(self.prev);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn enumerate_windows_monitors_pmv2() -> (Vec<MonitorWorkArea>, usize) {
    use windows_sys::Win32::Foundation::{BOOL, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
    };
    use windows_sys::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForSystem, MDT_EFFECTIVE_DPI};
    use windows_sys::Win32::UI::WindowsAndMessaging::MONITORINFOF_PRIMARY;

    struct EnumState {
        monitors: Vec<MonitorWorkArea>,
        primary_index: Option<usize>,
    }

    unsafe extern "system" fn enum_monitor_proc(
        hmonitor: HMONITOR,
        _hdc: HDC,
        _clip: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        if hmonitor.is_null() || lparam == 0 {
            return 1;
        }
        // SAFETY: `lparam` points to `EnumState` alive for the synchronous duration
        // of `EnumDisplayMonitors`.
        let state = unsafe { &mut *(lparam as *mut EnumState) };
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        if unsafe { GetMonitorInfoW(hmonitor, &mut info) } == 0 {
            return 1;
        }
        let work = info.rcWork;
        let width = work.right.saturating_sub(work.left);
        let height = work.bottom.saturating_sub(work.top);
        let work_rect = PhysicalRect::new(work.left, work.top, width, height);
        if !work_rect.is_valid() {
            return 1;
        }

        let mut dpi_x: u32 = 0;
        let mut dpi_y: u32 = 0;
        let dpi_scale =
            if unsafe { GetDpiForMonitor(hmonitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) } == 0
                && dpi_x >= 48
            {
                (dpi_x as f32) / 96.0
            } else {
                let sys_dpi = unsafe { GetDpiForSystem() };
                if sys_dpi >= 48 {
                    (sys_dpi as f32) / 96.0
                } else {
                    1.0
                }
            };

        let idx = state.monitors.len();
        state.monitors.push(MonitorWorkArea {
            work_rect,
            dpi_scale: sanitize_dpi_scale(dpi_scale),
        });
        if (info.dwFlags & MONITORINFOF_PRIMARY) != 0 {
            state.primary_index = Some(idx);
        }
        1
    }

    let _dpi_guard = ScopedPmV2DpiGuard::enter();
    let mut state = EnumState {
        monitors: Vec::new(),
        primary_index: None,
    };
    // SAFETY: Synchronous Win32 monitor enumeration passing a valid pointer to `state`.
    unsafe {
        let _ = EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            Some(enum_monitor_proc),
            std::ptr::addr_of_mut!(state) as LPARAM,
        );
    }
    let primary_idx = state.primary_index.unwrap_or(0);
    (state.monitors, primary_idx)
}

/// Compute a safe bottom-right dock rectangle on the primary monitor work area,
/// along with all physical monitors and the signed virtual-desktop bounding union.
/// Never returns an invalid or zero-size rectangle.
pub fn primary_monitor_dock_layout() -> (PhysicalRect, Vec<MonitorWorkArea>, VirtualDesktopBounds) {
    #[cfg(target_os = "windows")]
    {
        let (monitors, primary_idx) = enumerate_windows_monitors_pmv2();
        compute_multi_monitor_dock_layout(monitors, primary_idx)
    }

    #[cfg(not(target_os = "windows"))]
    {
        compute_dock_layout_for_work_area(PhysicalRect::new(0, 0, 1920, 1040), 1.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn dual_monitors_with_negative_left_and_top() -> (Vec<MonitorWorkArea>, VirtualDesktopBounds) {
        let left_secondary = MonitorWorkArea {
            work_rect: PhysicalRect::new(-1920, -1080, 1920, 1040),
            dpi_scale: 1.25,
        };
        let primary = MonitorWorkArea {
            work_rect: PhysicalRect::new(0, 0, 1920, 1040),
            dpi_scale: 1.5,
        };
        let bounds = VirtualDesktopBounds {
            rect: PhysicalRect::new(-1920, -1080, 3840, 2120),
        };
        (vec![left_secondary, primary], bounds)
    }

    #[test]
    fn pilot_gate_defaults_to_hidden() {
        let cfg = CompanionOverlayConfig::default();
        assert!(!cfg.enabled);
    }

    #[test]
    fn pmv2_negative_secondary_monitor_avoids_intersecting_target() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        // Overlay currently sits in bottom-right of the negative-coordinate left/top monitor.
        let current = PhysicalRect::new(-236, -244, 220, 188);
        // Target overlaps current position on the negative secondary monitor.
        let target = PhysicalRect::new(-300, -260, 180, 120);

        let plan = compute_avoidance_plan(
            current,
            Some(target),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            false,
        );

        match plan {
            AvoidancePlan::Moved { rect } => {
                assert!(rect.is_valid());
                assert!(
                    rect.x < 0,
                    "should stay on negative secondary monitor when closest"
                );
                assert!(
                    rect.y < 0,
                    "should preserve negative y virtual desktop coordinates"
                );
                let guarded = target.expanded(DEFAULT_AVOIDANCE_MARGIN_PX).unwrap();
                assert!(!rect.intersects(&guarded));
                assert!(bounds.rect.contains_rect(&rect));
            }
            other => panic!("expected Moved on negative monitor, got {other:?}"),
        }
    }

    #[test]
    fn non_intersecting_target_stays_clear_without_moving() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let current = PhysicalRect::new(1684, 836, 220, 188);
        let target = PhysicalRect::new(100, 100, 240, 140);

        let plan = compute_avoidance_plan(
            current,
            Some(target),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            false,
        );
        assert_eq!(plan, AvoidancePlan::Clear { rect: current });
    }

    #[test]
    fn invalid_or_zero_origin_target_never_falls_back_to_origin_and_hides() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let current = PhysicalRect::new(1684, 836, 220, 188);
        let degenerate = PhysicalRect::new(0, 0, 0, 0);

        let plan = compute_avoidance_plan(
            current,
            Some(degenerate),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            false,
        );
        assert_eq!(
            plan,
            AvoidancePlan::Hidden {
                reason: HideReason::InvalidGeometry
            }
        );
    }

    #[test]
    fn fullscreen_target_or_explicit_capture_flag_hides_overlay() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let current = PhysicalRect::new(1684, 836, 220, 188);

        let forced = compute_avoidance_plan(
            current,
            Some(PhysicalRect::new(100, 100, 100, 100)),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            true,
        );
        assert_eq!(
            forced,
            AvoidancePlan::Hidden {
                reason: HideReason::FullscreenCapture
            }
        );

        // Target covering entire virtual desktop leaves no safe corner.
        let covered = compute_avoidance_plan(
            current,
            Some(bounds.rect),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            false,
        );
        assert_eq!(
            covered,
            AvoidancePlan::Hidden {
                reason: HideReason::NoSafeCorner
            }
        );
    }

    #[test]
    fn native_thread_avoidance_hide_and_emergency_stop_return_monotonic_timestamps() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(-236, -244, 220, 188);
        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            HeadlessOverlaySink::default(),
        )
        .expect("spawn native overlay controller");

        let ack_move = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 10,
            layout_version: 3,
            target_rect: Some(PhysicalRect::new(-300, -260, 180, 120)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack_move.outcome, OverlayActionOutcome::Moved);
        assert_eq!(ack_move.generation, 1);
        assert_eq!(ack_move.step_seq, 10);
        assert_eq!(ack_move.layout_version, 3);
        assert!(ack_move.applied_rect.is_some());
        assert!(ack_move.settled_at_mono_ns > 0);
        assert!(ack_move.settled_at_unix_ms > 0);

        let ack_hide = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 11,
            layout_version: 3,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: true,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack_hide.outcome, OverlayActionOutcome::Hidden);
        assert_eq!(ack_hide.hide_reason, Some(HideReason::FullscreenCapture));
        assert!(ack_hide.settled_at_mono_ns >= ack_move.settled_at_mono_ns);

        let ack_stop = ctrl.request_emergency_stop(CompanionStopSource::GlobalEmergencyHotkey);
        assert_eq!(ack_stop.outcome, OverlayActionOutcome::Hidden);
        assert_eq!(ack_stop.hide_reason, Some(HideReason::EmergencyStop));
        assert_eq!(ack_stop.generation, 2);
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Paused);
        assert_eq!(
            ctrl.last_stop_source(),
            Some(CompanionStopSource::GlobalEmergencyHotkey)
        );
    }

    #[test]
    fn win32_ex_style_self_check_requires_all_three_bits() {
        assert!(verify_required_ex_styles(REQUIRED_WIN32_EX_STYLES));
        assert!(verify_required_ex_styles(
            REQUIRED_WIN32_EX_STYLES | 0x0000_0008 // WS_EX_TOPMOST
        ));
        assert!(!verify_required_ex_styles(
            WIN32_WS_EX_TRANSPARENT | WIN32_WS_EX_TOOLWINDOW | WIN32_WS_EX_NOACTIVATE
        ));
        assert!(!verify_required_ex_styles(
            WIN32_WS_EX_LAYERED | WIN32_WS_EX_TRANSPARENT | WIN32_WS_EX_TOOLWINDOW
        ));
        assert!(!verify_required_ex_styles(
            WIN32_WS_EX_LAYERED | WIN32_WS_EX_NOACTIVATE | WIN32_WS_EX_TOOLWINDOW
        ));
        assert!(!verify_required_ex_styles(
            WIN32_WS_EX_LAYERED | WIN32_WS_EX_TRANSPARENT | WIN32_WS_EX_NOACTIVATE
        ));
    }

    #[test]
    fn companion_overlay_capability_is_strictly_read_only_event_subscription() {
        let cap_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("capabilities")
            .join("companion-overlay.json");
        let raw = std::fs::read_to_string(&cap_path)
            .expect("companion-overlay.json capability file must exist");
        let doc: serde_json::Value =
            serde_json::from_str(&raw).expect("valid companion-overlay.json");

        assert_eq!(doc["identifier"], "companion-overlay");
        assert_eq!(
            doc["windows"],
            serde_json::json!([COMPANION_OVERLAY_WINDOW_LABEL])
        );

        let perms: Vec<&str> = doc["permissions"]
            .as_array()
            .expect("permissions array")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(
            perms,
            vec!["core:event:allow-listen", "core:event:allow-unlisten"]
        );
        assert!(
            !raw.contains("allow-emit")
                && !raw.contains("fs:")
                && !raw.contains("shell:")
                && !raw.contains("dialog:")
                && !raw.contains("process:")
                && !raw.contains("desktop_control")
                && !raw.contains("allow-set-focus")
                && !raw.contains("allow-start-dragging"),
            "companion overlay capability must never grant emit/write/command/focus permissions"
        );
    }

    #[test]
    fn companion_overlay_url_encodes_only_whitelisted_enum_params() {
        assert_eq!(
            companion_overlay_url_for_snapshot(None),
            COMPANION_OVERLAY_URL_QUERY
        );

        let valid = CompanionVisualSnapshot {
            mode: CompanionOverlayMode::Working,
            phase: Some("observing".to_string()),
            generation: 1,
            layout_version: 1,
            updated_at_ms: 0,
        };
        assert_eq!(
            companion_overlay_url_for_snapshot(Some(&valid)),
            "index.html?companionOverlay=1&mode=working&phase=observing"
        );

        let untrusted_phase = CompanionVisualSnapshot {
            mode: CompanionOverlayMode::Paused,
            phase: Some("secret-window-title&injected=1".to_string()),
            generation: 2,
            layout_version: 1,
            updated_at_ms: 0,
        };
        assert_eq!(
            companion_overlay_url_for_snapshot(Some(&untrusted_phase)),
            "index.html?companionOverlay=1&mode=paused"
        );
    }

    #[test]
    fn multi_monitor_dock_layout_computes_negative_virtual_union_and_mixed_dpi() {
        let left_secondary = MonitorWorkArea {
            work_rect: PhysicalRect::new(-1920, -200, 1920, 1040),
            dpi_scale: 1.25,
        };
        let primary = MonitorWorkArea {
            work_rect: PhysicalRect::new(0, 0, 2560, 1368),
            dpi_scale: 1.5,
        };
        let (dock, monitors, bounds) =
            compute_multi_monitor_dock_layout(vec![left_secondary, primary], 1);

        assert_eq!(monitors.len(), 2);
        // Primary monitor is 1.5x DPI -> 330x282 with 24px inset.
        assert_eq!(dock.width, 330);
        assert_eq!(dock.height, 282);
        assert_eq!(dock.x, 2560 - 330 - 24);
        assert_eq!(dock.y, 1368 - 282 - 24);
        // Union spans from (-1920, -200) to (2560, 1368) -> width=4480, height=1568.
        assert_eq!(bounds.rect, PhysicalRect::new(-1920, -200, 4480, 1568));

        // Avoidance on the negative-coordinate secondary monitor succeeds inside union bounds.
        let plan = compute_avoidance_plan(
            PhysicalRect::new(-350, 500, dock.width, dock.height),
            Some(PhysicalRect::new(-400, 480, 200, 160)),
            DEFAULT_AVOIDANCE_MARGIN_PX,
            &monitors,
            bounds,
            false,
        );
        match plan {
            AvoidancePlan::Moved { rect } => {
                assert!(rect.x < 0, "secondary monitor avoidance keeps negative x");
                assert!(bounds.rect.contains_rect(&rect));
            }
            other => panic!("expected Moved on negative secondary monitor, got {other:?}"),
        }

        // Remap primary_index accurately when an invalid monitor precedes the primary.
        let invalid_leading = MonitorWorkArea {
            work_rect: PhysicalRect::new(0, 0, 0, 0),
            dpi_scale: 1.0,
        };
        let secondary_1x = MonitorWorkArea {
            work_rect: PhysicalRect::new(-1920, 0, 1920, 1040),
            dpi_scale: 1.0,
        };
        let primary_2x = MonitorWorkArea {
            work_rect: PhysicalRect::new(0, 0, 3840, 2080),
            dpi_scale: 2.0,
        };
        let (remapped_dock, remapped_monitors, _) =
            compute_multi_monitor_dock_layout(vec![invalid_leading, secondary_1x, primary_2x], 2);
        assert_eq!(remapped_monitors.len(), 2);
        // Must pick `primary_2x` (index 2 -> remapped index 1), NOT fallback to `secondary_1x`!
        assert_eq!(remapped_dock.width, 440);
        assert_eq!(remapped_dock.height, 376);
        assert_eq!(remapped_dock.x, 3840 - 440 - 32);
        assert_eq!(remapped_dock.y, 2080 - 376 - 32);
    }

    #[test]
    fn dock_layout_scales_physical_size_and_inset_across_dpi_factors() {
        let work = PhysicalRect::new(0, 0, 2560, 1368);
        for (scale, expected_w, expected_h, expected_inset) in [
            (1.0_f32, 220, 188, 16),
            (1.25_f32, 275, 235, 20),
            (1.5_f32, 330, 282, 24),
            (2.0_f32, 440, 376, 32),
        ] {
            let (dock, monitors, _) = compute_dock_layout_for_work_area(work, scale);
            assert_eq!(dock.width, expected_w, "scale={scale}");
            assert_eq!(dock.height, expected_h, "scale={scale}");
            assert_eq!(dock.x, work.width - expected_w - expected_inset);
            assert_eq!(dock.y, work.height - expected_h - expected_inset);
            assert_eq!(monitors[0].dpi_scale, scale);
        }

        // Invalid / NaN / zero DPI falls back safely to 1.0x.
        for bad_scale in [0.0_f32, -1.5, f32::NAN, f32::INFINITY] {
            let (dock, monitors, _) = compute_dock_layout_for_work_area(work, bad_scale);
            assert_eq!(dock.width, COMPANION_OVERLAY_WIDTH);
            assert_eq!(dock.height, COMPANION_OVERLAY_HEIGHT);
            assert_eq!(monitors[0].dpi_scale, 1.0);
        }
    }

    struct RecordingOverlaySink {
        move_calls: Arc<AtomicU64>,
        hide_calls: Arc<AtomicU64>,
        fail_move: Arc<AtomicBool>,
        fail_hide: Arc<AtomicBool>,
    }

    impl NativeOverlaySink for RecordingOverlaySink {
        fn move_no_activate(&mut self, _rect: PhysicalRect) -> Result<(), String> {
            self.move_calls.fetch_add(1, Ordering::AcqRel);
            if self.fail_move.load(Ordering::Acquire) {
                return Err("injected move failure".to_string());
            }
            Ok(())
        }

        fn hide_window(&mut self) -> Result<(), String> {
            self.hide_calls.fetch_add(1, Ordering::AcqRel);
            if self.fail_hide.load(Ordering::Acquire) {
                return Err("injected hide failure".to_string());
            }
            Ok(())
        }

        fn verify_clickthrough_styles(&self) -> bool {
            true
        }
    }

    #[test]
    fn stale_or_stopped_request_after_emergency_stop_never_reshows_overlay() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let move_calls = Arc::new(AtomicU64::new(0));
        let hide_calls = Arc::new(AtomicU64::new(0));
        let sink = RecordingOverlaySink {
            move_calls: Arc::clone(&move_calls),
            hide_calls: Arc::clone(&hide_calls),
            fail_move: Arc::new(AtomicBool::new(false)),
            fail_hide: Arc::new(AtomicBool::new(false)),
        };

        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            sink,
        )
        .expect("spawn controller");

        // Trigger emergency stop: generation increments 1 -> 2, overlay hidden & stopped.
        let stop_ack = ctrl.request_emergency_stop(CompanionStopSource::HostTray);
        assert_eq!(stop_ack.outcome, OverlayActionOutcome::Hidden);
        assert_eq!(stop_ack.generation, 2);
        assert!(ctrl.is_stopped());
        assert_eq!(hide_calls.load(Ordering::Acquire), 1);

        // Stale in-flight generation 1 request MUST be rejected without calling move_no_activate.
        let stale_ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 1,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(stale_ack.outcome, OverlayActionOutcome::Rejected);
        assert_eq!(stale_ack.hide_reason, Some(HideReason::EmergencyStop));
        assert_eq!(move_calls.load(Ordering::Acquire), 0);
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Paused);

        // Even a request with generation 2 is blocked until explicit resume_after_stop().
        let blocked_ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 2,
            step_seq: 2,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(blocked_ack.outcome, OverlayActionOutcome::Rejected);
        assert_eq!(move_calls.load(Ordering::Acquire), 0);

        // After explicit resume, stale generation 1 is STILL rejected, while active gen 2 works.
        let resumed_gen = ctrl.resume_after_stop().expect("resume after stop");
        assert_eq!(resumed_gen, 2);
        assert!(!ctrl.is_stopped());

        let stale_after_resume = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 3,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(stale_after_resume.outcome, OverlayActionOutcome::Rejected);
        assert_eq!(
            stale_after_resume.hide_reason,
            Some(HideReason::StaleGeneration)
        );
        assert_eq!(move_calls.load(Ordering::Acquire), 0);

        let valid_ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: resumed_gen,
            step_seq: 4,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(valid_ack.outcome, OverlayActionOutcome::Clear);
        assert_eq!(move_calls.load(Ordering::Acquire), 1);
    }

    #[test]
    fn first_observing_after_fresh_spawn_calls_move_no_activate_to_show_hidden_window() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let move_calls = Arc::new(AtomicU64::new(0));
        let hide_calls = Arc::new(AtomicU64::new(0));
        let sink = RecordingOverlaySink {
            move_calls: Arc::clone(&move_calls),
            hide_calls: Arc::clone(&hide_calls),
            fail_move: Arc::new(AtomicBool::new(false)),
            fail_hide: Arc::new(AtomicBool::new(false)),
        };

        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            sink,
        )
        .expect("spawn controller");

        // Freshly created window is `.visible(false)`. First Observing/Acting
        // request with `target_rect: None` hits `AvoidancePlan::Clear` and MUST
        // call `move_no_activate` (with SWP_SHOWWINDOW | SWP_NOACTIVATE) to reveal it.
        let ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: ctrl.current_generation(),
            step_seq: 1,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack.outcome, OverlayActionOutcome::Clear);
        assert!(
            move_calls.load(Ordering::Acquire) >= 1,
            "first Clear after fresh spawn must call move_no_activate to show the .visible(false) window"
        );
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Working);
    }

    #[test]
    fn hide_and_show_failures_are_never_swallowed_and_set_enabled_false_hides_immediately() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let move_calls = Arc::new(AtomicU64::new(0));
        let hide_calls = Arc::new(AtomicU64::new(0));
        let fail_move = Arc::new(AtomicBool::new(false));
        let fail_hide = Arc::new(AtomicBool::new(true));

        let sink = RecordingOverlaySink {
            move_calls: Arc::clone(&move_calls),
            hide_calls: Arc::clone(&hide_calls),
            fail_move: Arc::clone(&fail_move),
            fail_hide: Arc::clone(&fail_hide),
        };

        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            sink,
        )
        .expect("spawn controller");

        // Fullscreen capture hide MUST fail closed if native hide fails.
        let failed_hide = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 1,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: true,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(failed_hide.outcome, OverlayActionOutcome::Failed);
        assert_eq!(failed_hide.hide_reason, Some(HideReason::NativeError));
        assert_eq!(hide_calls.load(Ordering::Acquire), 1);

        // set_enabled(false) propagates native hide failure instead of swallowing it.
        assert!(ctrl.set_enabled(false).is_err());
        assert_eq!(hide_calls.load(Ordering::Acquire), 2);

        // Once native hide succeeds, set_enabled(false) immediately hides the native window.
        fail_hide.store(false, Ordering::Release);
        let disable_ack = ctrl
            .set_enabled(false)
            .expect("set_enabled(false) succeeds");
        assert_eq!(disable_ack.outcome, OverlayActionOutcome::Hidden);
        assert_eq!(disable_ack.hide_reason, Some(HideReason::PilotDisabled));
        assert_eq!(hide_calls.load(Ordering::Acquire), 3);

        // Re-enable and verify reshow failure + compensation hide failure both fail closed
        // and NEVER falsely advertise CompanionOverlayMode::Hidden.
        ctrl.set_enabled(true).expect("set_enabled(true)");
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Idle);
        fail_move.store(true, Ordering::Release);
        fail_hide.store(true, Ordering::Release);
        let failed_show = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 2,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(failed_show.outcome, OverlayActionOutcome::Failed);
        assert_eq!(failed_show.hide_reason, Some(HideReason::NativeError));
        assert_ne!(ctrl.current_mode(), CompanionOverlayMode::Hidden);
        assert_ne!(ctrl.visual_snapshot(1).mode, CompanionOverlayMode::Hidden);
    }

    struct BlockingOverlaySink {
        move_calls: Arc<AtomicU64>,
        entered_block: Option<SyncSender<()>>,
        release_block: Option<mpsc::Receiver<()>>,
    }

    impl NativeOverlaySink for BlockingOverlaySink {
        fn move_no_activate(&mut self, _rect: PhysicalRect) -> Result<(), String> {
            self.move_calls.fetch_add(1, Ordering::AcqRel);
            Ok(())
        }

        fn hide_window(&mut self) -> Result<(), String> {
            if let Some(tx) = self.entered_block.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release_block.take() {
                let _ = rx.recv_timeout(Duration::from_secs(2));
            }
            Ok(())
        }

        fn verify_clickthrough_styles(&self) -> bool {
            true
        }
    }

    #[test]
    fn blocked_worker_timeouts_and_emergency_stop_fail_closed_without_reshowing() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let move_calls = Arc::new(AtomicU64::new(0));
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);

        let sink = BlockingOverlaySink {
            move_calls: Arc::clone(&move_calls),
            entered_block: Some(entered_tx),
            release_block: Some(release_rx),
        };

        let ctrl = Arc::new(
            CompanionOverlayController::spawn(
                CompanionOverlayConfig { enabled: true },
                initial,
                sink,
            )
            .expect("spawn controller"),
        );

        // Stall the native worker inside hide_window via a background fullscreen-hide request.
        let bg_ctrl = Arc::clone(&ctrl);
        let bg_monitors = monitors.clone();
        let bg_handle = std::thread::spawn(move || {
            bg_ctrl.request_avoid_or_hide(AvoidanceRequest {
                generation: 1,
                step_seq: 1,
                layout_version: 1,
                target_rect: None,
                margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
                monitors: bg_monitors,
                virtual_bounds: bounds,
                force_hide_for_fullscreen: true,
                timeout: Duration::from_millis(50),
            })
        });

        entered_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("worker entered blocking hide_window");

        // 1. Blocked worker causes avoid_or_hide to fail closed (Failed, never Hidden).
        let timeout_ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 2,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(30),
        });
        assert_eq!(timeout_ack.outcome, OverlayActionOutcome::Failed);
        assert_eq!(timeout_ack.hide_reason, Some(HideReason::NativeTimeout));

        // 2. Emergency stop latches stopped=true & increments generation immediately,
        //    and fails closed (Failed, never Hidden) when worker stays blocked >120ms.
        let stop_ack = ctrl.request_emergency_stop(CompanionStopSource::GlobalEmergencyHotkey);
        assert!(ctrl.is_stopped());
        assert_eq!(stop_ack.generation, 2);
        assert_eq!(stop_ack.outcome, OverlayActionOutcome::Failed);
        assert_eq!(stop_ack.hide_reason, Some(HideReason::NativeTimeout));

        // 3. Unblock worker: queued stale gen=1 request (step_seq=2) MUST NOT call move_no_activate.
        let _ = release_tx.send(());
        let bg_ack = bg_handle.join().expect("bg thread join");
        assert_eq!(bg_ack.outcome, OverlayActionOutcome::Failed);

        // Drain worker queue with a harmless check and verify move_calls remained 0.
        let after_stop = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 3,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(after_stop.outcome, OverlayActionOutcome::Rejected);
        assert_eq!(move_calls.load(Ordering::Acquire), 0);
    }

    struct MidMoveStopSink {
        entered_move: Option<SyncSender<()>>,
        release_move: Option<mpsc::Receiver<()>>,
        hide_calls: Arc<AtomicU64>,
    }

    impl NativeOverlaySink for MidMoveStopSink {
        fn move_no_activate(&mut self, _rect: PhysicalRect) -> Result<(), String> {
            if let Some(tx) = self.entered_move.take() {
                let _ = tx.send(());
            }
            if let Some(rx) = self.release_move.take() {
                let _ = rx.recv_timeout(Duration::from_secs(2));
            }
            Ok(())
        }

        fn hide_window(&mut self) -> Result<(), String> {
            self.hide_calls.fetch_add(1, Ordering::AcqRel);
            Ok(())
        }

        fn verify_clickthrough_styles(&self) -> bool {
            true
        }
    }

    #[test]
    fn emergency_stop_during_in_flight_move_rolls_back_and_preserves_paused() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let hide_calls = Arc::new(AtomicU64::new(0));
        let (entered_tx, entered_rx) = mpsc::sync_channel(1);
        let (release_tx, release_rx) = mpsc::sync_channel(1);

        let sink = MidMoveStopSink {
            entered_move: Some(entered_tx),
            release_move: Some(release_rx),
            hide_calls: Arc::clone(&hide_calls),
        };

        let ctrl = Arc::new(
            CompanionOverlayController::spawn(
                CompanionOverlayConfig { enabled: true },
                initial,
                sink,
            )
            .expect("spawn controller"),
        );

        // Start a legitimate move (target intersects initial rect) that pauses inside move_no_activate.
        let bg_ctrl = Arc::clone(&ctrl);
        let bg_monitors = monitors.clone();
        let move_handle = std::thread::spawn(move || {
            bg_ctrl.request_avoid_or_hide(AvoidanceRequest {
                generation: 1,
                step_seq: 1,
                layout_version: 1,
                target_rect: Some(PhysicalRect::new(1650, 820, 180, 120)),
                margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
                monitors: bg_monitors,
                virtual_bounds: bounds,
                force_hide_for_fullscreen: false,
                timeout: Duration::from_secs(2),
            })
        });

        entered_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("worker entered move_no_activate");

        // Trigger emergency stop while move_no_activate is in flight.
        let stop_handle = {
            let stop_ctrl = Arc::clone(&ctrl);
            std::thread::spawn(move || {
                stop_ctrl.request_emergency_stop(CompanionStopSource::HostMainUi)
            })
        };

        // Wait until emergency stop has latched stopped=true, generation=2, and mode=Paused.
        let deadline = Instant::now() + Duration::from_secs(1);
        while (!ctrl.is_stopped() || ctrl.current_mode() != CompanionOverlayMode::Paused)
            && Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(ctrl.is_stopped());
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Paused);

        // Release the in-flight move_no_activate.
        let _ = release_tx.send(());

        let move_ack = move_handle.join().expect("move thread join");
        let _stop_ack = stop_handle.join().expect("stop thread join");

        // In-flight move MUST NOT return Moved/Clear, MUST roll back with hide_window(),
        // and MUST NEVER overwrite CompanionOverlayMode::Paused.
        assert_eq!(move_ack.outcome, OverlayActionOutcome::Rejected);
        assert_eq!(move_ack.hide_reason, Some(HideReason::EmergencyStop));
        assert!(hide_calls.load(Ordering::Acquire) >= 1);
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Paused);
    }

    struct StyleFailOverlaySink {
        fail_verify: Arc<AtomicBool>,
        fail_hide: Arc<AtomicBool>,
    }

    impl NativeOverlaySink for StyleFailOverlaySink {
        fn move_no_activate(&mut self, _rect: PhysicalRect) -> Result<(), String> {
            Ok(())
        }

        fn hide_window(&mut self) -> Result<(), String> {
            if self.fail_hide.load(Ordering::Acquire) {
                return Err("injected hide failure".to_string());
            }
            Ok(())
        }

        fn verify_clickthrough_styles(&self) -> bool {
            !self.fail_verify.load(Ordering::Acquire)
        }
    }

    #[test]
    fn hidden_to_visible_style_check_and_compensation_hide_failure_clears_hidden_mode() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let fail_verify = Arc::new(AtomicBool::new(false));
        let fail_hide = Arc::new(AtomicBool::new(false));

        let sink = StyleFailOverlaySink {
            fail_verify: Arc::clone(&fail_verify),
            fail_hide: Arc::clone(&fail_hide),
        };

        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            sink,
        )
        .expect("spawn controller");

        // 1. Transition into Hidden via fullscreen capture hide.
        let hide_ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 1,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: true,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(hide_ack.outcome, OverlayActionOutcome::Hidden);
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Hidden);

        // 2. Next request succeeds in move_no_activate (window shown), fails style verification,
        //    AND fails compensation hide_window(). Mode MUST leave Hidden.
        fail_verify.store(true, Ordering::Release);
        fail_hide.store(true, Ordering::Release);
        let ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 2,
            layout_version: 1,
            target_rect: Some(PhysicalRect::new(100, 100, 100, 100)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack.outcome, OverlayActionOutcome::Failed);
        assert_eq!(ack.hide_reason, Some(HideReason::NativeError));
        assert_ne!(ctrl.current_mode(), CompanionOverlayMode::Hidden);
        assert_eq!(ctrl.current_mode(), CompanionOverlayMode::Paused);
        assert_ne!(ctrl.visual_snapshot(1).mode, CompanionOverlayMode::Hidden);
    }

    struct ExternallyHideableSink {
        visible: Arc<AtomicBool>,
        show_calls: Arc<AtomicU64>,
    }

    impl NativeOverlaySink for ExternallyHideableSink {
        fn move_no_activate(&mut self, _rect: PhysicalRect) -> Result<(), String> {
            self.show_calls.fetch_add(1, Ordering::AcqRel);
            self.visible.store(true, Ordering::Release);
            Ok(())
        }

        fn hide_window(&mut self) -> Result<(), String> {
            self.visible.store(false, Ordering::Release);
            Ok(())
        }

        fn verify_clickthrough_styles(&self) -> bool {
            true
        }

        fn is_window_visible(&self) -> bool {
            self.visible.load(Ordering::Acquire)
        }
    }

    #[test]
    fn externally_hidden_window_is_automatically_revealed_on_next_activity_heartbeat() {
        let (monitors, bounds) = dual_monitors_with_negative_left_and_top();
        let initial = PhysicalRect::new(1684, 836, 220, 188);
        let visible = Arc::new(AtomicBool::new(false));
        let show_calls = Arc::new(AtomicU64::new(0));

        let ctrl = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            initial,
            ExternallyHideableSink {
                visible: Arc::clone(&visible),
                show_calls: Arc::clone(&show_calls),
            },
        )
        .expect("spawn controller");

        // 1. Initial activity reveals the window.
        let ack1 = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 1,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: monitors.clone(),
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack1.outcome, OverlayActionOutcome::Clear);
        assert!(visible.load(Ordering::Acquire));
        assert_eq!(show_calls.load(Ordering::Acquire), 1);

        // 2. Simulate OS/Tauri hiding the native HWND externally (BUG-001: Vis=False).
        visible.store(false, Ordering::Release);

        // 3. Next heartbeat/activity MUST detect !is_window_visible() and re-call move_no_activate.
        let ack2 = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: 1,
            step_seq: 2,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen: false,
            timeout: Duration::from_millis(250),
        });
        assert_eq!(ack2.outcome, OverlayActionOutcome::Clear);
        assert!(visible.load(Ordering::Acquire));
        assert_eq!(show_calls.load(Ordering::Acquire), 2);
    }
}

#[cfg(test)]
#[test]
fn emergency_stop_does_not_wait_for_space_in_native_queue() {
    let (tx, rx) = mpsc::sync_channel(1);
    tx.try_send(NativeCommand::Shutdown).unwrap();
    let ctrl = CompanionOverlayController {
        enabled: Arc::new(AtomicBool::new(true)),
        stopped: Arc::new(AtomicBool::new(false)),
        generation: Arc::new(AtomicU64::new(1)),
        mode: Arc::new(Mutex::new(CompanionOverlayMode::Idle)),
        last_stop_source: Arc::new(Mutex::new(None)),
        tx,
        mono_origin: Instant::now(),
    };
    let (done, wait) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let ack = ctrl.request_emergency_stop(CompanionStopSource::HostTray);
        let _ = done.send((ack.outcome, ctrl.is_stopped()));
    });
    let result = wait.recv_timeout(Duration::from_millis(500));
    drop(rx);
    worker.join().unwrap();
    assert_eq!(result, Ok((OverlayActionOutcome::Failed, true)));
}

#[cfg(all(test, target_os = "windows"))]
mod win32_dwm_visibility_tests {
    use super::*;
    use std::sync::Once;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateSolidBrush, DeleteDC,
        DeleteObject, EndPaint, FillRect, GetDC, GetDIBits, InvalidateRect, ReleaseDC,
        SelectObject, UpdateWindow, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        PAINTSTRUCT, SRCCOPY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW,
        GetLayeredWindowAttributes, GetWindowDisplayAffinity, PeekMessageW, RegisterClassW,
        SetWindowPos, ShowWindow, TranslateMessage, WindowFromPoint, HWND_TOPMOST, LWA_ALPHA, MSG,
        PM_REMOVE, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE, WDA_NONE, WNDCLASSW,
        WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT,
        WS_POPUP,
    };

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmFlush() -> i32;
    }

    static REGISTER_TEST_CLASSES: Once = Once::new();

    const BG_COLORREF: u32 = 0x0044_1100; // RGB(0x00, 0x11, 0x44) deep blue
    const OVERLAY_COLORREF: u32 = 0x0000_55FF; // RGB(0xFF, 0x55, 0x00) vivid orange

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn solid_paint_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, GWLP_USERDATA, WM_ERASEBKGND, WM_PAINT,
        };
        if msg == WM_ERASEBKGND {
            return 1;
        }
        if msg == WM_PAINT {
            let mut ps: PAINTSTRUCT = std::mem::zeroed();
            let hdc = BeginPaint(hwnd, &mut ps);
            let color = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as u32;
            let brush = CreateSolidBrush(color);
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: 64,
                bottom: 64,
            };
            let _ = windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect(hwnd, &mut rc);
            FillRect(hdc, &rc, brush);
            DeleteObject(brush);
            EndPaint(hwnd, &ps);
            return 0;
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn ensure_test_window_class() -> Vec<u16> {
        let class_name = to_wide("AgenTeamCompanionDwmTestClass");
        REGISTER_TEST_CLASSES.call_once(|| unsafe {
            let wc = WNDCLASSW {
                style: 0,
                lpfnWndProc: Some(solid_paint_wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: std::ptr::null_mut(),
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class_name.as_ptr(),
            };
            let _ = RegisterClassW(&wc);
        });
        class_name
    }

    struct ScopedHwnd(HWND);
    impl Drop for ScopedHwnd {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = DestroyWindow(self.0);
                }
            }
        }
    }

    fn create_test_popup(ex_style: u32, x: i32, y: i32, w: i32, h: i32, color: u32) -> ScopedHwnd {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowLongPtrW, GWLP_USERDATA};
        let class_name = ensure_test_window_class();
        let hwnd = unsafe {
            CreateWindowExW(
                ex_style,
                class_name.as_ptr(),
                class_name.as_ptr(),
                WS_POPUP,
                x,
                y,
                w,
                h,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!hwnd.is_null(), "CreateWindowExW failed");
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, color as isize);
        }
        ScopedHwnd(hwnd)
    }

    fn pump_messages_and_flush(hwnd: HWND) {
        unsafe {
            let _ = InvalidateRect(hwnd, std::ptr::null(), 1);
            let _ = UpdateWindow(hwnd);
            let mut msg: MSG = std::mem::zeroed();
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = DwmFlush();
        }
        std::thread::sleep(Duration::from_millis(40));
        unsafe {
            let _ = DwmFlush();
        }
    }

    /// Capture a single physical screen pixel (R, G, B) via `GetDC(null)` + `BitBlt`.
    fn capture_screen_rgb(x: i32, y: i32) -> (u8, u8, u8) {
        unsafe {
            let screen_dc = GetDC(std::ptr::null_mut());
            assert!(!screen_dc.is_null(), "GetDC(null) failed");
            let mem_dc = CreateCompatibleDC(screen_dc);
            let bmp = CreateCompatibleBitmap(screen_dc, 1, 1);
            let old = SelectObject(mem_dc, bmp);
            let ok = BitBlt(mem_dc, 0, 0, 1, 1, screen_dc, x, y, SRCCOPY);
            assert!(ok != 0, "BitBlt failed");
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = 1;
            bmi.bmiHeader.biHeight = -1;
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut bgra = [0u8; 4];
            let lines = GetDIBits(
                mem_dc,
                bmp,
                0,
                1,
                bgra.as_mut_ptr() as *mut _,
                &mut bmi,
                DIB_RGB_COLORS,
            );
            SelectObject(mem_dc, old);
            DeleteObject(bmp);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            assert!(lines > 0, "GetDIBits failed");
            (bgra[2], bgra[1], bgra[0])
        }
    }

    #[test]
    fn win32_uninitialized_layered_window_fails_presentation_check_until_enforce_styles_initializes_alpha_and_wda_none() {
        let win = create_test_popup(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            -2000,
            -2000,
            64,
            64,
            OVERLAY_COLORREF,
        );

        let mut alpha: u8 = 99;
        let mut flags: u32 = 99;
        let has_attrs =
            unsafe { GetLayeredWindowAttributes(win.0, std::ptr::null_mut(), &mut alpha, &mut flags) };
        assert_eq!(
            has_attrs, 0,
            "fresh WS_EX_LAYERED HWND without SetLayeredWindowAttributes must have no layered attributes"
        );

        let raw_sink = Win32OverlaySink {
            hwnd_raw: win.0 as isize,
        };
        assert!(
            !raw_sink.verify_clickthrough_styles(),
            "uninitialized WS_EX_LAYERED HWND (alpha=0, flags=0) must FAIL presentation/clickthrough check"
        );

        raw_sink
            .enforce_styles()
            .expect("enforce_styles must initialize LWA_ALPHA=255 and WDA_NONE");

        let mut post_alpha: u8 = 0;
        let mut post_flags: u32 = 0;
        let post_ok = unsafe {
            GetLayeredWindowAttributes(
                win.0,
                std::ptr::null_mut(),
                &mut post_alpha,
                &mut post_flags,
            )
        };
        assert_ne!(post_ok, 0, "GetLayeredWindowAttributes must succeed after enforce_styles");
        assert_ne!(post_flags & LWA_ALPHA, 0, "LWA_ALPHA flag must be set");
        assert_eq!(post_alpha, 255, "layered alpha must be initialized to 255");

        let mut affinity: u32 = u32::MAX;
        let aff_ok = unsafe { GetWindowDisplayAffinity(win.0, &mut affinity) };
        if aff_ok != 0 {
            assert_eq!(
                affinity, WDA_NONE,
                "permanent WDA_EXCLUDEFROMCAPTURE must be removed (expected WDA_NONE=0)"
            );
        }
        assert!(
            raw_sink.verify_clickthrough_styles(),
            "post-enforce_styles HWND must pass presentation/clickthrough check"
        );
    }

    /// Move `backdrop` to the first candidate screen coordinate where it is
    /// genuinely topmost (not occluded by an unrelated system/QA topmost window).
    fn place_backdrop_unobstructed(backdrop: HWND, size: i32) -> Option<(i32, i32, RECT)> {
        let candidates = [
            (16, 16),
            (16, 140),
            (16, 280),
            (16, 420),
            (160, 16),
            (320, 16),
            (480, 16),
            (160, 160),
        ];
        for (x, y) in candidates {
            unsafe {
                ShowWindow(backdrop, SW_SHOWNOACTIVATE);
                SetWindowPos(
                    backdrop,
                    HWND_TOPMOST,
                    x,
                    y,
                    size,
                    size,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
            pump_messages_and_flush(backdrop);
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            unsafe {
                let _ = windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect(backdrop, &mut rc);
            }
            let cx = (rc.left + rc.right) / 2;
            let cy = (rc.top + rc.bottom) / 2;
            let hit = unsafe { WindowFromPoint(POINT { x: cx, y: cy }) };
            if hit == backdrop {
                return Some((x, y, rc));
            }
        }
        None
    }

    #[test]
    fn win32_dwm_physical_screen_pixels_visible_clickthrough_and_hidden_on_capture() {
        let size = 64;
        let backdrop = create_test_popup(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            16,
            16,
            size,
            size,
            BG_COLORREF,
        );
        let Some((x, y, bg_rect)) = place_backdrop_unobstructed(backdrop.0, size) else {
            eprintln!(
                "[dwm-test] headless/non-interactive session detected (backdrop could not become topmost at any candidate origin); skipping physical screen pixel assertions"
            );
            return;
        };
        let sample_x = (bg_rect.left + bg_rect.right) / 2;
        let sample_y = (bg_rect.top + bg_rect.bottom) / 2;
        let bg_rgb = capture_screen_rgb(sample_x, sample_y);
        eprintln!(
            "[dwm-test] backdrop rect=({},{},{},{}) sample=({},{}) backdrop={:?} bg_rgb={:?}",
            bg_rect.left, bg_rect.top, bg_rect.right, bg_rect.bottom,
            sample_x, sample_y, backdrop.0, bg_rgb
        );
        if bg_rgb == (0, 0, 0) {
            eprintln!(
                "[dwm-test] headless/non-interactive session detected (bg_rgb=(0,0,0)); skipping physical screen pixel assertions"
            );
            return;
        }
        assert!(
            bg_rgb.2 > 40 && bg_rgb.0 < 40,
            "expected deep-blue backdrop pixel at ({sample_x},{sample_y}), got {bg_rgb:?}"
        );

        let overlay = create_test_popup(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            x,
            y,
            size,
            size,
            OVERLAY_COLORREF,
        );
        // 0. Control proof: before SetLayeredWindowAttributes, WS_EX_LAYERED window is invisible to DWM!
        unsafe {
            SetWindowPos(
                overlay.0,
                HWND_TOPMOST,
                x,
                y,
                size,
                size,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
        pump_messages_and_flush(overlay.0);
        let uninit_rgb = capture_screen_rgb(sample_x, sample_y);
        eprintln!("[dwm-test] uninitialized WS_EX_LAYERED rgb={:?}", uninit_rgb);
        assert!(
            uninit_rgb.2 > 40 && uninit_rgb.0 < 40,
            "uninitialized WS_EX_LAYERED window must be invisible (showing backdrop), got {uninit_rgb:?}"
        );

        let mut sink = Win32OverlaySink::new(overlay.0 as isize).expect("Win32OverlaySink::new");
        sink.move_no_activate(PhysicalRect::new(x, y, size, size))
            .expect("move_no_activate");
        pump_messages_and_flush(overlay.0);

        // 1. Physical screen pixel must now show the vivid-orange overlay (DWM composited + not excluded).
        let shown_rgb = capture_screen_rgb(sample_x, sample_y);
        eprintln!("[dwm-test] post-enforce_styles rgb={:?}", shown_rgb);
        assert!(
            shown_rgb.0 > 180 && shown_rgb.2 < 60,
            "companion overlay must render visible orange pixels on physical screen, got {shown_rgb:?} (backdrop was {bg_rgb:?})"
        );

        // 2. Click-through verification: WindowFromPoint must pierce overlay and hit backdrop.
        let hit = unsafe { WindowFromPoint(POINT { x: sample_x, y: sample_y }) };
        eprintln!("[dwm-test] click-through WindowFromPoint={:?} overlay={:?} backdrop={:?}", hit, overlay.0, backdrop.0);
        assert_ne!(
            hit, overlay.0,
            "WindowFromPoint must pass through click-through companion overlay"
        );
        assert_eq!(
            hit, backdrop.0,
            "WindowFromPoint at ({sample_x},{sample_y}) must hit the underlying backdrop window"
        );

        // 3. Native hide (CaptureStart / EmergencyStop): pixels must immediately revert to backdrop.
        sink.hide_window().expect("hide_window");
        pump_messages_and_flush(backdrop.0);
        let hidden_rgb = capture_screen_rgb(sample_x, sample_y);
        eprintln!("[dwm-test] post-hide_window rgb={:?}", hidden_rgb);
        assert!(
            hidden_rgb.2 > 40 && hidden_rgb.0 < 40,
            "after hide_window(), physical screen pixels must revert to backdrop, got {hidden_rgb:?}"
        );
    }

    #[test]
    fn win32_real_webview2_transparent_corners_visible_center_clickthrough_and_hide() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let size = 96;
        let backdrop = create_test_popup(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            16,
            16,
            size,
            size,
            BG_COLORREF,
        );
        let Some((_x, _y, bg_rect)) = place_backdrop_unobstructed(backdrop.0, size) else {
            eprintln!(
                "[dwm-webview2-test] headless/non-interactive session detected (backdrop could not become topmost at any candidate origin); skipping real WebView2 physical pixel test"
            );
            return;
        };
        let bg_w = (bg_rect.right - bg_rect.left).max(size);
        let bg_h = (bg_rect.bottom - bg_rect.top).max(size);
        let corner_x = bg_rect.left + 8;
        let corner_y = bg_rect.top + 8;
        let center_x = bg_rect.left + bg_w / 2;
        let center_y = bg_rect.top + bg_h / 2;

        let bg_rgb = capture_screen_rgb(center_x, center_y);
        if bg_rgb == (0, 0, 0) {
            eprintln!(
                "[dwm-webview2-test] headless/non-interactive session detected (bg_rgb=(0,0,0)); skipping real WebView2 physical pixel test"
            );
            return;
        }
        assert!(
            bg_rgb.2 > 40 && bg_rgb.0 < 40,
            "expected deep-blue backdrop at ({center_x},{center_y}), got {bg_rgb:?}"
        );

        // Local loopback HTTP server serving a transparent HTML page with an
        // opaque vivid-orange center square and 24px fully transparent border.
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test server");
        let port = listener.local_addr().expect("local_addr").port();
        let stop_server = Arc::new(AtomicBool::new(false));
        let stop_server_thread = Arc::clone(&stop_server);
        let _ = listener.set_nonblocking(true);
        let server_handle = std::thread::spawn(move || {
            let html = concat!(
                "<!doctype html><html><head><meta charset='utf-8'><style>",
                "html,body{margin:0;padding:0;width:100vw;height:100vh;background:rgba(0,0,0,0)!important;overflow:hidden;}",
                "#c{position:fixed;left:24px;top:24px;right:24px;bottom:24px;background:#ff5500;}",
                "</style></head><body><div id='c'></div></body></html>"
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                html.len(),
                html
            );
            while !stop_server_thread.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut buf = [0u8; 1024];
                        let _ = stream.read(&mut buf);
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let udf_dir = tempfile::tempdir().expect("isolated WebView2 UDF tempdir");
        let udf_path = udf_dir.path().to_path_buf();
        let loaded = Arc::new(AtomicBool::new(false));
        let loaded_for_cb = Arc::clone(&loaded);
        let outcome: Arc<Mutex<Result<(), String>>> = Arc::new(Mutex::new(Err(
            "real WebView2 verification did not complete".to_string(),
        )));
        let outcome_for_setup = Arc::clone(&outcome);
        let backdrop_raw = backdrop.0 as isize;
        let target_rect = PhysicalRect::new(bg_rect.left, bg_rect.top, bg_w, bg_h);

        let url = tauri::Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid test url");
        let app = tauri::Builder::<tauri::Wry>::new()
            .any_thread()
            .setup(move |app| {
                let win = WebviewWindowBuilder::new(
                    app,
                    "companion-overlay-webview2-test",
                    WebviewUrl::External(url),
                )
                .title("Companion WebView2 Test")
                .inner_size(f64::from(size), f64::from(size))
                .transparent(true)
                .decorations(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .resizable(false)
                .shadow(false)
                .focused(false)
                .visible(false)
                .scroll_bar_style(crate::webview_policy::scroll_bar_style())
                .data_directory(udf_path)
                .on_page_load(move |_w, payload| {
                    if matches!(payload.event(), PageLoadEvent::Finished) {
                        loaded_for_cb.store(true, Ordering::Release);
                    }
                })
                .build()
                .map_err(|e| format!("build real WebView2 test window failed: {e}"))?;

                win.set_ignore_cursor_events(true)
                    .map_err(|e| format!("set_ignore_cursor_events failed: {e}"))?;
                prime_companion_overlay_window_windows(&win)?;
                let hwnd_raw = win
                    .hwnd()
                    .map_err(|e| format!("read WebView2 HWND failed: {e}"))?
                    .0 as isize;

                let app_handle = app.handle().clone();
                let loaded_wait = Arc::clone(&loaded);
                let outcome_worker = Arc::clone(&outcome_for_setup);
                std::thread::spawn(move || {
                    let res = (|| -> Result<(), String> {
                        let mut sink = Win32OverlaySink::new(hwnd_raw)?;
                        sink.move_no_activate(target_rect)?;

                        // Wait for WebView2 initial page load + DComp frame commit.
                        let deadline = Instant::now() + Duration::from_secs(10);
                        while !loaded_wait.load(Ordering::Acquire) && Instant::now() < deadline {
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        if !loaded_wait.load(Ordering::Acquire) {
                            return Err("timed out waiting for WebView2 PageLoadEvent::Finished".to_string());
                        }
                        // Allow WebView2 compositor a few frames to present.
                        let mut corner_rgb = (0u8, 0u8, 0u8);
                        let mut center_rgb = (0u8, 0u8, 0u8);
                        let paint_deadline = Instant::now() + Duration::from_secs(4);
                        while Instant::now() < paint_deadline {
                            unsafe {
                                let _ = DwmFlush();
                            }
                            std::thread::sleep(Duration::from_millis(80));
                            corner_rgb = capture_screen_rgb(corner_x, corner_y);
                            center_rgb = capture_screen_rgb(center_x, center_y);
                            if center_rgb.0 > 180 && center_rgb.2 < 60 {
                                break;
                            }
                        }

                        let hit_center = unsafe {
                            WindowFromPoint(POINT {
                                x: center_x,
                                y: center_y,
                            })
                        } as isize;

                        sink.hide_window()?;
                        unsafe {
                            let _ = DwmFlush();
                        }
                        std::thread::sleep(Duration::from_millis(100));
                        unsafe {
                            let _ = DwmFlush();
                        }
                        let hidden_center_rgb = capture_screen_rgb(center_x, center_y);

                        eprintln!(
                            "[dwm-webview2-test] bg_rgb={bg_rgb:?} corner_rgb={corner_rgb:?} center_rgb={center_rgb:?} hit_center={hit_center:#x} backdrop={backdrop_raw:#x} overlay={hwnd_raw:#x} hidden_center_rgb={hidden_center_rgb:?}"
                        );

                        if !(corner_rgb.2 > 40 && corner_rgb.0 < 40) {
                            return Err(format!(
                                "WebView2 transparent corner leaked opaque background: expected deep-blue backdrop near {bg_rgb:?}, got {corner_rgb:?}"
                            ));
                        }
                        if !(center_rgb.0 > 180 && center_rgb.1 >= 40 && center_rgb.1 <= 140 && center_rgb.2 < 60) {
                            return Err(format!(
                                "WebView2 center square was not visible on physical screen: expected orange (~255,85,0), got {center_rgb:?}"
                            ));
                        }
                        if hit_center != backdrop_raw {
                            return Err(format!(
                                "WebView2 child/top window intercepted click-through: WindowFromPoint={hit_center:#x}, expected backdrop={backdrop_raw:#x} (overlay={hwnd_raw:#x})"
                            ));
                        }
                        if !(hidden_center_rgb.2 > 40 && hidden_center_rgb.0 < 40) {
                            return Err(format!(
                                "WebView2 overlay did not hide cleanly on hide_window(): expected backdrop near {bg_rgb:?}, got {hidden_center_rgb:?}"
                            ));
                        }
                        Ok(())
                    })();

                    if let Ok(mut guard) = outcome_worker.lock() {
                        *guard = res;
                    }
                    let _ = app_handle.run_on_main_thread({
                        let h = app_handle.clone();
                        move || {
                            if let Some(w) = h.get_webview_window("companion-overlay-webview2-test") {
                                let _ = w.destroy();
                            }
                            h.exit(0);
                        }
                    });
                });

                Ok(())
            })
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build tauri test app");

        let _ = app.run_return(|_, _| {});
        stop_server.store(true, Ordering::Release);
        let _ = server_handle.join();

        let final_res = outcome.lock().expect("outcome lock").clone();
        assert!(
            final_res.is_ok(),
            "Real WebView2 physical DWM verification failed: {}",
            final_res.unwrap_err()
        );
    }
}
