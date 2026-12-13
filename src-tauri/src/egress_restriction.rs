//! Host egress admission (ISS-018 Phase 0).
//!
//! Only the policy is persisted; a previous process's successful check is never
//! evidence for a new launch. Host probes use an unpooled, proxy-aware async
//! HTTP client across a Tier-1 (AI target-domain `/cdn-cgi/trace`) + Tier-2
//! (heterogeneous cloud echo) matrix with `SplitRouted` calibration and a
//! fail-closed `Suspect` burst re-probe state machine.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};
use tauri::Emitter;
use tokio::sync::{watch, Notify};
use tokio::task::JoinSet;

const CHECK_INTERVAL: Duration = Duration::from_secs(15);
const PATROL_WAVE_TIMEOUT: Duration = Duration::from_millis(3_500);
const SUSPECT_WAVE_TIMEOUT: Duration = Duration::from_millis(3_000);
const SUSPECT_WAVE_BACKOFF: Duration = Duration::from_millis(500);
const SUSPECT_MAX_WAVES: u32 = 3;
const SUSPECT_MAX_GRACE: Duration = Duration::from_secs(12);
const TIER2_STAGGER_DELAY: Duration = Duration::from_millis(150);
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_000);
const EVIDENCE_TTL: Duration = Duration::from_secs(45);
pub const ADMISSION_HOLD_TIMEOUT: Duration = Duration::from_secs(6);
const MISMATCH_UNLOCK_WAVES: u32 = 2;
const MISMATCH_UNLOCK_MIN_GAP: Duration = Duration::from_secs(3);

const MAX_TRACE_BODY: usize = 4096;
const MAX_PLAIN_IP_BYTES: usize = 45;
const EVENT: &str = "egress-restriction-changed";

static WAVE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Policy {
    enabled: bool,
    #[serde(default)]
    expected_ip: String,
}

impl Policy {
    fn from_input(enabled: bool, input: &str) -> Result<Self, String> {
        let expected_ip = match public_ip(input) {
            Some(ip) => ip.to_string(),
            // Disabling must also recover a malformed stored address.
            None if !enabled => String::new(),
            None => return Err("invalid_expected_ip".into()),
        };
        Ok(Self {
            enabled,
            expected_ip,
        })
    }
}

fn public_ip(literal: &str) -> Option<IpAddr> {
    let ip = literal.trim().parse::<IpAddr>().ok()?;
    let public = match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, d] = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..=127).contains(&b))
                || (a == 198 && (18..=19).contains(&b))
                || (a == 192 && b == 0 && c == 0 && d != 9 && d != 10))
        }
        IpAddr::V6(v6) => {
            // Global unicast excludes loopback, unspecified, ULA, link-local,
            // multicast and IPv4-mapped forms. Exclude documentation prefixes.
            let [a, b, ..] = v6.segments();
            (a & 0xe000) == 0x2000
                && (a, b) != (0x2001, 0x0db8)
                && !(a == 0x3fff && (b & 0xf000) == 0)
        }
    };
    public.then_some(ip)
}

/// Mask an IP address for structured logs: never print full public IPs.
fn mask_ip(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            format!("{a}.{b}.x.x")
        }
        IpAddr::V6(v6) => {
            let [s0, s1, ..] = v6.segments();
            format!("{s0:x}:{s1:x}::/32")
        }
    }
}

fn mask_ip_str(raw: Option<&str>) -> String {
    raw.and_then(|s| s.parse::<IpAddr>().ok())
        .map(mask_ip)
        .unwrap_or_else(|| "none".to_string())
}

fn config_path() -> Result<PathBuf, String> {
    crate::app_dirs::agenteam_data_dir()
        .map(|dir| dir.join("config.json"))
        .ok_or_else(|| "egress_config_unavailable".into())
}

fn load_policy(path: &Path) -> Result<Policy, String> {
    // A missing file is normal on first launch. I/O errors must not inherit
    // read_config_json's missing-file default via Path::exists().
    if !path.try_exists().map_err(|_| "egress_config_unavailable")? {
        return Ok(Policy::default());
    }
    let root = crate::config_io::read_config_json(path)?;
    let object = root.as_object().ok_or("egress_config_unavailable")?;
    match object.get("egressRestriction") {
        Some(policy) => {
            serde_json::from_value(policy.clone()).map_err(|_| "egress_config_unavailable".into())
        }
        None => Ok(Policy::default()),
    }
}

