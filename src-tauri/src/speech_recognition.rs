//! App-owned speech workload metadata, recovery, and scheduling authority.
//!
//! Durable jobs bind uploads to one signed-in member and resume the accepted remote job.

use crate::record::{
    AudioTrackKind, DiarizationStatus, ManagedRecordStore, RecordKind, RecordSpeakerTurn,
    RecordSpeechBaseline, RecordSpeechProvenance, RecordTranscriptSegment, TranscriptionStatus,
};
use crate::record_analytics::{
    self, AnalyticsMediaKind, AnalyticsOutcome, AnalyticsSource, RecordAnalyticsMilestone,
    SpeechAttachmentOperation, SpeechProcessingStage,
};
use crate::workspace_files::path_safety::{
    ensure_workspace_directory_no_follow, open_workspace_regular_file_no_follow,
    validate_workspace_root,
};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration as StdDuration, Instant};
use tokio::sync::Notify;
use uuid::Uuid;
use zeroize::Zeroize;

mod cloud;
use cloud::CloudCheckpoint;
mod cloud_attachment;
mod migration;
mod record_processing;
use record_processing::RecordProcessingInput;

const JOB_SCHEMA_VERSION: u32 = 1;
const MAX_JOB_METADATA_BYTES: u64 = 1024 * 1024;
const MAX_PENDING_JOBS: usize = 256;

/// Default output root under the workspace files folder (`workspace_files::WORKSPACE_FILES_DIR`).
const AGENT_OUTPUT_DIRECTORY: &str = "agenteam_files/speech-transcriptions";
const AGENT_STAGING_MARKER: &str = ".myagents-speech-owner";
const AGENT_PRIVATE_STAGING_TOKEN: &str = ".staging-token";
const AGENT_PUBLISH_INTENT: &str = "publish-intent.json";
pub const SPEECH_HISTORY_RETENTION_DAYS: i64 = 30;

pub type ManagedSpeechRecognition = Arc<SpeechRecognitionManager>;

static SPEECH_RECOGNITION: OnceLock<ManagedSpeechRecognition> = OnceLock::new();

pub fn set_global(manager: ManagedSpeechRecognition) -> Result<(), String> {
    SPEECH_RECOGNITION
        .set(manager)
        .map_err(|_| "SpeechRecognitionManager already initialized".to_string())
}

pub fn global() -> Option<&'static ManagedSpeechRecognition> {
    SPEECH_RECOGNITION.get()
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpeechJobState {
    Queued,
    Running,
    Cancelling,
    Succeeded,
    SucceededWithWarnings,
    Failed,
    Cancelled,
    Interrupted,
}

impl SpeechJobState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Succeeded
                | Self::SucceededWithWarnings
                | Self::Failed
                | Self::Cancelled
                | Self::Interrupted
        )
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpeechJobKind {
    AgentAttachmentAsr,
    RecordBackfillAsr,
    RecordDiarization,
}

