use super::*;
use crate::hub_account::{
    self,
    speech::{self, SpeechOwner},
    types::HubAccountError,
};
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct CloudCheckpoint {
    pub owner: SpeechOwner,
    pub key: Uuid,
    pub remote_id: Option<Uuid>,
    #[serde(default)]
    pub(super) retry_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub cancel_requested: bool,
}

impl std::fmt::Debug for CloudCheckpoint {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CloudCheckpoint")
            .field("accepted", &self.remote_id.is_some())
            .field("retry_at", &self.retry_at)
            .field("cancel_requested", &self.cancel_requested)
            .finish_non_exhaustive()
    }
}

pub(super) fn record_status(job: &SpeechJob) -> serde_json::Value {
    let checkpoint = job.cloud.as_ref();
    let state = if !job.state.is_terminal() && checkpoint.is_some_and(|c| c.cancel_requested) {
        SpeechJobState::Cancelling
    } else {
        job.state
    };
    serde_json::json!({"state":state,"stage":job.stage,"error":job.error.as_ref().map(|e|serde_json::json!({"code":e.code})),
        "cloud":{"retryAt":checkpoint.and_then(|c|c.retry_at)}})
}

pub(super) fn eligible(job: &SpeechJob) -> bool {
    job.cloud
        .as_ref()
        .and_then(|c| c.retry_at)
        .is_none_or(|t| t <= Utc::now())
}

impl SpeechJob {
    /// Session clients need the retry schedule, while the owner and replay keys
    /// are private to the durable job and the authenticated HTTP transport.
    pub(crate) fn into_session_view(mut self) -> serde_json::Value {
        let checkpoint = self.cloud.take();
        if !self.state.is_terminal() && checkpoint.as_ref().is_some_and(|c| c.cancel_requested) {
            self.state = SpeechJobState::Cancelling;
        }
        let mut view = serde_json::json!(self);
        if let Some(checkpoint) = checkpoint {
            view["cloud"] = serde_json::json!({"retryAt": checkpoint.retry_at});
        }
        view
    }
}