fn save_policy(path: &Path, policy: &Policy) -> Result<(), String> {
    crate::config_io::with_config_lock(path, false, |root| {
        let object = root.as_object_mut().ok_or("egress_config_unavailable")?;
        object.insert("egressRestriction".into(), serde_json::json!(policy));
        Ok(())
    })
    .map(|_| ())
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CheckState {
    Disabled,
    Checking,
    Matched,
    Suspect,
    Mismatch,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EgressRestrictionStatus {
    pub enabled: bool,
    pub expected_ip: String,
    pub observed_ip: Option<String>,
    pub state: CheckState,
    pub admission_epoch: u64,
    pub lock_epoch: u64,
    pub policy_epoch: u64,
}

impl EgressRestrictionStatus {
    pub fn is_allowed(&self) -> bool {
        matches!(self.state, CheckState::Disabled | CheckState::Matched)
    }

    pub fn must_lock(&self) -> bool {
        matches!(self.state, CheckState::Mismatch | CheckState::Unavailable)
    }

    pub fn is_suspect(&self) -> bool {
        self.state == CheckState::Suspect
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeErrorKind {
    Match,
    Mismatch,
    Timeout,
    WorkerBusy,
    InvalidPayload,
    NetworkError,
    TtlExpired,
    PolicyChange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeTier {
    Tier1,
    Tier2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EndpointParser {
    CloudflareTrace { expected_host: &'static str },
    PlainTextIp,
}

#[derive(Debug, Clone, Copy)]
struct ProbeEndpoint {
    name: &'static str,
    url: &'static str,
    tier: ProbeTier,
    parser: EndpointParser,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RouteCalibration {
    Unknown,
    Aligned,
    SplitRouted,
}

#[derive(Debug, Clone)]
struct EndpointObservation {
    name: &'static str,
    tier: ProbeTier,
    kind: ProbeErrorKind,
    observed: Option<IpAddr>,
    elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WaveVerdict {
    Matched {
        observed: IpAddr,
        source: &'static str,
    },
    Mismatch {
        observed: IpAddr,
        source: &'static str,
    },
    Unavailable {
        reason: ProbeErrorKind,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeMode {
    StartupOrManual,
    Patrol,
    SuspectBurst,
}

fn endpoints_for_family(expected: IpAddr) -> Vec<ProbeEndpoint> {
    let mut list = vec![
        ProbeEndpoint {
            name: "anthropic-trace",
            url: "https://api.anthropic.com/cdn-cgi/trace",
            tier: ProbeTier::Tier1,
            parser: EndpointParser::CloudflareTrace {
                expected_host: "api.anthropic.com",
            },
        },
        ProbeEndpoint {
            name: "chatgpt-trace",
            url: "https://chatgpt.com/cdn-cgi/trace",
            tier: ProbeTier::Tier1,
            parser: EndpointParser::CloudflareTrace {
                expected_host: "chatgpt.com",
            },
        },
    ];
    if expected.is_ipv4() {
        list.push(ProbeEndpoint {
            name: "aws-checkip",
            url: "https://checkip.amazonaws.com/",
            tier: ProbeTier::Tier2,
            parser: EndpointParser::PlainTextIp,
        });
        list.push(ProbeEndpoint {
            name: "ipify-v4",
            url: "https://api.ipify.org/",
            tier: ProbeTier::Tier2,
            parser: EndpointParser::PlainTextIp,
        });
    } else {
        list.push(ProbeEndpoint {
            name: "ipify-v6",
            url: "https://api6.ipify.org/",
            tier: ProbeTier::Tier2,
            parser: EndpointParser::PlainTextIp,
        });
    }
    list
}

fn parse_plain_ip_observation(body: &[u8], content_type: Option<&str>) -> Option<IpAddr> {
    if body.len() > MAX_PLAIN_IP_BYTES {
        return None;
    }
    let ct = content_type?.trim().to_ascii_lowercase();
    if ct != "text/plain" && !ct.starts_with("text/plain;") {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    public_ip(trimmed)
}

/// Parse Cloudflare `/cdn-cgi/trace` response and enforce anti-hijack host binding:
/// both `h=<exact expected_host>` and `ip=<public IpAddr>` matching `expected`'s
/// address family must be present; otherwise returns `None` (`InvalidPayload`,
/// never `Mismatch`).
fn parse_cloudflare_trace(
    body: &[u8],
    expected_host: &str,
    expected_ipv4: bool,
) -> Option<IpAddr> {
    if body.len() > MAX_TRACE_BODY {
        return None;
    }
    let text = std::str::from_utf8(body).ok()?;
    let mut host_matched = false;
    let mut ip_found: Option<IpAddr> = None;
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if key == "h" {
            if value.eq_ignore_ascii_case(expected_host) {
                host_matched = true;
            } else {
                return None;
            }
        } else if key == "ip" {
            let parsed = public_ip(value)?;
            if parsed.is_ipv4() != expected_ipv4 {
                return None;
            }
            ip_found = Some(parsed);
        }
    }
    if host_matched {
        ip_found
    } else {
        None
    }
}

/// Evaluate one probe wave across Tier-1 (AI target-domain authoritative) and
/// Tier-2 (heterogeneous cloud fallback) observations, updating Tier-2
/// `SplitRouted` calibration in place.
///
/// Security invariants:
/// 1. Same-wave Tier-1 conflict rule: ANY Tier-1 endpoint returning a valid
///    same-family IP `!= expected` immediately yields `Mismatch`, regardless of
///    response order or another Tier-1 returning `Match`.
/// 2. Cross-family samples are rejected as `InvalidPayload` and never cross-vote.
/// 3. Tier-2 fallback authority (both `Matched` and `Mismatch`) is strictly
///    restricted to endpoints explicitly calibrated as `Aligned` against a
///    prior `Tier-1` match. `Unknown` and `SplitRouted` Tier-2 endpoints can
///    never grant `Matched` nor trigger `Mismatch`.
fn evaluate_wave(
    expected: IpAddr,
    observations: &[EndpointObservation],
    calibration: &mut HashMap<&'static str, RouteCalibration>,
) -> WaveVerdict {
    let mut tier1_match: Option<&'static str> = None;

    // 1. Check Tier-1 authoritative endpoints first. Any mismatch wins unconditionally.
    for obs in observations.iter().filter(|o| o.tier == ProbeTier::Tier1) {
        if let Some(ip) = obs.observed {
            if ip.is_ipv4() != expected.is_ipv4() {
                continue;
            }
            if ip != expected {
                return WaveVerdict::Mismatch {
                    observed: ip,
                    source: obs.name,
                };
            }
            if tier1_match.is_none() {
                tier1_match = Some(obs.name);
            }
        }
    }

    // 2. If Tier-1 matched with zero Tier-1 conflict, calibrate any Tier-2 samples
    //    observed in this wave and return Matched.
    if let Some(source) = tier1_match {
        for obs in observations.iter().filter(|o| o.tier == ProbeTier::Tier2) {
            if let Some(ip) = obs.observed {
                if ip.is_ipv4() != expected.is_ipv4() {
                    continue;
                }
                let next = if ip == expected {
                    RouteCalibration::Aligned
                } else {
                    RouteCalibration::SplitRouted
                };
                let prev = calibration.insert(obs.name, next);
                if next == RouteCalibration::SplitRouted
                    && prev != Some(RouteCalibration::SplitRouted)
                {
                    crate::ulog_info!(
                        "[egress] calibration endpoint={} status=SplitRouted observed={}",
                        obs.name,
                        mask_ip(ip),
                    );
                }
            }
        }
        return WaveVerdict::Matched {
            observed: expected,
            source,
        };
    }

    // 3. All Tier-1 endpoints failed/timed out. Only Tier-2 endpoints explicitly
    //    calibrated as Aligned against Tier-1 may grant Matched or veto with
    //    Mismatch; Unknown and SplitRouted endpoints always fail closed here.
    let mut tier2_match: Option<&'static str> = None;
    for obs in observations.iter().filter(|o| o.tier == ProbeTier::Tier2) {
        let cal = calibration
            .get(obs.name)
            .copied()
            .unwrap_or(RouteCalibration::Unknown);
        if cal != RouteCalibration::Aligned {
            continue;
        }
        if let Some(ip) = obs.observed {
            if ip.is_ipv4() != expected.is_ipv4() {
                continue;
            }
            if ip != expected {
                return WaveVerdict::Mismatch {
                    observed: ip,
                    source: obs.name,
                };
            }
            if tier2_match.is_none() {
                tier2_match = Some(obs.name);
            }
        }
    }

    if let Some(source) = tier2_match {
        return WaveVerdict::Matched {
            observed: expected,
            source,
        };
    }

    let reason = observations
        .iter()
        .find_map(|o| match o.kind {
            ProbeErrorKind::Timeout
            | ProbeErrorKind::WorkerBusy
            | ProbeErrorKind::InvalidPayload
            | ProbeErrorKind::NetworkError => Some(o.kind),
            _ => None,
        })
        .unwrap_or(ProbeErrorKind::NetworkError);
    WaveVerdict::Unavailable { reason }
}

// Instant excludes suspended time on some platforms. Checking both clocks
// prevents a sleeping computer from waking with stale permission.
#[derive(Clone, Copy)]
struct SampleTime {
    monotonic: Instant,
    wall: SystemTime,
}

impl SampleTime {
    fn now() -> Self {
        Self {
            monotonic: Instant::now(),
            wall: SystemTime::now(),
        }
    }

    fn is_fresh_at(self, now: Self, limit: Duration) -> bool {
        now.monotonic
            .checked_duration_since(self.monotonic)
            .is_some_and(|age| age < limit)
            && now
                .wall
                .duration_since(self.wall)
                .is_ok_and(|age| age < limit)
    }

    fn elapsed_since(self, earlier: Self) -> Option<Duration> {
        let mono = self.monotonic.checked_duration_since(earlier.monotonic)?;
        let wall = self.wall.duration_since(earlier.wall).ok()?;
        Some(mono.max(wall))
    }
}

struct Gate {
    status: EgressRestrictionStatus,
    last_sample: Option<SampleTime>,
    // Start of the latest completed attempt, including negative results. A
    // manual retry after a network change needs a connection opened after it.
    last_attempt: Option<SampleTime>,
    suspect_since: Option<SampleTime>,
    suspect_failed_waves: u32,
    mismatch_unlock_streak: u32,
    mismatch_unlock_first: Option<SampleTime>,
    tier2_calibration: HashMap<&'static str, RouteCalibration>,
}

impl Gate {
    fn new(policy: Result<Policy, String>) -> Self {
        let mut gate = Self {
            status: EgressRestrictionStatus {
                enabled: false,
                expected_ip: String::new(),
                observed_ip: None,
                state: CheckState::Disabled,
                admission_epoch: 0,
                lock_epoch: 0,
                policy_epoch: 0,
            },
            last_sample: None,
            last_attempt: None,
            suspect_since: None,
            suspect_failed_waves: 0,
            mismatch_unlock_streak: 0,
            mismatch_unlock_first: None,
            tier2_calibration: HashMap::new(),
        };
        gate.replace(policy);
        gate
    }

    fn replace(&mut self, policy: Result<Policy, String>) {
        let policy = policy.unwrap_or_else(|_| Policy {
            enabled: true,
            expected_ip: String::new(),
        });
        if self.status.enabled == policy.enabled && self.status.expected_ip == policy.expected_ip {
            return;
        }
        self.status.enabled = policy.enabled;
        self.status.expected_ip = policy.expected_ip;
        self.status.policy_epoch += 1;
        self.status.admission_epoch += 1;
        self.status.observed_ip = None;
        self.last_sample = None;
        self.last_attempt = None;
        self.suspect_since = None;
        self.suspect_failed_waves = 0;
        self.mismatch_unlock_streak = 0;
        self.mismatch_unlock_first = None;
        self.tier2_calibration.clear();
        if !self.status.enabled {
            self.transition(CheckState::Disabled, ProbeErrorKind::PolicyChange);
        } else if public_ip(&self.status.expected_ip).is_some() {
            self.transition(CheckState::Checking, ProbeErrorKind::PolicyChange);
        } else {
            self.transition(CheckState::Unavailable, ProbeErrorKind::PolicyChange);
        }
    }

    fn transition(&mut self, next: CheckState, reason: ProbeErrorKind) {
        let prev = self.status.state;
        let was_allowed = self.status.is_allowed();
        let was_locked = self.status.must_lock();
        self.status.state = next;
        if was_allowed && !self.status.is_allowed() {
            self.status.admission_epoch += 1;
        }
        if self.status.must_lock() && !was_locked {
            self.status.lock_epoch += 1;
        }
        if prev != next {
            crate::ulog_info!(
                "[egress] transition prev={:?} next={:?} reason={:?} policy_epoch={} admission_epoch={} lock_epoch={} observed={}",
                prev,
                next,
                reason,
                self.status.policy_epoch,
                self.status.admission_epoch,
                self.status.lock_epoch,
                mask_ip_str(self.status.observed_ip.as_deref()),
            );
        }
    }

    /// Expire stale matched evidence into `Suspect` (never directly killing
    /// processes on a passive read). During an active `Suspect` burst window
    /// (`< SUSPECT_MAX_GRACE`), passive `expire()` MUST NOT preempt the burst
    /// reprober into `Unavailable`; only crossing the absolute hard ceiling
    /// `SUSPECT_MAX_GRACE` escalates to `Unavailable`.
    fn expire(&mut self, now: SampleTime) {
        match self.status.state {
            CheckState::Matched => {
                if !self
                    .last_sample
                    .is_some_and(|at| at.is_fresh_at(now, EVIDENCE_TTL))
                {
                    self.last_sample = None;
                    self.suspect_since = Some(now);
                    self.suspect_failed_waves = 0;
                    self.transition(CheckState::Suspect, ProbeErrorKind::TtlExpired);
                }
            }
            CheckState::Suspect => {
                let expired = !self
                    .suspect_since
                    .is_some_and(|since| since.is_fresh_at(now, SUSPECT_MAX_GRACE));
                if expired {
                    self.status.observed_ip = None;
                    self.last_sample = None;
                    self.suspect_since = None;
                    self.suspect_failed_waves = 0;
                    self.transition(CheckState::Unavailable, ProbeErrorKind::TtlExpired);
                }
            }
            _ => {}
        }
    }

    fn escalate_suspect_to_unavailable(&mut self, reason: &str) -> bool {
        if self.status.state != CheckState::Suspect {
            return false;
        }
        self.status.observed_ip = None;
        self.last_sample = None;
        self.suspect_since = None;
        self.suspect_failed_waves = 0;
        crate::ulog_warn!(
            "[egress] conservative phase0 escalation Suspect->Unavailable reason={}",
            reason
        );
        self.transition(CheckState::Unavailable, ProbeErrorKind::NetworkError);
        true
    }

    fn fresh_ip_at(&self, now: SampleTime, max_age: Duration) -> Result<Option<IpAddr>, String> {
        if !self.status.enabled {
            return Ok(None);
        }
        if !self.status.is_allowed() {
            return Err("egress_restriction_locked".into());
        }
        if !self
            .last_sample
            .is_some_and(|at| at.is_fresh_at(now, max_age))
        {
            return Err("egress_evidence_stale".into());
        }
        self.status
            .expected_ip
            .parse()
            .map(Some)
            .map_err(|_| "invalid_expected_ip".into())
    }

    fn finish_wave(
        &mut self,
        epoch: u64,
        verdict: WaveVerdict,
        start: SampleTime,
        now: SampleTime,
        mode: ProbeMode,
    ) {
        if self.status.policy_epoch != epoch {
            return;
        }
        self.expire(now);
        self.last_attempt = Some(start);

        // Guard against samples spanning system sleep / clock rollback using
        // EVIDENCE_TTL (not PROBE_TIMEOUT), eliminating the double-timeout kill
        // where a valid 5.999s response lost 2ms waiting for the mutex.
        let verdict = if start.is_fresh_at(now, EVIDENCE_TTL) {
            verdict
        } else {
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::TtlExpired,
            }
        };

        match verdict {
            WaveVerdict::Mismatch { observed, .. } => {
                self.last_sample = None;
                self.suspect_since = None;
                self.suspect_failed_waves = 0;
                self.mismatch_unlock_streak = 0;
                self.mismatch_unlock_first = None;
                self.status.observed_ip = Some(observed.to_string());
                self.transition(CheckState::Mismatch, ProbeErrorKind::Mismatch);
            }
            WaveVerdict::Matched { observed, .. } => {
                self.status.observed_ip = Some(observed.to_string());
                if self.status.state == CheckState::Mismatch {
                    // Unlock debounce from hard Mismatch: require 2 consecutive
                    // authoritative Matched waves separated by >= 3s.
                    if self.mismatch_unlock_streak == 0 {
                        self.mismatch_unlock_streak = 1;
                        self.mismatch_unlock_first = Some(now);
                        crate::ulog_info!(
                            "[egress] mismatch unlock progress streak=1/{} observed={}",
                            MISMATCH_UNLOCK_WAVES,
                            mask_ip(observed),
                        );
                    } else if self
                        .mismatch_unlock_first
                        .and_then(|first| now.elapsed_since(first))
                        .is_some_and(|gap| gap >= MISMATCH_UNLOCK_MIN_GAP)
                    {
                        self.mismatch_unlock_streak = 0;
                        self.mismatch_unlock_first = None;
                        self.last_sample = Some(start);
                        self.suspect_since = None;
                        self.suspect_failed_waves = 0;
                        self.transition(CheckState::Matched, ProbeErrorKind::Match);
                    } else {
                        crate::ulog_info!(
                            "[egress] mismatch unlock waiting min gap ({}s) before wave 2/2",
                            MISMATCH_UNLOCK_MIN_GAP.as_secs(),
                        );
                    }
                    return;
                }
                self.last_sample = Some(start);
                self.suspect_since = None;
                self.suspect_failed_waves = 0;
                self.mismatch_unlock_streak = 0;
                self.mismatch_unlock_first = None;
                self.transition(CheckState::Matched, ProbeErrorKind::Match);
            }
            WaveVerdict::Unavailable { reason } => {
                self.mismatch_unlock_streak = 0;
                self.mismatch_unlock_first = None;
                match self.status.state {
                    CheckState::Mismatch => {
                        // Never downgrade a confirmed Mismatch to Unavailable/Suspect.
                    }
                    CheckState::Unavailable | CheckState::Disabled => {}
                    CheckState::Checking => {
                        self.status.observed_ip = None;
                        self.last_sample = None;
                        self.transition(CheckState::Unavailable, reason);
                    }
                    CheckState::Matched => {
                        self.last_sample = None;
                        self.suspect_since = Some(now);
                        self.suspect_failed_waves = if mode == ProbeMode::SuspectBurst { 1 } else { 0 };
                        self.transition(CheckState::Suspect, reason);
                    }
                    CheckState::Suspect => {
                        self.suspect_failed_waves = self.suspect_failed_waves.saturating_add(1);
                        let grace_exceeded = !self
                            .suspect_since
                            .is_some_and(|since| since.is_fresh_at(now, SUSPECT_MAX_GRACE));
                        if self.suspect_failed_waves >= SUSPECT_MAX_WAVES || grace_exceeded {
                            self.status.observed_ip = None;
                            self.last_sample = None;
                            self.suspect_since = None;
                            self.suspect_failed_waves = 0;
                            self.transition(CheckState::Unavailable, reason);
                        }
                    }
                }
            }
        }
    }
}

struct Authority {
    gate: Mutex<Gate>,
    changed: watch::Sender<EgressRestrictionStatus>,
    suspect_wakeup: Notify,
}

static AUTHORITY: LazyLock<Authority> = LazyLock::new(|| {
    #[cfg(not(test))]
    let gate = Gate::new(config_path().and_then(|path| load_policy(&path)));
    // Unit/integration test binaries must not inherit the developer's private
    // egress configuration. Disk bootstrap is covered with temporary fixtures.
    #[cfg(test)]
    let gate = Gate::new(Ok(Policy::default()));
    let (changed, _) = watch::channel(gate.status.clone());
    Authority {
        gate: Mutex::new(gate),
        changed,
        suspect_wakeup: Notify::new(),
    }
});
static PROBE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static SETTINGS_WRITER: Mutex<()> = Mutex::new(());

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn with_gate<T>(action: impl FnOnce(&mut Gate) -> T) -> T {
    let mut gate = lock(&AUTHORITY.gate);
    let was_suspect = gate.status.is_suspect();
    gate.expire(SampleTime::now());
    let result = action(&mut gate);
    let now_suspect = gate.status.is_suspect();
    AUTHORITY.changed.send_if_modified(|last| {
        if *last == gate.status {
            false
        } else {
            *last = gate.status.clone();
            true
        }
    });
    if now_suspect && !was_suspect {
        AUTHORITY.suspect_wakeup.notify_one();
    }
    result
}

pub fn subscribe_access() -> watch::Receiver<EgressRestrictionStatus> {
    AUTHORITY.changed.subscribe()
}

pub fn is_allowed() -> bool {
    with_gate(|gate| gate.status.is_allowed())
}

pub fn ensure_allowed() -> Result<(), String> {
    is_allowed()
        .then_some(())
        .ok_or_else(|| "egress_restriction_locked".into())
}

pub fn restriction_enabled() -> bool {
    with_gate(|gate| gate.status.enabled)
}

/// Phase 0 conservative fallback: when unisolated active work cannot safely
/// wait inside `Suspect` without OS freeze, escalate immediately to
/// `Unavailable` (incrementing `lock_epoch`).
pub fn escalate_suspect_to_unavailable(reason: &str) -> bool {
    with_gate(|gate| gate.escalate_suspect_to_unavailable(reason))
}

/// Wait for a `Suspect` state to resolve (`Matched` or hard lock), bounded by
/// `timeout`. Returns immediately when the state is not `Suspect`.
pub async fn wait_for_resolution(timeout: Duration) -> EgressRestrictionStatus {
    let mut rx = subscribe_access();
    let current = with_gate(|gate| gate.status.clone());
    if !current.is_suspect() {
        return current;
    }
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let snap = with_gate(|gate| gate.status.clone());
        if !snap.is_suspect() {
            return snap;
        }
        let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            return with_gate(|gate| gate.status.clone());
        };
        if remaining.is_zero() {
            return with_gate(|gate| gate.status.clone());
        }
        match tokio::time::timeout(remaining, rx.changed()).await {
            Ok(Ok(())) => continue,
            _ => return with_gate(|gate| gate.status.clone()),
        }
    }
}

/// Async admission entry point for request-scoped gates (`VerifyBridge`,
/// `hub_llm_proxy`, `management_api`). Fails closed immediately on hard lock
/// and holds up to `timeout` while `Suspect` burst re-probing resolves.
pub async fn admit_async(timeout: Duration) -> Result<Option<IpAddr>, String> {
    let status = wait_for_resolution(timeout).await;
    if !status.enabled {
        return Ok(None);
    }
    if !status.is_allowed() {
        return Err("egress_restriction_locked".into());
    }
    status
        .expected_ip
        .parse()
        .map(Some)
        .map_err(|_| "invalid_expected_ip".into())
}

/// Exit IP for a model turn that is about to start. Unlike [`required_exit_ip`]
/// this never trusts evidence older than `max_age`: a stale or missing sample
/// triggers a new probe first, and re-checks both `max_age` and `policy_epoch`
/// after refresh returns. `Ok(None)` means no restriction is configured.
pub async fn fresh_exit_ip(max_age: Duration) -> Result<Option<IpAddr>, String> {
    let initial = wait_for_resolution(ADMISSION_HOLD_TIMEOUT).await;
    if !initial.enabled {
        return Ok(None);
    }
    if initial.must_lock() || initial.is_suspect() {
        return Err("egress_restriction_locked".into());
    }
    let check_epoch = initial.policy_epoch;
    let already_fresh = with_gate(|gate| {
        if gate.status.policy_epoch != check_epoch {
            return Err("egress_restriction_locked".to_string());
        }
        match gate.fresh_ip_at(SampleTime::now(), max_age) {
            Ok(Some(ip)) => Ok(Some(ip)),
            Ok(None) => Ok(None),
            Err(_) => Err("stale".to_string()),
        }
    });
    if let Ok(ip) = already_fresh {
        return Ok(ip);
    }

    let after_refresh = refresh(true, ProbeMode::StartupOrManual).await;
    if !after_refresh.enabled {
        return Ok(None);
    }
    if after_refresh.is_suspect() {
        let _ = wait_for_resolution(ADMISSION_HOLD_TIMEOUT).await;
    }
    with_gate(|gate| {
        if gate.status.policy_epoch != check_epoch && gate.status.enabled {
            return Err("egress_restriction_locked".into());
        }
        gate.fresh_ip_at(SampleTime::now(), max_age)
    })
}

pub fn required_exit_ip() -> Result<Option<IpAddr>, String> {
    with_gate(|gate| {
        if !gate.status.enabled {
            return Ok(None);
        }
        if !gate.status.is_allowed() {
            return Err("egress_restriction_locked".into());
        }
        gate.status
            .expected_ip
            .parse()
            .map(Some)
            .map_err(|_| "invalid_expected_ip".into())
    })
}

async fn probe_endpoint(
    endpoint: ProbeEndpoint,
    expected: IpAddr,
    timeout: Duration,
) -> EndpointObservation {
    let started = Instant::now();
    let client = match crate::proxy_config::build_egress_probe_client(
        timeout,
        PROBE_CONNECT_TIMEOUT.min(timeout),
    ) {
        Ok(client) => client,
        Err(error) => {
            crate::ulog_warn!(
                "[egress] probe client build failed endpoint={} err={}",
                endpoint.name,
                error
            );
            return EndpointObservation {
                name: endpoint.name,
                tier: endpoint.tier,
                kind: ProbeErrorKind::NetworkError,
                observed: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
            };
        }
    };

    let request = client
        .get(endpoint.url)
        .header("Connection", "close")
        .header("Cache-Control", "no-cache, no-store")
        .header("Pragma", "no-cache")
        .send();

    let response = match tokio::time::timeout(timeout, request).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => {
            let kind = if err.is_timeout() {
                ProbeErrorKind::Timeout
            } else {
                ProbeErrorKind::NetworkError
            };
            return EndpointObservation {
                name: endpoint.name,
                tier: endpoint.tier,
                kind,
                observed: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
            };
        }
        Err(_) => {
            return EndpointObservation {
                name: endpoint.name,
                tier: endpoint.tier,
                kind: ProbeErrorKind::Timeout,
                observed: None,
                elapsed_ms: started.elapsed().as_millis() as u64,
            };
        }
    };

    if response.status() != reqwest::StatusCode::OK {
        return EndpointObservation {
            name: endpoint.name,
            tier: endpoint.tier,
            kind: ProbeErrorKind::InvalidPayload,
            observed: None,
            elapsed_ms: started.elapsed().as_millis() as u64,
        };
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let max_bytes = match endpoint.parser {
        EndpointParser::CloudflareTrace { .. } => MAX_TRACE_BODY,
        EndpointParser::PlainTextIp => MAX_PLAIN_IP_BYTES,
    };

    let mut body = Vec::new();
    let mut response = response;
    let read_result = tokio::time::timeout(
        timeout.saturating_sub(started.elapsed()),
        async {
            while let Some(chunk) = response.chunk().await.map_err(|e| {
                if e.is_timeout() {
                    ProbeErrorKind::Timeout
                } else {
                    ProbeErrorKind::NetworkError
                }
            })? {
                if chunk.len() > max_bytes.saturating_sub(body.len()) {
                    return Err(ProbeErrorKind::InvalidPayload);
                }
                body.extend_from_slice(&chunk);
            }
            Ok::<(), ProbeErrorKind>(())
        },
    )
    .await;

    let read_err = match read_result {
        Ok(Ok(())) => None,
        Ok(Err(kind)) => Some(kind),
        Err(_) => Some(ProbeErrorKind::Timeout),
    };
    if let Some(kind) = read_err {
        return EndpointObservation {
            name: endpoint.name,
            tier: endpoint.tier,
            kind,
            observed: None,
            elapsed_ms: started.elapsed().as_millis() as u64,
        };
    }

    let parsed = match endpoint.parser {
        EndpointParser::CloudflareTrace { expected_host } => {
            parse_cloudflare_trace(&body, expected_host, expected.is_ipv4())
        }
        EndpointParser::PlainTextIp => parse_plain_ip_observation(&body, content_type.as_deref())
            .filter(|ip| ip.is_ipv4() == expected.is_ipv4()),
    };

    let elapsed_ms = started.elapsed().as_millis() as u64;
    match parsed {
        Some(ip) => EndpointObservation {
            name: endpoint.name,
            tier: endpoint.tier,
            kind: if ip == expected {
                ProbeErrorKind::Match
            } else {
                ProbeErrorKind::Mismatch
            },
            observed: Some(ip),
            elapsed_ms,
        },
        None => EndpointObservation {
            name: endpoint.name,
            tier: endpoint.tier,
            kind: ProbeErrorKind::InvalidPayload,
            observed: None,
            elapsed_ms,
        },
    }
}

/// Run one multi-source probe wave:
/// - Tier-1 (`api.anthropic.com/cdn-cgi/trace`, `chatgpt.com/cdn-cgi/trace`)
///   launch immediately at `t=0`.
/// - Tier-2 (`checkip.amazonaws.com`, `api.ipify.org` / `api6.ipify.org`)
///   launch staggered by `+150ms` during normal patrol (or immediately at `t=0`
///   on `SuspectBurst` / `StartupOrManual` so calibration and burst recovery
///   complete quickly).
/// - Same-wave Tier-1 conflict rule: a Tier-1 `Mismatch` short-circuits
///   immediately; a Tier-1 `Match` waits for all remaining Tier-1 tasks to
///   settle before returning so a concurrent Tier-1 `Mismatch` is never masked.
async fn observe_wave(
    expected: IpAddr,
    mode: ProbeMode,
    calibration: &HashMap<&'static str, RouteCalibration>,
) -> (u64, Vec<EndpointObservation>) {
    let wave_id = WAVE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let timeout = match mode {
        ProbeMode::SuspectBurst => SUSPECT_WAVE_TIMEOUT,
        ProbeMode::Patrol | ProbeMode::StartupOrManual => PATROL_WAVE_TIMEOUT,
    };
    let all = endpoints_for_family(expected);
    let tier1: Vec<ProbeEndpoint> = all
        .iter()
        .copied()
        .filter(|e| e.tier == ProbeTier::Tier1)
        .collect();
    let tier2: Vec<ProbeEndpoint> = all
        .iter()
        .copied()
        .filter(|e| e.tier == ProbeTier::Tier2)
        .collect();

    let mut set = JoinSet::new();
    for ep in &tier1 {
        let ep = *ep;
        set.spawn(async move { probe_endpoint(ep, expected, timeout).await });
    }

    let need_initial_calibration = tier2.iter().any(|ep| {
        calibration
            .get(ep.name)
            .copied()
            .unwrap_or(RouteCalibration::Unknown)
            == RouteCalibration::Unknown
    });
    let stagger_tier2 = mode == ProbeMode::Patrol && !need_initial_calibration;
    let mut tier2_launched = false;
    if !stagger_tier2 {
        for ep in &tier2 {
            let ep = *ep;
            set.spawn(async move { probe_endpoint(ep, expected, timeout).await });
        }
        tier2_launched = true;
    }

    let wave_deadline = tokio::time::Instant::now() + timeout;
    let stagger_deadline = tokio::time::Instant::now() + TIER2_STAGGER_DELAY;
    let mut observations = Vec::with_capacity(all.len());
    let mut tier1_settled = 0usize;
    let tier1_total = tier1.len();

    loop {
        if set.is_empty() && tier2_launched {
            break;
        }
        let now = tokio::time::Instant::now();
        if now >= wave_deadline {
            break;
        }

        if !tier2_launched && now >= stagger_deadline {
            for ep in &tier2 {
                let ep = *ep;
                set.spawn(async move { probe_endpoint(ep, expected, timeout).await });
            }
            tier2_launched = true;
            continue;
        }

        let next_tick = if !tier2_launched {
            stagger_deadline.min(wave_deadline)
        } else {
            wave_deadline
        };

        let joined = tokio::time::timeout_at(next_tick, set.join_next()).await;
        match joined {
            Ok(Some(Ok(obs))) => {
                let is_t1 = obs.tier == ProbeTier::Tier1;
                let is_t1_mismatch = is_t1 && obs.kind == ProbeErrorKind::Mismatch;
                if is_t1 {
                    tier1_settled += 1;
                }
                observations.push(obs);

                // Immediate 0ms short-circuit on authoritative Tier-1 Mismatch.
                if is_t1_mismatch {
                    break;
                }
                // Once all Tier-1 endpoints have settled with at least one Match
                // and no Mismatch, and we don't still need initial Tier-2 calibration,
                // we can finish immediately without waiting for slow Tier-2 endpoints.
                let has_t1_match = observations
                    .iter()
                    .any(|o| o.tier == ProbeTier::Tier1 && o.kind == ProbeErrorKind::Match);
                if tier1_settled >= tier1_total && has_t1_match && !need_initial_calibration {
                    break;
                }
            }
            Ok(Some(Err(_))) => {
                // Task panicked/cancelled; record generic busy/network failure.
                observations.push(EndpointObservation {
                    name: "probe-task",
                    tier: ProbeTier::Tier2,
                    kind: ProbeErrorKind::WorkerBusy,
                    observed: None,
                    elapsed_ms: 0,
                });
            }
            Ok(None) => {
                if tier2_launched {
                    break;
                }
            }
            Err(_) => {
                if !tier2_launched {
                    for ep in &tier2 {
                        let ep = *ep;
                        set.spawn(async move { probe_endpoint(ep, expected, timeout).await });
                    }
                    tier2_launched = true;
                } else {
                    break;
                }
            }
        }
    }
    // Drain any tasks that already completed right before the deadline/break
    // so a landed Tier-1 Mismatch is never dropped in favor of an earlier Match.
    while let Some(res) = set.try_join_next() {
        match res {
            Ok(obs) => observations.push(obs),
            Err(_) => observations.push(EndpointObservation {
                name: "probe-task",
                tier: ProbeTier::Tier2,
                kind: ProbeErrorKind::WorkerBusy,
                observed: None,
                elapsed_ms: 0,
            }),
        }
    }
    set.abort_all();
    (wave_id, observations)
}

fn log_wave_summary(
    wave_id: u64,
    mode: ProbeMode,
    observations: &[EndpointObservation],
    verdict: &WaveVerdict,
    calibration: &HashMap<&'static str, RouteCalibration>,
) {
    let details: Vec<String> = observations
        .iter()
        .map(|o| {
            let ip_str = o.observed.map(mask_ip).unwrap_or_else(|| "none".to_string());
            let cal = if o.tier == ProbeTier::Tier2 {
                match calibration.get(o.name).copied() {
                    Some(RouteCalibration::SplitRouted) => "/SplitRouted",
                    Some(RouteCalibration::Aligned) => "/Aligned",
                    _ => "",
                }
            } else {
                ""
            };
            format!(
                "{}({:?}{},{}ms,ip={})",
                o.name, o.kind, cal, o.elapsed_ms, ip_str
            )
        })
        .collect();
    let verdict_str = match verdict {
        WaveVerdict::Matched { observed, source } => {
            format!("Match(source={},ip={})", source, mask_ip(*observed))
        }
        WaveVerdict::Mismatch { observed, source } => {
            format!("Mismatch(source={},ip={})", source, mask_ip(*observed))
        }
        WaveVerdict::Unavailable { reason } => format!("Unavailable(reason={:?})", reason),
    };
    if matches!(verdict, WaveVerdict::Matched { .. }) {
        crate::ulog_info!(
            "[egress] wave={} mode={:?} verdict={} endpoints=[{}]",
            wave_id,
            mode,
            verdict_str,
            details.join(", "),
        );
    } else {
        crate::ulog_warn!(
            "[egress] wave={} mode={:?} verdict={} endpoints=[{}]",
            wave_id,
            mode,
            verdict_str,
            details.join(", "),
        );
    }
}

async fn refresh(force: bool, mode: ProbeMode) -> EgressRestrictionStatus {
    let requested = Instant::now();
    let before = cmd_get_egress_restriction();
    if !before.enabled {
        return before;
    }
    let _probe = PROBE.lock().await;
    let target = with_gate(|gate| {
        if !gate.status.enabled {
            return None;
        }
        if !force
            && gate.status.state != CheckState::Suspect
            && gate.last_attempt.is_some_and(|at| {
                at.monotonic >= requested
                    || at.is_fresh_at(SampleTime::now(), CHECK_INTERVAL)
            })
        {
            return None;
        }
        // For force refreshes (except SuspectBurst), coalesce truly concurrent
        // callers whose probe already started after this request arrived.
        if force
            && mode != ProbeMode::SuspectBurst
            && gate
                .last_attempt
                .is_some_and(|at| at.monotonic >= requested)
        {
            return None;
        }
        Some((
            gate.status.policy_epoch,
            public_ip(&gate.status.expected_ip)?,
            gate.tier2_calibration.clone(),
        ))
    });
    if let Some((epoch, expected, calibration_snapshot)) = target {
        let start = SampleTime::now();
        let (wave_id, observations) = observe_wave(expected, mode, &calibration_snapshot).await;
        with_gate(|gate| {
            if gate.status.policy_epoch != epoch {
                return;
            }
            let verdict = evaluate_wave(expected, &observations, &mut gate.tier2_calibration);
            log_wave_summary(wave_id, mode, &observations, &verdict, &gate.tier2_calibration);
            gate.finish_wave(epoch, verdict, start, SampleTime::now(), mode);
        });
    }
    cmd_get_egress_restriction()
}

async fn run_suspect_burst_loop() {
    loop {
        let current = cmd_get_egress_restriction();
        if !current.enabled || !current.is_suspect() {
            AUTHORITY.suspect_wakeup.notified().await;
            continue;
        }

        // Execute up to SUSPECT_MAX_WAVES burst re-probes with 500ms backoff
        // until resolved (Matched / Mismatch / Unavailable / Disabled).
        for wave_idx in 0..SUSPECT_MAX_WAVES {
            let status = cmd_get_egress_restriction();
            if !status.enabled || !status.is_suspect() {
                break;
            }
            if wave_idx > 0 {
                tokio::time::sleep(SUSPECT_WAVE_BACKOFF).await;
                let recheck = cmd_get_egress_restriction();
                if !recheck.enabled || !recheck.is_suspect() {
                    break;
                }
            }
            let next = refresh(true, ProbeMode::SuspectBurst).await;
            if !next.is_suspect() {
                break;
            }
        }

        // If still Suspect after the burst loop, give the notifier a short yield
        // or let expire() enforce the 12s absolute hard cap.
        let after = cmd_get_egress_restriction();
        if after.is_suspect() {
            tokio::time::sleep(SUSPECT_WAVE_BACKOFF).await;
        }
    }
}

pub async fn verify_for_startup() -> bool {
    refresh(true, ProbeMode::StartupOrManual).await.is_allowed()
}

pub fn start_monitor(app: tauri::AppHandle) {
    let mut updates = subscribe_access();
    let mut policy_updates = subscribe_access();
    tauri::async_runtime::spawn(async move {
        while updates.changed().await.is_ok() {
            let status = updates.borrow_and_update().clone();
            let _ = app.emit(EVENT, status);
        }
    });
    tauri::async_runtime::spawn(run_suspect_burst_loop());
    tauri::async_runtime::spawn(async move {
        loop {
            let current = policy_updates.borrow_and_update().clone();
            if current.enabled {
                if current.is_suspect() {
                    AUTHORITY.suspect_wakeup.notify_one();
                } else if current.state == CheckState::Mismatch {
                    // During Mismatch recovery, probe every 3.1s so the 2-wave
                    // unlock debounce can resolve promptly once network recovers.
                    refresh(true, ProbeMode::Patrol).await;
                    tokio::time::sleep(MISMATCH_UNLOCK_MIN_GAP + Duration::from_millis(100)).await;
                    continue;
                } else {
                    refresh(false, ProbeMode::Patrol).await;
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            } else if policy_updates.changed().await.is_err() {
                return;
            }
        }
    });
}

#[tauri::command]
pub fn cmd_get_egress_restriction() -> EgressRestrictionStatus {
    with_gate(|gate| gate.status.clone())
}

#[tauri::command]
pub async fn cmd_set_egress_restriction(
    enabled: bool,
    expected_ip: String,
) -> Result<EgressRestrictionStatus, String> {
    let policy = Policy::from_input(enabled, &expected_ip)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _writer = lock(&SETTINGS_WRITER);
        save_policy(&config_path()?, &policy)?;
        with_gate(|gate| gate.replace(Ok(policy)));
        Ok::<_, String>(())
    })
    .await
    .map_err(|err| err.to_string())??;
    Ok(refresh(true, ProbeMode::StartupOrManual).await)
}

#[tauri::command]
pub async fn cmd_recheck_egress_restriction() -> EgressRestrictionStatus {
    refresh(true, ProbeMode::StartupOrManual).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after_ms(start: SampleTime, ms: u64) -> SampleTime {
        let elapsed = Duration::from_millis(ms);
        SampleTime {
            monotonic: start.monotonic + elapsed,
            wall: start.wall + elapsed,
        }
    }

    fn after(start: SampleTime, seconds: u64) -> SampleTime {
        after_ms(start, seconds * 1000)
    }

    fn policy(ip: &str) -> Policy {
        Policy::from_input(true, ip).unwrap()
    }

    fn obs(
        name: &'static str,
        tier: ProbeTier,
        kind: ProbeErrorKind,
        observed: Option<IpAddr>,
    ) -> EndpointObservation {
        EndpointObservation {
            name,
            tier,
            kind,
            observed,
            elapsed_ms: 42,
        }
    }

    #[test]
    fn input_requires_one_ip_and_canonicalizes_equivalent_ipv6() {
        for bad in [
            "",
            "node.example",
            "https://8.8.8.8",
            "8.8.8.8:443",
            "192.0.2.0/24",
            "[::1]",
            "8.8.8.8\n1.1.1.1",
        ] {
            assert!(Policy::from_input(true, bad).is_err());
        }
        assert_eq!(
            policy(" 2606:4700:4700:0:0:0:0:1111 ").expected_ip,
            "2606:4700:4700::1111"
        );
        assert_eq!(
            Policy::from_input(false, "bad stored setting")
                .unwrap()
                .expected_ip,
            ""
        );
    }

    #[test]
    fn rejects_nonpublic_literals_in_settings_and_probe_results() {
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.9",
            "192.168.3.1",
            "0.0.0.0",
            "169.254.1.2",
            "100.64.1.2",
            "198.18.0.1",
            "224.1.1.1",
            "255.255.255.255",
            "::",
            "::1",
            "fd00::1",
            "fe80::1",
            "ff01::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
        ] {
            assert!(Policy::from_input(true, address).is_err(), "{address}");
            assert!(
                parse_plain_ip_observation(address.as_bytes(), Some("text/plain")).is_none(),
                "{address}"
            );
        }
    }

    #[test]
    fn masks_ipv4_and_ipv6_without_exposing_full_address() {
        assert_eq!(mask_ip("192.204.18.77".parse().unwrap()), "192.204.x.x");
        assert_eq!(
            mask_ip("2606:4700:4700::1111".parse().unwrap()),
            "2606:4700::/32"
        );
    }

    #[test]
    fn cloudflare_trace_parser_enforces_host_binding_and_family_isolation() {
        let ok_v4 = b"fl=123f\nh=api.anthropic.com\nip=1.1.1.1\nts=1700000000\n";
        assert_eq!(
            parse_cloudflare_trace(ok_v4, "api.anthropic.com", true),
            Some("1.1.1.1".parse().unwrap())
        );
        // Cross-family (asking IPv6 when response has IPv4) must be rejected.
        assert_eq!(
            parse_cloudflare_trace(ok_v4, "api.anthropic.com", false),
            None
        );

        // Missing or mismatched h= must return None (InvalidPayload), never Mismatch.
        let wrong_host = b"h=captive.portal.local\nip=9.9.9.9\n";
        assert_eq!(
            parse_cloudflare_trace(wrong_host, "api.anthropic.com", true),
            None
        );
        let missing_host = b"ip=9.9.9.9\n";
        assert_eq!(
            parse_cloudflare_trace(missing_host, "api.anthropic.com", true),
            None
        );

        // IPv6 trace succeeds for IPv6 expectation and is rejected for IPv4.
        let ok_v6 = b"h=chatgpt.com\nip=2606:4700:4700::1111\n";
        assert_eq!(
            parse_cloudflare_trace(ok_v6, "chatgpt.com", false),
            Some("2606:4700:4700::1111".parse().unwrap())
        );
        assert_eq!(parse_cloudflare_trace(ok_v6, "chatgpt.com", true), None);
    }

    #[test]
    fn plain_ip_parser_rejects_html_oversized_and_multi_line_payloads() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        assert_eq!(
            parse_plain_ip_observation(b"1.1.1.1\n", Some("text/plain; charset=utf-8")),
            Some(ip)
        );
        assert_eq!(
            parse_plain_ip_observation(b"1.1.1.1", Some("text/plain")),
            Some(ip)
        );
        // Exact 45-byte body boundary passes; 46 bytes is rejected as InvalidPayload.
        let exact_45 = format!("1.1.1.1{}", " ".repeat(MAX_PLAIN_IP_BYTES - 7));
        assert_eq!(exact_45.len(), MAX_PLAIN_IP_BYTES);
        assert_eq!(
            parse_plain_ip_observation(exact_45.as_bytes(), Some("text/plain")),
            Some(ip)
        );
        let over_45 = format!("1.1.1.1{}", " ".repeat(MAX_PLAIN_IP_BYTES - 6));
        assert_eq!(over_45.len(), MAX_PLAIN_IP_BYTES + 1);
        assert_eq!(
            parse_plain_ip_observation(over_45.as_bytes(), Some("text/plain")),
            None
        );
        // Missing, empty, or non-text/plain Content-Type must be rejected.
        assert_eq!(parse_plain_ip_observation(b"1.1.1.1\n", None), None);
        assert_eq!(parse_plain_ip_observation(b"1.1.1.1\n", Some("")), None);
        assert_eq!(
            parse_plain_ip_observation(b"1.1.1.1\n", Some("text/html")),
            None
        );
        assert_eq!(
            parse_plain_ip_observation(b"1.1.1.1\n", Some("text/plaintext")),
            None
        );
        for body in [
            b"" as &[u8],
            b"1.1.1.1\n9.9.9.9",
            b"<html>login</html>",
            &[b'1'; MAX_PLAIN_IP_BYTES + 1],
        ] {
            assert_eq!(parse_plain_ip_observation(body, Some("text/plain")), None);
        }
    }

    #[test]
    fn same_wave_tier1_conflict_always_produces_mismatch_regardless_of_order() {
        let expected: IpAddr = "1.1.1.1".parse().unwrap();
        let bad: IpAddr = "9.9.9.9".parse().unwrap();
        let mut cal = HashMap::new();

        // Match first, Mismatch second -> MUST be Mismatch
        let wave_a = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Match, Some(expected)),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Mismatch, Some(bad)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_a, &mut cal),
            WaveVerdict::Mismatch {
                observed: bad,
                source: "chatgpt-trace",
            }
        );

        // Mismatch first, Match second -> MUST be Mismatch
        let wave_b = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Mismatch, Some(bad)),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_b, &mut cal),
            WaveVerdict::Mismatch {
                observed: bad,
                source: "anthropic-trace",
            }
        );
    }

    #[test]
    fn split_routed_tier2_calibration_disarms_false_mismatch_veto() {
        let expected: IpAddr = "1.1.1.1".parse().unwrap();
        let direct_cn: IpAddr = "8.8.8.8".parse().unwrap();
        let mut cal = HashMap::new();

        // Wave 1: Tier-1 matches expected; aws-checkip returns direct_cn (SplitRouted),
        // ipify-v4 matches expected (Aligned).
        let wave1 = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Match, Some(expected)),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Match, Some(expected)),
            obs("aws-checkip", ProbeTier::Tier2, ProbeErrorKind::Mismatch, Some(direct_cn)),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave1, &mut cal),
            WaveVerdict::Matched {
                observed: expected,
                source: "anthropic-trace",
            }
        );
        assert_eq!(cal.get("aws-checkip"), Some(&RouteCalibration::SplitRouted));
        assert_eq!(cal.get("ipify-v4"), Some(&RouteCalibration::Aligned));

        // Wave 2: Tier-1 times out; SplitRouted aws-checkip returning direct_cn MUST NOT
        // trigger Mismatch; Aligned ipify-v4 returning expected rescues as Matched.
        let wave2 = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("aws-checkip", ProbeTier::Tier2, ProbeErrorKind::Mismatch, Some(direct_cn)),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave2, &mut cal),
            WaveVerdict::Matched {
                observed: expected,
                source: "ipify-v4",
            }
        );

        // Wave 3: Tier-1 times out and ONLY SplitRouted aws-checkip replies -> Unavailable (not Mismatch!).
        let wave3 = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("aws-checkip", ProbeTier::Tier2, ProbeErrorKind::Mismatch, Some(direct_cn)),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Timeout, None),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave3, &mut cal),
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            }
        );
    }

    #[test]
    fn uncalibrated_unknown_tier2_cannot_grant_match_or_mismatch_until_calibrated_aligned() {
        let expected: IpAddr = "1.1.1.1".parse().unwrap();
        let other: IpAddr = "9.9.9.9".parse().unwrap();
        let mut cal = HashMap::new();

        // 1. Tier-1 both timeout + uncalibrated Unknown Tier-2 returning expected_ip
        //    MUST fail closed as Unavailable (never grant Matched).
        let wave_unknown_match = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_unknown_match, &mut cal),
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            }
        );
        assert_eq!(cal.get("ipify-v4"), None);

        // 2. Tier-1 both timeout + uncalibrated Unknown Tier-2 returning a different IP
        //    MUST also return Unavailable (never false-lock as Mismatch).
        let wave_unknown_diff = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Mismatch, Some(other)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_unknown_diff, &mut cal),
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            }
        );

        // 3. Calibrate ipify-v4 as Aligned via a Tier-1 Matched wave.
        let wave_calibrate = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Match, Some(expected)),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_calibrate, &mut cal),
            WaveVerdict::Matched {
                observed: expected,
                source: "anthropic-trace",
            }
        );
        assert_eq!(cal.get("ipify-v4"), Some(&RouteCalibration::Aligned));

        // 4. Now that ipify-v4 is Aligned, it can rescue Tier-1 timeout as Matched...
        let wave_aligned_match = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Match, Some(expected)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_aligned_match, &mut cal),
            WaveVerdict::Matched {
                observed: expected,
                source: "ipify-v4",
            }
        );

        // ...and can veto as Mismatch if its observed IP diverges.
        let wave_aligned_mismatch = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("chatgpt-trace", ProbeTier::Tier1, ProbeErrorKind::Timeout, None),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::Mismatch, Some(other)),
        ];
        assert_eq!(
            evaluate_wave(expected, &wave_aligned_mismatch, &mut cal),
            WaveVerdict::Mismatch {
                observed: other,
                source: "ipify-v4",
            }
        );
    }

    #[test]
    fn cross_family_samples_never_cross_vote() {
        let expected_v4: IpAddr = "1.1.1.1".parse().unwrap();
        let v6_sample: IpAddr = "2606:4700:4700::1111".parse().unwrap();
        let mut cal = HashMap::new();
        let wave = vec![
            obs("anthropic-trace", ProbeTier::Tier1, ProbeErrorKind::InvalidPayload, Some(v6_sample)),
            obs("ipify-v4", ProbeTier::Tier2, ProbeErrorKind::InvalidPayload, Some(v6_sample)),
        ];
        assert_eq!(
            evaluate_wave(expected_v4, &wave, &mut cal),
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::InvalidPayload,
            }
        );
    }

    #[test]
    fn suspect_transient_recovery_preserves_lock_epoch_and_increments_admission_epoch() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let t0 = SampleTime::now();

        // Cold startup match
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t0,
            t0,
            ProbeMode::StartupOrManual,
        );
        assert_eq!(gate.status.state, CheckState::Matched);
        assert!(gate.status.is_allowed());
        let lock_before = gate.status.lock_epoch;
        let adm_before = gate.status.admission_epoch;

        // Patrol timeout enters Suspect (is_allowed=false immediately, lock_epoch unchanged, admission_epoch++)
        let t1 = after(t0, 15);
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            t1,
            after(t1, 3),
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Suspect);
        assert!(!gate.status.is_allowed());
        assert!(!gate.status.must_lock());
        assert_eq!(gate.status.lock_epoch, lock_before);
        assert_eq!(gate.status.admission_epoch, adm_before + 1);

        // Passive expire() during active Suspect (< 12s) MUST NOT preempt to Unavailable.
        gate.expire(after(t1, 10));
        assert_eq!(gate.status.state, CheckState::Suspect);
        assert_eq!(gate.status.lock_epoch, lock_before);

        // Burst wave 1 recovers -> back to Matched without incrementing lock_epoch.
        let t2 = after(t1, 5);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "chatgpt-trace",
            },
            t2,
            after_ms(t2, 200),
            ProbeMode::SuspectBurst,
        );
        assert_eq!(gate.status.state, CheckState::Matched);
        assert!(gate.status.is_allowed());
        assert_eq!(gate.status.lock_epoch, lock_before);
    }

    #[test]
    fn suspect_escalates_to_unavailable_after_three_failed_waves_or_12s_grace() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let t0 = SampleTime::now();
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t0,
            t0,
            ProbeMode::StartupOrManual,
        );
        let lock_before = gate.status.lock_epoch;

        // Enter Suspect on patrol timeout
        let t1 = after(t0, 15);
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            t1,
            t1,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Suspect);

        // Burst wave 1 & 2 fail -> stay Suspect
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            after(t1, 1),
            after(t1, 3),
            ProbeMode::SuspectBurst,
        );
        assert_eq!(gate.status.state, CheckState::Suspect);
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            after(t1, 4),
            after(t1, 6),
            ProbeMode::SuspectBurst,
        );
        assert_eq!(gate.status.state, CheckState::Suspect);

        // Burst wave 3 fails -> hard lock Unavailable + lock_epoch++
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            after(t1, 7),
            after(t1, 9),
            ProbeMode::SuspectBurst,
        );
        assert_eq!(gate.status.state, CheckState::Unavailable);
        assert!(gate.status.must_lock());
        assert_eq!(gate.status.lock_epoch, lock_before + 1);

        // Also test 12s absolute hard cap via expire()
        let mut gate2 = Gate::new(Ok(policy("1.1.1.1")));
        let e2 = gate2.status.policy_epoch;
        gate2.finish_wave(
            e2,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t0,
            t0,
            ProbeMode::StartupOrManual,
        );
        // 44s still Matched; 45s TTL transitions to Suspect (not Unavailable)
        gate2.expire(after(t0, 44));
        assert_eq!(gate2.status.state, CheckState::Matched);
        gate2.expire(after(t0, 45));
        assert_eq!(gate2.status.state, CheckState::Suspect);
        assert_eq!(gate2.status.lock_epoch, 0);
        // +11s still Suspect; +12s escalates to Unavailable hard lock
        gate2.expire(after(t0, 56));
        assert_eq!(gate2.status.state, CheckState::Suspect);
        gate2.expire(after(t0, 57));
        assert_eq!(gate2.status.state, CheckState::Unavailable);
        assert_eq!(gate2.status.lock_epoch, 1);
    }

    #[test]
    fn mismatch_locks_immediately_and_requires_two_waves_3s_apart_to_unlock() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        let bad: IpAddr = "9.9.9.9".parse().unwrap();
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let t0 = SampleTime::now();

        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t0,
            t0,
            ProbeMode::StartupOrManual,
        );
        assert!(gate.status.is_allowed());

        // 0ms immediate hard lock on Mismatch
        let t1 = after(t0, 5);
        gate.finish_wave(
            epoch,
            WaveVerdict::Mismatch {
                observed: bad,
                source: "anthropic-trace",
            },
            t1,
            t1,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Mismatch);
        assert!(gate.status.must_lock());
        assert_eq!(gate.status.lock_epoch, 1);

        // Wave 1 Matched -> stays Mismatch (streak 1/2)
        let t2 = after(t1, 1);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t2,
            t2,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Mismatch);

        // Wave 2 Matched too soon (< 3s) -> still Mismatch
        let t3 = after(t2, 2);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t3,
            t3,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Mismatch);

        // Wave 2 Matched after >= 3s -> unlocks to Matched
        let t4 = after(t2, 3);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t4,
            t4,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Matched);
        assert!(gate.status.is_allowed());
    }

    #[test]
    fn suspect_to_mismatch_locks_immediately_and_increments_lock_epoch() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        let bad: IpAddr = "9.9.9.9".parse().unwrap();
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let t0 = SampleTime::now();

        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t0,
            t0,
            ProbeMode::StartupOrManual,
        );
        let lock_before = gate.status.lock_epoch;
        let adm_before = gate.status.admission_epoch;

        // Patrol timeout enters Suspect: admission_epoch++, lock_epoch unchanged
        let t1 = after(t0, 15);
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            t1,
            after(t1, 3),
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Suspect);
        assert!(!gate.status.is_allowed());
        assert!(!gate.status.must_lock());
        assert_eq!(gate.status.lock_epoch, lock_before);
        assert_eq!(gate.status.admission_epoch, adm_before + 1);

        // SuspectBurst detects Mismatch -> 0ms hard lock, lock_epoch++, observed_ip updated
        let t2 = after(t1, 4);
        gate.finish_wave(
            epoch,
            WaveVerdict::Mismatch {
                observed: bad,
                source: "anthropic-trace",
            },
            t2,
            t2,
            ProbeMode::SuspectBurst,
        );
        assert_eq!(gate.status.state, CheckState::Mismatch);
        assert!(gate.status.must_lock());
        assert!(!gate.status.is_allowed());
        assert_eq!(gate.status.lock_epoch, lock_before + 1);
        assert_eq!(gate.status.observed_ip.as_deref(), Some("9.9.9.9"));

        // Single subsequent Matched wave must not immediately unlock Mismatch
        let t3 = after(t2, 1);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t3,
            t3,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Mismatch);
    }

    #[test]
    fn finish_wave_does_not_discard_valid_sample_at_6001ms_and_fresh_exit_enforces_3s_max_age() {
        let ip: IpAddr = "1.1.1.1".parse().unwrap();
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let start = SampleTime::now();

        // A valid sample whose mutex acquisition landed at 6.001s MUST NOT be discarded
        // (fixes old Gate::finish double-timeout bug).
        let finish_time = after_ms(start, 6_001);
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            start,
            finish_time,
            ProbeMode::Patrol,
        );
        assert_eq!(gate.status.state, CheckState::Matched);

        // However, caller-requested 3s freshness strictly checks age < 3.000s:
        assert_eq!(
            gate.fresh_ip_at(after_ms(start, 2_900), Duration::from_secs(3)),
            Ok(Some(ip))
        );
        assert!(gate
            .fresh_ip_at(after_ms(start, 3_000), Duration::from_secs(3))
            .is_err());
        assert!(gate
            .fresh_ip_at(after_ms(start, 4_000), Duration::from_secs(3))
            .is_err());
    }

    #[test]
    fn rejects_samples_crossing_sleep_or_policy_replacement() {
        let mut gate = Gate::new(Ok(policy("1.1.1.1")));
        let epoch = gate.status.policy_epoch;
        let t = SampleTime::now();
        let ip: IpAddr = gate.status.expected_ip.parse().unwrap();
        let wake = SampleTime {
            monotonic: t.monotonic,
            wall: t.wall + Duration::from_secs(60),
        };
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t,
            wake,
            ProbeMode::StartupOrManual,
        );
        assert!(gate.status.must_lock());
        gate.replace(Ok(policy("9.9.9.9")));
        gate.finish_wave(
            epoch,
            WaveVerdict::Matched {
                observed: ip,
                source: "anthropic-trace",
            },
            t,
            t,
            ProbeMode::StartupOrManual,
        );
        assert_eq!(gate.status.state, CheckState::Checking);
        gate.replace(Ok(Policy::default()));
        gate.finish_wave(
            epoch,
            WaveVerdict::Unavailable {
                reason: ProbeErrorKind::Timeout,
            },
            t,
            t,
            ProbeMode::StartupOrManual,
        );
        assert_eq!(gate.status.state, CheckState::Disabled);
    }

    #[test]
    fn policy_storage_preserves_other_keys_and_malformed_data_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        assert!(Gate::new(load_policy(&path)).status.is_allowed());
        std::fs::write(&path, r#"{"proxySettings":{"enabled":true}}"#).unwrap();
        save_policy(&path, &policy("1.1.1.1")).unwrap();
        let root = crate::config_io::read_config_json(&path).unwrap();
        assert_eq!(root["proxySettings"]["enabled"], true);
        assert_eq!(root["egressRestriction"]["expectedIp"], "1.1.1.1");
        assert_eq!(
            Gate::new(load_policy(&path)).status.state,
            CheckState::Checking
        );
        for malformed in [
            "bad json",
            "[]",
            r#"{"egressRestriction":{}}"#,
            r#"{"egressRestriction":{"enabled":true,"expectedIp":"bad"}}"#,
        ] {
            std::fs::write(&path, malformed).unwrap();
            assert!(Gate::new(load_policy(&path)).status.must_lock());
        }
    }

    #[tokio::test]
    async fn model_turn_admission_is_open_without_a_configured_restriction() {
        // The test authority starts with the default (disabled) policy.
        assert_eq!(fresh_exit_ip(Duration::ZERO).await, Ok(None));
        assert_eq!(admit_async(ADMISSION_HOLD_TIMEOUT).await, Ok(None));
        assert!(crate::proxy_config::ensure_model_egress_admitted().is_ok());
    }
}