impl SpeechJobKind {
    fn is_agent(self) -> bool {
        matches!(self, Self::AgentAttachmentAsr)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SpeechJobStage {
    Validating,
    Copying,
    Decoding,
    Transcribing,
    Diarizing,
    Publishing,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum SpeechJobOrigin {
    Agent {
        initiator_session_id: String,
        workspace_identity: String,
    },
    Record {
        record_id: String,
    },
}

impl std::fmt::Debug for SpeechJobOrigin {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Agent { .. } => formatter.write_str("SpeechJobOrigin::Agent([REDACTED])"),
            Self::Record { record_id } => formatter
                .debug_struct("SpeechJobOrigin::Record")
                .field("record_id", record_id)
                .finish(),
        }
    }
}

impl SpeechJobOrigin {
    fn agent_session_id(&self) -> Option<&str> {
        match self {
            Self::Agent {
                initiator_session_id,
                ..
            } => Some(initiator_session_id),
            Self::Record { .. } => None,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechJobSource {
    pub path: String,
    pub size_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_default_track: Option<bool>,
}

impl std::fmt::Debug for SpeechJobSource {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SpeechJobSource")
            .field("path", &"[REDACTED]")
            .field("size_bytes", &self.size_bytes)
            .field("has_sha256", &self.sha256.is_some())
            .field("media_kind", &self.media_kind)
            .field("codec", &self.codec)
            .field("duration_ms", &self.duration_ms)
            .field("used_default_track", &self.used_default_track)
            .finish()
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechJobOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub job_directory: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_markdown_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_json_path: Option<String>,
    pub artifact_available: bool,
}

impl std::fmt::Debug for SpeechJobOutput {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SpeechJobOutput")
            .field("paths", &"[REDACTED]")
            .field("artifact_available", &self.artifact_available)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechJobError {
    pub code: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechJobMetrics {
    pub source_samples: u64,
    pub segments: u32,
    pub speakers: u32,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_working_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechPipelineSnapshot {
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model_pack_revision: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub onnx_runtime_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub algorithm_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpeechCandidateReference {
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SpeechJob {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cloud: Option<CloudCheckpoint>,
    pub schema_version: u32,
    pub job_id: String,
    pub kind: SpeechJobKind,
    pub state: SpeechJobState,
    pub stage: SpeechJobStage,
    pub origin: SpeechJobOrigin,
    pub source: SpeechJobSource,
    pub output: SpeechJobOutput,
    pub pipeline: SpeechPipelineSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processing_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_baseline: Option<SpeechCandidateReference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record_asr_candidate: Option<SpeechCandidateReference>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_generation: Option<u64>,
    #[serde(default)]
    pub worker_attempts: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<SpeechJobError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<SpeechJobMetrics>,
}

/// Read-only Record detail projection; the durable speech job remains the
/// authority, so Record manifests do not acquire a second copy of job errors.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecordTranscriptionFailure {
    pub code: String,
    pub retryable: bool,
    pub stage: SpeechJobStage,
}

struct ManagerState {
    accepting: bool,
    jobs: HashMap<String, SpeechJob>,
    queue: VecDeque<String>,
    agent_admission_reservations: usize,
    active_job: Option<(String, u64)>,
    next_generation: u64,
}

struct PendingAgentJob {
    staging_dir: PathBuf,
    staging_identity: same_file::Handle,
    staging_token: String,
    output_root_identity: same_file::Handle,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentPublishIntent {
    schema_version: u32,
    job_id: String,
    staging_directory: String,
    destination_directory: String,
    staging_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AgentSourceVersion {
    len: u64,
    modified: Option<std::time::SystemTime>,
    created: Option<std::time::SystemTime>,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
    #[cfg(windows)]
    last_write_time: u64,
}

struct AgentAdmissionReservation {
    manager: ManagedSpeechRecognition,
    active: bool,
}

impl AgentAdmissionReservation {
    fn release_locked(&mut self, state: &mut ManagerState) {
        if self.active {
            state.agent_admission_reservations =
                state.agent_admission_reservations.saturating_sub(1);
            self.active = false;
        }
    }
}

impl Drop for AgentAdmissionReservation {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Ok(mut state) = self.manager.state.lock() {
            state.agent_admission_reservations =
                state.agent_admission_reservations.saturating_sub(1);
        }
    }
}

#[derive(Default)]
struct SensitiveTranscriptSegments(Vec<RecordTranscriptSegment>);

impl Drop for SensitiveTranscriptSegments {
    fn drop(&mut self) {
        for segment in &mut self.0 {
            segment.text.zeroize();
            if let Some(language) = &mut segment.language {
                language.zeroize();
            }
        }
    }
}

pub struct SpeechRecognitionManager {
    root: PathBuf,
    record_store: ManagedRecordStore,
    state: Mutex<ManagerState>,
    wake: Notify,
}

impl SpeechRecognitionManager {
    pub fn record_transcription_failure(
        &self,
        record_id: &str,
    ) -> Option<RecordTranscriptionFailure> {
        let state = self.state.lock().ok()?;
        let latest = state
            .jobs
            .values()
            .filter(|job| {
                matches!(&job.origin, SpeechJobOrigin::Record { record_id: id } if id == record_id)
                    && (job.kind == SpeechJobKind::RecordBackfillAsr
                        || job
                            .error
                            .as_ref()
                            .is_some_and(|e| e.code == "SPEECH_LOCAL_ENGINE_REMOVED"))
            })
            .max_by(|a, b| (a.created_at, &a.job_id).cmp(&(b.created_at, &b.job_id)))?;
        if !matches!(
            latest.state,
            SpeechJobState::Failed | SpeechJobState::Interrupted
        ) {
            return None;
        }
        let error = latest.error.as_ref()?;
        if !error.code.starts_with("SPEECH_")
            || error.code.len() > 128
            || !error
                .code
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
        {
            return None;
        }
        Some(RecordTranscriptionFailure {
            code: error.code.clone(),
            retryable: error.retryable,
            stage: latest.stage,
        })
    }

    pub fn initialize(
        data_root: PathBuf,
        record_store: ManagedRecordStore,
    ) -> Result<ManagedSpeechRecognition, String> {
        Self::initialize_inner(data_root, record_store, true)
    }

    fn initialize_inner(
        data_root: PathBuf,
        record_store: ManagedRecordStore,
        start_runner: bool,
    ) -> Result<ManagedSpeechRecognition, String> {
        let root = data_root.join("speech-recognition");
        for directory in [root.clone(), root.join("jobs"), root.join("private")] {
            ensure_private_directory(&directory)?;
        }

        let mut jobs = load_jobs(&root)?;
        recover_agent_publish_intents(&root, &mut jobs);
        recover_nonterminal_jobs(&root, &mut jobs)?;
        prune_expired_jobs(&root, &mut jobs);
        let queue = recovered_record_queue(&jobs);

        let manager = Arc::new(Self {
            root: root.clone(),
            record_store,
            state: Mutex::new(ManagerState {
                accepting: true,
                jobs,
                queue,
                agent_admission_reservations: 0,
                active_job: None,
                next_generation: 1,
            }),
            wake: Notify::new(),
        });
        if start_runner {
            let runner = Arc::clone(&manager);
            tauri::async_runtime::spawn(async move { runner.run_queue().await });
            if !manager.queue_snapshot()?.is_empty() {
                manager.wake.notify_one();
            }
        }
        Ok(manager)
    }

    fn reserve_agent_admission(
        self: &Arc<Self>,
    ) -> Result<AgentAdmissionReservation, &'static str> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        if !state.accepting {
            return Err("SPEECH_MANAGER_SHUTTING_DOWN");
        }
        if state.queue.len()
            + state.agent_admission_reservations
            + usize::from(state.active_job.is_some())
            >= MAX_PENDING_JOBS
        {
            return Err("SPEECH_QUEUE_FULL");
        }
        state.agent_admission_reservations += 1;
        Ok(AgentAdmissionReservation {
            manager: Arc::clone(self),
            active: true,
        })
    }

    pub fn submit_agent_attachment(
        self: &Arc<Self>,
        initiator_session_id: &str,
        workspace_identity: &Path,
        source_path: &str,
        output_root: Option<&str>,
    ) -> Result<SpeechJob, &'static str> {
        let admission_started = Instant::now();
        let result = self.submit_agent_attachment_inner(
            initiator_session_id,
            workspace_identity,
            source_path,
            output_root,
        );
        match &result {
            Ok(job) => emit_attachment_job(
                job,
                SpeechAttachmentOperation::Submit,
                AnalyticsOutcome::Success,
                elapsed_ms(admission_started),
            ),
            Err(code) => {
                record_analytics::emit(RecordAnalyticsMilestone::SpeechAttachmentJob {
                    event_schema_version: 1,
                    job_id: None,
                    operation: SpeechAttachmentOperation::Submit,
                    source: AnalyticsSource::CliAgent,
                    media_kind: AnalyticsMediaKind::Unknown,
                    outcome: AnalyticsOutcome::Rejected,
                    file_bytes_bucket: None,
                    media_duration_bucket: None,
                    provider: Some("hub".to_string()),
                    model_revision: None,
                    duration_ms: elapsed_ms(admission_started),
                    error_code: Some((*code).to_string()),
                });
            }
        }
        result
    }

    fn submit_agent_attachment_inner(
        self: &Arc<Self>,
        initiator_session_id: &str,
        workspace_identity: &Path,
        source_path: &str,
        output_root: Option<&str>,
    ) -> Result<SpeechJob, &'static str> {
        let checkpoint = tauri::async_runtime::block_on(self.new_cloud_checkpoint())
            .map_err(|code| cloud_attachment::admission_error(&code))?;
        self.admit_cloud_attachment(
            initiator_session_id,
            workspace_identity,
            source_path,
            output_root,
            checkpoint,
        )
    }

    fn admit_cloud_attachment(
        self: &Arc<Self>,
        initiator_session_id: &str,
        workspace_identity: &Path,
        source_path: &str,
        output_root: Option<&str>,
        checkpoint: cloud::CloudCheckpoint,
    ) -> Result<SpeechJob, &'static str> {
        validate_session_id(initiator_session_id)?;
        let workspace_text = workspace_identity
            .to_str()
            .ok_or("SPEECH_PATH_ENCODING_UNSUPPORTED")?;
        let workspace =
            validate_workspace_root(workspace_text).map_err(|_| "SPEECH_WORKSPACE_UNSAFE")?;
        let (source_path, source_file) =
            open_workspace_regular_file_no_follow(&workspace, source_path, "speech source")
                .map_err(|_| "SPEECH_SOURCE_UNSAFE")?;
        let metadata = source_file.metadata().map_err(|_| "SPEECH_SOURCE_UNSAFE")?;
        if metadata.len() == 0 || metadata.len() > cloud_attachment::MAX_BYTES {
            return Err("SPEECH_MEDIA_LIMIT_EXCEEDED");
        }
        let source_version = agent_source_version(&metadata);
        let mut source =
            same_file::Handle::from_file(source_file).map_err(|_| "SPEECH_SOURCE_UNSAFE")?;

        let default_output = workspace.join(AGENT_OUTPUT_DIRECTORY);
        let output_text = output_root.unwrap_or_else(|| {
            default_output
                .to_str()
                .expect("Workspace path was already valid UTF-8")
        });
        let (output_root, output_directory) =
            ensure_workspace_directory_no_follow(&workspace, output_text)
                .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
        let _output_root_identity = same_file::Handle::from_file(output_directory)
            .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;

        let mut admission = self.reserve_agent_admission()?;
        let mime = cloud_attachment::identify(source.as_file_mut())?;
        if !same_file::Handle::from_path(&source_path).is_ok_and(|current| current == source)
            || agent_source_version(
                &source
                    .as_file()
                    .metadata()
                    .map_err(|_| "SPEECH_SOURCE_CHANGED")?,
            ) != source_version
        {
            return Err("SPEECH_SOURCE_CHANGED");
        }

        let job_id = new_job_id();
        let public_dir = output_root.join(&job_id);
        if fs::symlink_metadata(&public_dir).is_ok() {
            return Err("SPEECH_OUTPUT_COLLISION");
        }
        let staging_dir = output_root.join(format!(".myagents-speech-{job_id}.staging"));
        let private_dir = self.root.join("private").join(&job_id);
        ensure_private_directory(&staging_dir).map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?;
        if let Err(error) = ensure_private_directory(&private_dir) {
            let _ = fs::remove_dir(&staging_dir);
            crate::ulog_warn!("[speech] failed to create private job input: {}", error);
            return Err("SPEECH_PRIVATE_STORAGE_UNAVAILABLE");
        }
        let _private_identity = match same_file::Handle::from_path(&private_dir) {
            Ok(identity) => identity,
            Err(_) => {
                let _ = fs::remove_dir_all(&private_dir);
                let _ = fs::remove_dir(&staging_dir);
                return Err("SPEECH_PRIVATE_STORAGE_UNAVAILABLE");
            }
        };
        let _staging_identity = match same_file::Handle::from_path(&staging_dir) {
            Ok(identity) => identity,
            Err(_) => {
                let _ = fs::remove_dir_all(&private_dir);
                let _ = fs::remove_dir(&staging_dir);
                return Err("SPEECH_OUTPUT_PATH_UNSAFE");
            }
        };
        let staging_token = Uuid::new_v4().simple().to_string();
        if write_agent_staging_marker(&staging_dir, &staging_token).is_err()
            || write_agent_private_staging_token(&private_dir, &staging_token).is_err()
        {
            let _ = fs::remove_dir_all(&private_dir);
            let _ = fs::remove_dir_all(&staging_dir);
            return Err("SPEECH_PRIVATE_STORAGE_UNAVAILABLE");
        }

        let snapshot = private_dir.join("source.media");
        let prepared = copy_agent_source(
            source.as_file_mut(),
            &snapshot,
            metadata.len(),
            &source_version,
            || Ok(()),
        );
        let hash = match prepared {
            Ok(hash) if crate::durable_fs::sync_directory(&private_dir).is_ok() => hash,
            result => {
                cleanup_agent_owned_directory(&staging_dir, &staging_token);
                cleanup_agent_private_directory(&self.root, &private_dir);
                return Err(result
                    .err()
                    .as_deref()
                    .map(cloud_attachment::admission_error)
                    .unwrap_or("SPEECH_PRIVATE_STORAGE_UNAVAILABLE"));
            }
        };
        let now = Utc::now();
        let job = SpeechJob {
            processing_id: None,
            record_baseline: None,
            record_asr_candidate: None,
            cloud: Some(checkpoint),
            schema_version: JOB_SCHEMA_VERSION,
            job_id: job_id.clone(),
            kind: SpeechJobKind::AgentAttachmentAsr,
            state: SpeechJobState::Queued,
            stage: SpeechJobStage::Validating,
            origin: SpeechJobOrigin::Agent {
                initiator_session_id: initiator_session_id.to_string(),
                workspace_identity: workspace.to_string_lossy().into_owned(),
            },
            source: SpeechJobSource {
                path: source_path.to_string_lossy().into_owned(),
                size_bytes: metadata.len(),
                sha256: Some(hash),
                media_kind: Some(mime.into()),
                codec: None,
                duration_ms: None,
                used_default_track: None,
            },
            output: SpeechJobOutput {
                root_directory: Some(output_root.to_string_lossy().into_owned()),
                job_directory: Some(public_dir.to_string_lossy().into_owned()),
                transcript_markdown_path: Some(
                    public_dir
                        .join("transcript.md")
                        .to_string_lossy()
                        .into_owned(),
                ),
                transcript_json_path: Some(
                    public_dir
                        .join("transcript.json")
                        .to_string_lossy()
                        .into_owned(),
                ),
                artifact_available: false,
            },
            pipeline: pipeline_from_provenance(&cloud_attachment::provenance()),
            created_at: now,
            updated_at: now,
            started_at: None,
            finished_at: None,
            worker_generation: None,
            worker_attempts: 0,
            error: None,
            metrics: None,
        };
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        admission.release_locked(&mut state);
        if !state.accepting {
            cleanup_agent_owned_directory(&staging_dir, &staging_token);
            cleanup_agent_private_directory(&self.root, &private_dir);
            return Err("SPEECH_MANAGER_SHUTTING_DOWN");
        }
        if state.queue.len() + usize::from(state.active_job.is_some()) >= MAX_PENDING_JOBS {
            cleanup_agent_owned_directory(&staging_dir, &staging_token);
            cleanup_agent_private_directory(&self.root, &private_dir);
            return Err("SPEECH_QUEUE_FULL");
        }

        if persist_job(&self.root, &job).is_err() {
            let _ = fs::remove_dir_all(&private_dir);
            let _ = fs::remove_dir_all(&staging_dir);
            return Err("SPEECH_JOB_STORE_WRITE_FAILED");
        }
        state.queue.push_back(job_id.clone());
        state.jobs.insert(job_id, job.clone());
        drop(state);
        self.wake.notify_one();
        Ok(job)
    }

    pub async fn submit_record_backfill(
        self: &Arc<Self>,
        record_id: &str,
    ) -> Result<SpeechJob, String> {
        validate_job_id(record_id).map_err(str::to_string)?;
        if let Some(existing) = self.state.lock().map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?
            .jobs.values().find(|job| !job.state.is_terminal() && job.kind == SpeechJobKind::RecordBackfillAsr
                && matches!(&job.origin, SpeechJobOrigin::Record {record_id: id} if id == record_id)).cloned() {
            return Ok(existing);
        }
        let checkpoint = self.new_cloud_checkpoint().await?;
        let manager = Arc::clone(self);
        let record_id = record_id.to_owned();
        // Admission takes the same Manager -> Store lock order as publication.
        // Disk snapshots run off the async UI executor, inside that boundary.
        let job = tauri::async_runtime::spawn_blocking(move || {
            manager.admit_record_processing(&record_id, checkpoint)
        })
        .await
        .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE".to_string())??;
        self.wake.notify_one();
        Ok(job)
    }

    fn admit_record_processing(
        &self,
        record_id: &str,
        checkpoint: CloudCheckpoint,
    ) -> Result<SpeechJob, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE".to_string())?;
        if !state.accepting {
            return Err("SPEECH_MANAGER_SHUTTING_DOWN".into());
        }
        if let Some(existing) = state.jobs.values().find(|job| {
            job.kind == SpeechJobKind::RecordBackfillAsr && !job.state.is_terminal()
                && matches!(&job.origin, SpeechJobOrigin::Record { record_id: existing } if existing == record_id)
        }) { return Ok(existing.clone()); }
        if state.queue.len() + state.agent_admission_reservations >= MAX_PENDING_JOBS {
            return Err("SPEECH_QUEUE_FULL".into());
        }
        let baseline =
            tauri::async_runtime::block_on(self.record_store.prepare_speech_processing(record_id))
                .map_err(|_| "SPEECH_RECORD_AUDIO_UNAVAILABLE".to_string())?;
        let source_size = baseline
            .audio_artifacts
            .iter()
            .try_fold(0_u64, |sum, artifact| sum.checked_add(artifact.size_bytes))
            .filter(|size| *size > 0)
            .ok_or("SPEECH_RECORD_AUDIO_UNAVAILABLE")?;
        let processing_id = new_job_id();
        let pipeline = SpeechPipelineSnapshot {
            provider: "hub".into(),
            model_pack_revision: String::new(),
            onnx_runtime_version: String::new(),
            algorithm_revision: None,
        };
        let source_identity = baseline.audio_identity.clone();
        let input = RecordProcessingInput {
            processing_id: processing_id.clone(),
            baseline,
            pipeline: pipeline.clone(),
            runtime_sha256: String::new(),
            model_manifest_sha256: String::new(),
        };
        let reference = record_processing::write_candidate(
            &self.root,
            &processing_id,
            record_processing::BASELINE_FILE,
            &input,
        )
        .map_err(str::to_string)?;
        let now = Utc::now();
        let mut job = SpeechJob {
            cloud: Some(checkpoint),
            processing_id: Some(processing_id.clone()),
            record_baseline: Some(reference),
            record_asr_candidate: None,
            schema_version: JOB_SCHEMA_VERSION,
            job_id: processing_id,
            kind: SpeechJobKind::RecordBackfillAsr,
            state: SpeechJobState::Queued,
            stage: SpeechJobStage::Validating,
            origin: SpeechJobOrigin::Record {
                record_id: record_id.into(),
            },
            source: SpeechJobSource {
                path: format!("record:{record_id}"),
                size_bytes: source_size,
                sha256: Some(source_identity),
                media_kind: Some("record/ogg-opus".into()),
                codec: None,
                duration_ms: None,
                used_default_track: None,
            },
            output: empty_output(),
            pipeline,
            created_at: now,
            updated_at: now,
            started_at: None,
            finished_at: None,
            worker_generation: None,
            worker_attempts: 0,
            error: None,
            metrics: None,
        };
        persist_job(&self.root, &job)?;
        if tauri::async_runtime::block_on(self.record_store.update_audio_processing_status(
            record_id,
            Some(TranscriptionStatus::Queued),
            Some(DiarizationStatus::Queued),
        ))
        .is_err()
        {
            job.state = SpeechJobState::Failed;
            job.finished_at = Some(Utc::now());
            job.error = Some(SpeechJobError {
                code: "SPEECH_RECORD_UPDATE_FAILED".into(),
                retryable: true,
            });
            persist_job(&self.root, &job)?;
            state.jobs.insert(job.job_id.clone(), job);
            return Err("SPEECH_RECORD_UPDATE_FAILED".into());
        }
        state.queue.push_back(job.job_id.clone());
        state.jobs.insert(job.job_id.clone(), job.clone());
        log_record_job(&job, "queued");
        Ok(job)
    }

    pub fn get_agent_job(&self, session_id: &str, job_id: &str) -> Result<SpeechJob, &'static str> {
        validate_session_id(session_id)?;
        validate_job_id(job_id)?;
        self.state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?
            .jobs
            .get(job_id)
            .filter(|job| job.kind.is_agent())
            .filter(|job| job.origin.agent_session_id() == Some(session_id))
            .cloned()
            .map(|mut job| {
                job.output.artifact_available = agent_artifact_is_available(&job);
                job
            })
            .ok_or("SPEECH_JOB_NOT_FOUND")
    }

    pub fn list_agent_jobs(
        &self,
        session_id: &str,
        limit: usize,
    ) -> Result<Vec<SpeechJob>, &'static str> {
        validate_session_id(session_id)?;
        if !(1..=100).contains(&limit) {
            return Err("SPEECH_LIST_LIMIT_INVALID");
        }
        let state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        let mut jobs = state
            .jobs
            .values()
            .filter(|job| job.kind.is_agent())
            .filter(|job| job.origin.agent_session_id() == Some(session_id))
            .cloned()
            .collect::<Vec<_>>();
        jobs.sort_by(|left, right| right.created_at.cmp(&left.created_at));
        jobs.truncate(limit);
        for job in &mut jobs {
            job.output.artifact_available = agent_artifact_is_available(job);
        }
        Ok(jobs)
    }

