//! ISS-038 Wave 1B-2: Production runtime coordinator for the desktop companion
//! overlay and single-authority emergency stop.
//!
//! Responsibilities:
//! - Lazily creates the least-privilege, click-through `companion-overlay`
//!   window on demand only when desktop control activity (`cuse` or managed
//!   desktop driver) starts — zero resident window overhead when idle.
//! - Drives five-state visual snapshots (`observing`, `acting`, `handover`,
//!   `emergency_stopped`, `hidden`) over `companion-overlay:state`.
//! - Coordinates capture avoidance (`capture_start` -> native hide,
//!   `capture_end` -> restore) and smooth 12s idle wind-down (cancelled if
//!   another desktop step arrives in the meantime).
//! - Enforces fail-closed emergency stop from Host Tray, Host Main UI, or
//!   session-scoped Global Emergency Hotkey (`CmdOrCtrl+Alt+Shift+Escape`).

use crate::companion_overlay::{
    self, AvoidanceRequest, CompanionOverlayConfig, CompanionOverlayController,
    CompanionOverlayMode, CompanionStopSource, CompanionVisualSnapshot, HeadlessOverlaySink,
    OverlayActionOutcome, DEFAULT_AVOIDANCE_MARGIN_PX,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Runtime};

/// Default settle delay before hiding the companion overlay after a desktop
/// control step finishes, preventing flicker across consecutive steps.
pub const DEFAULT_IDLE_HIDE_DELAY: Duration = Duration::from_secs(12);

/// Activity phase reported by Sidecar (`cuse` bridge) or managed desktop control.
/// Strictly zero plaintext, window titles, keystrokes, or screenshots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopControlActivityPhase {
    Observing,
    Acting,
    Handover,
    CaptureStart,
    CaptureEnd,
    Idle,
}

/// Visual/runtime phase exposed to status queries and the companion overlay UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopControlPhase {
    Hidden,
    Idle,
    Observing,
    Acting,
    Handover,
    EmergencyStopped,
}