impl SpeechRecognitionManager {
    pub(super) fn request_cloud_cancel(
        &self,
        state: &mut ManagerState,
        mut job: SpeechJob,
    ) -> Result<SpeechJob, &'static str> {
        if job.state == SpeechJobState::Cancelled {
            return Ok(job);
        }
        if job.state.is_terminal() {
            return Err("SPEECH_JOB_NOT_CANCELLABLE");
        }
        let cp = job.cloud.as_mut().ok_or("SPEECH_JOB_NOT_CANCELLABLE")?;
        cp.cancel_requested = true;
        cp.retry_at = None;
        job.updated_at = Utc::now();
        persist_job_resolving_unknown(&self.root, &job)
            .map_err(|_| "SPEECH_JOB_STORE_WRITE_FAILED")?;
        state.jobs.insert(job.job_id.clone(), job.clone());
        self.wake.notify_one();
        Ok(job)
    }

    fn consent_config(&self) -> Result<PathBuf, String> {
        self.root
            .parent()
            .map(|p| p.join("config.json"))
            .ok_or_else(|| "SPEECH_CONFIG_UNAVAILABLE".into())
    }

    pub(super) async fn new_cloud_checkpoint(&self) -> Result<CloudCheckpoint, String> {
        let config = self.consent_config()?;
        if !speech::consent_at(&config) {
            return Err("speech_consent_required".into());
        }
        let account = tauri::async_runtime::spawn_blocking(hub_account::manager)
            .await
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?
            .map_err(|e| e.code)?;
        let owner = account.speech_owner().await.map_err(|e| e.code)?;
        Ok(CloudCheckpoint {
            owner,
            key: Uuid::new_v4(),
            remote_id: None,
            retry_at: None,
            cancel_requested: false,
        })
    }

    pub(super) async fn next_cloud_wakeup(&self) {
        let earliest = self.state.lock().ok().and_then(|s| {
            s.queue
                .iter()
                .filter_map(|id| s.jobs.get(id)?.cloud.as_ref()?.retry_at)
                .min()
        });
        match earliest {
            Some(t) => tokio::time::sleep((t - Utc::now()).to_std().unwrap_or_default()).await,
            None => std::future::pending().await,
        }
    }

    fn cloud_defer(
        &self,
        job: &SpeechJob,
        generation: u64,
        remote: Option<Uuid>,
        seconds: u64,
        code: Option<&str>,
    ) -> Result<(), String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        if !exact_running_generation(&state, &job.job_id, generation) {
            return Err("SPEECH_INTERRUPTED".into());
        }
        let mut next = state.jobs[&job.job_id].clone();
        let checkpoint = next.cloud.as_mut().ok_or("SPEECH_JOB_STORE_WRITE_FAILED")?;
        if let Some(id) = remote {
            checkpoint.remote_id = Some(id);
        }
        let delay = i64::try_from(seconds).unwrap_or(i64::MAX);
        checkpoint.retry_at = Some(if checkpoint.cancel_requested && code.is_none() {
            Utc::now()
        } else {
            chrono::Duration::try_seconds(delay)
                .and_then(|d| Utc::now().checked_add_signed(d))
                .unwrap_or(DateTime::<Utc>::MAX_UTC)
        });
        next.state = SpeechJobState::Queued;
        next.stage = if checkpoint.remote_id.is_some() {
            SpeechJobStage::Transcribing
        } else {
            SpeechJobStage::Copying
        };
        next.updated_at = Utc::now();
        next.worker_generation = None;
        next.error = code.map(|value| SpeechJobError {
            code: value.into(),
            retryable: true,
        });
        let persisted = persist_job_resolving_unknown(&self.root, &next);
        if persisted.is_err() {
            next.error = Some(SpeechJobError {
                code: "SPEECH_JOB_STORE_WRITE_FAILED".into(),
                retryable: true,
            });
            next.cloud.as_mut().expect("cloud dispatch").retry_at =
                Some(Utc::now() + chrono::Duration::seconds(5));
        }
        // Keep an accepted remote id usable in this process even after a disk
        // error. An older persisted upload intent can be replayed idempotently.
        state.jobs.insert(next.job_id.clone(), next);
        state.queue.push_back(job.job_id.clone());
        self.wake.notify_one();
        Ok(())
    }

    fn cloud_terminal(
        self: &Arc<Self>,
        job: &SpeechJob,
        generation: u64,
        status: SpeechJobState,
        error: Option<&str>,
    ) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        if !exact_running_generation(&state, &job.job_id, generation) {
            return;
        }
        let mut next = state.jobs[&job.job_id].clone();
        if next.cloud.as_ref().is_some_and(|c| c.cancel_requested)
            && status == SpeechJobState::Failed
        {
            drop(state);
            let _ = self.cloud_defer(job, generation, None, 0, None);
            return;
        }
        next.state = status;
        next.stage = SpeechJobStage::Publishing;
        next.worker_generation = None;
        next.finished_at = Some(Utc::now());
        next.updated_at = Utc::now();
        next.output.artifact_available = status == SpeechJobState::Succeeded;
        next.error = error.map(|e| SpeechJobError {
            code: e.into(),
            retryable: status == SpeechJobState::Failed,
        });
        if persist_job_resolving_unknown(&self.root, &next).is_err() {
            return;
        }
        state.jobs.insert(next.job_id.clone(), next.clone());
        drop(state);
        emit_speech_terminal(&next);
        if next.kind.is_agent() {
            self.cleanup_cloud_attachment(&next);
        } else {
            record_processing::cleanup_record_private(&self.root, &next.job_id);
        }
        if let SpeechJobOrigin::Record { record_id } = &job.origin {
            if status != SpeechJobState::Succeeded {
                let manager = self.clone();
                let id = record_id.clone();
                let completed = next.job_id.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let Ok(state) = manager.state.lock() else {
                        return;
                    };
                    // A late failure notification must not mark a newer attempt failed.
                    if state.jobs.values().filter(|j|matches!(&j.origin,SpeechJobOrigin::Record {record_id} if record_id==&id))
                        .max_by_key(|j|j.created_at).is_none_or(|j|j.job_id!=completed) {return;}
                    let _ = tauri::async_runtime::block_on(
                        manager.record_store.update_audio_processing_status(
                            &id,
                            Some(TranscriptionStatus::Failed),
                            Some(DiarizationStatus::Failed),
                        ),
                    );
                });
            }
        }
    }

    pub(super) async fn run_cloud_job(self: &Arc<Self>, job: &SpeechJob, generation: u64) {
        let account = match tauri::async_runtime::spawn_blocking(hub_account::manager).await {
            Ok(Ok(a)) => a,
            _ => {
                let _ =
                    self.cloud_defer(job, generation, None, 5, Some("SPEECH_MANAGER_UNAVAILABLE"));
                return;
            }
        };
        self.run_cloud_with_account(job, generation, &account).await;
    }

    pub(super) async fn run_cloud_with_account(
        self: &Arc<Self>,
        job: &SpeechJob,
        generation: u64,
        account: &hub_account::HubAccountManager,
    ) {
        let checkpoint = job.cloud.as_ref().expect("cloud dispatch");
        // The Record manifest can be durable before the local job completion
        // record. Recover it even after Hub's result retention expires.
        if let SpeechJobOrigin::Record { record_id } = &job.origin {
            if self
                .record_store
                .speech_processing_outcome(record_id, &job.job_id)
                .await
                .ok()
                .flatten()
                .is_some()
            {
                self.cloud_terminal(job, generation, SpeechJobState::Succeeded, None);
                return;
            }
        }
        if checkpoint.cancel_requested {
            if let Some(id) = checkpoint.remote_id {
                if let Err(e) = account.delete_speech(&checkpoint.owner, id).await {
                    if e.code != "job_not_found" && e.code != "speech_not_enabled" {
                        let _ = self.cloud_defer(
                            job,
                            generation,
                            None,
                            e.retry_after_seconds.unwrap_or(5).max(1),
                            Some(&e.code),
                        );
                        return;
                    }
                }
            }
            self.cloud_terminal(
                job,
                generation,
                SpeechJobState::Cancelled,
                Some("SPEECH_CANCELLED"),
            );
            return;
        }
        let result: Result<(), HubAccountError> = if let Some(id) = checkpoint.remote_id {
            match account.poll_speech(&checkpoint.owner, id).await {
                Ok(r) => match r.state {
                    speech::JobState::Queued | speech::JobState::Running => {
                        let _ = self.cloud_defer(job, generation, None, 2, None);
                        Ok(())
                    }
                    speech::JobState::Failed | speech::JobState::Cancelled => {
                        self.cloud_terminal(
                            job,
                            generation,
                            SpeechJobState::Failed,
                            Some("transcription_failed"),
                        );
                        Ok(())
                    }
                    speech::JobState::Succeeded => {
                        let manager = self.clone();
                        let job = job.clone();
                        let segments = r.segments;
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            let result = segments
                                .ok_or_else(|| "transcription_failed".to_string())
                                .and_then(|s| {
                                    if job.kind.is_agent() {
                                        manager.commit_cloud_attachment(&job, generation, s)
                                    } else {
                                        manager.publish_cloud_record(&job, generation, s)
                                    }
                                });
                            match result {
                                Ok(()) => manager.cloud_terminal(
                                    &job,
                                    generation,
                                    SpeechJobState::Succeeded,
                                    None,
                                ),
                                Err(e) => manager.cloud_terminal(
                                    &job,
                                    generation,
                                    SpeechJobState::Failed,
                                    Some(&e),
                                ),
                            }
                        })
                        .await;
                        Ok(())
                    }
                },
                Err(e) => Err(e),
            }
        } else if job.kind.is_agent() {
            match self.cloud_attachment_upload(job).await {
                Ok((path, mime))
                    if self.job_can_execute(&job.job_id, generation)
                        && !self.cloud_cancelled(&job.job_id) =>
                {
                    let Ok(config) = self.consent_config() else {
                        self.cloud_terminal(
                            job,
                            generation,
                            SpeechJobState::Failed,
                            Some("SPEECH_CONFIG_UNAVAILABLE"),
                        );
                        return;
                    };
                    account
                        .upload_speech(
                            &checkpoint.owner,
                            checkpoint.key,
                            &path,
                            mime,
                            false,
                            &config,
                        )
                        .await
                        .map(|id| {
                            let _ = self.cloud_defer(job, generation, Some(id), 1, None);
                        })
                }
                Err(code) => {
                    self.cloud_terminal(job, generation, SpeechJobState::Failed, Some(&code));
                    Ok(())
                }
                _ => {
                    let _ = self.cloud_defer(job, generation, None, 0, None);
                    Ok(())
                }
            }
        } else {
            let manager = self.clone();
            let source = job.clone();
            let intent = checkpoint.key;
            let cancel = Arc::new(AtomicBool::new(false));
            let signal = cancel.clone();
            let mut prep = tauri::async_runtime::spawn_blocking(move || {
                manager.prepare_cloud_record(&source, intent, &signal)
            });
            let upload = loop {
                tokio::select! {
                    prepared=&mut prep => break prepared,
                    _=tokio::time::sleep(StdDuration::from_millis(250))=>{
                        if !self.job_can_execute(&job.job_id,generation) || self.cloud_cancelled(&job.job_id) { cancel.store(true,Ordering::Release); }
                    }
                }
            };
            match upload {
                Ok(Ok(file))
                    if self.job_can_execute(&job.job_id, generation)
                        && !self.cloud_cancelled(&job.job_id) =>
                {
                    let Ok(config) = self.consent_config() else {
                        self.cloud_terminal(
                            job,
                            generation,
                            SpeechJobState::Failed,
                            Some("SPEECH_CONFIG_UNAVAILABLE"),
                        );
                        return;
                    };
                    account
                        .upload_speech(
                            &checkpoint.owner,
                            intent,
                            file.path(),
                            "audio/ogg",
                            true,
                            &config,
                        )
                        .await
                        .map(|id| {
                            let _ = self.cloud_defer(job, generation, Some(id), 1, None);
                        })
                }
                _ => {
                    self.cloud_terminal(
                        job,
                        generation,
                        SpeechJobState::Failed,
                        Some("SPEECH_RECORD_AUDIO_UNAVAILABLE"),
                    );
                    Ok(())
                }
            }
        };
        if let Err(e) = result {
            if is_retryable_cloud_error(&e.code) {
                let _ = self.cloud_defer(
                    job,
                    generation,
                    None,
                    e.retry_after_seconds.unwrap_or(5).max(1),
                    Some(&e.code),
                );
            } else {
                self.cloud_terminal(job, generation, SpeechJobState::Failed, Some(&e.code));
            }
        }
    }

    fn cloud_cancelled(&self, id: &str) -> bool {
        self.state
            .lock()
            .ok()
            .and_then(|s| s.jobs.get(id)?.cloud.as_ref().map(|c| c.cancel_requested))
            .unwrap_or(true)
    }

    fn prepare_cloud_record(
        &self,
        job: &SpeechJob,
        intent: Uuid,
        cancel: &AtomicBool,
    ) -> Result<crate::recording::PreparedRecordUpload, String> {
        let input = record_processing::read_input(&self.root, job)?;
        let mut paths = Vec::new();
        for artifact in &input.baseline.audio_artifacts {
            let track = [
                AudioTrackKind::Microphone,
                AudioTrackKind::System,
                AudioTrackKind::Mixed,
            ]
            .into_iter()
            .find(|&t| crate::record::audio_track_relative_path(t) == artifact.path)
            .ok_or("SPEECH_RECORD_AUDIO_UNAVAILABLE")?;
            let media = tauri::async_runtime::block_on(
                self.record_store
                    .resolve_record_media_for_processing(&input.baseline.record_id, track),
            )?;
            if media.sha256 != artifact.sha256 {
                return Err("SPEECH_RECORD_AUDIO_UNAVAILABLE".into());
            }
            paths.push(media.path);
        }
        let scratch = self.root.join("private").join(&job.job_id).join("upload");
        ensure_private_directory(&scratch)?;
        // This job owns this directory and at most one preparation is active.
        // A terminated process may have left an incomplete mix here.
        for entry in fs::read_dir(&scratch).map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")? {
            let entry = entry.map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?;
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "ogg")
                && entry.file_type().is_ok_and(|t| t.is_file())
            {
                fs::remove_file(path).map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?;
            }
        }
        let refs = paths.iter().map(|p| p.as_path()).collect::<Vec<_>>();
        crate::recording::prepare_record_upload(&refs, &scratch, intent, cancel)
            .map_err(|_| "SPEECH_RECORD_AUDIO_UNAVAILABLE".into())
    }

    fn publish_cloud_record(
        &self,
        job: &SpeechJob,
        generation: u64,
        segments: Vec<speech::Segment>,
    ) -> Result<(), String> {
        let input = record_processing::read_input(&self.root, job)?;
        let store = &self.record_store;
        let record_id = &input.baseline.record_id;
        let mut transcript = Vec::with_capacity(segments.len());
        let mut turns = Vec::new();
        let mut speakers = std::collections::HashMap::new();
        let record = tauri::async_runtime::block_on(store.get(record_id))
            .ok_or("SPEECH_RECORD_AUDIO_UNAVAILABLE")?;
        let audio = record.audio.ok_or("SPEECH_RECORD_AUDIO_UNAVAILABLE")?;
        let track = match audio.tracks.as_slice() {
            [one] => *one,
            _ => AudioTrackKind::Mixed,
        };
        for (i, s) in segments.into_iter().enumerate() {
            let start = s.start_ms.checked_mul(16).ok_or("transcription_failed")?;
            let end = s.end_ms.checked_mul(16).ok_or("transcription_failed")?;
            let label = if let Some(label) = s.speaker {
                let next = u32::try_from(speakers.len()).map_err(|_| "transcription_failed")?;
                Some(*speakers.entry(label).or_insert(next))
            } else {
                None
            };
            transcript.push(RecordTranscriptSegment {
                segment_id: format!("seg_{i:010}"),
                track,
                start_sample: start,
                end_sample: end,
                text: s.text,
                language: None,
                revision: 1,
            });
            turns.push(RecordSpeakerTurn {
                source: Some(track),
                start_sample: start,
                end_sample: end,
                global_speaker: label,
            });
        }
        turns.sort_by_key(|t| (t.start_sample, t.end_sample, t.source, t.global_speaker));
        let state = self
            .state
            .lock()
            .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?;
        if !exact_running_generation(&state, &job.job_id, generation)
            || state.jobs[&job.job_id]
                .cloud
                .as_ref()
                .is_some_and(|c| c.cancel_requested)
        {
            return Err("SPEECH_INTERRUPTED".into());
        }
        if tauri::async_runtime::block_on(store.speech_processing_outcome(record_id, &job.job_id))?
            .is_some()
        {
            return Ok(());
        }
        tauri::async_runtime::block_on(store.commit_speech_processing(
            &input.baseline,
            &job.job_id,
            transcript,
            Some(turns),
            RecordSpeechProvenance {
                provider: "hub".into(),
                model_pack_revision: String::new(),
                onnx_runtime_version: String::new(),
                algorithm_revision: None,
            },
        ))
        .map_err(|_| "SPEECH_PUBLISH_FAILED".to_string())?;
        Ok(())
    }
}

/// Returns `true` for transient cloud speech errors that should be retried later.
/// `speech_not_enabled` (HTTP 403) is explicitly terminal and must never trigger
/// a background retry loop.
pub(crate) fn is_retryable_cloud_error(code: &str) -> bool {
    matches!(
        code,
        "network"
            | "network_error"
            | "rate_limited"
            | "quota_exceeded"
            | "upstream_unavailable"
            | "needs_relogin"
            | "signed_out"
            | "keychain_unavailable"
    )
}

#[cfg(test)]
mod cloud_error_tests {
    use super::is_retryable_cloud_error;

    #[test]
    fn speech_not_enabled_is_terminal_and_never_retried() {
        assert!(!is_retryable_cloud_error("speech_not_enabled"));
        assert!(!is_retryable_cloud_error("invalid_request"));
        assert!(is_retryable_cloud_error("network"));
        assert!(is_retryable_cloud_error("rate_limited"));
        assert!(is_retryable_cloud_error("quota_exceeded"));
    }
}