    pub fn cancel_agent_job(
        self: &Arc<Self>,
        session_id: &str,
        job_id: &str,
    ) -> Result<SpeechJob, &'static str> {
        validate_session_id(session_id)?;
        validate_job_id(job_id)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        let snapshot = state
            .jobs
            .get(job_id)
            .filter(|job| job.kind.is_agent())
            .filter(|job| job.origin.agent_session_id() == Some(session_id))
            .cloned()
            .ok_or("SPEECH_JOB_NOT_FOUND")?;
        if snapshot.cloud.is_some() {
            return self.request_cloud_cancel(&mut state, snapshot);
        }
        Err("SPEECH_JOB_NOT_CANCELLABLE")
    }

    pub fn shutdown(&self) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        state.accepting = false;
        state.active_job = None;
        state.queue.clear();
        for job in state
            .jobs
            .values_mut()
            .filter(|job| !job.state.is_terminal())
        {
            settle_for_process_boundary(job, Utc::now());
            persist_job(&self.root, job)?;
        }
        self.wake.notify_waiters();
        Ok(())
    }

    pub fn queue_snapshot(&self) -> Result<Vec<String>, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "speech manager lock poisoned".to_string())?;
        let _next_generation = state.next_generation;
        Ok(state.queue.iter().cloned().collect())
    }

    async fn run_queue(self: Arc<Self>) {
        let migration = self.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if migration::retire_local_models(&migration.root).is_err() {
                crate::ulog_warn!("[speech] model cleanup incomplete, retrying at next startup");
            }
            if migration.project_retired_jobs().is_err() {
                crate::ulog_warn!("[speech] could not project a retired local job");
            }
        });
        self.wake.notify_one();
        loop {
            tokio::select! { _ = self.wake.notified() => {}, _ = self.next_cloud_wakeup() => {} }
            loop {
                let next = match self.peek_next_job() {
                    Ok(next) => next,
                    Err(error) => {
                        crate::ulog_error!("[speech] queue state error: {}", error);
                        break;
                    }
                };
                let Some((candidate, generation_hint)) = next else {
                    break;
                };
                match self.claim_next_job(&candidate.job_id, generation_hint) {
                    Ok(Some((job, generation))) => {
                        self.run_cloud_job(&job, generation).await;
                        self.clear_active(&job.job_id, generation);
                    }
                    Ok(None) => continue,
                    Err(_) => break,
                }
            }
        }
    }

    fn peek_next_job(&self) -> Result<Option<(SpeechJob, u64)>, String> {
        let state = self
            .state
            .lock()
            .map_err(|_| "speech manager lock poisoned".to_string())?;
        if !state.accepting || state.active_job.is_some() {
            return Ok(None);
        }
        if state.queue.iter().any(|job_id| {
            !state
                .jobs
                .get(job_id)
                .is_some_and(|job| job.state == SpeechJobState::Queued)
        }) {
            return Err("speech queue contains an ineligible job".to_string());
        }
        let Some((_, job)) = state
            .queue
            .iter()
            .enumerate()
            .filter_map(|(index, job_id)| state.jobs.get(job_id).map(|job| (index, job)))
            .filter(|(_, job)| cloud::eligible(job))
            .max_by(|(left_index, left), (right_index, right)| {
                (!left.kind.is_agent())
                    .cmp(&(!right.kind.is_agent()))
                    .then_with(|| right_index.cmp(left_index))
            })
        else {
            return Ok(None);
        };
        Ok(Some((job.clone(), state.next_generation)))
    }

    fn claim_next_job(
        &self,
        expected_job_id: &str,
        expected_generation: u64,
    ) -> Result<Option<(SpeechJob, u64)>, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "speech manager lock poisoned".to_string())?;
        if !state.accepting || state.active_job.is_some() {
            return Ok(None);
        }
        if state.next_generation != expected_generation {
            return Ok(None);
        }
        if state.queue.iter().any(|job_id| {
            !state
                .jobs
                .get(job_id)
                .is_some_and(|job| job.state == SpeechJobState::Queued)
        }) {
            return Err("speech queue contains an ineligible job".to_string());
        }
        let Some((queue_index, job_id)) = state
            .queue
            .iter()
            .enumerate()
            .filter_map(|(index, job_id)| state.jobs.get(job_id).map(|job| (index, job_id, job)))
            .filter(|(_, _, job)| cloud::eligible(job))
            .max_by(|(left_index, _, left), (right_index, _, right)| {
                (!left.kind.is_agent())
                    .cmp(&(!right.kind.is_agent()))
                    .then_with(|| right_index.cmp(left_index))
            })
            .map(|(index, job_id, _)| (index, job_id.clone()))
        else {
            return Ok(None);
        };
        if job_id != expected_job_id {
            return Ok(None);
        }
        let generation = state.next_generation;
        let now = Utc::now();
        let mut job = state
            .jobs
            .get(&job_id)
            .cloned()
            .ok_or_else(|| "queued speech job is missing".to_string())?;
        if job.state != SpeechJobState::Queued {
            return Err("speech queue contains an ineligible job".to_string());
        }
        job.state = SpeechJobState::Running;
        job.stage = match &job.cloud {
            Some(c) if c.remote_id.is_some() => SpeechJobStage::Transcribing,
            Some(_) => SpeechJobStage::Copying,
            None => SpeechJobStage::Validating,
        };
        job.started_at = Some(now);
        job.updated_at = now;
        job.finished_at = None;
        job.worker_generation = Some(generation);
        job.worker_attempts = job.worker_attempts.saturating_add(1);
        job.error = None;
        persist_job(&self.root, &job)?;
        state.queue.remove(queue_index);
        state.jobs.insert(job_id.clone(), job.clone());
        state.active_job = Some((job_id, generation));
        log_record_job(&job, "started");
        state.next_generation = state.next_generation.saturating_add(1).max(1);
        Ok(Some((job, generation)))
    }

    fn publish_agent_success(
        &self,
        source_job: &SpeechJob,
        generation: u64,
        provenance: &RecordSpeechProvenance,
        transcripts: SensitiveTranscriptSegments,
        pending: &PendingAgentJob,
    ) -> bool {
        let publication_job = self.state.lock().ok().and_then(|state| {
            exact_running_generation(&state, &source_job.job_id, generation)
                .then(|| state.jobs.get(&source_job.job_id).cloned())
                .flatten()
        });
        let Some(publication_job) = publication_job else {
            return false;
        };
        if write_agent_artifacts(
            &pending.staging_dir,
            &publication_job,
            provenance,
            &transcripts.0,
        )
        .is_err()
        {
            return false;
        }

        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(_) => return false,
        };
        if !exact_running_generation(&state, &source_job.job_id, generation)
            || validate_agent_publish_paths(&publication_job, pending).is_err()
        {
            return false;
        }
        if state.jobs[&source_job.job_id]
            .cloud
            .as_ref()
            .is_some_and(|cp| cp.cancel_requested)
        {
            return false;
        }
        let Some(mut publishing_job) = state.jobs.get(&source_job.job_id).cloned() else {
            return false;
        };
        publishing_job.stage = SpeechJobStage::Publishing;
        publishing_job.updated_at = Utc::now();
        if persist_job(&self.root, &publishing_job).is_err() {
            finish_job_locked(
                &self.root,
                &mut state,
                &source_job.job_id,
                generation,
                SpeechJobState::Failed,
                Some(SpeechJobError {
                    code: "SPEECH_JOB_STORE_WRITE_FAILED".into(),
                    retryable: false,
                }),
                None,
            );
            return false;
        }
        state
            .jobs
            .insert(source_job.job_id.clone(), publishing_job.clone());
        let destination = PathBuf::from(
            publication_job
                .output
                .job_directory
                .as_deref()
                .expect("Agent jobs reserve a destination"),
        );
        let intent = AgentPublishIntent {
            schema_version: 1,
            job_id: source_job.job_id.clone(),
            staging_directory: pending.staging_dir.to_string_lossy().into_owned(),
            destination_directory: destination.to_string_lossy().into_owned(),
            staging_token: pending.staging_token.clone(),
        };
        if persist_agent_publish_intent(&self.root, &intent).is_err()
            || publish_agent_staging(pending, &destination).is_err()
        {
            let rolled_back = rollback_agent_publish(
                &destination,
                &pending.staging_dir,
                &pending.staging_identity,
                &pending.staging_token,
            );
            if rolled_back || validate_agent_staging(pending).is_ok() || !destination.exists() {
                let _ = clear_agent_publish_intent(&self.root, &source_job.job_id);
            }
            finish_job_locked(
                &self.root,
                &mut state,
                &source_job.job_id,
                generation,
                SpeechJobState::Failed,
                Some(SpeechJobError {
                    code: "SPEECH_PUBLISH_FAILED".into(),
                    retryable: false,
                }),
                None,
            );
            return false;
        }
        let Some(mut terminal_job) = state.jobs.get(&source_job.job_id).cloned() else {
            let _ = rollback_agent_publish(
                &destination,
                &pending.staging_dir,
                &pending.staging_identity,
                &pending.staging_token,
            );
            return false;
        };
        let now = Utc::now();
        terminal_job.state = SpeechJobState::Succeeded;
        terminal_job.stage = SpeechJobStage::Publishing;
        terminal_job.updated_at = now;
        terminal_job.finished_at = Some(now);
        terminal_job.error = None;
        terminal_job.worker_generation = None;
        terminal_job.output.artifact_available = true;
        if persist_job_resolving_unknown(&self.root, &terminal_job).is_err() {
            if rollback_agent_publish(
                &destination,
                &pending.staging_dir,
                &pending.staging_identity,
                &pending.staging_token,
            ) {
                let _ = clear_agent_publish_intent(&self.root, &source_job.job_id);
            }
            finish_job_locked(
                &self.root,
                &mut state,
                &source_job.job_id,
                generation,
                SpeechJobState::Failed,
                Some(SpeechJobError {
                    code: "SPEECH_PUBLISH_FAILED".into(),
                    retryable: false,
                }),
                None,
            );
            return false;
        }
        emit_speech_terminal(&terminal_job);
        state.jobs.insert(source_job.job_id.clone(), terminal_job);

        let cleanup_durable = validate_agent_directory(
            &destination,
            &pending.staging_identity,
            &pending.staging_token,
        )
        .is_ok()
            && fs::remove_file(destination.join(AGENT_STAGING_MARKER))
                .and_then(|_| crate::durable_fs::sync_directory(&destination))
                .is_ok();
        if cleanup_durable {
            let _ = clear_agent_publish_intent(&self.root, &source_job.job_id);
        }
        true
    }

    fn job_can_execute(&self, job_id: &str, generation: u64) -> bool {
        self.state.lock().ok().is_some_and(|state| {
            state.accepting && exact_running_generation(&state, job_id, generation)
        })
    }

    fn clear_active(&self, job_id: &str, generation: u64) {
        if let Ok(mut state) = self.state.lock() {
            if state
                .active_job
                .as_ref()
                .is_some_and(|active| active == &(job_id.to_string(), generation))
            {
                // A terminal manifest may fail to persist after the worker has
                // returned. Requeue the durable intent so it can reconcile the
                // immutable published Record or idempotent remote job.
                if state
                    .jobs
                    .get(job_id)
                    .is_some_and(|j| j.cloud.is_some() && j.state == SpeechJobState::Running)
                {
                    if let Some(job) = state.jobs.get_mut(job_id) {
                        job.state = SpeechJobState::Queued;
                        job.worker_generation = None;
                        job.cloud.as_mut().expect("cloud dispatch").retry_at =
                            Some(Utc::now() + chrono::Duration::seconds(5));
                    }
                    state.queue.push_back(job_id.to_string());
                    self.wake.notify_one();
                }
                state.active_job = None;
            }
        }
    }
}