impl DesktopControlPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hidden => "hidden",
            Self::Idle => "idle",
            Self::Observing => "observing",
            Self::Acting => "acting",
            Self::Handover => "handover",
            Self::EmergencyStopped => "emergency_stopped",
        }
    }

    pub fn to_overlay_mode(self) -> CompanionOverlayMode {
        match self {
            Self::Hidden => CompanionOverlayMode::Hidden,
            Self::Idle => CompanionOverlayMode::Idle,
            Self::Observing | Self::Acting => CompanionOverlayMode::Working,
            Self::Handover | Self::EmergencyStopped => CompanionOverlayMode::Paused,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopControlActivityRequest {
    pub phase: DesktopControlActivityPhase,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub subcommand: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopControlActivityResponse {
    pub ok: bool,
    pub allowed: bool,
    pub emergency_stopped: bool,
    pub generation: u64,
    pub mode: CompanionOverlayMode,
    pub phase: DesktopControlPhase,
    pub overlay_active: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopControlStatus {
    pub ok: bool,
    pub emergency_stopped: bool,
    pub generation: u64,
    pub mode: CompanionOverlayMode,
    pub phase: DesktopControlPhase,
    pub overlay_active: bool,
    pub last_stop_source: Option<CompanionStopSource>,
}

struct CoordinatorInner {
    controller: Option<CompanionOverlayController>,
    initializing: bool,
    shutting_down: bool,
    phase: DesktopControlPhase,
    emergency_stopped: bool,
    generation: u64,
    step_seq: u64,
    idle_hide_seq: u64,
    last_stop_source: Option<CompanionStopSource>,
    last_snapshot: Option<CompanionVisualSnapshot>,
    hotkey_active: bool,
}

impl Default for CoordinatorInner {
    fn default() -> Self {
        Self {
            controller: None,
            initializing: false,
            shutting_down: false,
            phase: DesktopControlPhase::Hidden,
            emergency_stopped: false,
            generation: 1,
            step_seq: 0,
            idle_hide_seq: 0,
            last_stop_source: None,
            last_snapshot: None,
            hotkey_active: false,
        }
    }
}

/// Process-wide desktop control & companion overlay runtime coordinator.
#[derive(Clone)]
pub struct DesktopControlCoordinator {
    inner: Arc<Mutex<CoordinatorInner>>,
    init_cv: Arc<Condvar>,
    idle_hide_delay: Duration,
}

impl Default for DesktopControlCoordinator {
    fn default() -> Self {
        Self::new(DEFAULT_IDLE_HIDE_DELAY)
    }
}

static GLOBAL_COORDINATOR: OnceLock<DesktopControlCoordinator> = OnceLock::new();

/// Register the shared coordinator instance for management API and tray access.
pub fn set_global_coordinator(coordinator: DesktopControlCoordinator) {
    let _ = GLOBAL_COORDINATOR.set(coordinator);
}

/// Access the shared coordinator instance (falls back to a lazy default in tests).
pub fn global_coordinator() -> &'static DesktopControlCoordinator {
    GLOBAL_COORDINATOR.get_or_init(DesktopControlCoordinator::default)
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl DesktopControlCoordinator {
    pub fn new(idle_hide_delay: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(CoordinatorInner::default())),
            init_cv: Arc::new(Condvar::new()),
            idle_hide_delay,
        }
    }

    /// Single source of truth for whether the companion overlay is currently
    /// active/visible (DEF-022: always `false` when emergency-stopped or hidden).
    fn is_overlay_active(inner: &CoordinatorInner) -> bool {
        inner.controller.is_some()
            && !inner.emergency_stopped
            && !inner.shutting_down
            && inner.phase != DesktopControlPhase::Hidden
    }

    /// Lazily initialize the native overlay controller (and Tauri window when
    /// `app` is present) WITHOUT holding `self.inner.lock()` across any main-thread
    /// roundtrip (`build_and_prime_companion_overlay_on_main_thread`).
    ///
    /// Uses single-flight `initializing` coordination + post-init `emergency_stopped`
    /// re-check so concurrent tray/hotkey emergency stops can never deadlock or
    /// be overwritten by an in-flight initialization (P0-1).
    fn ensure_controller_unlocked<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        initial_snapshot: CompanionVisualSnapshot,
    ) -> Result<(), String> {
        // 1. Acquire single-flight initialization slot under short lock.
        {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "desktop control coordinator lock poisoned".to_string())?;
            while inner.initializing {
                let (guard, timeout_res) = self
                    .init_cv
                    .wait_timeout(inner, Duration::from_secs(3))
                    .map_err(|_| "desktop control coordinator condvar poisoned".to_string())?;
                inner = guard;
                if timeout_res.timed_out() {
                    return Err(
                        "timed out waiting for concurrent companion overlay initialization"
                            .to_string(),
                    );
                }
            }
            if inner.emergency_stopped || inner.shutting_down || inner.controller.is_some() {
                return Ok(());
            }
            inner.initializing = true;
        }

        // 2. Perform all main-thread window creation, WebView2 visibility priming,
        //    and native controller spawn strictly OUTSIDE `self.inner.lock()`.
        let build_result = (|| -> Result<(CompanionOverlayController, companion_overlay::PhysicalRect), String> {
            let (dock, _monitors, _bounds) = companion_overlay::primary_monitor_dock_layout();
            let config = CompanionOverlayConfig { enabled: true };

            if let Some(app_handle) = app {
                let maybe_hwnd = companion_overlay::build_and_prime_companion_overlay_on_main_thread(
                    app_handle,
                    config,
                    Some(initial_snapshot),
                )?;

                #[cfg(target_os = "windows")]
                if let Some(hwnd_raw) = maybe_hwnd {
                    let sink = companion_overlay::Win32OverlaySink::new(hwnd_raw)?;
                    let ctrl = CompanionOverlayController::spawn(config, dock, sink)?;
                    return Ok((ctrl, dock));
                }

                #[cfg(not(target_os = "windows"))]
                let _ = maybe_hwnd;
            }

            let ctrl =
                CompanionOverlayController::spawn(config, dock, HeadlessOverlaySink::default())?;
            Ok((ctrl, dock))
        })();

        // 3. Re-lock, clear single-flight flag, notify waiters, and install ONLY
        //    if emergency_stopped did not land during initialization.
        let mut destroy_window_due_to_stop = false;
        let install_result = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "desktop control coordinator lock poisoned".to_string())?;
            inner.initializing = false;
            self.init_cv.notify_all();

            match build_result {
                Ok((ctrl, dock)) => {
                    if inner.emergency_stopped || inner.shutting_down {
                        // Drop `ctrl` immediately (native thread shuts down without showing)
                        // and destroy the hidden window outside the lock.
                        drop(ctrl);
                        destroy_window_due_to_stop = true;
                        Ok(())
                    } else if inner.controller.is_none() {
                        inner.generation = ctrl.current_generation();
                        inner.controller = Some(ctrl);
                        crate::ulog_info!(
                            "[desktop_control_runtime] companion overlay initialized (dock={}x{} @ {},{})",
                            dock.width,
                            dock.height,
                            dock.x,
                            dock.y
                        );
                        Ok(())
                    } else {
                        drop(ctrl);
                        Ok(())
                    }
                }
                Err(err) => Err(err),
            }
        };

        if destroy_window_due_to_stop {
            if let Some(app_handle) = app {
                companion_overlay::destroy_companion_overlay_window(app_handle);
            }
        }

        install_result
    }

    fn build_snapshot(
        phase: DesktopControlPhase,
        generation: u64,
        layout_version: u64,
    ) -> CompanionVisualSnapshot {
        CompanionVisualSnapshot {
            mode: phase.to_overlay_mode(),
            phase: Some(phase.as_str().to_string()),
            generation,
            layout_version,
            updated_at_ms: now_unix_ms(),
        }
    }

    fn emit_snapshot<R: Runtime>(app: Option<&AppHandle<R>>, snapshot: &CompanionVisualSnapshot) {
        if let Some(app_handle) = app {
            let _ = companion_overlay::emit_visual_snapshot(app_handle, snapshot);
        }
    }

    fn send_avoid_or_hide(
        inner: &mut CoordinatorInner,
        force_hide_for_fullscreen: bool,
    ) -> Option<companion_overlay::OverlayActionAck> {
        let ctrl = inner.controller.as_ref()?;
        let (_, monitors, bounds) = companion_overlay::primary_monitor_dock_layout();
        inner.step_seq = inner.step_seq.saturating_add(1);
        let gen = ctrl.current_generation();
        inner.generation = gen;
        let ack = ctrl.request_avoid_or_hide(AvoidanceRequest {
            generation: gen,
            step_seq: inner.step_seq,
            layout_version: 1,
            target_rect: None,
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors,
            virtual_bounds: bounds,
            force_hide_for_fullscreen,
            timeout: Duration::from_millis(120),
        });
        if ack.outcome == OverlayActionOutcome::Failed {
            crate::ulog_warn!(
                "[desktop_control_runtime] companion overlay avoid_or_hide failed: hide_reason={:?} force_hide={}",
                ack.hide_reason,
                force_hide_for_fullscreen
            );
        }
        Some(ack)
    }

    /// Report a desktop control activity transition from Sidecar (`cuse`) or
    /// managed desktop control. Fail-closed when emergency-stopped.
    pub fn report_activity<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        req: DesktopControlActivityRequest,
    ) -> DesktopControlActivityResponse {
        // P0-1: For active phases that may lazily construct the overlay window
        // (including CaptureEnd when a session opens with a capture step),
        // check initialization need under a short lock and run main-thread window
        // creation strictly OUTSIDE `self.inner.lock()` to eliminate AB-BA deadlocks.
        if matches!(
            req.phase,
            DesktopControlActivityPhase::Observing
                | DesktopControlActivityPhase::Acting
                | DesktopControlActivityPhase::Handover
                | DesktopControlActivityPhase::CaptureEnd
        ) {
            let initial_phase = match req.phase {
                DesktopControlActivityPhase::Observing => DesktopControlPhase::Observing,
                DesktopControlActivityPhase::Acting => DesktopControlPhase::Acting,
                DesktopControlActivityPhase::Handover => DesktopControlPhase::Handover,
                _ => DesktopControlPhase::Observing,
            };
            let pre_check = {
                let Ok(inner) = self.inner.lock() else {
                    return DesktopControlActivityResponse {
                        ok: false,
                        allowed: false,
                        emergency_stopped: true,
                        generation: 0,
                        mode: CompanionOverlayMode::Paused,
                        phase: DesktopControlPhase::EmergencyStopped,
                        overlay_active: false,
                    };
                };
                if inner.emergency_stopped || inner.shutting_down {
                    return DesktopControlActivityResponse {
                        ok: true,
                        allowed: false,
                        emergency_stopped: inner.emergency_stopped,
                        generation: inner.generation,
                        mode: if inner.emergency_stopped {
                            CompanionOverlayMode::Paused
                        } else {
                            CompanionOverlayMode::Hidden
                        },
                        phase: if inner.emergency_stopped {
                            DesktopControlPhase::EmergencyStopped
                        } else {
                            DesktopControlPhase::Hidden
                        },
                        overlay_active: false,
                    };
                }
                (inner.controller.is_none(), inner.generation)
            };

            if pre_check.0 {
                let initial_snap = Self::build_snapshot(initial_phase, pre_check.1, 1);
                if let Err(err) = self.ensure_controller_unlocked(app, initial_snap) {
                    crate::ulog_warn!(
                        "[desktop_control_runtime] companion overlay init degraded: {err}"
                    );
                }
            }
        }

        let mut schedule_idle_seq: Option<u64> = None;
        let mut register_hotkey = false;
        let mut snapshot_to_emit: Option<CompanionVisualSnapshot> = None;

        let response = {
            let Ok(mut inner) = self.inner.lock() else {
                return DesktopControlActivityResponse {
                    ok: false,
                    allowed: false,
                    emergency_stopped: true,
                    generation: 0,
                    mode: CompanionOverlayMode::Paused,
                    phase: DesktopControlPhase::EmergencyStopped,
                    overlay_active: false,
                };
            };

            if inner.emergency_stopped || inner.shutting_down {
                return DesktopControlActivityResponse {
                    ok: true,
                    allowed: false,
                    emergency_stopped: inner.emergency_stopped,
                    generation: inner.generation,
                    mode: if inner.emergency_stopped {
                        CompanionOverlayMode::Paused
                    } else {
                        CompanionOverlayMode::Hidden
                    },
                    phase: if inner.emergency_stopped {
                        DesktopControlPhase::EmergencyStopped
                    } else {
                        DesktopControlPhase::Hidden
                    },
                    overlay_active: false,
                };
            }

            let prev_phase = inner.phase;
            let mut action_ack: Option<companion_overlay::OverlayActionAck> = None;

            match req.phase {
                DesktopControlActivityPhase::Observing
                | DesktopControlActivityPhase::Acting
                | DesktopControlActivityPhase::Handover => {
                    inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
                    let target_phase = match req.phase {
                        DesktopControlActivityPhase::Observing => DesktopControlPhase::Observing,
                        DesktopControlActivityPhase::Acting => DesktopControlPhase::Acting,
                        DesktopControlActivityPhase::Handover => DesktopControlPhase::Handover,
                        _ => DesktopControlPhase::Observing,
                    };

                    action_ack = Self::send_avoid_or_hide(&mut inner, false);

                    inner.phase = target_phase;
                    if !inner.hotkey_active {
                        inner.hotkey_active = true;
                        register_hotkey = true;
                    }
                    let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
                    inner.last_snapshot = Some(snap.clone());
                    snapshot_to_emit = Some(snap);
                }
                DesktopControlActivityPhase::CaptureStart => {
                    inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
                    action_ack = Self::send_avoid_or_hide(&mut inner, true);
                    inner.phase = DesktopControlPhase::Hidden;
                    let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
                    inner.last_snapshot = Some(snap.clone());
                    snapshot_to_emit = Some(snap);
                }
                DesktopControlActivityPhase::CaptureEnd => {
                    inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
                    action_ack = Self::send_avoid_or_hide(&mut inner, false);
                    inner.phase = DesktopControlPhase::Observing;
                    if !inner.hotkey_active {
                        inner.hotkey_active = true;
                        register_hotkey = true;
                    }
                    let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
                    inner.last_snapshot = Some(snap.clone());
                    snapshot_to_emit = Some(snap);
                }
                DesktopControlActivityPhase::Idle => {
                    inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
                    schedule_idle_seq = Some(inner.idle_hide_seq);
                    if inner.controller.is_some() {
                        inner.phase = DesktopControlPhase::Idle;
                        let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
                        inner.last_snapshot = Some(snap.clone());
                        snapshot_to_emit = Some(snap);
                    }
                }
            }

            let overlay_active = Self::is_overlay_active(&inner);
            if prev_phase != inner.phase || register_hotkey {
                crate::ulog_info!(
                    "[desktop_control_runtime] companion transition ({} -> {}, subcommand={}, outcome={:?}, overlay_active={}, hotkey_rearmed={})",
                    prev_phase.as_str(),
                    inner.phase.as_str(),
                    req.subcommand.as_deref().unwrap_or("unknown"),
                    action_ack.map(|a| a.outcome),
                    overlay_active,
                    register_hotkey
                );
            }

            DesktopControlActivityResponse {
                ok: true,
                allowed: true,
                emergency_stopped: false,
                generation: inner.generation,
                mode: inner.phase.to_overlay_mode(),
                phase: inner.phase,
                overlay_active,
            }
        };

        if register_hotkey {
            if let Some(app_handle) = app {
                crate::global_shortcut::register_desktop_emergency_stop_shortcut(app_handle);
            }
        }
        if let Some(snap) = snapshot_to_emit.as_ref() {
            Self::emit_snapshot(app, snap);
        }
        if let Some(expected_seq) = schedule_idle_seq {
            self.spawn_idle_hide_timer(app.cloned(), expected_seq);
        }

        response
    }

    fn spawn_idle_hide_timer<R: Runtime>(&self, app: Option<AppHandle<R>>, expected_seq: u64) {
        let coordinator = self.clone();
        let delay = self.idle_hide_delay;
        std::thread::spawn(move || {
            if !delay.is_zero() {
                std::thread::sleep(delay);
            }
            coordinator.hide_if_idle_seq_matches(app.as_ref(), expected_seq);
        });
    }

    pub fn hide_if_idle_seq_matches<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        expected_seq: u64,
    ) -> bool {
        let mut unregister_hotkey = false;
        let snapshot_to_emit = {
            let Ok(mut inner) = self.inner.lock() else {
                return false;
            };
            if inner.idle_hide_seq != expected_seq
                || inner.emergency_stopped
                || inner.shutting_down
            {
                return false;
            }
            let _ = Self::send_avoid_or_hide(&mut inner, true);
            inner.phase = DesktopControlPhase::Hidden;
            if inner.hotkey_active {
                inner.hotkey_active = false;
                unregister_hotkey = true;
            }
            crate::ulog_info!(
                "[desktop_control_runtime] companion hidden after idle (seq={}, hotkey_unregistered={})",
                expected_seq,
                unregister_hotkey
            );
            let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
            inner.last_snapshot = Some(snap.clone());
            snap
        };

        if unregister_hotkey {
            if let Some(app_handle) = app {
                crate::global_shortcut::unregister_desktop_emergency_stop_shortcut(app_handle);
            }
        }
        Self::emit_snapshot(app, &snapshot_to_emit);
        true
    }

    /// Trigger non-blocking single-authority emergency stop.
    pub fn emergency_stop<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
        source: CompanionStopSource,
    ) -> DesktopControlStatus {
        let mut unregister_hotkey = false;
        let (status, snapshot) = {
            let Ok(mut inner) = self.inner.lock() else {
                return DesktopControlStatus {
                    ok: false,
                    emergency_stopped: true,
                    generation: 0,
                    mode: CompanionOverlayMode::Paused,
                    phase: DesktopControlPhase::EmergencyStopped,
                    overlay_active: false,
                    last_stop_source: Some(source),
                };
            };

            inner.emergency_stopped = true;
            inner.last_stop_source = Some(source);
            inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
            inner.phase = DesktopControlPhase::EmergencyStopped;

            if let Some(ctrl) = inner.controller.as_ref() {
                let ack = ctrl.request_emergency_stop(source);
                inner.generation = ack.generation;
                if ack.outcome == OverlayActionOutcome::Failed {
                    crate::ulog_warn!(
                        "[desktop_control_runtime] emergency stop native hide failed; latched stopped"
                    );
                }
            } else {
                inner.generation = inner.generation.saturating_add(1);
            }

            if inner.hotkey_active {
                inner.hotkey_active = false;
                unregister_hotkey = true;
            }
            crate::ulog_info!(
                "[desktop_control_runtime] emergency stop latched (source={:?}, generation={}, hotkey_unregistered={})",
                source,
                inner.generation,
                unregister_hotkey
            );

            let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
            inner.last_snapshot = Some(snap.clone());

            let status = DesktopControlStatus {
                ok: true,
                emergency_stopped: true,
                generation: inner.generation,
                mode: inner.phase.to_overlay_mode(),
                phase: inner.phase,
                overlay_active: Self::is_overlay_active(&inner),
                last_stop_source: inner.last_stop_source,
            };
            (status, snap)
        };

        if unregister_hotkey {
            if let Some(app_handle) = app {
                crate::global_shortcut::unregister_desktop_emergency_stop_shortcut(app_handle);
            }
        }
        if let Some(app_handle) = app {
            crate::tray::sync_desktop_control_tray_state(app_handle, true);
        }
        Self::emit_snapshot(app, &snapshot);
        status
    }

    /// Clear the emergency-stop lock after explicit user confirmation.
    pub fn resume_after_stop<R: Runtime>(
        &self,
        app: Option<&AppHandle<R>>,
    ) -> DesktopControlStatus {
        let (status, snapshot) = {
            let Ok(mut inner) = self.inner.lock() else {
                return DesktopControlStatus {
                    ok: false,
                    emergency_stopped: true,
                    generation: 0,
                    mode: CompanionOverlayMode::Paused,
                    phase: DesktopControlPhase::EmergencyStopped,
                    overlay_active: false,
                    last_stop_source: None,
                };
            };

            inner.emergency_stopped = false;
            if let Some(ctrl) = inner.controller.as_ref() {
                if let Ok(gen) = ctrl.resume_after_stop() {
                    inner.generation = gen;
                }
            }
            inner.phase = DesktopControlPhase::Hidden;
            crate::ulog_info!(
                "[desktop_control_runtime] emergency stop cleared (generation={})",
                inner.generation
            );
            let snap = Self::build_snapshot(inner.phase, inner.generation, 1);
            inner.last_snapshot = Some(snap.clone());

            let status = DesktopControlStatus {
                ok: true,
                emergency_stopped: false,
                generation: inner.generation,
                mode: inner.phase.to_overlay_mode(),
                phase: inner.phase,
                overlay_active: false,
                last_stop_source: inner.last_stop_source,
            };
            (status, snap)
        };

        if let Some(app_handle) = app {
            crate::tray::sync_desktop_control_tray_state(app_handle, false);
        }
        Self::emit_snapshot(app, &snapshot);
        status
    }

    pub fn status(&self) -> DesktopControlStatus {
        let Ok(inner) = self.inner.lock() else {
            return DesktopControlStatus {
                ok: false,
                emergency_stopped: true,
                generation: 0,
                mode: CompanionOverlayMode::Paused,
                phase: DesktopControlPhase::EmergencyStopped,
                overlay_active: false,
                last_stop_source: None,
            };
        };
        DesktopControlStatus {
            ok: true,
            emergency_stopped: inner.emergency_stopped,
            generation: inner.generation,
            mode: inner.phase.to_overlay_mode(),
            phase: inner.phase,
            overlay_active: Self::is_overlay_active(&inner),
            last_stop_source: inner.last_stop_source,
        }
    }

    pub fn last_snapshot(&self) -> Option<CompanionVisualSnapshot> {
        self.inner
            .lock()
            .ok()
            .and_then(|inner| inner.last_snapshot.clone())
    }

    /// Cleanly shut down the companion overlay window and native thread on app exit.
    pub fn shutdown<R: Runtime>(&self, app: Option<&AppHandle<R>>) {
        let unregister_hotkey = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.shutting_down = true;
            inner.idle_hide_seq = inner.idle_hide_seq.saturating_add(1);
            inner.phase = DesktopControlPhase::Hidden;
            let had_hotkey = inner.hotkey_active;
            inner.hotkey_active = false;
            // Dropping CompanionOverlayController sends NativeCommand::Shutdown
            // so the dedicated native thread exits cleanly.
            inner.controller = None;
            self.init_cv.notify_all();
            had_hotkey
        };

        if let Some(app_handle) = app {
            if unregister_hotkey {
                crate::global_shortcut::unregister_desktop_emergency_stop_shortcut(app_handle);
            }
            companion_overlay::destroy_companion_overlay_window(app_handle);
        }
    }
}

