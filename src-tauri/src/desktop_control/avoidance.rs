use super::{Ack, Kind, PrepareStep};
use crate::companion_overlay::{
    AvoidanceRequest, CompanionOverlayController, MonitorWorkArea, OverlayActionAck,
    OverlayActionOutcome, PhysicalRect, VirtualDesktopBounds, DEFAULT_AVOIDANCE_MARGIN_PX,
};
use std::time::Instant;

// An overlay can survive several driver jobs. Bind both epochs before queueing,
// never substitute the current overlay generation after a stop/resume.
pub(super) struct Layout<'a> {
    pub overlay: &'a CompanionOverlayController,
    pub epoch: u64,
    pub version: u64,
    pub monitors: Vec<MonitorWorkArea>,
    pub bounds: VirtualDesktopBounds,
}
pub(super) struct Settled<'a> {
    overlay: &'a CompanionOverlayController,
    epoch: u64,
    pub outcome: Ack,
    hidden_at: Option<u64>,
}
impl Settled<'_> {
    pub fn active(&self) -> bool {
        !self.overlay.is_stopped() && self.epoch == self.overlay.current_generation()
    }
    pub fn filter_capture<T>(&self, acquired_ns: u64, frame: T) -> Option<T> {
        (self.active()
            && self.hidden_at.is_some_and(|t| t <= acquired_ns)
            && acquired_ns <= self.overlay.capture_clock_ns())
        .then_some(frame)
    }
}
impl<'a> Layout<'a> {
    pub fn settle(self, step: PrepareStep) -> Option<Settled<'a>> {
        if self.version == 0
            || self.version != step.layout_version
            || self.overlay.is_stopped()
            || self.overlay.current_generation() != self.epoch
            || !self.bounds.is_valid()
        {
            return None;
        }
        let reply = self.overlay.request_avoid_or_hide(AvoidanceRequest {
            generation: self.epoch,
            step_seq: step.seq,
            layout_version: self.version,
            target_rect: step
                .target_rect_phys
                .map(|[x, y, w, h]| PhysicalRect::new(x, y, w, h)),
            margin_px: DEFAULT_AVOIDANCE_MARGIN_PX,
            monitors: self.monitors,
            virtual_bounds: self.bounds,
            // Conservatively hide even on systems supporting capture exclusion.
            force_hide_for_fullscreen: step.action_kind == Kind::CaptureWindow,
            timeout: step.deadline.checked_duration_since(Instant::now())?,
        });
        validate(self.overlay, self.epoch, step, reply)
    }
}
fn validate(
    overlay: &CompanionOverlayController,
    epoch: u64,
    step: PrepareStep,
    reply: OverlayActionAck,
) -> Option<Settled<'_>> {
    if (reply.generation, reply.step_seq, reply.layout_version)
        != (epoch, step.seq, step.layout_version)
        || Instant::now() >= step.deadline
        || overlay.is_stopped()
        || overlay.current_generation() != epoch
        || (step.action_kind == Kind::CaptureWindow
            && reply.outcome != OverlayActionOutcome::Hidden)
    {
        return None;
    }
    let outcome = match reply.outcome {
        OverlayActionOutcome::Clear => Ack::Clear,
        OverlayActionOutcome::Moved => Ack::Moved,
        OverlayActionOutcome::Hidden => Ack::Hidden,
        _ => return None,
    };
    Some(Settled {
        overlay,
        epoch,
        outcome,
        hidden_at: matches!(outcome, Ack::Hidden).then_some(reply.settled_at_mono_ns),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::companion_overlay::{
        CompanionOverlayConfig, CompanionStopSource, HeadlessOverlaySink,
    };

    #[test]
    fn capture_requires_matching_hidden_ack_and_fresh_frame() {
        let overlay = CompanionOverlayController::spawn(
            CompanionOverlayConfig { enabled: true },
            PhysicalRect::new(400, 300, 220, 188),
            HeadlessOverlaySink::default(),
        )
        .unwrap();
        let bounds = VirtualDesktopBounds {
            rect: PhysicalRect::new(-1920, -1080, 3840, 2120),
        };
        let before = overlay.capture_clock_ns();
        let mut gate = super::super::Gate::new(1, 2, super::super::Timeout::Long);
        let step = gate
            .prepare(
                super::super::Action {
                    id: 1,
                    kind: Kind::CaptureWindow,
                    rect: None,
                    payload: &[],
                },
                super::super::Observation {
                    window: 2,
                    layout: Some(3),
                    focused: false,
                    takeover: false,
                    safe: true,
                },
                Instant::now(),
            )
            .unwrap();
        let settled = Layout {
            overlay: &overlay,
            epoch: overlay.current_generation(),
            version: 3,
            monitors: vec![MonitorWorkArea {
                work_rect: bounds.rect,
                dpi_scale: 1.0,
            }],
            bounds,
        }
        .settle(step)
        .unwrap();
        assert_eq!(settled.filter_capture(before, 1), None);
        assert_eq!(
            settled.filter_capture(overlay.capture_clock_ns(), 2),
            Some(2)
        );
        let mut reply = OverlayActionAck {
            generation: 1,
            step_seq: step.seq,
            layout_version: 3,
            outcome: OverlayActionOutcome::Clear,
            applied_rect: None,
            hide_reason: None,
            settled_at_mono_ns: 0,
            settled_at_unix_ms: 0,
        };
        assert!(validate(&overlay, 1, step, reply).is_none());
        reply.outcome = OverlayActionOutcome::Hidden;
        for stale in [
            OverlayActionAck {
                generation: 2,
                ..reply
            },
            OverlayActionAck {
                step_seq: step.seq + 1,
                ..reply
            },
            OverlayActionAck {
                layout_version: 4,
                ..reply
            },
        ] {
            assert!(validate(&overlay, 1, step, stale).is_none());
        }
        overlay.request_emergency_stop(CompanionStopSource::HostTray);
        assert_eq!(settled.filter_capture(overlay.capture_clock_ns(), 3), None);
    }
}