fn exact_running_generation(state: &ManagerState, job_id: &str, generation: u64) -> bool {
    state
        .active_job
        .as_ref()
        .is_some_and(|(active_id, active_generation)| {
            active_id == job_id && *active_generation == generation
        })
        && state.jobs.get(job_id).is_some_and(|job| {
            job.state == SpeechJobState::Running
                && job.worker_generation == Some(generation)
                && job
                    .processing_id
                    .as_deref()
                    .is_none_or(|root| root == job_id)
        })
}

fn elapsed_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn analytics_outcome(state: SpeechJobState) -> Option<AnalyticsOutcome> {
    match state {
        SpeechJobState::Succeeded => Some(AnalyticsOutcome::Success),
        SpeechJobState::SucceededWithWarnings => Some(AnalyticsOutcome::Partial),
        SpeechJobState::Failed => Some(AnalyticsOutcome::Failed),
        SpeechJobState::Cancelled => Some(AnalyticsOutcome::Canceled),
        SpeechJobState::Interrupted => Some(AnalyticsOutcome::Interrupted),
        SpeechJobState::Queued | SpeechJobState::Running | SpeechJobState::Cancelling => None,
    }
}

fn analytics_media_kind(value: Option<&str>) -> AnalyticsMediaKind {
    match value {
        Some("wav") => AnalyticsMediaKind::Wav,
        Some("aiff") => AnalyticsMediaKind::Aiff,
        Some("mp3") => AnalyticsMediaKind::Mp3,
        Some("flac") => AnalyticsMediaKind::Flac,
        Some("ogg") => AnalyticsMediaKind::Ogg,
        Some("m4a") => AnalyticsMediaKind::M4a,
        Some("mp4") => AnalyticsMediaKind::Mp4,
        Some("mov") => AnalyticsMediaKind::Mov,
        _ => AnalyticsMediaKind::Unknown,
    }
}

fn emit_attachment_job(
    job: &SpeechJob,
    operation: SpeechAttachmentOperation,
    outcome: AnalyticsOutcome,
    duration_ms: u64,
) {
    record_analytics::emit(RecordAnalyticsMilestone::SpeechAttachmentJob {
        event_schema_version: 1,
        job_id: Some(job.job_id.clone()),
        operation,
        source: AnalyticsSource::CliAgent,
        media_kind: analytics_media_kind(job.source.media_kind.as_deref()),
        outcome,
        file_bytes_bucket: Some(record_analytics::media_bytes_bucket(job.source.size_bytes)),
        media_duration_bucket: Some(record_analytics::media_duration_bucket(
            job.source.duration_ms.unwrap_or(0),
        )),
        provider: Some(job.pipeline.provider.clone()),
        model_revision: Some(job.pipeline.model_pack_revision.clone()),
        duration_ms,
        error_code: job.error.as_ref().map(|error| error.code.clone()),
    });
}

// Operational metadata only: never format source paths, model paths, user
// text or Worker payloads. Wall time includes queueing; worker metrics do not.
fn log_record_job(job: &SpeechJob, event: &'static str) {
    let SpeechJobOrigin::Record { record_id } = &job.origin else {
        return;
    };
    let at = job.finished_at.unwrap_or_else(Utc::now);
    let wall_ms = (at - job.created_at).num_milliseconds().max(0);
    let queue_ms = (job.started_at.unwrap_or(at) - job.created_at)
        .num_milliseconds()
        .max(0);
    crate::ulog_info!("[speech] {} recordId={} jobId={} generation={:?} kind={:?} state={:?} stage={:?} wallMs={} queueMs={}",
        event, record_id, job.job_id, job.worker_generation, job.kind, job.state, job.stage, wall_ms, queue_ms);
}

fn emit_speech_terminal(job: &SpeechJob) {
    log_record_job(job, "terminal");
    let Some(outcome) = analytics_outcome(job.state) else {
        return;
    };
    let duration_ms = job.metrics.as_ref().map_or_else(
        || {
            job.finished_at
                .zip(job.started_at)
                .and_then(|(finished, started)| {
                    u64::try_from((finished - started).num_milliseconds().max(0)).ok()
                })
                .unwrap_or(0)
        },
        |metrics| metrics.elapsed_ms,
    );
    match (&job.origin, job.kind) {
        (SpeechJobOrigin::Agent { .. }, SpeechJobKind::AgentAttachmentAsr) => {
            emit_attachment_job(
                job,
                if job.state == SpeechJobState::Cancelled {
                    SpeechAttachmentOperation::Cancel
                } else {
                    SpeechAttachmentOperation::Finish
                },
                outcome,
                duration_ms,
            );
        }
        (SpeechJobOrigin::Record { record_id }, kind) => {
            let stage = match kind {
                SpeechJobKind::RecordBackfillAsr => SpeechProcessingStage::Backfill,
                SpeechJobKind::RecordDiarization => return,
                SpeechJobKind::AgentAttachmentAsr => return,
            };
            let metrics = job.metrics.as_ref();
            let source_duration_ms = job.source.duration_ms.unwrap_or_else(|| {
                metrics
                    .map(|metrics| metrics.source_samples.saturating_mul(1_000) / 16_000)
                    .unwrap_or(0)
            });
            record_analytics::emit(RecordAnalyticsMilestone::SpeechProcessingFinish {
                event_schema_version: 1,
                record_id: record_id.clone(),
                stage,
                outcome,
                provider: job.pipeline.provider.clone(),
                model_revision: job.pipeline.model_pack_revision.clone(),
                duration_ms,
                media_duration_bucket: record_analytics::media_duration_bucket(source_duration_ms),
                segment_count_bucket: record_analytics::segment_count_bucket(
                    metrics.map_or(0, |metrics| metrics.segments as usize),
                ),
                speaker_count_bucket: record_analytics::speaker_count_bucket(
                    metrics.map_or(0, |metrics| metrics.speakers as usize),
                ),
                error_code: job.error.as_ref().map(|error| error.code.clone()),
            });
        }
        _ => {}
    }
}

fn finish_job_locked(
    root: &Path,
    state: &mut ManagerState,
    job_id: &str,
    generation: u64,
    terminal: SpeechJobState,
    error: Option<SpeechJobError>,
    metrics: Option<SpeechJobMetrics>,
) {
    if !exact_running_generation(state, job_id, generation) {
        return;
    }
    if let Some(job) = state.jobs.get_mut(job_id) {
        let now = Utc::now();
        job.state = terminal;
        if matches!(
            terminal,
            SpeechJobState::Succeeded | SpeechJobState::SucceededWithWarnings
        ) {
            job.stage = SpeechJobStage::Publishing;
        }
        job.updated_at = now;
        job.finished_at = Some(now);
        job.error = error;
        job.metrics = metrics;
        job.output.artifact_available = matches!(
            terminal,
            SpeechJobState::Succeeded | SpeechJobState::SucceededWithWarnings
        );
        if persist_job(root, job).is_ok() {
            emit_speech_terminal(job);
        }
    }
}

fn new_job_id() -> String {
    format!("speech_{}", Uuid::new_v4().simple())
}

fn empty_output() -> SpeechJobOutput {
    SpeechJobOutput {
        root_directory: None,
        job_directory: None,
        transcript_markdown_path: None,
        transcript_json_path: None,
        artifact_available: false,
    }
}

fn pipeline_from_provenance(provenance: &RecordSpeechProvenance) -> SpeechPipelineSnapshot {
    SpeechPipelineSnapshot {
        algorithm_revision: provenance.algorithm_revision.clone(),
        provider: provenance.provider.clone(),
        model_pack_revision: provenance.model_pack_revision.clone(),
        onnx_runtime_version: provenance.onnx_runtime_version.clone(),
    }
}

fn settle_for_process_boundary(job: &mut SpeechJob, now: DateTime<Utc>) {
    job.updated_at = now;
    job.worker_generation = None;
    job.started_at = None;
    if job.cloud.is_some() {
        job.state = SpeechJobState::Queued;
        job.finished_at = None;
    } else {
        job.state = SpeechJobState::Failed;
        job.finished_at = Some(now);
        job.error = Some(SpeechJobError {
            code: "SPEECH_LOCAL_ENGINE_REMOVED".into(),
            retryable: true,
        });
    }
}

fn recovered_record_queue(jobs: &HashMap<String, SpeechJob>) -> VecDeque<String> {
    let mut queued = jobs
        .values()
        .filter(|job| job.cloud.is_some() && job.state == SpeechJobState::Queued)
        .collect::<Vec<_>>();
    queued.sort_by(|left, right| left.created_at.cmp(&right.created_at));
    queued.iter().map(|job| job.job_id.clone()).collect()
}

fn recover_agent_publish_intents(root: &Path, jobs: &mut HashMap<String, SpeechJob>) {
    for job in jobs.values().filter(|job| job.kind.is_agent()) {
        let Some(output_root) = job.output.root_directory.as_deref().map(Path::new) else {
            continue;
        };
        let Some(destination) = job.output.job_directory.as_deref().map(Path::new) else {
            continue;
        };
        let staging = output_root.join(format!(".myagents-speech-{}.staging", job.job_id));
        let private_dir = root.join("private").join(&job.job_id);
        let private_token = read_agent_token(
            &private_dir.join(AGENT_PRIVATE_STAGING_TOKEN),
            AGENT_PRIVATE_STAGING_TOKEN,
        );
        let intent = read_agent_publish_intent(root, &job.job_id).filter(|intent| {
            intent.schema_version == 1
                && intent.job_id == job.job_id
                && Path::new(&intent.staging_directory) == staging
                && Path::new(&intent.destination_directory) == destination
                && valid_agent_staging_token(&intent.staging_token)
                && private_token
                    .as_deref()
                    .map_or(true, |private| private == intent.staging_token)
        });
        let Some(token) = intent
            .as_ref()
            .map(|intent| intent.staging_token.as_str())
            .or(private_token.as_deref())
        else {
            continue;
        };

        if job.cloud.is_some() && !job.state.is_terminal() {
            // Publication may have crashed before or after the directory rename.
            // Restore the token-owned staging directory before polling the saved ID.
            if let Ok(identity) = same_file::Handle::from_path(destination) {
                let _ = rollback_agent_publish(destination, &staging, &identity, token);
            }
            if agent_directory_has_token(&staging, token) {
                for name in ["transcript.md", "transcript.json"] {
                    let _ = fs::remove_file(staging.join(name));
                }
                let _ = clear_agent_publish_intent(root, &job.job_id);
            }
            continue;
        }

        if matches!(
            job.state,
            SpeechJobState::Succeeded | SpeechJobState::SucceededWithWarnings
        ) {
            if let Ok(identity) = same_file::Handle::from_path(destination) {
                if validate_agent_directory(destination, &identity, token).is_ok() {
                    let _cleaned = fs::remove_file(destination.join(AGENT_STAGING_MARKER))
                        .and_then(|_| crate::durable_fs::sync_directory(destination))
                        .is_ok();
                }
            }
            cleanup_agent_owned_directory(&staging, token);
            let _ = clear_agent_publish_intent(root, &job.job_id);
            cleanup_agent_private_directory(root, &private_dir);
            continue;
        }

        // Before terminal metadata commits, an authenticated destination is
        // still private staging even if the directory rename was visible.
        // Never expose or delete a replacement path whose inode/token changed.
        cleanup_agent_owned_directory(destination, token);
        cleanup_agent_owned_directory(&staging, token);
        let destination_owned = agent_directory_has_token(destination, token);
        let staging_owned = agent_directory_has_token(&staging, token);
        if !destination_owned && !staging_owned {
            let _ = clear_agent_publish_intent(root, &job.job_id);
            cleanup_agent_private_directory(root, &private_dir);
        }
    }
}