/// Main-window command: read current desktop control & emergency-stop status.
/// Only reachable from windows granted the default capability (`main`);
/// `companion-overlay` has zero command permissions.
#[tauri::command]
pub fn cmd_desktop_control_status() -> DesktopControlStatus {
    global_coordinator().status()
}

/// Main-window command: trigger single-authority emergency stop from Host Main UI.
#[tauri::command]
pub fn cmd_desktop_control_emergency_stop(app: AppHandle) -> DesktopControlStatus {
    global_coordinator().emergency_stop(Some(&app), CompanionStopSource::HostMainUi)
}

/// Main-window command: explicitly resume desktop control after an emergency stop.
#[tauri::command]
pub fn cmd_desktop_control_resume(app: AppHandle) -> DesktopControlStatus {
    global_coordinator().resume_after_stop(Some(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(phase: DesktopControlActivityPhase) -> DesktopControlActivityRequest {
        DesktopControlActivityRequest {
            phase,
            session_id: Some("sess-1".to_string()),
            tool_name: Some("Bash".to_string()),
            subcommand: Some("click".to_string()),
        }
    }

    #[test]
    fn coordinator_starts_hidden_with_no_resident_controller() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(50));
        let st = coord.status();
        assert!(st.ok);
        assert!(!st.overlay_active);
        assert!(!st.emergency_stopped);
        assert_eq!(st.phase, DesktopControlPhase::Hidden);
        assert_eq!(st.mode, CompanionOverlayMode::Hidden);
    }

    #[test]
    fn activity_lazily_activates_overlay_and_transitions_through_capture_and_idle() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(40));

        let obs = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Observing));
        assert!(obs.ok && obs.allowed && obs.overlay_active);
        assert_eq!(obs.phase, DesktopControlPhase::Observing);
        assert_eq!(obs.mode, CompanionOverlayMode::Working);
        assert_eq!(
            coord.last_snapshot().and_then(|s| s.phase),
            Some("observing".to_string())
        );

        let act = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));
        assert!(act.ok && act.allowed && act.overlay_active);
        assert_eq!(act.phase, DesktopControlPhase::Acting);

        let cap = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::CaptureStart));
        assert!(cap.ok && cap.allowed);
        assert_eq!(cap.phase, DesktopControlPhase::Hidden);
        assert_eq!(cap.mode, CompanionOverlayMode::Hidden);

        let cap_end = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::CaptureEnd));
        assert!(cap_end.ok && cap_end.allowed && cap_end.overlay_active);
        assert_eq!(cap_end.phase, DesktopControlPhase::Observing);

        // Idle schedules wind-down hide; after delay, phase settles to Hidden.
        let idle = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Idle));
        assert!(idle.ok && idle.allowed);
        assert_eq!(idle.phase, DesktopControlPhase::Idle);
        std::thread::sleep(Duration::from_millis(120));
        let after = coord.status();
        assert_eq!(after.phase, DesktopControlPhase::Hidden);
        assert!(!after.overlay_active);
    }

    #[test]
    fn consecutive_activity_cancels_pending_idle_hide_without_flicker() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(60));
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Observing));
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Idle));
        std::thread::sleep(Duration::from_millis(20));
        // New step arrives before 60ms wind-down expires.
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));
        std::thread::sleep(Duration::from_millis(80));
        // Must still be active in Acting, NOT hidden by the stale timer.
        let st = coord.status();
        assert_eq!(st.phase, DesktopControlPhase::Acting);
        assert!(st.overlay_active);
    }

    #[test]
    fn emergency_stop_blocks_subsequent_activity_fail_closed_until_resumed() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(50));
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));

        let stopped = coord.emergency_stop::<tauri::Wry>(None, CompanionStopSource::HostTray);
        assert!(stopped.emergency_stopped);
        assert!(!stopped.overlay_active, "DEF-022: overlay_active must be false when emergency-stopped");
        assert!(!coord.status().overlay_active, "DEF-022: status().overlay_active must be false when emergency-stopped");
        assert_eq!(stopped.phase, DesktopControlPhase::EmergencyStopped);
        assert_eq!(stopped.mode, CompanionOverlayMode::Paused);
        assert_eq!(stopped.last_stop_source, Some(CompanionStopSource::HostTray));

        // Subsequent activity MUST be rejected fail-closed (`allowed = false`, `overlay_active = false`).
        let blocked = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));
        assert!(blocked.ok);
        assert!(!blocked.allowed);
        assert!(blocked.emergency_stopped);
        assert!(!blocked.overlay_active, "DEF-022: blocked activity must report overlay_active=false");
        assert_eq!(blocked.phase, DesktopControlPhase::EmergencyStopped);

        // Explicit resume re-allows activity; overlay remains inactive until next activity.
        let resumed = coord.resume_after_stop::<tauri::Wry>(None);
        assert!(!resumed.emergency_stopped);
        assert!(!resumed.overlay_active);
        let allowed_again =
            coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Observing));
        assert!(allowed_again.allowed);
        assert!(allowed_again.overlay_active);
        assert_eq!(allowed_again.phase, DesktopControlPhase::Observing);
    }

    #[test]
    fn emergency_stop_during_in_flight_init_does_not_deadlock_and_wins_race() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(50));
        // Simulate another worker currently running main-thread window initialization
        // with `self.inner.lock()` released.
        {
            let mut inner = coord.inner.lock().unwrap();
            inner.initializing = true;
        }

        // Concurrent emergency_stop on main thread MUST acquire lock immediately
        // without blocking on `initializing`.
        let stopped = coord.emergency_stop::<tauri::Wry>(None, CompanionStopSource::GlobalEmergencyHotkey);
        assert!(stopped.emergency_stopped);
        assert!(!stopped.overlay_active);

        // Release initializing flag and notify any waiters.
        {
            let mut inner = coord.inner.lock().unwrap();
            inner.initializing = false;
            coord.init_cv.notify_all();
        }

        // Subsequent activity stays fail-closed.
        let res = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Observing));
        assert!(!res.allowed);
        assert!(res.emergency_stopped);
        assert!(!res.overlay_active);
    }

    #[test]
    fn shutdown_releases_controller_and_resets_to_hidden() {
        let coord = DesktopControlCoordinator::new(Duration::from_millis(50));
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));
        assert!(coord.status().overlay_active);
        coord.shutdown::<tauri::Wry>(None);
        let st = coord.status();
        assert_eq!(st.phase, DesktopControlPhase::Hidden);
        assert!(!st.overlay_active);
    }

    #[test]
    fn user_resume_entry_clears_emergency_stop_and_companion_capability_stays_read_only() {
        // Verify tray i18n labels for both zh-CN and en-US exist.
        assert_eq!(
            crate::i18n::t("tray.desktopControlResume", crate::i18n::SupportedLocale::ZhCn),
            "恢复桌面控制"
        );
        assert_eq!(
            crate::i18n::t("tray.desktopControlResume", crate::i18n::SupportedLocale::EnUs),
            "Resume Desktop Control"
        );

        // Verify global coordinator stop -> cmd_desktop_control_status -> tray resume flow.
        let coord = global_coordinator();
        let stopped = coord.emergency_stop::<tauri::Wry>(None, CompanionStopSource::HostTray);
        assert!(stopped.emergency_stopped);
        assert!(cmd_desktop_control_status().emergency_stopped);

        let resumed = crate::tray::handle_desktop_control_resume_action::<tauri::Wry>(None);
        assert!(!resumed.emergency_stopped);
        assert!(!cmd_desktop_control_status().emergency_stopped);

        let allowed = coord.report_activity::<tauri::Wry>(
            None,
            req(DesktopControlActivityPhase::Observing),
        );
        assert!(allowed.allowed);
        coord.shutdown::<tauri::Wry>(None);

        // Double-check companion-overlay capability remains strictly read-only event-only.
        let cap_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("capabilities")
            .join("companion-overlay.json");
        let raw = std::fs::read_to_string(&cap_path).expect("companion-overlay.json must exist");
        let doc: serde_json::Value = serde_json::from_str(&raw).expect("valid JSON");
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
        assert!(!raw.contains("allow-emit"));
        assert!(!raw.contains("desktop_control"));
    }

    #[test]
    fn companion_activates_independent_of_floating_ball_and_reopens_on_second_cuse_session() {
        // BUG-001: Even when resident floatingBallEnabled=false in config, active cuse
        // control must activate the companion overlay, wind down cleanly after idle,
        // and reliably reopen + re-arm the emergency-stop hotkey on subsequent sessions
        // (including a session that begins with CaptureStart -> CaptureEnd).
        let coord = DesktopControlCoordinator::new(Duration::from_millis(30));

        // Round 1: Acting -> Idle -> Hidden
        let r1 = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));
        assert!(r1.ok && r1.allowed && r1.overlay_active);
        assert!(coord.inner.lock().expect("lock").hotkey_active);

        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Idle));
        std::thread::sleep(Duration::from_millis(90));
        assert_eq!(coord.status().phase, DesktopControlPhase::Hidden);
        assert!(!coord.status().overlay_active);
        assert!(!coord.inner.lock().expect("lock").hotkey_active);

        // Round 2: starts with CaptureStart -> CaptureEnd (screenshot first)
        let cap_start = coord.report_activity::<tauri::Wry>(
            None,
            DesktopControlActivityRequest {
                phase: DesktopControlActivityPhase::CaptureStart,
                session_id: Some("sess-2".to_string()),
                tool_name: Some("Bash".to_string()),
                subcommand: Some("screenshot".to_string()),
            },
        );
        assert!(cap_start.ok && cap_start.allowed);
        assert_eq!(cap_start.phase, DesktopControlPhase::Hidden);

        let cap_end = coord.report_activity::<tauri::Wry>(
            None,
            DesktopControlActivityRequest {
                phase: DesktopControlActivityPhase::CaptureEnd,
                session_id: Some("sess-2".to_string()),
                tool_name: Some("Bash".to_string()),
                subcommand: Some("screenshot".to_string()),
            },
        );
        assert!(cap_end.ok && cap_end.allowed && cap_end.overlay_active);
        assert_eq!(cap_end.phase, DesktopControlPhase::Observing);
        assert!(
            coord.inner.lock().expect("lock").hotkey_active,
            "CaptureEnd must re-arm emergency-stop hotkey after idle hide"
        );

        coord.shutdown::<tauri::Wry>(None);
    }

    #[test]
    fn default_idle_hide_delay_is_widened_while_capture_and_emergency_stop_stay_immediate() {
        assert!(
            DEFAULT_IDLE_HIDE_DELAY >= Duration::from_secs(10)
                && DEFAULT_IDLE_HIDE_DELAY <= Duration::from_secs(15),
            "DEFAULT_IDLE_HIDE_DELAY must be within 10..=15s, got {:?}",
            DEFAULT_IDLE_HIDE_DELAY
        );
        assert_eq!(DEFAULT_IDLE_HIDE_DELAY, Duration::from_secs(12));

        // Even with the 12s idle wind-down delay, CaptureStart and EmergencyStop
        // must hide immediately without waiting for the idle timer.
        let coord = DesktopControlCoordinator::default();
        let _ = coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::Acting));

        let started = std::time::Instant::now();
        let cap =
            coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::CaptureStart));
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(cap.phase, DesktopControlPhase::Hidden);
        assert!(!cap.overlay_active);

        let _ =
            coord.report_activity::<tauri::Wry>(None, req(DesktopControlActivityPhase::CaptureEnd));
        let stop_started = std::time::Instant::now();
        let stopped =
            coord.emergency_stop::<tauri::Wry>(None, CompanionStopSource::GlobalEmergencyHotkey);
        assert!(stop_started.elapsed() < Duration::from_millis(500));
        assert!(stopped.emergency_stopped);
        assert!(!stopped.overlay_active);
        assert_eq!(stopped.phase, DesktopControlPhase::EmergencyStopped);

        coord.shutdown::<tauri::Wry>(None);
    }
}
