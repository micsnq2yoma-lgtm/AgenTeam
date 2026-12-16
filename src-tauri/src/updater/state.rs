//! Pure updater coordinator state machine (four-dimensional epochs, phases,
//! error codes, exact IPC snapshot schema).
//!
//! Contract: specs/tech_docs/iss023-desktop-beta-channel.md §4.4, §5.2-5.4.

use super::cache::{CacheChannel, CacheMeta};
use super::version::is_strict_newer;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdaterChannel {
    Stable,
    Beta,
}

impl UpdaterChannel {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Beta => "beta",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UpdaterPhase {
    Idle,
    Checking,
    Available,
    Downloading,
    Ready,
    Authorizing,
    Installing,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum UpdaterErrorCode {
    Revoked,
    IntegrityError,
    Offline,
    ServerError,
    BetaNotEligible,
    Unauthorized,
    EgressBlocked,
    VersionMismatch,
}

impl UpdaterErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Revoked => "REVOKED",
            Self::IntegrityError => "INTEGRITY_ERROR",
            Self::Offline => "OFFLINE",
            Self::ServerError => "SERVER_ERROR",
            Self::BetaNotEligible => "BETA_NOT_ELIGIBLE",
            Self::Unauthorized => "UNAUTHORIZED",
            Self::EgressBlocked => "EGRESS_BLOCKED",
            Self::VersionMismatch => "VERSION_MISMATCH",
        }
    }

    /// Short UI status copy from §5.2 (None means silent fallback / hidden).
    pub const fn short_status_zh(self) -> Option<&'static str> {
        match self {
            Self::Revoked => Some("此版本已撤回"),
            Self::IntegrityError => Some("更新文件无效"),
            Self::Offline | Self::ServerError | Self::EgressBlocked | Self::VersionMismatch => {
                Some("稍后重试")
            }
            Self::BetaNotEligible | Self::Unauthorized => None,
        }
    }

    /// Errors that belong exclusively to beta-channel eligibility, Hub beta
    /// authentication, or beta release revocation. Once the user explicitly
    /// settles on the stable channel, these stale beta errors must not linger.
    pub const fn is_beta_only(self) -> bool {
        matches!(
            self,
            Self::BetaNotEligible | Self::Unauthorized | Self::Revoked
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterSnapshot {
    pub sequence: u64,
    pub operation_id: Option<String>,
    pub channel_epoch: u64,
    pub account_epoch: u64,
    pub admission_epoch: u64,
    pub selected_channel: UpdaterChannel,
    pub channel: UpdaterChannel,
    pub eligible: Option<bool>,
    pub phase: UpdaterPhase,
    pub running_version: String,
    pub version: Option<String>,
    pub channel_head_version: Option<String>,
    pub release_id: Option<String>,
    pub generation: Option<u64>,
    pub error_code: Option<UpdaterErrorCode>,
    pub progress: Option<UpdaterProgress>,
    pub updated_at: String,
    pub notes: Option<String>,
    pub skipped_version: Option<String>,
    pub auto_check_enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationTicket {
    pub operation_id: String,
    pub channel_epoch: u64,
    pub account_epoch: u64,
    pub admission_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EligibilityView {
    pub eligible: bool,
    pub org_slug: String,
    pub default_channel: String,
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[derive(Debug, Clone)]
pub struct CoordinatorCore {
    sequence: u64,
    operation_id: Option<String>,
    channel_epoch: u64,
    account_epoch: u64,
    admission_epoch: u64,
    selected_channel: UpdaterChannel,
    channel: UpdaterChannel,
    eligible: Option<bool>,
    org_slug: Option<String>,
    default_channel: String,
    phase: UpdaterPhase,
    running_version: String,
    version: Option<String>,
    channel_head_version: Option<String>,
    release_id: Option<String>,
    generation: Option<u64>,
    error_code: Option<UpdaterErrorCode>,
    progress: Option<UpdaterProgress>,
    updated_at: String,
    notes: Option<String>,
    ready_notes: Option<String>,
    skipped_stable_version: Option<String>,
    skipped_beta_version: Option<String>,
    auto_check_enabled: bool,
    /// Bound Ready metadata (verified active cache offer). Never serialized.
    ready_meta: Option<CacheMeta>,
    last_account_signed_in: Option<bool>,
}

impl CoordinatorCore {
    pub fn new(running_version: impl Into<String>) -> Self {
        Self {
            sequence: 0,
            operation_id: None,
            channel_epoch: 0,
            account_epoch: 0,
            admission_epoch: 0,
            selected_channel: UpdaterChannel::Stable,
            channel: UpdaterChannel::Stable,
            eligible: None,
            org_slug: None,
            default_channel: "stable".to_string(),
            phase: UpdaterPhase::Idle,
            running_version: running_version.into(),
            version: None,
            channel_head_version: None,
            release_id: None,
            generation: None,
            error_code: None,
            progress: None,
            updated_at: now_rfc3339(),
            notes: None,
            ready_notes: None,
            skipped_stable_version: None,
            skipped_beta_version: None,
            auto_check_enabled: true,
            ready_meta: None,
            last_account_signed_in: None,
        }
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        UpdaterSnapshot {
            sequence: self.sequence,
            operation_id: self.operation_id.clone(),
            channel_epoch: self.channel_epoch,
            account_epoch: self.account_epoch,
            admission_epoch: self.admission_epoch,
            selected_channel: self.selected_channel,
            channel: self.channel,
            eligible: self.eligible,
            phase: self.phase,
            running_version: self.running_version.clone(),
            version: self.version.clone(),
            channel_head_version: self.channel_head_version.clone(),
            release_id: self.release_id.clone(),
            generation: self.generation,
            error_code: self.error_code,
            progress: self.progress,
            updated_at: self.updated_at.clone(),
            notes: self.notes.clone(),
            skipped_version: self.skipped_version_for(self.selected_channel).map(str::to_string),
            auto_check_enabled: self.auto_check_enabled,
        }
    }

    fn touch(&mut self) {
        self.sequence = self.sequence.saturating_add(1);
        self.updated_at = now_rfc3339();
    }

    pub fn selected_channel(&self) -> UpdaterChannel {
        self.selected_channel
    }

    pub fn effective_channel(&self) -> UpdaterChannel {
        self.channel
    }

    pub fn eligible(&self) -> Option<bool> {
        self.eligible
    }

    pub fn org_slug(&self) -> Option<&str> {
        self.org_slug.as_deref()
    }

    pub fn default_channel(&self) -> &str {
        &self.default_channel
    }

    pub fn eligible_view(&self) -> EligibilityView {
        EligibilityView {
            eligible: self.eligible.unwrap_or(false),
            org_slug: self.org_slug.clone().unwrap_or_default(),
            default_channel: self.default_channel.clone(),
        }
    }

    pub fn generation(&self) -> Option<u64> {
        self.generation
    }

    pub fn ready_meta(&self) -> Option<&CacheMeta> {
        self.ready_meta.as_ref()
    }

    pub fn phase(&self) -> UpdaterPhase {
        self.phase
    }

    pub fn auto_check_enabled(&self) -> bool {
        self.auto_check_enabled
    }

    pub fn skipped_version_for(&self, channel: UpdaterChannel) -> Option<&str> {
        match channel {
            UpdaterChannel::Stable => self.skipped_stable_version.as_deref(),
            UpdaterChannel::Beta => self.skipped_beta_version.as_deref(),
        }
    }

    pub fn load_preferences(
        &mut self,
        auto_check_enabled: bool,
        skipped_stable_version: Option<String>,
        skipped_beta_version: Option<String>,
    ) {
        self.auto_check_enabled = auto_check_enabled;
        self.skipped_stable_version = skipped_stable_version;
        self.skipped_beta_version = skipped_beta_version;
    }

    pub fn set_auto_check_enabled(&mut self, enabled: bool) -> bool {
        if self.auto_check_enabled == enabled {
            return false;
        }
        self.auto_check_enabled = enabled;
        self.touch();
        true
    }

    pub fn clear_skipped_version_for(&mut self, channel: UpdaterChannel) -> bool {
        let slot = match channel {
            UpdaterChannel::Stable => &mut self.skipped_stable_version,
            UpdaterChannel::Beta => &mut self.skipped_beta_version,
        };
        if slot.take().is_some() {
            self.touch();
            true
        } else {
            false
        }
    }

    /// Record a skipped version for `channel`. When targeting the currently
    /// selected channel (and not already committed to OS installation),
    /// invalidates any active check/download ticket, clears candidate/ready
    /// UI state, and transitions back to `Idle`.
    pub fn apply_skip_version(&mut self, channel: UpdaterChannel, version: String) -> bool {
        let slot = match channel {
            UpdaterChannel::Stable => &mut self.skipped_stable_version,
            UpdaterChannel::Beta => &mut self.skipped_beta_version,
        };
        let pref_changed = slot.as_deref() != Some(version.as_str());
        *slot = Some(version);

        let mut state_changed = pref_changed;
        if channel == self.selected_channel
            && !matches!(
                self.phase,
                UpdaterPhase::Authorizing | UpdaterPhase::Installing
            )
            && (self.operation_id.is_some()
                || matches!(
                    self.phase,
                    UpdaterPhase::Checking
                        | UpdaterPhase::Available
                        | UpdaterPhase::Downloading
                        | UpdaterPhase::Ready
                )
                || self.ready_meta.is_some()
                || self.notes.is_some()
                || self.version.is_some())
        {
            self.operation_id = None;
            self.phase = UpdaterPhase::Idle;
            self.error_code = None;
            self.progress = None;
            self.version = None;
            self.release_id = None;
            self.generation = None;
            self.notes = None;
            self.ready_meta = None;
            self.ready_notes = None;
            state_changed = true;
        }
        if state_changed {
            self.touch();
        }
        state_changed
    }

    pub fn is_busy(&self) -> bool {
        self.operation_id.is_some()
            || matches!(
                self.phase,
                UpdaterPhase::Checking
                    | UpdaterPhase::Downloading
                    | UpdaterPhase::Authorizing
                    | UpdaterPhase::Installing
            )
    }

    pub fn current_operation_id(&self) -> Option<&str> {
        self.operation_id.as_deref()
    }

    pub fn ticket(&self) -> Option<OperationTicket> {
        self.operation_id.as_ref().map(|operation_id| OperationTicket {
            operation_id: operation_id.clone(),
            channel_epoch: self.channel_epoch,
            account_epoch: self.account_epoch,
            admission_epoch: self.admission_epoch,
        })
    }

    pub fn is_current(&self, ticket: &OperationTicket) -> bool {
        self.operation_id.as_deref() == Some(ticket.operation_id.as_str())
            && self.channel_epoch == ticket.channel_epoch
            && self.account_epoch == ticket.account_epoch
            && self.admission_epoch == ticket.admission_epoch
    }

    fn begin_operation_locked(&mut self, phase: UpdaterPhase) -> OperationTicket {
        self.operation_id = Some(uuid::Uuid::new_v4().to_string());
        self.phase = phase;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.touch();
        self.ticket().expect("operation id just created")
    }

    /// Begin a check operation. Callers must verify `!is_busy()` first.
    /// Keeps any previously bound Ready candidate so an offline/5xx check can
    /// restore the existing Ready state instead of dropping it.
    pub fn begin_check(&mut self) -> OperationTicket {
        self.begin_operation_locked(UpdaterPhase::Checking)
    }

    /// Captured epoch tuple `(channel_epoch, account_epoch, admission_epoch)`.
    pub fn epochs(&self) -> (u64, u64, u64) {
        (self.channel_epoch, self.account_epoch, self.admission_epoch)
    }

    /// 204 or manifest says `version <= running`: keep subscription/preference,
    /// clear in-flight operation, return to Idle without error.
    pub fn apply_no_update(&mut self, ticket: &OperationTicket, head_version: Option<String>) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = head_version;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
        true
    }

    /// Check discovered a newer, non-skipped release that is not yet cached on
    /// disk: enter `Available` with release notes and wait for explicit user
    /// confirmation before downloading.
    pub fn apply_available(
        &mut self,
        ticket: &OperationTicket,
        version: &str,
        release_id: Option<&str>,
        generation: Option<u64>,
        notes: Option<String>,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.operation_id = None;
        self.phase = UpdaterPhase::Available;
        self.error_code = None;
        self.progress = None;
        self.version = Some(version.to_string());
        self.channel_head_version = Some(version.to_string());
        self.release_id = release_id.map(str::to_string);
        self.generation = generation;
        self.notes = notes;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
        true
    }

    /// Transition from `Available` to `Downloading` upon explicit user action,
    /// preserving candidate version/release_id/generation/notes without UI flicker.
    pub fn begin_download_from_available(
        &mut self,
        total_bytes: Option<u64>,
    ) -> Option<OperationTicket> {
        if self.is_busy() || self.phase != UpdaterPhase::Available || self.version.is_none() {
            return None;
        }
        self.operation_id = Some(uuid::Uuid::new_v4().to_string());
        self.phase = UpdaterPhase::Downloading;
        self.error_code = None;
        self.progress = Some(UpdaterProgress {
            downloaded_bytes: 0,
            total_bytes,
        });
        self.touch();
        self.ticket()
    }

    pub fn begin_download(
        &mut self,
        ticket: &OperationTicket,
        version: &str,
        release_id: &str,
        generation: u64,
        total_bytes: Option<u64>,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.phase = UpdaterPhase::Downloading;
        self.error_code = None;
        self.version = Some(version.to_string());
        self.release_id = Some(release_id.to_string());
        self.generation = Some(generation);
        self.channel_head_version = Some(version.to_string());
        self.progress = Some(UpdaterProgress {
            downloaded_bytes: 0,
            total_bytes,
        });
        // Keep any previously bound Ready candidate so an offline/timeout/5xx
        // failure on this new operation can restore it instead of dropping the
        // verified cache from the UI.
        self.touch();
        true
    }

    /// Stable-channel download start before SHA-256/size are known. The
    /// deterministic release id is derived once the stream completes.
    #[cfg(test)]
    pub fn begin_download_without_release(
        &mut self,
        ticket: &OperationTicket,
        version: &str,
        total_bytes: Option<u64>,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.phase = UpdaterPhase::Downloading;
        self.error_code = None;
        self.version = Some(version.to_string());
        self.release_id = None;
        self.generation = None;
        self.channel_head_version = Some(version.to_string());
        self.progress = Some(UpdaterProgress {
            downloaded_bytes: 0,
            total_bytes,
        });
        // Preserve a previously bound Ready candidate across a new operation
        // that may fail offline/server-side (see apply_network_error).
        self.touch();
        true
    }

    pub fn apply_progress(
        &mut self,
        ticket: &OperationTicket,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
    ) -> bool {
        if !self.is_current(ticket) || self.phase != UpdaterPhase::Downloading {
            return false;
        }
        let progress = UpdaterProgress {
            downloaded_bytes,
            total_bytes,
        };
        if self.progress == Some(progress) {
            return true;
        }
        self.progress = Some(progress);
        self.touch();
        true
    }

    #[cfg(test)]
    pub fn apply_ready(&mut self, ticket: &OperationTicket, meta: CacheMeta) -> bool {
        let existing_notes = self.notes.clone();
        self.apply_ready_with_notes(ticket, meta, existing_notes)
    }

    pub fn apply_ready_with_notes(
        &mut self,
        ticket: &OperationTicket,
        meta: CacheMeta,
        notes: Option<String>,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.operation_id = None;
        self.phase = UpdaterPhase::Ready;
        self.error_code = None;
        self.progress = None;
        self.version = Some(meta.version.clone());
        self.release_id = Some(meta.release_id.clone());
        self.generation = Some(meta.generation);
        if is_strict_newer(&meta.version, &self.running_version) {
            self.channel_head_version = Some(meta.version.clone());
        }
        self.notes = notes.clone();
        self.ready_notes = notes;
        self.ready_meta = Some(meta);
        self.touch();
        true
    }

    pub fn apply_integrity_error(&mut self, ticket: &OperationTicket) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.fail_with_clean_candidate(UpdaterErrorCode::IntegrityError);
        true
    }

    fn fail_with_clean_candidate(&mut self, code: UpdaterErrorCode) {
        self.operation_id = None;
        self.phase = UpdaterPhase::Error;
        self.error_code = Some(code);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    fn restore_ready_or_error(&mut self, code: UpdaterErrorCode) {
        self.operation_id = None;
        self.progress = None;
        match self.ready_meta.clone() {
            Some(meta)
                if meta.channel == CacheChannel::from(self.channel)
                    && is_strict_newer(&meta.version, &self.running_version) =>
            {
                self.phase = UpdaterPhase::Ready;
                self.version = Some(meta.version.clone());
                self.release_id = Some(meta.release_id.clone());
                self.generation = Some(meta.generation);
                self.notes = self.ready_notes.clone();
                self.error_code = Some(code);
            }
            _ => {
                self.phase = UpdaterPhase::Error;
                self.error_code = Some(code);
                self.version = None;
                self.release_id = None;
                self.generation = None;
                self.notes = None;
            }
        }
        self.touch();
    }

    /// Offline/timeout/5xx during check/download: preserve developer beta
    /// preference and verified local cache/current Ready state.
    pub fn apply_network_error(
        &mut self,
        ticket: &OperationTicket,
        code: UpdaterErrorCode,
    ) -> bool {
        debug_assert!(matches!(
            code,
            UpdaterErrorCode::Offline | UpdaterErrorCode::ServerError
        ));
        self.apply_error(ticket, code)
    }

    /// Generic operation failure that preserves any bound Ready candidate
    /// when the ticket is still current.
    pub fn apply_error(&mut self, ticket: &OperationTicket, code: UpdaterErrorCode) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.restore_ready_or_error(code);
        true
    }

    /// Egress gate denial/lock: increment admission_epoch and return to Idle,
    /// discarding in-flight results.
    pub fn apply_egress_blocked(&mut self, ticket: &OperationTicket) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.admission_epoch = self.admission_epoch.saturating_add(1);
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = Some(UpdaterErrorCode::EgressBlocked);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.touch();
        true
    }

    /// Unconditional egress lock while an operation runs (even if the caller
    /// only observes the gate watch change). Returns false when nothing ran.
    pub fn apply_gate_lock(&mut self) -> bool {
        if self.operation_id.is_none() && !self.is_busy() {
            return false;
        }
        self.admission_epoch = self.admission_epoch.saturating_add(1);
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = Some(UpdaterErrorCode::EgressBlocked);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.touch();
        true
    }

    /// Latest/authorize-install 401/403 explicit loss: silent fallback to
    /// stable, clear beta pending cache binding and collapse beta UI.
    pub fn apply_explicit_loss(&mut self, code: UpdaterErrorCode) -> bool {
        debug_assert!(matches!(
            code,
            UpdaterErrorCode::BetaNotEligible | UpdaterErrorCode::Unauthorized
        ));
        self.admission_epoch = self.admission_epoch.saturating_add(1);
        if self.selected_channel != UpdaterChannel::Stable
            || self.channel != UpdaterChannel::Stable
        {
            self.channel_epoch = self.channel_epoch.saturating_add(1);
        }
        self.selected_channel = UpdaterChannel::Stable;
        self.channel = UpdaterChannel::Stable;
        self.eligible = Some(false);
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = Some(code);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
        true
    }

    /// 410 RELEASE_REVOKED/409/404 install-time cache cleanup: keep beta
    /// subscription, optionally bump generation, clear candidate and surface
    /// the given error code without automatically rechecking.
    pub fn apply_install_cache_failure(
        &mut self,
        release_id: &str,
        code: UpdaterErrorCode,
        bump_generation: bool,
    ) -> bool {
        let _ = release_id;
        if bump_generation {
            let previous = self
                .ready_meta
                .as_ref()
                .map(|meta| meta.generation)
                .or(self.generation)
                .unwrap_or(0);
            self.generation = Some(previous.saturating_add(1));
        }
        self.operation_id = None;
        self.phase = UpdaterPhase::Error;
        self.error_code = Some(code);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
        true
    }

    /// Begin stable-channel install verification directly in Installing while
    /// preserving the bound Ready candidate fields for snapshot truthfulness.
    pub fn begin_stable_install(&mut self) -> Option<OperationTicket> {
        if self.is_busy() || !self.is_renderable_ready() {
            return None;
        }
        let ticket = self.begin_operation_locked(UpdaterPhase::Installing);
        if let Some(meta) = &self.ready_meta {
            self.version = Some(meta.version.clone());
            self.release_id = Some(meta.release_id.clone());
            self.generation = Some(meta.generation);
            self.notes = self.ready_notes.clone();
        }
        Some(ticket)
    }

    /// Start a fresh online authorize-install operation on top of a Ready
    /// candidate (new operation_id, new nonce, captured epochs).
    pub fn start_authorize_operation(&mut self) -> OperationTicket {
        let op = self.begin_operation_locked(UpdaterPhase::Authorizing);
        self.notes = self.ready_notes.clone();
        op
    }

    pub fn begin_authorize(&mut self, ticket: &OperationTicket) -> bool {
        if !self.is_current(ticket) || self.ready_meta.is_none() {
            return false;
        }
        self.phase = UpdaterPhase::Authorizing;
        self.error_code = None;
        self.progress = None;
        self.touch();
        true
    }

    /// Persist/broadcast the authorize-install generation. A lower generation
    /// than the local record is rejected as invalid.
    pub fn apply_authorized_generation(
        &mut self,
        ticket: &OperationTicket,
        release_id: &str,
        generation: u64,
    ) -> Result<bool, String> {
        if !self.is_current(ticket) {
            return Ok(false);
        }
        let Some(meta) = self.ready_meta.as_mut() else {
            return Err("no ready candidate".into());
        };
        if meta.release_id != release_id {
            return Err("authorized release id mismatch".into());
        }
        if generation < meta.generation {
            return Err("authorized generation regressed".into());
        }
        meta.generation = generation;
        self.generation = Some(generation);
        self.touch();
        Ok(true)
    }

    pub fn begin_installing(&mut self, ticket: &OperationTicket) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.phase = UpdaterPhase::Installing;
        self.error_code = None;
        self.progress = None;
        if let Some(meta) = &self.ready_meta {
            self.version = Some(meta.version.clone());
            self.release_id = Some(meta.release_id.clone());
            self.generation = Some(meta.generation);
            self.notes = self.ready_notes.clone();
        }
        self.touch();
        true
    }

    /// Local platform install failure: restore the still-verified Ready
    /// candidate (if any) with the supplied error code, without touching the
    /// active cache on disk.
    pub fn apply_install_local_error(
        &mut self,
        ticket: &OperationTicket,
        code: UpdaterErrorCode,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        self.restore_ready_or_error(code);
        true
    }

    /// Install-time offline/5xx preserves Ready state and active cache.
    pub fn apply_install_network_error(
        &mut self,
        ticket: &OperationTicket,
        code: UpdaterErrorCode,
    ) -> bool {
        if !self.is_current(ticket) {
            return false;
        }
        debug_assert!(matches!(
            code,
            UpdaterErrorCode::Offline | UpdaterErrorCode::ServerError
        ));
        self.restore_ready_or_error(code);
        true
    }

    /// User explicitly switches to stable: synchronous 0ms clear of beta
    /// candidate/UI with incremented channel epoch.
    pub fn switch_to_stable(&mut self) {
        self.channel_epoch = self.channel_epoch.saturating_add(1);
        self.selected_channel = UpdaterChannel::Stable;
        self.channel = UpdaterChannel::Stable;
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    /// Clear a stale beta-only error code while already on the stable channel
    /// (for example after `switch_to_beta_denied` or `apply_explicit_loss`
    /// already fell back to `stable`). Does not bump `channel_epoch`, does not
    /// touch valid stable candidates, and never swallows genuine stable-channel
    /// errors (`Offline`, `ServerError`, `EgressBlocked`, `IntegrityError`,
    /// `VersionMismatch`). Returns `true` when state changed.
    pub fn clear_stale_beta_error_on_stable(&mut self) -> bool {
        if self.selected_channel != UpdaterChannel::Stable
            || self.channel != UpdaterChannel::Stable
        {
            return false;
        }
        if !self.error_code.is_some_and(UpdaterErrorCode::is_beta_only) {
            return false;
        }
        self.error_code = None;
        if self.phase == UpdaterPhase::Error {
            self.phase = UpdaterPhase::Idle;
        }
        self.touch();
        true
    }

    /// User switches to beta after Rust confirmed login + valid eligibility.
    pub fn switch_to_beta_allowed(&mut self) {
        self.channel_epoch = self.channel_epoch.saturating_add(1);
        self.selected_channel = UpdaterChannel::Beta;
        self.channel = UpdaterChannel::Beta;
        self.eligible = Some(true);
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    /// Startup restore of a persisted beta preference that still matches the
    /// signed-in official Hub identity. Keeps the local subscription active
    /// without auto-triggering a beta check; install still requires live
    /// `authorize-install` revalidation.
    pub fn restore_beta_preference(&mut self, org_slug: String) {
        self.selected_channel = UpdaterChannel::Beta;
        self.channel = UpdaterChannel::Beta;
        self.eligible = Some(true);
        self.org_slug = Some(org_slug);
        self.default_channel = "stable".to_string();
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    /// Beta switch rejected (signed out / not eligible / query failed closed):
    /// fall back stable and set errorCode.
    pub fn switch_to_beta_denied(&mut self) {
        let channel_changes =
            self.selected_channel != UpdaterChannel::Stable || self.channel != UpdaterChannel::Stable;
        if channel_changes {
            self.channel_epoch = self.channel_epoch.saturating_add(1);
        }
        self.selected_channel = UpdaterChannel::Stable;
        self.channel = UpdaterChannel::Stable;
        self.eligible = Some(false);
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = Some(UpdaterErrorCode::BetaNotEligible);
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    /// Store eligibility query result. First eligible flip increments
    /// admission_epoch; explicit loss forces stable.
    pub fn set_eligibility_result(
        &mut self,
        eligible: bool,
        org_slug: Option<String>,
        default_channel: Option<String>,
    ) -> bool {
        if let Some(org) = org_slug {
            self.org_slug = Some(org);
        }
        if let Some(default_channel) = default_channel {
            if default_channel == "stable" || default_channel == "beta" {
                self.default_channel = default_channel;
            }
        }
        let previous = self.eligible;
        if previous == Some(eligible) {
            // No eligibility flip: no epoch change and no state churn.
            return false;
        }
        self.admission_epoch = self.admission_epoch.saturating_add(1);
        self.eligible = Some(eligible);
        self.operation_id = None;
        if !eligible {
            let channel_changed = self.selected_channel != UpdaterChannel::Stable
                || self.channel != UpdaterChannel::Stable;
            if channel_changed {
                self.channel_epoch = self.channel_epoch.saturating_add(1);
            }
            self.selected_channel = UpdaterChannel::Stable;
            self.channel = UpdaterChannel::Stable;
            self.progress = None;
            self.version = None;
            self.release_id = None;
            self.generation = None;
            self.notes = None;
            self.channel_head_version = None;
            self.ready_meta = None;
            self.ready_notes = None;
            if self.phase != UpdaterPhase::Error {
                self.phase = UpdaterPhase::Idle;
            }
        } else {
            if matches!(
                self.error_code,
                Some(UpdaterErrorCode::BetaNotEligible | UpdaterErrorCode::Unauthorized)
            ) {
                self.error_code = None;
            }
            if self.selected_channel == UpdaterChannel::Beta
                && self.channel != UpdaterChannel::Beta
            {
                self.channel_epoch = self.channel_epoch.saturating_add(1);
                self.channel = UpdaterChannel::Beta;
            }
        }
        self.touch();
        true
    }

    /// Hub account session state changed (login/logout/switch user). Bumps
    /// account_epoch, cancels anything in flight and clears cross-account cache
    /// references; beta eligibility must be re-queried.
    pub fn on_account_session_changed(&mut self, signed_in: bool) {
        self.last_account_signed_in = Some(signed_in);
        self.account_epoch = self.account_epoch.saturating_add(1);
        self.admission_epoch = self.admission_epoch.saturating_add(1);
        if self.selected_channel != UpdaterChannel::Stable || self.channel != UpdaterChannel::Stable {
            self.channel_epoch = self.channel_epoch.saturating_add(1);
        }
        self.selected_channel = UpdaterChannel::Stable;
        self.channel = UpdaterChannel::Stable;
        self.eligible = if signed_in { None } else { Some(false) };
        self.operation_id = None;
        self.phase = UpdaterPhase::Idle;
        self.error_code = None;
        self.progress = None;
        self.version = None;
        self.release_id = None;
        self.generation = None;
        self.notes = None;
        self.channel_head_version = None;
        self.ready_meta = None;
        self.ready_notes = None;
        self.touch();
    }

    /// Restore a verified startup cache entry matching the effective channel,
    /// target, scope and `running < version` rule.
    #[cfg(test)]
    pub fn restore_ready_from_cache(&mut self, meta: CacheMeta) -> bool {
        self.restore_ready_from_cache_with_notes(meta, None)
    }

    pub fn restore_ready_from_cache_with_notes(
        &mut self,
        meta: CacheMeta,
        notes: Option<String>,
    ) -> bool {
        if meta.channel != CacheChannel::from(self.channel)
            || !is_strict_newer(&meta.version, &self.running_version)
        {
            return false;
        }
        self.operation_id = None;
        self.phase = UpdaterPhase::Ready;
        self.error_code = None;
        self.progress = None;
        self.version = Some(meta.version.clone());
        self.channel_head_version = Some(meta.version.clone());
        self.release_id = Some(meta.release_id.clone());
        self.generation = Some(meta.generation);
        self.notes = notes.clone();
        self.ready_notes = notes;
        self.ready_meta = Some(meta);
        self.touch();
        true
    }

    /// Record a Hub manifest head version even if not newer than running.
    pub fn record_channel_head(&mut self, version: Option<String>) {
        if self.channel_head_version != version {
            self.channel_head_version = version;
            self.touch();
        }
    }

    /// True when the candidate snapshot fields form a renderable Ready state.
    pub fn is_renderable_ready(&self) -> bool {
        self.phase == UpdaterPhase::Ready
            && self.channel == self.selected_channel
            && self.release_id.is_some()
            && self.generation.is_some()
            && self
                .version
                .as_deref()
                .is_some_and(|version| is_strict_newer(version, &self.running_version))
    }
}

impl From<UpdaterChannel> for CacheChannel {
    fn from(value: UpdaterChannel) -> Self {
        match value {
            UpdaterChannel::Stable => CacheChannel::Stable,
            UpdaterChannel::Beta => CacheChannel::Beta,
        }
    }
}

impl From<CacheChannel> for UpdaterChannel {
    fn from(value: CacheChannel) -> Self {
        match value {
            CacheChannel::Stable => UpdaterChannel::Stable,
            CacheChannel::Beta => UpdaterChannel::Beta,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::updater::version::stable_release_id;

    fn beta_meta(version: &str, generation: u64) -> CacheMeta {
        CacheMeta {
            schema_version: 2,
            channel: CacheChannel::Beta,
            target: "windows-x86_64".into(),
            scope: "beta-agenteam-dev-user_1".into(),
            release_id: "rel_01j9z3k4m5n6p7q8r9s0t1u2v3".into(),
            version: version.into(),
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
            size_bytes: 10,
            signature: "sig".into(),
            generation,
            downloaded_at: "2026-12-15T05:00:00Z".into(),
        }
    }

    fn stable_meta(version: &str) -> CacheMeta {
        let sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        CacheMeta {
            schema_version: 2,
            channel: CacheChannel::Stable,
            target: "windows-x86_64".into(),
            scope: "stable".into(),
            release_id: stable_release_id(sha).unwrap(),
            version: version.into(),
            sha256: sha.into(),
            size_bytes: 10,
            signature: "sig".into(),
            generation: 0,
            downloaded_at: "2026-12-15T05:00:00Z".into(),
        }
    }

    fn eligible_beta_core(running: &str) -> CoordinatorCore {
        let mut core = CoordinatorCore::new(running);
        core.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into()));
        core.switch_to_beta_allowed();
        core
    }

    #[test]
    fn snapshot_json_uses_exact_camel_case_contract_fields() {
        let core = CoordinatorCore::new("0.8.14");
        let value = serde_json::to_value(core.snapshot()).unwrap();
        let obj = value.as_object().unwrap();
        let expected = [
            "sequence",
            "operationId",
            "channelEpoch",
            "accountEpoch",
            "admissionEpoch",
            "selectedChannel",
            "channel",
            "eligible",
            "phase",
            "runningVersion",
            "version",
            "channelHeadVersion",
            "releaseId",
            "generation",
            "errorCode",
            "progress",
            "updatedAt",
            "notes",
            "skippedVersion",
            "autoCheckEnabled",
        ];
        assert_eq!(obj.len(), expected.len());
        for key in expected {
            assert!(obj.contains_key(key), "missing {key}");
        }
        assert_eq!(obj["selectedChannel"], serde_json::json!("stable"));
        assert_eq!(obj["channel"], serde_json::json!("stable"));
        assert_eq!(obj["phase"], serde_json::json!("idle"));
        assert_eq!(obj["eligible"], serde_json::Value::Null);
        assert_eq!(obj["runningVersion"], serde_json::json!("0.8.14"));
        assert_eq!(obj["notes"], serde_json::Value::Null);
        assert_eq!(obj["skippedVersion"], serde_json::Value::Null);
        assert_eq!(obj["autoCheckEnabled"], serde_json::json!(true));
    }

    #[test]
    fn sequence_is_monotonic_across_transitions() {
        let mut core = CoordinatorCore::new("0.8.14");
        let mut last = core.snapshot().sequence;
        let ticket = core.begin_check();
        let snap = core.snapshot();
        assert!(snap.sequence > last);
        last = snap.sequence;
        assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 1, Some(10)));
        assert!(core.snapshot().sequence > last);
        last = core.snapshot().sequence;
        assert!(core.apply_progress(&ticket, 5, Some(10)));
        assert!(core.snapshot().sequence > last);
        last = core.snapshot().sequence;
        assert!(core.apply_ready(&ticket, beta_meta("0.8.16", 1)));
        assert!(core.snapshot().sequence > last);
        let ready = core.snapshot();
        assert_eq!(ready.phase, UpdaterPhase::Ready);
        assert_eq!(ready.operation_id, None);
        assert_eq!(ready.release_id.as_deref(), Some("rel_01j9z3k4m5n6p7q8r9s0t1u2v3"));
        assert_eq!(ready.generation, Some(1));
        assert!(core.is_renderable_ready());
    }

    #[test]
    fn stale_ticket_cannot_commit_after_channel_switch_or_epoch_change() {
        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert_eq!(core.snapshot().channel, UpdaterChannel::Beta);
        let old_channel_epoch = core.snapshot().channel_epoch;
        core.switch_to_stable();
        let snap = core.snapshot();
        assert_eq!(snap.channel_epoch, old_channel_epoch + 1);
        assert_eq!(snap.version, None);
        assert_eq!(snap.release_id, None);
        assert_eq!(snap.generation, None);
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.operation_id, None);
        assert!(!core.is_current(&ticket));
        assert!(!core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 2, Some(10)));
        assert!(!core.apply_ready(&ticket, beta_meta("0.8.16", 2)));

        let ticket = core.begin_check();
        core.on_account_session_changed(true);
        assert!(!core.is_current(&ticket));
        assert_eq!(core.snapshot().account_epoch, 1);

        core.set_eligibility_result(true, Some("agenteam-dev".into()), None);
        core.switch_to_beta_allowed();
        let ticket = core.begin_check();
        assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 3, Some(10)));
        let admission_epoch = core.snapshot().admission_epoch;
        assert!(core.apply_egress_blocked(&ticket));
        let snap = core.snapshot();
        assert_eq!(snap.admission_epoch, admission_epoch + 1);
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::EgressBlocked));
        assert_eq!(snap.progress, None);
        assert!(!core.is_current(&ticket));
    }

    #[test]
    fn higher_beta_running_than_stable_head_never_downgrades_or_loops() {
        let mut core = CoordinatorCore::new("0.8.15");
        core.switch_to_stable();
        let ticket = core.begin_check();
        // Stable head 0.8.14 is lower than running 0.8.15.
        assert!(core.apply_no_update(&ticket, Some("0.8.14".into())));
        let snap = core.snapshot();
        assert_eq!(snap.channel, UpdaterChannel::Stable);
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.running_version, "0.8.15");
        assert_eq!(snap.channel_head_version.as_deref(), Some("0.8.14"));
        assert_eq!(snap.version, None);
        assert_eq!(snap.error_code, None);
        assert!(!is_strict_newer("0.8.14", &snap.running_version));

        // Later promotion to 0.8.15: running >= head, do not reinstall.
        let ticket = core.begin_check();
        core.record_channel_head(Some("0.8.15".into()));
        assert!(core.apply_no_update(&ticket, Some("0.8.15".into())));
        assert_eq!(core.snapshot().phase, UpdaterPhase::Idle);
        assert_eq!(core.snapshot().running_version, "0.8.15");
        assert_eq!(core.snapshot().channel_head_version.as_deref(), Some("0.8.15"));

        // Higher stable head 0.8.16 normal forward upgrade.
        let ticket = core.begin_check();
        assert!(core.begin_download(&ticket, "0.8.16", &stable_release_id("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef").unwrap(), 0, Some(10)));
        assert!(core.apply_ready(&ticket, stable_meta("0.8.16")));
        assert_eq!(core.snapshot().phase, UpdaterPhase::Ready);
        assert_eq!(core.snapshot().version.as_deref(), Some("0.8.16"));
    }

    #[test]
    fn no_update_204_keeps_beta_subscription_without_error() {
        let mut core = eligible_beta_core("0.8.15");
        let ticket = core.begin_check();
        assert!(core.apply_no_update(&ticket, None));
        let snap = core.snapshot();
        assert_eq!(snap.selected_channel, UpdaterChannel::Beta);
        assert_eq!(snap.channel, UpdaterChannel::Beta);
        assert_eq!(snap.eligible, Some(true));
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.error_code, None);
        assert_eq!(snap.operation_id, None);
    }

    #[test]
    fn revoked_install_keeps_subscription_bumps_generation_and_clears_candidate() {
        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 2, Some(10)));
        assert!(core.apply_ready(&ticket, beta_meta("0.8.16", 2)));
        assert!(core.apply_install_cache_failure(
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            UpdaterErrorCode::Revoked,
            true,
        ));
        let snap = core.snapshot();
        assert_eq!(snap.selected_channel, UpdaterChannel::Beta);
        assert_eq!(snap.channel, UpdaterChannel::Beta);
        assert_eq!(snap.eligible, Some(true));
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::Revoked));
        assert_eq!(snap.version, None);
        assert_eq!(snap.release_id, None);
        assert_eq!(snap.generation, Some(3));
        assert_eq!(snap.phase, UpdaterPhase::Error);
        assert_eq!(snap.operation_id, None);
        assert_eq!(UpdaterErrorCode::Revoked.short_status_zh(), Some("此版本已撤回"));
        assert!(core.ready_meta().is_none());
        assert!(core.ticket().is_none());
    }

    #[test]
    fn explicit_loss_401_403_falls_back_stable_and_clears_cache_binding() {
        for code in [UpdaterErrorCode::BetaNotEligible, UpdaterErrorCode::Unauthorized] {
            let mut core = eligible_beta_core("0.8.14");
            let ticket = core.begin_check();
            assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 1, Some(10)));
            let before = core.snapshot();
            core.apply_explicit_loss(code);
            let snap = core.snapshot();
            assert_eq!(snap.selected_channel, UpdaterChannel::Stable);
            assert_eq!(snap.channel, UpdaterChannel::Stable);
            assert_eq!(snap.eligible, Some(false));
            assert_eq!(snap.channel_epoch, before.channel_epoch + 1);
            assert_eq!(snap.admission_epoch, before.admission_epoch + 1);
            assert_eq!(snap.error_code, Some(code));
            assert_eq!(snap.phase, UpdaterPhase::Idle);
            assert_eq!(snap.version, None);
            assert_eq!(snap.release_id, None);
            assert_eq!(snap.generation, None);
            assert!(core.ready_meta().is_none());
            assert!(!core.is_current(&ticket));
            assert_eq!(code.short_status_zh(), None);
        }
    }

    #[test]
    fn offline_or_server_error_preserves_beta_preference_and_ready_cache() {
        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 4, Some(10)));
        assert!(core.apply_ready(&ticket, beta_meta("0.8.16", 4)));

        let ticket = core.begin_check();
        assert!(core.apply_network_error(&ticket, UpdaterErrorCode::Offline));
        let snap = core.snapshot();
        assert_eq!(snap.selected_channel, UpdaterChannel::Beta);
        assert_eq!(snap.channel, UpdaterChannel::Beta);
        assert_eq!(snap.eligible, Some(true));
        assert_eq!(snap.phase, UpdaterPhase::Ready);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::Offline));
        assert_eq!(snap.version.as_deref(), Some("0.8.16"));
        assert_eq!(snap.release_id.as_deref(), Some("rel_01j9z3k4m5n6p7q8r9s0t1u2v3"));
        assert_eq!(snap.generation, Some(4));
        assert_eq!(UpdaterErrorCode::Offline.short_status_zh(), Some("稍后重试"));
        assert!(core.is_renderable_ready());

        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert!(core.apply_network_error(&ticket, UpdaterErrorCode::ServerError));
        let snap = core.snapshot();
        assert_eq!(snap.selected_channel, UpdaterChannel::Beta);
        assert_eq!(snap.channel, UpdaterChannel::Beta);
        assert_eq!(snap.phase, UpdaterPhase::Error);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::ServerError));
        assert_eq!(snap.version, None);
    }

    #[test]
    fn network_error_during_new_download_restores_previously_ready_beta_candidate() {
        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert!(core.begin_download(
            &ticket,
            "0.8.16",
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            4,
            Some(10)
        ));
        assert!(core.apply_ready(&ticket, beta_meta("0.8.16", 4)));

        // A subsequent check finds a newer candidate and starts downloading it;
        // this new download hits an offline error before completing.
        let ticket = core.begin_check();
        assert!(core.begin_download(
            &ticket,
            "0.8.17",
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v4",
            5,
            Some(10)
        ));
        assert!(core.apply_network_error(&ticket, UpdaterErrorCode::Offline));
        let snap = core.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Ready);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::Offline));
        assert_eq!(snap.version.as_deref(), Some("0.8.16"));
        assert_eq!(
            snap.release_id.as_deref(),
            Some("rel_01j9z3k4m5n6p7q8r9s0t1u2v3")
        );
        assert_eq!(snap.generation, Some(4));
        assert!(core.ready_meta().is_some());
        assert!(core.is_renderable_ready());

        // Same preservation for a stable-channel download that starts a new
        // download without a known release id.
        let mut stable = CoordinatorCore::new("0.8.14");
        let ticket = stable.begin_check();
        assert!(stable.begin_download_without_release(&ticket, "0.8.16", Some(10)));
        assert!(stable.apply_ready(&ticket, stable_meta("0.8.16")));
        let ticket = stable.begin_check();
        assert!(stable.begin_download_without_release(&ticket, "0.8.17", Some(10)));
        assert!(stable.apply_network_error(&ticket, UpdaterErrorCode::ServerError));
        let snap = stable.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Ready);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::ServerError));
        assert_eq!(snap.version.as_deref(), Some("0.8.16"));
        assert!(stable.ready_meta().is_some());
    }

    #[test]
    fn integrity_failure_clears_candidate_and_error_code() {
        let mut core = eligible_beta_core("0.8.14");
        let ticket = core.begin_check();
        assert!(core.begin_download(&ticket, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 1, Some(10)));
        assert!(core.apply_progress(&ticket, 4, Some(10)));
        assert!(core.apply_integrity_error(&ticket));
        let snap = core.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Error);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::IntegrityError));
        assert_eq!(snap.version, None);
        assert_eq!(snap.release_id, None);
        assert_eq!(snap.progress, None);
        assert_eq!(UpdaterErrorCode::IntegrityError.short_status_zh(), Some("更新文件无效"));
    }

    #[test]
    fn authorize_generation_must_not_regress_and_install_network_keeps_ready() {
        let mut core = eligible_beta_core("0.8.14");
        let t = core.begin_check();
        assert!(core.begin_download(&t, "0.8.16", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 5, Some(10)));
        assert!(core.apply_ready(&t, beta_meta("0.8.16", 5)));
        // Ready is idle; start a fresh authorization operation.
        let t = core.start_authorize_operation();
        assert!(core.begin_authorize(&t));
        assert_eq!(core.snapshot().phase, UpdaterPhase::Authorizing);
        assert!(core
            .apply_authorized_generation(&t, "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 4)
            .is_err());
        assert!(core
            .apply_authorized_generation(&t, "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 7)
            .unwrap());
        assert_eq!(core.snapshot().generation, Some(7));
        assert_eq!(core.ready_meta().unwrap().generation, 7);
        assert!(core.begin_installing(&t));
        assert_eq!(core.snapshot().phase, UpdaterPhase::Installing);
        assert!(core.apply_install_network_error(&t, UpdaterErrorCode::Offline));
        let snap = core.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Ready);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::Offline));
        assert_eq!(snap.version.as_deref(), Some("0.8.16"));
        assert_eq!(snap.generation, Some(7));
    }

    #[test]
    fn switch_to_beta_denied_falls_back_stable_with_error_code() {
        let mut core = CoordinatorCore::new("0.8.14");
        core.switch_to_beta_denied();
        let snap = core.snapshot();
        assert_eq!(snap.selected_channel, UpdaterChannel::Stable);
        assert_eq!(snap.channel, UpdaterChannel::Stable);
        assert_eq!(snap.error_code, Some(UpdaterErrorCode::BetaNotEligible));
        assert_eq!(snap.eligible, Some(false));
        assert_eq!(snap.phase, UpdaterPhase::Idle);
    }

    #[test]
    fn first_eligibility_flip_increments_admission_epoch_once() {
        let mut core = CoordinatorCore::new("0.8.14");
        assert_eq!(core.snapshot().admission_epoch, 0);
        assert!(core.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into())));
        assert_eq!(core.snapshot().admission_epoch, 1);
        assert_eq!(core.snapshot().eligible, Some(true));
        assert!(!core.set_eligibility_result(true, None, None));
        assert_eq!(core.snapshot().admission_epoch, 1);
        assert!(core.set_eligibility_result(false, None, None));
        assert_eq!(core.snapshot().admission_epoch, 2);
        assert_eq!(core.snapshot().selected_channel, UpdaterChannel::Stable);
    }

    #[test]
    fn beta_only_error_classification_covers_every_variant() {
        let all = [
            (UpdaterErrorCode::BetaNotEligible, true),
            (UpdaterErrorCode::Unauthorized, true),
            (UpdaterErrorCode::Revoked, true),
            (UpdaterErrorCode::Offline, false),
            (UpdaterErrorCode::ServerError, false),
            (UpdaterErrorCode::EgressBlocked, false),
            (UpdaterErrorCode::IntegrityError, false),
            (UpdaterErrorCode::VersionMismatch, false),
        ];
        for (code, expected) in all {
            assert_eq!(code.is_beta_only(), expected, "unexpected classification for {code:?}");
        }
    }

    #[test]
    fn clear_stale_beta_error_on_stable_clears_beta_only_errors_without_bumping_channel_epoch() {
        let mut core = CoordinatorCore::new("0.8.17");
        core.switch_to_beta_denied();
        let denied = core.snapshot();
        assert_eq!(denied.sequence, 1);
        assert_eq!(denied.channel_epoch, 0);
        assert_eq!(denied.error_code, Some(UpdaterErrorCode::BetaNotEligible));

        assert!(core.clear_stale_beta_error_on_stable());
        let cleared = core.snapshot();
        assert_eq!(cleared.sequence, 2);
        assert_eq!(cleared.channel_epoch, 0);
        assert_eq!(cleared.selected_channel, UpdaterChannel::Stable);
        assert_eq!(cleared.channel, UpdaterChannel::Stable);
        assert_eq!(cleared.phase, UpdaterPhase::Idle);
        assert_eq!(cleared.error_code, None);

        // Idempotent when called repeatedly.
        assert!(!core.clear_stale_beta_error_on_stable());
        assert_eq!(core.snapshot().sequence, 2);
        assert_eq!(core.snapshot().channel_epoch, 0);

        for code in [UpdaterErrorCode::Unauthorized, UpdaterErrorCode::BetaNotEligible] {
            let mut core = eligible_beta_core("0.8.17");
            core.apply_explicit_loss(code);
            let before = core.snapshot();
            assert_eq!(before.error_code, Some(code));
            assert!(core.clear_stale_beta_error_on_stable());
            let after = core.snapshot();
            assert_eq!(after.sequence, before.sequence + 1);
            assert_eq!(after.channel_epoch, before.channel_epoch);
            assert_eq!(after.error_code, None);
            assert_eq!(after.phase, UpdaterPhase::Idle);
        }

        // Must never clear while still on the beta channel.
        let mut beta = eligible_beta_core("0.8.17");
        let ticket = beta.begin_check();
        assert!(beta.begin_download(&ticket, "0.8.18", "rel_01j9z3k4m5n6p7q8r9s0t1u2v3", 2, Some(10)));
        assert!(beta.apply_ready(&ticket, beta_meta("0.8.18", 2)));
        assert!(beta.apply_install_cache_failure(
            "rel_01j9z3k4m5n6p7q8r9s0t1u2v3",
            UpdaterErrorCode::Revoked,
            true,
        ));
        let before = beta.snapshot();
        assert!(!beta.clear_stale_beta_error_on_stable());
        assert_eq!(beta.snapshot().sequence, before.sequence);
        assert_eq!(beta.snapshot().error_code, Some(UpdaterErrorCode::Revoked));
    }

    #[test]
    fn clear_stale_beta_error_on_stable_preserves_genuine_stable_errors_and_ready_candidate() {
        for code in [
            UpdaterErrorCode::Offline,
            UpdaterErrorCode::ServerError,
            UpdaterErrorCode::IntegrityError,
            UpdaterErrorCode::VersionMismatch,
        ] {
            let mut core = CoordinatorCore::new("0.8.17");
            let ticket = core.begin_check();
            assert!(core.apply_error(&ticket, code));
            let before = core.snapshot();
            assert_eq!(before.phase, UpdaterPhase::Error);
            assert_eq!(before.error_code, Some(code));
            assert!(!core.clear_stale_beta_error_on_stable());
            let after = core.snapshot();
            assert_eq!(after.sequence, before.sequence);
            assert_eq!(after.channel_epoch, before.channel_epoch);
            assert_eq!(after.phase, UpdaterPhase::Error);
            assert_eq!(after.error_code, Some(code));
        }

        // Stable EgressBlocked returns phase=Idle with error_code=EgressBlocked; must not be swallowed.
        let mut egress = CoordinatorCore::new("0.8.17");
        let ticket = egress.begin_check();
        assert!(egress.apply_egress_blocked(&ticket));
        let before = egress.snapshot();
        assert_eq!(before.phase, UpdaterPhase::Idle);
        assert_eq!(before.error_code, Some(UpdaterErrorCode::EgressBlocked));
        assert!(!egress.clear_stale_beta_error_on_stable());
        assert_eq!(egress.snapshot().sequence, before.sequence);
        assert_eq!(egress.snapshot().error_code, Some(UpdaterErrorCode::EgressBlocked));

        // Stable Ready candidate with transient Offline error remains intact.
        let mut ready = CoordinatorCore::new("0.8.17");
        let ticket = ready.begin_check();
        assert!(ready.begin_download_without_release(&ticket, "0.8.18", Some(10)));
        assert!(ready.apply_ready(&ticket, stable_meta("0.8.18")));
        let ticket = ready.begin_check();
        assert!(ready.apply_network_error(&ticket, UpdaterErrorCode::Offline));
        let before = ready.snapshot();
        assert_eq!(before.phase, UpdaterPhase::Ready);
        assert_eq!(before.error_code, Some(UpdaterErrorCode::Offline));
        assert!(!ready.clear_stale_beta_error_on_stable());
        let after = ready.snapshot();
        assert_eq!(after.sequence, before.sequence);
        assert_eq!(after.channel_epoch, before.channel_epoch);
        assert_eq!(after.phase, UpdaterPhase::Ready);
        assert_eq!(after.version.as_deref(), Some("0.8.18"));
        assert_eq!(after.error_code, Some(UpdaterErrorCode::Offline));
        assert!(ready.ready_meta().is_some());
    }

    #[test]
    fn regaining_eligibility_clears_stale_beta_denied_error_without_hiding_genuine_errors() {
        let mut core = CoordinatorCore::new("0.8.17");
        core.switch_to_beta_denied();
        assert_eq!(core.snapshot().error_code, Some(UpdaterErrorCode::BetaNotEligible));
        assert!(core.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into())));
        let snap = core.snapshot();
        assert_eq!(snap.eligible, Some(true));
        assert_eq!(snap.error_code, None);

        let mut lost = eligible_beta_core("0.8.17");
        lost.apply_explicit_loss(UpdaterErrorCode::Unauthorized);
        assert_eq!(lost.snapshot().error_code, Some(UpdaterErrorCode::Unauthorized));
        assert!(lost.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into())));
        assert_eq!(lost.snapshot().eligible, Some(true));
        assert_eq!(lost.snapshot().error_code, None);

        // Genuine stable Offline error is preserved when eligibility flips None -> Some(true).
        let mut stable_err = CoordinatorCore::new("0.8.17");
        let ticket = stable_err.begin_check();
        assert!(stable_err.apply_network_error(&ticket, UpdaterErrorCode::Offline));
        assert!(stable_err.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into())));
        assert_eq!(stable_err.snapshot().eligible, Some(true));
        assert_eq!(stable_err.snapshot().error_code, Some(UpdaterErrorCode::Offline));
    }

    #[test]
    fn available_to_downloading_to_ready_preserves_notes_and_serializes_available_phase() {
        let mut core = CoordinatorCore::new("0.8.19");
        let check_ticket = core.begin_check();
        assert!(core.apply_available(
            &check_ticket,
            "0.8.20",
            None,
            None,
            Some("### 新增\n- 版本更新说明".to_string())
        ));
        let avail = core.snapshot();
        assert_eq!(avail.phase, UpdaterPhase::Available);
        assert_eq!(
            serde_json::to_value(avail.phase).unwrap(),
            serde_json::json!("available")
        );
        assert_eq!(avail.version.as_deref(), Some("0.8.20"));
        assert_eq!(avail.notes.as_deref(), Some("### 新增\n- 版本更新说明"));
        assert_eq!(avail.operation_id, None);
        assert!(!core.is_busy());

        // User confirms download -> enters Downloading preserving version & notes.
        let dl_ticket = core.begin_download_from_available(Some(1024)).unwrap();
        let dl_snap = core.snapshot();
        assert_eq!(dl_snap.phase, UpdaterPhase::Downloading);
        assert_eq!(dl_snap.version.as_deref(), Some("0.8.20"));
        assert_eq!(dl_snap.notes.as_deref(), Some("### 新增\n- 版本更新说明"));
        assert!(core.is_busy());
        // Single-flight: second begin_download_from_available returns None.
        assert!(core.begin_download_from_available(Some(1024)).is_none());

        assert!(core.apply_progress(&dl_ticket, 512, Some(1024)));
        assert_eq!(
            core.snapshot().notes.as_deref(),
            Some("### 新增\n- 版本更新说明")
        );

        assert!(core.apply_ready(&dl_ticket, stable_meta("0.8.20")));
        let ready = core.snapshot();
        assert_eq!(ready.phase, UpdaterPhase::Ready);
        assert_eq!(ready.version.as_deref(), Some("0.8.20"));
        assert_eq!(ready.notes.as_deref(), Some("### 新增\n- 版本更新说明"));
        assert!(core.is_renderable_ready());

        // Offline failure during a subsequent check restores Ready + notes.
        let recheck = core.begin_check();
        assert!(core.apply_network_error(&recheck, UpdaterErrorCode::Offline));
        let restored = core.snapshot();
        assert_eq!(restored.phase, UpdaterPhase::Ready);
        assert_eq!(restored.notes.as_deref(), Some("### 新增\n- 版本更新说明"));
    }

    #[test]
    fn skip_version_cancels_inflight_ticket_and_projects_per_channel_on_switch() {
        let mut core = CoordinatorCore::new("0.8.19");
        let t = core.begin_check();
        assert!(core.apply_available(&t, "0.8.20", None, None, Some("notes".into())));
        let dl_ticket = core.begin_download_from_available(Some(100)).unwrap();
        assert!(core.is_current(&dl_ticket));

        // Skipping while Downloading immediately invalidates the ticket and resets to Idle.
        assert!(core.apply_skip_version(UpdaterChannel::Stable, "0.8.20".into()));
        assert!(!core.is_current(&dl_ticket));
        assert!(!core.apply_ready(&dl_ticket, stable_meta("0.8.20")));
        let snap = core.snapshot();
        assert_eq!(snap.phase, UpdaterPhase::Idle);
        assert_eq!(snap.version, None);
        assert_eq!(snap.notes, None);
        assert_eq!(snap.skipped_version.as_deref(), Some("0.8.20"));

        // Switching to Beta projects Beta's skipped version (None), leaving Stable's intact.
        core.set_eligibility_result(true, Some("agenteam-dev".into()), Some("stable".into()));
        core.switch_to_beta_allowed();
        assert_eq!(core.snapshot().skipped_version, None);

        // Skipping a Beta version only affects Beta.
        assert!(core.apply_skip_version(UpdaterChannel::Beta, "0.8.21".into()));
        assert_eq!(core.snapshot().skipped_version.as_deref(), Some("0.8.21"));

        // Switching back to Stable projects Stable's skipped version again.
        core.switch_to_stable();
        assert_eq!(core.snapshot().skipped_version.as_deref(), Some("0.8.20"));

        // Auto-check toggle updates snapshot cleanly.
        assert!(core.set_auto_check_enabled(false));
        assert!(!core.snapshot().auto_check_enabled);
        assert!(!core.set_auto_check_enabled(false));
    }

    #[test]
    fn beta_preview_and_download_keep_binding_and_notes_across_restart() {
        let mut core = eligible_beta_core("0.8.19");
        core.load_preferences(false, Some("0.8.20".into()), None);
        let meta = beta_meta("0.8.20", 7);
        let ticket = core.begin_check();
        assert!(core.apply_available(
            &ticket,
            &meta.version,
            Some(&meta.release_id),
            Some(meta.generation),
            Some("beta notes".into()),
        ));
        let wire = serde_json::to_value(core.snapshot()).unwrap();
        assert_eq!(wire["phase"], "available");
        assert_eq!(wire["autoCheckEnabled"], false);
        assert_eq!(wire["skippedVersion"], serde_json::Value::Null);
        assert_eq!(wire["notes"], "beta notes");
        assert_eq!(wire["releaseId"], meta.release_id);
        assert_eq!(wire["generation"], 7);
        let download = core.begin_download_from_available(Some(meta.size_bytes)).unwrap();
        assert!(core.apply_ready(&download, meta.clone()));
        let mut restored = eligible_beta_core("0.8.19");
        assert!(restored.restore_ready_from_cache_with_notes(meta, core.snapshot().notes));
        assert_eq!(restored.snapshot().notes.as_deref(), Some("beta notes"));
        assert!(restored.is_renderable_ready());
    }
}