fn read_agent_publish_intent(root: &Path, job_id: &str) -> Option<AgentPublishIntent> {
    let path = agent_publish_intent_path(root, job_id);
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 64 * 1024 {
        return None;
    }
    let content = fs::read_to_string(path).ok()?;
    serde_json::from_str(&content).ok()
}

fn read_agent_token(path: &Path, label: &str) -> Option<String> {
    let file =
        crate::workspace_files::path_safety::open_regular_file_no_follow(path, label).ok()?;
    let mut token = String::new();
    file.take(128).read_to_string(&mut token).ok()?;
    valid_agent_staging_token(&token).then_some(token)
}

fn agent_directory_has_token(path: &Path, token: &str) -> bool {
    same_file::Handle::from_path(path)
        .is_ok_and(|identity| validate_agent_directory(path, &identity, token).is_ok())
}

fn cleanup_agent_owned_directory(path: &Path, token: &str) {
    let Ok(identity) = same_file::Handle::from_path(path) else {
        return;
    };
    if validate_agent_directory(path, &identity, token).is_err() {
        return;
    }
    let Some(parent) = path.parent() else {
        return;
    };
    for _ in 0..8 {
        let suffix = Uuid::new_v4().simple().to_string();
        let quarantine = parent.join(format!(".myagents-speech-cleanup-{}", &suffix[..12]));
        match crate::durable_fs::rename_directory_noreplace(path, &quarantine) {
            Ok(()) => {
                if validate_agent_directory(&quarantine, &identity, token).is_err() {
                    let _ = crate::durable_fs::rename_directory_noreplace(&quarantine, path);
                    return;
                }
                let _ = fs::remove_dir_all(&quarantine);
                let _ = crate::durable_fs::sync_directory(parent);
                return;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return,
        }
    }
}

fn cleanup_agent_private_directory(root: &Path, private_dir: &Path) {
    let private_root = root.join("private");
    if private_dir.parent() == Some(private_root.as_path())
        && fs::symlink_metadata(private_dir)
            .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
    {
        let _ = fs::remove_dir_all(private_dir);
        let _ = crate::durable_fs::sync_directory(&private_root);
    }
}

fn recover_nonterminal_jobs(
    root: &Path,
    jobs: &mut HashMap<String, SpeechJob>,
) -> Result<(), String> {
    let now = Utc::now();
    for job in jobs.values_mut().filter(|job| !job.state.is_terminal()) {
        settle_for_process_boundary(job, now);
        persist_job_resolving_unknown(root, job)?;
    }
    Ok(())
}

fn prune_expired_jobs(root: &Path, jobs: &mut HashMap<String, SpeechJob>) {
    let cutoff = Utc::now() - Duration::days(SPEECH_HISTORY_RETENTION_DAYS);
    let expired = jobs
        .iter()
        .filter_map(|(id, job)| {
            let terminal_at = job.finished_at.unwrap_or(job.updated_at);
            (job.state.is_terminal() && terminal_at < cutoff).then_some(id.clone())
        })
        .collect::<Vec<_>>();
    for id in expired {
        jobs.remove(&id);
        let _ = fs::remove_dir_all(root.join("jobs").join(&id));
        let _ = fs::remove_dir_all(root.join("private").join(id));
    }
}

fn load_jobs(root: &Path) -> Result<HashMap<String, SpeechJob>, String> {
    let mut jobs = HashMap::new();
    let entries =
        fs::read_dir(root.join("jobs")).map_err(|error| format!("read speech jobs: {error}"))?;
    for entry in entries.take(10_000).flatten() {
        let directory = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&directory) else {
            continue;
        };
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            continue;
        }
        let path = directory.join("job.json");
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || metadata.len() == 0
            || metadata.len() > MAX_JOB_METADATA_BYTES
        {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(job) = serde_json::from_slice::<SpeechJob>(&bytes) else {
            continue;
        };
        if job.schema_version == JOB_SCHEMA_VERSION
            && entry.file_name().to_string_lossy() == job.job_id
            && validate_job_id(&job.job_id).is_ok()
            && valid_job_shape(&job)
        {
            jobs.insert(job.job_id.clone(), job);
        }
    }
    Ok(jobs)
}

fn valid_job_shape(job: &SpeechJob) -> bool {
    let valid_reference = |reference: &SpeechCandidateReference, limit| {
        reference.size_bytes > 0
            && reference.size_bytes <= limit
            && reference.sha256.len() == 64
            && reference
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
    };
    if job
        .pipeline
        .algorithm_revision
        .as_ref()
        .is_some_and(|revision| {
            revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    {
        return false;
    }
    match job.processing_id.as_deref() {
        Some(processing_id) => {
            if job.kind.is_agent()
                || validate_job_id(processing_id).is_err()
                || !job
                    .record_baseline
                    .as_ref()
                    .is_some_and(|reference| valid_reference(reference, 8 * 1024 * 1024))
                || job
                    .record_asr_candidate
                    .as_ref()
                    .is_some_and(|reference| !valid_reference(reference, 64 * 1024 * 1024))
            {
                return false;
            }
            match job.kind {
                SpeechJobKind::RecordBackfillAsr if processing_id != job.job_id => return false,
                SpeechJobKind::RecordDiarization
                    if job.job_id != format!("{processing_id}_diarization")
                        || job.record_asr_candidate.is_some() =>
                {
                    return false
                }
                _ => {}
            }
        }
        None if job.record_baseline.is_some() || job.record_asr_candidate.is_some() => {
            return false
        }
        None => {}
    }
    match (&job.kind, &job.origin) {
        (
            SpeechJobKind::AgentAttachmentAsr,
            SpeechJobOrigin::Agent {
                initiator_session_id,
                workspace_identity,
            },
        ) => {
            validate_session_id(initiator_session_id).is_ok()
                && Path::new(workspace_identity).is_absolute()
        }
        (
            SpeechJobKind::RecordBackfillAsr | SpeechJobKind::RecordDiarization,
            SpeechJobOrigin::Record { record_id },
        ) => validate_job_id(record_id).is_ok(),
        _ => false,
    }
}

fn agent_source_version(metadata: &fs::Metadata) -> AgentSourceVersion {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    #[cfg(windows)]
    use std::os::windows::fs::MetadataExt;

    AgentSourceVersion {
        len: metadata.len(),
        modified: metadata.modified().ok(),
        created: metadata.created().ok(),
        #[cfg(unix)]
        ctime: metadata.ctime(),
        #[cfg(unix)]
        ctime_nsec: metadata.ctime_nsec(),
        #[cfg(windows)]
        last_write_time: metadata.last_write_time(),
    }
}

fn copy_agent_source(
    source: &mut File,
    destination: &Path,
    expected_size: u64,
    expected_version: &AgentSourceVersion,
    mut checkpoint: impl FnMut() -> Result<(), &'static str>,
) -> Result<String, String> {
    if agent_source_version(&source.metadata().map_err(|_| "SPEECH_SOURCE_READ_FAILED")?)
        != *expected_version
    {
        return Err("SPEECH_SOURCE_CHANGED".into());
    }
    source
        .seek(SeekFrom::Start(0))
        .map_err(|_| "SPEECH_SOURCE_READ_FAILED".to_string())?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE".to_string())?;
    let mut digest = Sha256::new();
    let mut total = 0_u64;
    let mut buffer = [0_u8; 128 * 1024];
    loop {
        checkpoint().map_err(str::to_string)?;
        let read = source
            .read(&mut buffer)
            .map_err(|_| "SPEECH_SOURCE_READ_FAILED".to_string())?;
        if read == 0 {
            break;
        }
        total = total
            .checked_add(read as u64)
            .ok_or_else(|| "SPEECH_MEDIA_LIMIT_EXCEEDED".to_string())?;
        if total > cloud_attachment::MAX_BYTES {
            return Err("SPEECH_MEDIA_LIMIT_EXCEEDED".into());
        }
        output
            .write_all(&buffer[..read])
            .map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE".to_string())?;
        digest.update(&buffer[..read]);
    }
    if total != expected_size
        || agent_source_version(&source.metadata().map_err(|_| "SPEECH_SOURCE_READ_FAILED")?)
            != *expected_version
    {
        return Err("SPEECH_SOURCE_CHANGED".into());
    }
    output
        .sync_all()
        .map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE".to_string())?;
    Ok(format!("{:x}", digest.finalize()))
}

fn write_agent_staging_marker(staging: &Path, token: &str) -> Result<(), String> {
    write_agent_token_file(&staging.join(AGENT_STAGING_MARKER), token)?;
    crate::durable_fs::sync_directory(staging)
        .map_err(|error| format!("sync speech staging: {error}"))
}

fn write_agent_private_staging_token(private: &Path, token: &str) -> Result<(), String> {
    write_agent_token_file(&private.join(AGENT_PRIVATE_STAGING_TOKEN), token)?;
    crate::durable_fs::sync_directory(private)
        .map_err(|error| format!("sync speech private input: {error}"))
}

fn write_agent_token_file(path: &Path, token: &str) -> Result<(), String> {
    if !valid_agent_staging_token(token) {
        return Err("speech staging token is invalid".into());
    }
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| format!("create speech staging marker: {error}"))?;
    file.write_all(token.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("write speech staging marker: {error}"))
}

fn valid_agent_staging_token(token: &str) -> bool {
    token.len() == 32
        && token
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn validate_agent_staging(pending: &PendingAgentJob) -> Result<(), &'static str> {
    validate_agent_directory(
        &pending.staging_dir,
        &pending.staging_identity,
        &pending.staging_token,
    )
}

fn validate_agent_directory(
    directory: &Path,
    expected_identity: &same_file::Handle,
    expected_token: &str,
) -> Result<(), &'static str> {
    if !same_file::Handle::from_path(directory).is_ok_and(|current| &current == expected_identity) {
        return Err("SPEECH_OUTPUT_PATH_UNSAFE");
    }
    let marker = directory.join(AGENT_STAGING_MARKER);
    let marker_file = crate::workspace_files::path_safety::open_regular_file_no_follow(
        &marker,
        "speech staging marker",
    )
    .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
    let mut token = String::new();
    marker_file
        .take(128)
        .read_to_string(&mut token)
        .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
    if token != expected_token || !valid_agent_staging_token(&token) {
        return Err("SPEECH_OUTPUT_PATH_UNSAFE");
    }
    Ok(())
}

fn validate_agent_publish_paths(
    job: &SpeechJob,
    pending: &PendingAgentJob,
) -> Result<(), &'static str> {
    let output_root = job
        .output
        .root_directory
        .as_deref()
        .map(Path::new)
        .ok_or("SPEECH_OUTPUT_PATH_UNSAFE")?;
    if !same_file::Handle::from_path(output_root)
        .is_ok_and(|current| current == pending.output_root_identity)
    {
        return Err("SPEECH_OUTPUT_PATH_UNSAFE");
    }
    validate_agent_staging(pending)
}

fn publish_agent_staging(
    pending: &PendingAgentJob,
    destination: &Path,
) -> Result<(), &'static str> {
    let output_root = destination.parent().ok_or("SPEECH_OUTPUT_PATH_UNSAFE")?;
    if !same_file::Handle::from_path(output_root)
        .is_ok_and(|current| current == pending.output_root_identity)
        || validate_agent_staging(pending).is_err()
    {
        return Err("SPEECH_OUTPUT_PATH_UNSAFE");
    }
    crate::durable_fs::rename_directory_noreplace(&pending.staging_dir, destination).map_err(
        |error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "SPEECH_OUTPUT_COLLISION"
            } else {
                "SPEECH_PUBLISH_FAILED"
            }
        },
    )?;
    if validate_agent_directory(
        destination,
        &pending.staging_identity,
        &pending.staging_token,
    )
    .is_err()
        || crate::durable_fs::sync_directory(output_root).is_err()
    {
        let _ = rollback_agent_publish(
            destination,
            &pending.staging_dir,
            &pending.staging_identity,
            &pending.staging_token,
        );
        return Err("SPEECH_PUBLISH_FAILED");
    }
    Ok(())
}

fn rollback_agent_publish(
    destination: &Path,
    staging: &Path,
    expected_identity: &same_file::Handle,
    token: &str,
) -> bool {
    if validate_agent_directory(destination, expected_identity, token).is_err()
        || fs::symlink_metadata(staging).is_ok()
    {
        return false;
    }
    if crate::durable_fs::rename_directory_noreplace(destination, staging).is_err()
        || validate_agent_directory(staging, expected_identity, token).is_err()
    {
        return false;
    }
    destination
        .parent()
        .is_some_and(|root| crate::durable_fs::sync_directory(root).is_ok())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentTranscriptArtifact<'a> {
    schema_version: u32,
    job_id: &'a str,
    sample_rate_hz: u32,
    segments: Vec<AgentTranscriptArtifactSegment<'a>>,
    provenance: AgentTranscriptProvenance<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentTranscriptArtifactSegment<'a> {
    segment_id: &'a str,
    start_ms: u64,
    end_ms: u64,
    text: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    language: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentTranscriptProvenance<'a> {
    provider: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_pack_revision: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    onnx_runtime_version: Option<&'a str>,
    media_kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    codec: Option<&'a str>,
}

fn write_agent_artifacts(
    staging: &Path,
    job: &SpeechJob,
    provenance: &RecordSpeechProvenance,
    transcripts: &[RecordTranscriptSegment],
) -> Result<(), &'static str> {
    let segments = transcripts
        .iter()
        .map(|segment| AgentTranscriptArtifactSegment {
            segment_id: &segment.segment_id,
            start_ms: segment.start_sample.saturating_mul(1_000) / 16_000,
            end_ms: segment.end_sample.saturating_mul(1_000) / 16_000,
            text: &segment.text,
            language: segment.language.as_deref(),
        })
        .collect::<Vec<_>>();
    let artifact = AgentTranscriptArtifact {
        schema_version: 1,
        job_id: &job.job_id,
        sample_rate_hz: 16_000,
        segments,
        provenance: AgentTranscriptProvenance {
            provider: &provenance.provider,
            model_pack_revision: (!provenance.model_pack_revision.is_empty())
                .then_some(provenance.model_pack_revision.as_str()),
            onnx_runtime_version: (!provenance.onnx_runtime_version.is_empty())
                .then_some(provenance.onnx_runtime_version.as_str()),
            media_kind: job
                .source
                .media_kind
                .as_deref()
                .ok_or("SPEECH_PUBLISH_FAILED")?,
            codec: job.source.codec.as_deref(),
        },
    };
    let json = serde_json::to_vec_pretty(&artifact).map_err(|_| "SPEECH_PUBLISH_FAILED")?;
    let mut markdown = String::from("# Transcript\n\n");
    for segment in &artifact.segments {
        use std::fmt::Write as _;
        writeln!(
            markdown,
            "[{} – {}] {}\n",
            format_agent_timestamp(segment.start_ms),
            format_agent_timestamp(segment.end_ms),
            segment.text
        )
        .map_err(|_| "SPEECH_PUBLISH_FAILED")?;
    }
    write_agent_artifact_file(&staging.join("transcript.json"), &json)?;
    write_agent_artifact_file(&staging.join("transcript.md"), markdown.as_bytes())?;
    crate::durable_fs::sync_directory(staging).map_err(|_| "SPEECH_PUBLISH_FAILED")
}

fn write_agent_artifact_file(path: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "SPEECH_PUBLISH_FAILED")?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|_| "SPEECH_PUBLISH_FAILED")
}

fn format_agent_timestamp(milliseconds: u64) -> String {
    let total_seconds = milliseconds / 1_000;
    format!(
        "{:02}:{:02}:{:02}.{:03}",
        total_seconds / 3_600,
        (total_seconds / 60) % 60,
        total_seconds % 60,
        milliseconds % 1_000
    )
}

fn agent_artifact_is_available(job: &SpeechJob) -> bool {
    job.kind.is_agent()
        && matches!(
            job.state,
            SpeechJobState::Succeeded | SpeechJobState::SucceededWithWarnings
        )
        && job
            .output
            .transcript_markdown_path
            .as_deref()
            .is_some_and(|path| plain_file(Path::new(path)))
        && job
            .output
            .transcript_json_path
            .as_deref()
            .is_some_and(|path| plain_file(Path::new(path)))
}

fn agent_publish_intent_path(root: &Path, job_id: &str) -> PathBuf {
    root.join("jobs").join(job_id).join(AGENT_PUBLISH_INTENT)
}

fn persist_agent_publish_intent(root: &Path, intent: &AgentPublishIntent) -> Result<(), String> {
    let content = serde_json::to_string_pretty(intent)
        .map_err(|error| format!("serialize speech publish intent: {error}"))?;
    crate::task::write_atomic_text(&agent_publish_intent_path(root, &intent.job_id), &content)
}

fn clear_agent_publish_intent(root: &Path, job_id: &str) -> Result<(), String> {
    let path = agent_publish_intent_path(root, job_id);
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("remove speech publish intent: {error}")),
    }
    path.parent()
        .ok_or_else(|| "speech publish intent parent missing".to_string())
        .and_then(|parent| {
            crate::durable_fs::sync_directory(parent)
                .map_err(|error| format!("sync speech publish intent directory: {error}"))
        })
}

fn persist_job(root: &Path, job: &SpeechJob) -> Result<(), String> {
    let content = serde_json::to_string_pretty(job)
        .map_err(|error| format!("serialize speech job: {error}"))?;
    crate::task::write_atomic_text(
        &root.join("jobs").join(&job.job_id).join("job.json"),
        &content,
    )
}

fn persist_job_resolving_unknown(root: &Path, job: &SpeechJob) -> Result<(), String> {
    match persist_job(root, job) {
        Ok(()) => Ok(()),
        Err(original) => {
            let path = root.join("jobs").join(&job.job_id).join("job.json");
            let expected = serde_json::to_value(job)
                .map_err(|error| format!("serialize expected speech job: {error}"))?;
            let persisted_matches = fs::read_to_string(&path)
                .ok()
                .and_then(|content| serde_json::from_str::<serde_json::Value>(&content).ok())
                .is_some_and(|actual| actual == expected);
            if persisted_matches
                && path
                    .parent()
                    .is_some_and(|parent| crate::durable_fs::sync_directory(parent).is_ok())
            {
                Ok(())
            } else {
                Err(original)
            }
        }
    }
}

fn validate_job_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("SPEECH_JOB_ID_INVALID");
    }
    Ok(())
}

fn validate_session_id(value: &str) -> Result<(), &'static str> {
    if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err("SPEECH_SESSION_REQUIRED");
    }
    Ok(())
}

fn ensure_private_directory(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|error| format!("create speech store: {error}"))?;
    let metadata =
        fs::symlink_metadata(path).map_err(|error| format!("inspect speech store: {error}"))?;
    if !metadata.is_dir() || crate::workspace_files::path_safety::metadata_is_link_like(&metadata) {
        return Err("speech store path must be a plain directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("protect speech store: {error}"))?;
    }
    Ok(())
}

fn plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
}

#[tauri::command]
pub async fn cmd_speech_record_transcribe(
    manager: tauri::State<'_, ManagedSpeechRecognition>,
    record_id: String,
) -> Result<(), String> {
    manager
        .inner()
        .submit_record_backfill(&record_id)
        .await
        .map(|_| ())
}

#[tauri::command]
pub fn cmd_speech_record_job(
    manager: tauri::State<'_, ManagedSpeechRecognition>,
    record_id: String,
) -> Option<serde_json::Value> {
    let state = manager.state.lock().ok()?;
    state
        .jobs
        .values()
        .filter(|j| {
            j.cloud.is_some()
                && matches!(&j.origin,SpeechJobOrigin::Record{record_id:id} if id==&record_id)
        })
        .max_by_key(|j| j.created_at)
        .map(cloud::record_status)
}

#[tauri::command]
pub fn cmd_speech_record_cancel(
    manager: tauri::State<'_, ManagedSpeechRecognition>,
    record_id: String,
) -> Result<(), String> {
    let mut state = manager
        .state
        .lock()
        .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
    let job = state
        .jobs
        .values()
        .find(|j| {
            j.cloud.is_some()
                && !j.state.is_terminal()
                && matches!(&j.origin,SpeechJobOrigin::Record{record_id:id} if id==&record_id)
        })
        .cloned()
        .ok_or("SPEECH_JOB_NOT_FOUND")?;
    manager
        .request_cloud_cancel(&mut state, job)
        .map(|_| ())
        .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record::{
        AudioRecordCreateInput, AudioTrackArtifactInput, CaptureStatus, RecordStore,
    };
    fn fixture_job(
        job_id: &str,
        kind: SpeechJobKind,
        origin: SpeechJobOrigin,
        state: SpeechJobState,
        created_at: DateTime<Utc>,
    ) -> SpeechJob {
        SpeechJob {
            cloud: None,
            processing_id: None,
            record_baseline: None,
            record_asr_candidate: None,
            schema_version: JOB_SCHEMA_VERSION,
            job_id: job_id.into(),
            kind,
            state,
            stage: SpeechJobStage::Transcribing,
            origin,
            source: SpeechJobSource {
                path: "/private/source".into(),
                size_bytes: 42,
                sha256: None,
                media_kind: None,
                codec: None,
                duration_ms: None,
                used_default_track: None,
            },
            output: SpeechJobOutput {
                root_directory: None,
                job_directory: None,
                transcript_markdown_path: None,
                transcript_json_path: None,
                artifact_available: false,
            },
            pipeline: SpeechPipelineSnapshot {
                algorithm_revision: None,
                provider: "local".into(),
                model_pack_revision: "revision-1".into(),
                onnx_runtime_version: "1.28.0".into(),
            },
            created_at,
            updated_at: created_at,
            started_at: Some(created_at),
            finished_at: None,
            worker_generation: Some(9),
            worker_attempts: 1,
            error: None,
            metrics: None,
        }
    }

    fn manager(root: &tempfile::TempDir) -> ManagedSpeechRecognition {
        let data = root.path().join("data");
        let records = Arc::new(RecordStore::new(data.join("records"), None));
        SpeechRecognitionManager::initialize_inner(data, records, false).unwrap()
    }

    #[tokio::test]
    async fn text_record_delete_preflight_does_not_project_audio_processing() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let record = manager
            .record_store
            .create_text(crate::record::TextRecordCreateInput {
                content: "Text Record delete regression".to_string(),
                images: Vec::new(),
            })
            .await
            .unwrap();
        manager.cancel_record_processing(&record.id).await.unwrap();
        let retained = manager.record_store.get(&record.id).await.unwrap();
        assert_eq!(retained.kind, RecordKind::Text);
        assert_eq!(retained.content, record.content);
        assert_eq!(retained.revision, record.revision);
        manager.record_store.delete(&record.id).await.unwrap();
        assert!(manager.record_store.get(&record.id).await.is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cloud_record_resumes_without_upload_retains_result_after_failure_and_deletes_cancelled_job(
    ) {
        let temp = tempfile::tempdir().unwrap();
        let service = manager(&temp);
        let hub = crate::hub_account::tests::Fixture::new().await;
        let account = hub.signed_in().await;
        let owner = account.speech_owner().await.unwrap();
        let record = service
            .record_store
            .create_audio(AudioRecordCreateInput {
                title: "Fixture".into(),
                tracks: vec![AudioTrackKind::Microphone],
                transcription_status: TranscriptionStatus::Queued,
            })
            .await
            .unwrap();
        let dir = service
            .record_store
            .audio_workspace_path(&record.id)
            .await
            .unwrap();
        crate::recording::write_signal_fixture(
            &dir.join("audio/microphone.opus"),
            1,
            17,
            0.2,
            0.015,
        );
        service
            .record_store
            .finalize_audio_capture(
                &record.id,
                CaptureStatus::Ready,
                1000,
                vec![AudioTrackArtifactInput {
                    track: AudioTrackKind::Microphone,
                    relative_path: "audio/microphone.opus".into(),
                    timeline: None,
                    capture_time_error: None,
                }],
            )
            .await
            .unwrap();
        fs::write(
            service.root.parent().unwrap().join("config.json"),
            br#"{"cloudSpeechUploadConsent":true}"#,
        )
        .unwrap();
        async fn step(
            service: &ManagedSpeechRecognition,
            account: &crate::hub_account::HubAccountManager,
            id: &str,
        ) {
            // Advance the persisted retry deadline instead of sleeping through backoff.
            let generation = {
                let mut state = service.state.lock().unwrap();
                state
                    .jobs
                    .get_mut(id)
                    .unwrap()
                    .cloud
                    .as_mut()
                    .unwrap()
                    .retry_at = None;
                state.next_generation
            };
            let (job, generation) = service.claim_next_job(id, generation).unwrap().unwrap();
            service
                .run_cloud_with_account(&job, generation, account)
                .await;
            service.clear_active(id, generation);
        }
        let admit = |service: &ManagedSpeechRecognition| {
            let service = service.clone();
            let record = record.id.clone();
            let owner = owner.clone();
            tauri::async_runtime::spawn_blocking(move || {
                service
                    .admit_record_processing(
                        &record,
                        CloudCheckpoint {
                            owner,
                            key: Uuid::new_v4(),
                            remote_id: None,
                            retry_at: None,
                            cancel_requested: false,
                        },
                    )
                    .unwrap()
                    .job_id
            })
        };
        let first = admit(&service).await.unwrap();
        step(&service, &account, &first).await;
        assert_eq!(hub.speech_counts(), (1, 0));
        drop(service);
        let restored = manager(&temp);
        hub.limit_speech_poll();
        let before = Utc::now();
        step(&restored, &account, &first).await;
        {
            let state = restored.state.lock().unwrap();
            let job = &state.jobs[&first];
            assert_eq!(job.error.as_ref().unwrap().code, "quota_exceeded");
            assert!(
                job.cloud.as_ref().unwrap().retry_at.unwrap() >= before + Duration::seconds(42)
            );
            assert!(!cloud::eligible(job));
            let view = job.clone().into_session_view();
            assert_eq!(
                view["cloud"],
                serde_json::json!({"retryAt":job.cloud.as_ref().unwrap().retry_at})
            );
        }
        hub.reject_speech_tokens(true);
        step(&restored, &account, &first).await;
        assert_eq!(
            restored.state.lock().unwrap().jobs[&first]
                .error
                .as_ref()
                .unwrap()
                .code,
            "needs_relogin"
        );
        assert_eq!(
            account.status().await.state,
            crate::hub_account::types::AccountState::NeedsRelogin
        );
        hub.reject_speech_tokens(false);
        let account = hub.signed_in().await;
        step(&restored, &account, &first).await;
        assert_eq!(hub.speech_counts(), (1, 0));
        assert_eq!(
            restored.state.lock().unwrap().jobs[&first].state,
            SpeechJobState::Succeeded
        );
        let previous = restored
            .record_store
            .read_speech_projection(&record.id)
            .await
            .unwrap()
            .transcript
            .unwrap();
        let failed = admit(&restored).await.unwrap();
        hub.fail_speech();
        step(&restored, &account, &failed).await;
        step(&restored, &account, &failed).await;
        assert_eq!(
            restored.state.lock().unwrap().jobs[&failed].state,
            SpeechJobState::Failed
        );
        assert_eq!(
            restored
                .record_store
                .read_speech_projection(&record.id)
                .await
                .unwrap()
                .transcript
                .unwrap()
                .projection_revision,
            previous.projection_revision
        );
        let cancelled = admit(&restored).await.unwrap();
        step(&restored, &account, &cancelled).await;
        restored.cancel_record_processing(&record.id).await.unwrap();
        step(&restored, &account, &cancelled).await;
        assert_eq!(
            restored.state.lock().unwrap().jobs[&cancelled].state,
            SpeechJobState::Cancelled
        );
        assert_eq!(hub.speech_counts(), (3, 1));
    }

    #[test]
    fn record_failure_projection_follows_latest_job_and_preserves_failure_stage() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let now = Utc::now();
        let mut job = fixture_job(
            "speech_failed",
            SpeechJobKind::RecordBackfillAsr,
            SpeechJobOrigin::Record {
                record_id: "record-a".into(),
            },
            SpeechJobState::Running,
            now,
        );
        job.worker_generation = Some(7);
        {
            let mut state = manager.state.lock().unwrap();
            state.active_job = Some((job.job_id.clone(), 7));
            state.jobs.insert(job.job_id.clone(), job.clone());
            finish_job_locked(
                &manager.root,
                &mut state,
                &job.job_id,
                7,
                SpeechJobState::Failed,
                Some(SpeechJobError {
                    code: "SPEECH_PUBLISH_FAILED".into(),
                    retryable: true,
                }),
                None,
            );
            assert_eq!(state.jobs[&job.job_id].stage, SpeechJobStage::Transcribing);
        }
        assert_eq!(
            manager.record_transcription_failure("record-a"),
            Some(RecordTranscriptionFailure {
                code: "SPEECH_PUBLISH_FAILED".into(),
                retryable: true,
                stage: SpeechJobStage::Transcribing,
            })
        );
        assert!(manager
            .record_transcription_failure("record-other")
            .is_none());
        job.job_id = "speech_retry".into();
        job.created_at = now + Duration::seconds(1);
        job.state = SpeechJobState::Queued;
        manager
            .state
            .lock()
            .unwrap()
            .jobs
            .insert(job.job_id.clone(), job);
        assert!(
            manager.record_transcription_failure("record-a").is_none(),
            "new retry inherited an old failure"
        );
    }

    #[test]
    fn upgrade_fails_unfinished_local_jobs_and_never_enqueues_them() {
        let root = tempfile::tempdir().unwrap();
        let initial = manager(&root);
        let recording = tauri::async_runtime::block_on(initial.record_store.create_audio(
            AudioRecordCreateInput {
                title: "fixture".into(),
                tracks: vec![AudioTrackKind::Microphone],
                transcription_status: TranscriptionStatus::Queued,
            },
        ))
        .unwrap();
        let now = Utc::now();
        let agent = fixture_job(
            "speech_agent",
            SpeechJobKind::AgentAttachmentAsr,
            SpeechJobOrigin::Agent {
                initiator_session_id: "session-a".into(),
                workspace_identity: root.path().display().to_string(),
            },
            SpeechJobState::Running,
            now,
        );
        let record_late = fixture_job(
            "speech_record_late",
            SpeechJobKind::RecordDiarization,
            SpeechJobOrigin::Record {
                record_id: recording.id.clone(),
            },
            SpeechJobState::Running,
            now + Duration::seconds(1),
        );
        let record_early = fixture_job(
            "speech_record_early",
            SpeechJobKind::RecordBackfillAsr,
            SpeechJobOrigin::Record {
                record_id: "record-early".into(),
            },
            SpeechJobState::Running,
            now,
        );
        for job in [&agent, &record_late, &record_early] {
            persist_job(&initial.root, job).unwrap();
        }
        drop(initial);

        let recovered = manager(&root);
        let agent = recovered
            .get_agent_job("session-a", "speech_agent")
            .unwrap();
        assert_eq!(agent.state, SpeechJobState::Failed);
        assert!(recovered.queue_snapshot().unwrap().is_empty());
        recovered.project_retired_jobs().unwrap();
        let migrated =
            tauri::async_runtime::block_on(recovered.record_store.get(&recording.id)).unwrap();
        assert_eq!(
            migrated.audio.unwrap().transcription_status,
            TranscriptionStatus::Failed
        );
        assert_eq!(
            recovered
                .record_transcription_failure(&recording.id)
                .unwrap()
                .code,
            "SPEECH_LOCAL_ENGINE_REMOVED"
        );
        recovered.project_retired_jobs().unwrap();
        assert_eq!(
            tauri::async_runtime::block_on(recovered.record_store.get(&recording.id))
                .unwrap()
                .revision,
            migrated.revision
        );
        for job in recovered.state.lock().unwrap().jobs.values() {
            assert_eq!(
                job.error.as_ref().unwrap().code,
                "SPEECH_LOCAL_ENGINE_REMOVED"
            );
            assert!(job.worker_generation.is_none());
        }
        drop(recovered);
        assert!(manager(&root).queue_snapshot().unwrap().is_empty());
    }

    #[test]
    fn agent_visibility_is_exact_session_scoped() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let now = Utc::now();
        for (id, session) in [("speech_a", "session-a"), ("speech_b", "session-b")] {
            let job = fixture_job(
                id,
                SpeechJobKind::AgentAttachmentAsr,
                SpeechJobOrigin::Agent {
                    initiator_session_id: session.into(),
                    workspace_identity: root.path().display().to_string(),
                },
                SpeechJobState::Succeeded,
                now,
            );
            manager.state.lock().unwrap().jobs.insert(id.into(), job);
        }
        assert_eq!(manager.list_agent_jobs("session-a", 20).unwrap().len(), 1);
        assert_eq!(
            manager.get_agent_job("session-a", "speech_b"),
            Err("SPEECH_JOB_NOT_FOUND")
        );
        assert_eq!(
            manager.get_agent_job("session-b", "speech_a"),
            Err("SPEECH_JOB_NOT_FOUND")
        );
        let debug = format!(
            "{:?}",
            manager.get_agent_job("session-a", "speech_a").unwrap()
        );
        assert!(!debug.contains("/private/source"));
        assert!(!debug.contains(root.path().to_string_lossy().as_ref()));
    }

    #[test]
    fn agent_private_copy_rejects_a_source_version_change() {
        let root = tempfile::tempdir().unwrap();
        let source_path = root.path().join("source.wav");
        fs::write(&source_path, b"first").unwrap();
        let mut source = File::open(&source_path).unwrap();
        let version = agent_source_version(&source.metadata().unwrap());
        fs::write(&source_path, b"other-size").unwrap();

        assert_eq!(
            copy_agent_source(
                &mut source,
                &root.path().join("private.media"),
                5,
                &version,
                || Ok(()),
            ),
            Err("SPEECH_SOURCE_CHANGED".into())
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cloud_attachment_uploads_once_and_publishes_to_its_session_after_restart() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let service = manager(&temp);
        let hub = crate::hub_account::tests::Fixture::new().await;
        let account = hub.signed_in().await;
        let input = workspace.path().join("fixture.flac");
        fs::write(&input, b"fLaCsynthetic").unwrap();
        fs::write(
            service.root.parent().unwrap().join("config.json"),
            br#"{"cloudSpeechUploadConsent":true}"#,
        )
        .unwrap();
        let checkpoint = cloud::CloudCheckpoint {
            owner: account.speech_owner().await.unwrap(),
            key: Uuid::new_v4(),
            remote_id: None,
            retry_at: None,
            cancel_requested: false,
        };
        let job = service
            .admit_cloud_attachment("caller", workspace.path(), "fixture.flac", None, checkpoint)
            .unwrap();
        // The original attachment may move after admission. Its pinned bytes remain authoritative.
        fs::remove_file(input).unwrap();
        let (claimed, generation) = service.claim_next_job(&job.job_id, 1).unwrap().unwrap();
        service
            .run_cloud_with_account(&claimed, generation, &account)
            .await;
        assert_eq!(hub.speech_counts(), (1, 0));
        assert!(service.get_agent_job("other-session", &job.job_id).is_err());
        drop(service);

        let restored = manager(&temp);
        {
            let mut state = restored.state.lock().unwrap();
            let checkpoint = state
                .jobs
                .get_mut(&job.job_id)
                .unwrap()
                .cloud
                .as_mut()
                .unwrap();
            assert!(checkpoint.remote_id.is_some());
            checkpoint.retry_at = None;
        }
        let (claimed, generation) = restored.claim_next_job(&job.job_id, 1).unwrap().unwrap();
        restored
            .run_cloud_with_account(&claimed, generation, &account)
            .await;
        let done = restored.get_agent_job("caller", &job.job_id).unwrap();
        assert_eq!(done.state, SpeechJobState::Succeeded);
        assert!(done.error.is_none());
        assert!(done.metrics.is_none());
        assert!(done.output.artifact_available);
        assert_eq!(hub.speech_counts(), (1, 0));
        let json = fs::read(done.output.transcript_json_path.unwrap()).unwrap();
        let transcript: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert_eq!(transcript["provenance"]["provider"], "hub");
        assert!(transcript["provenance"].get("modelPackRevision").is_none());
        assert!(transcript["segments"].is_array());
        assert!(!restored.root.join("private").join(&job.job_id).exists());
    }

    #[test]
    fn agent_admission_reservation_is_bounded_and_released() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let mut reservation = manager.reserve_agent_admission().unwrap();
        assert_eq!(
            manager.state.lock().unwrap().agent_admission_reservations,
            1
        );
        {
            let mut state = manager.state.lock().unwrap();
            reservation.release_locked(&mut state);
            assert_eq!(state.agent_admission_reservations, 0);
        }
        drop(reservation);
        assert_eq!(
            manager.state.lock().unwrap().agent_admission_reservations,
            0
        );
    }

    #[test]
    fn agent_publish_writes_only_transcript_artifacts_and_commits_exact_generation() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let output_root = root.path().join("workspace-output");
        let staging = output_root.join(".staging");
        let private = manager.root.join("private").join("speech_publish");
        ensure_private_directory(&staging).unwrap();
        ensure_private_directory(&private).unwrap();
        let token = "0123456789abcdef0123456789abcdef".to_string();
        write_agent_staging_marker(&staging, &token).unwrap();
        write_agent_private_staging_token(&private, &token).unwrap();
        let pending = PendingAgentJob {
            staging_dir: staging.clone(),
            staging_identity: same_file::Handle::from_path(&staging).unwrap(),
            staging_token: token,
            output_root_identity: same_file::Handle::from_path(&output_root).unwrap(),
        };
        let mut job = fixture_job(
            "speech_publish",
            SpeechJobKind::AgentAttachmentAsr,
            SpeechJobOrigin::Agent {
                initiator_session_id: "session-a".into(),
                workspace_identity: root.path().display().to_string(),
            },
            SpeechJobState::Running,
            Utc::now(),
        );
        let public = output_root.join(&job.job_id);
        job.output = SpeechJobOutput {
            root_directory: Some(output_root.to_string_lossy().into_owned()),
            job_directory: Some(public.to_string_lossy().into_owned()),
            transcript_markdown_path: Some(
                public.join("transcript.md").to_string_lossy().into_owned(),
            ),
            transcript_json_path: Some(
                public
                    .join("transcript.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            artifact_available: false,
        };
        job.source.used_default_track = Some(true);
        job.source.media_kind = Some("wav".into());
        job.source.codec = Some("pcm".into());
        {
            let mut state = manager.state.lock().unwrap();
            state.active_job = Some((job.job_id.clone(), 9));
            state.jobs.insert(job.job_id.clone(), job.clone());
        }
        let transcript = SensitiveTranscriptSegments(vec![RecordTranscriptSegment {
            segment_id: "segment-1".into(),
            track: AudioTrackKind::Mixed,
            start_sample: 16_000,
            end_sample: 32_000,
            text: "private words".into(),
            language: Some("en".into()),
            revision: 1,
        }]);
        let provenance = RecordSpeechProvenance {
            algorithm_revision: None,
            provider: "local".into(),
            model_pack_revision: "revision-1".into(),
            onnx_runtime_version: "1.28.0".into(),
        };

        assert!(manager.publish_agent_success(&job, 9, &provenance, transcript, &pending,));
        let markdown = fs::read_to_string(public.join("transcript.md")).unwrap();
        let json = fs::read_to_string(public.join("transcript.json")).unwrap();
        assert!(markdown.contains("00:00:01.000 – 00:00:02.000"));
        assert!(json.contains("private words"));
        assert!(!json.contains("session-a"));
        assert!(!json.contains("source.wav"));
        assert!(!public.join(AGENT_STAGING_MARKER).exists());
        assert_eq!(
            manager.state.lock().unwrap().jobs["speech_publish"].state,
            SpeechJobState::Succeeded
        );
    }

    #[test]
    fn startup_removes_an_uncommitted_authenticated_public_artifact() {
        let root = tempfile::tempdir().unwrap();
        let initial = manager(&root);
        let job_id = "speech_publish_crash";
        let output_root = root.path().join("workspace-output");
        let staging = output_root.join(format!(".myagents-speech-{job_id}.staging"));
        let destination = output_root.join(job_id);
        let private = initial.root.join("private").join(job_id);
        ensure_private_directory(&staging).unwrap();
        ensure_private_directory(&private).unwrap();
        let token = "0123456789abcdef0123456789abcdef";
        write_agent_staging_marker(&staging, token).unwrap();
        write_agent_private_staging_token(&private, token).unwrap();
        fs::write(staging.join("transcript.md"), "private words").unwrap();
        fs::write(staging.join("transcript.json"), "{}").unwrap();
        let mut job = fixture_job(
            job_id,
            SpeechJobKind::AgentAttachmentAsr,
            SpeechJobOrigin::Agent {
                initiator_session_id: "session-a".into(),
                workspace_identity: root.path().display().to_string(),
            },
            SpeechJobState::Running,
            Utc::now(),
        );
        job.stage = SpeechJobStage::Publishing;
        job.output = SpeechJobOutput {
            root_directory: Some(output_root.to_string_lossy().into_owned()),
            job_directory: Some(destination.to_string_lossy().into_owned()),
            transcript_markdown_path: Some(
                destination
                    .join("transcript.md")
                    .to_string_lossy()
                    .into_owned(),
            ),
            transcript_json_path: Some(
                destination
                    .join("transcript.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            artifact_available: false,
        };
        persist_job(&initial.root, &job).unwrap();
        persist_agent_publish_intent(
            &initial.root,
            &AgentPublishIntent {
                schema_version: 1,
                job_id: job_id.into(),
                staging_directory: staging.to_string_lossy().into_owned(),
                destination_directory: destination.to_string_lossy().into_owned(),
                staging_token: token.into(),
            },
        )
        .unwrap();
        crate::durable_fs::rename_directory_noreplace(&staging, &destination).unwrap();
        crate::durable_fs::sync_directory(&output_root).unwrap();
        drop(initial);

        let recovered = manager(&root);
        let job = recovered.get_agent_job("session-a", job_id).unwrap();
        assert_eq!(job.state, SpeechJobState::Failed);
        assert!(!destination.exists());
        assert!(!staging.exists());
        assert!(!private.exists());
        assert!(!agent_publish_intent_path(&recovered.root, job_id).exists());
    }

    #[test]
    fn startup_finishes_cleanup_after_durable_agent_success() {
        let root = tempfile::tempdir().unwrap();
        let initial = manager(&root);
        let job_id = "speech_success_cleanup";
        let output_root = root.path().join("workspace-output");
        let destination = output_root.join(job_id);
        let private = initial.root.join("private").join(job_id);
        ensure_private_directory(&destination).unwrap();
        ensure_private_directory(&private).unwrap();
        let token = "fedcba9876543210fedcba9876543210";
        write_agent_staging_marker(&destination, token).unwrap();
        write_agent_private_staging_token(&private, token).unwrap();
        fs::write(destination.join("transcript.md"), "private words").unwrap();
        fs::write(destination.join("transcript.json"), "{}").unwrap();
        let mut job = fixture_job(
            job_id,
            SpeechJobKind::AgentAttachmentAsr,
            SpeechJobOrigin::Agent {
                initiator_session_id: "session-a".into(),
                workspace_identity: root.path().display().to_string(),
            },
            SpeechJobState::Succeeded,
            Utc::now(),
        );
        job.output = SpeechJobOutput {
            root_directory: Some(output_root.to_string_lossy().into_owned()),
            job_directory: Some(destination.to_string_lossy().into_owned()),
            transcript_markdown_path: Some(
                destination
                    .join("transcript.md")
                    .to_string_lossy()
                    .into_owned(),
            ),
            transcript_json_path: Some(
                destination
                    .join("transcript.json")
                    .to_string_lossy()
                    .into_owned(),
            ),
            artifact_available: true,
        };
        persist_job(&initial.root, &job).unwrap();
        persist_agent_publish_intent(
            &initial.root,
            &AgentPublishIntent {
                schema_version: 1,
                job_id: job_id.into(),
                staging_directory: output_root
                    .join(format!(".myagents-speech-{job_id}.staging"))
                    .to_string_lossy()
                    .into_owned(),
                destination_directory: destination.to_string_lossy().into_owned(),
                staging_token: token.into(),
            },
        )
        .unwrap();
        drop(initial);

        let recovered = manager(&root);
        let job = recovered.get_agent_job("session-a", job_id).unwrap();
        assert_eq!(job.state, SpeechJobState::Succeeded);
        assert!(job.output.artifact_available);
        assert!(!destination.join(AGENT_STAGING_MARKER).exists());
        assert!(!private.exists());
        assert!(!agent_publish_intent_path(&recovered.root, job_id).exists());
    }

    #[test]
    fn speech_queue_selects_compute_priority_and_preserves_fifo_ties() {
        let root = tempfile::tempdir().unwrap();
        let manager = manager(&root);
        let now = Utc::now();
        let jobs = [
            fixture_job(
                "attachment-first",
                SpeechJobKind::AgentAttachmentAsr,
                SpeechJobOrigin::Agent {
                    initiator_session_id: "session-a".into(),
                    workspace_identity: root.path().display().to_string(),
                },
                SpeechJobState::Queued,
                now,
            ),
            fixture_job(
                "backfill-first",
                SpeechJobKind::RecordBackfillAsr,
                SpeechJobOrigin::Record {
                    record_id: "record-a".into(),
                },
                SpeechJobState::Queued,
                now,
            ),
            fixture_job(
                "backfill-second",
                SpeechJobKind::RecordBackfillAsr,
                SpeechJobOrigin::Record {
                    record_id: "record-b".into(),
                },
                SpeechJobState::Queued,
                now,
            ),
        ];
        {
            let mut state = manager.state.lock().unwrap();
            for job in jobs {
                state.queue.push_back(job.job_id.clone());
                state.jobs.insert(job.job_id.clone(), job);
            }
        }

        let (candidate, generation_hint) = manager.peek_next_job().unwrap().unwrap();
        assert_eq!(candidate.job_id, "backfill-first");
        let (claimed, _) = manager
            .claim_next_job(&candidate.job_id, generation_hint)
            .unwrap()
            .unwrap();
        assert_eq!(claimed.job_id, "backfill-first");
    }
}
