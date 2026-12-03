//! Stage artifacts inside the existing Manager-owned private job directory.
//! The durable root job reference, not file existence, authorizes reuse.
use super::*;

const MAX_BASELINE_BYTES: u64 = 8 * 1024 * 1024;
pub(super) const BASELINE_FILE: &str = "record-baseline.json";

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RecordProcessingInput {
    pub processing_id: String,
    pub baseline: RecordSpeechBaseline,
    pub pipeline: SpeechPipelineSnapshot,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub runtime_sha256: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model_manifest_sha256: String,
}

fn read_plain_bounded(path: &Path, limit: u64) -> Result<Vec<u8>, &'static str> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() == 0
        || metadata.len() > limit
    {
        return Err("SPEECH_RECORD_CANDIDATE_INVALID");
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)
        .map_err(|_| "SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?;
    if bytes.len() as u64 > limit {
        bytes.zeroize();
        return Err("SPEECH_RECORD_CANDIDATE_INVALID");
    }
    Ok(bytes)
}

pub(super) fn write_candidate<T: Serialize>(
    root: &Path,
    processing_id: &str,
    filename: &str,
    value: &T,
) -> Result<SpeechCandidateReference, &'static str> {
    validate_job_id(processing_id)?;
    if filename != BASELINE_FILE {
        return Err("SPEECH_RECORD_CANDIDATE_INVALID");
    }
    let limit = MAX_BASELINE_BYTES;
    let directory = root.join("private").join(processing_id);
    ensure_private_directory(&directory).map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?;
    let mut content =
        serde_json::to_string(value).map_err(|_| "SPEECH_RECORD_CANDIDATE_INVALID")?;
    if content.len() as u64 > limit {
        content.zeroize();
        return Err("SPEECH_RESOURCE_LIMIT");
    }
    let reference = SpeechCandidateReference {
        sha256: format!("{:x}", Sha256::digest(content.as_bytes())),
        size_bytes: content.len() as u64,
    };
    let result = crate::task::write_atomic_text(&directory.join(filename), &content);
    content.zeroize();
    result.map_err(|_| "SPEECH_JOB_STORE_WRITE_FAILED")?;
    Ok(reference)
}

fn read_candidate<T: serde::de::DeserializeOwned>(
    root: &Path,
    processing_id: &str,
    filename: &str,
    reference: &SpeechCandidateReference,
    limit: u64,
) -> Result<T, &'static str> {
    validate_job_id(processing_id)?;
    let directory = root.join("private").join(processing_id);
    let metadata =
        fs::symlink_metadata(&directory).map_err(|_| "SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err("SPEECH_RECORD_CANDIDATE_INVALID");
    }
    let mut bytes = read_plain_bounded(&directory.join(filename), limit)?;
    let valid = bytes.len() as u64 == reference.size_bytes
        && format!("{:x}", Sha256::digest(&bytes)) == reference.sha256;
    let parsed = if valid {
        serde_json::from_slice(&bytes).map_err(|_| "SPEECH_RECORD_CANDIDATE_INVALID")
    } else {
        Err("SPEECH_RECORD_CANDIDATE_INVALID")
    };
    bytes.zeroize();
    parsed
}

pub(super) fn read_input(
    root: &Path,
    job: &SpeechJob,
) -> Result<RecordProcessingInput, &'static str> {
    let processing_id = job
        .processing_id
        .as_deref()
        .ok_or("SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?;
    let reference = job
        .record_baseline
        .as_ref()
        .ok_or("SPEECH_RECORD_CANDIDATE_UNAVAILABLE")?;
    let input: RecordProcessingInput = read_candidate(
        root,
        processing_id,
        BASELINE_FILE,
        reference,
        MAX_BASELINE_BYTES,
    )?;
    if input.processing_id != processing_id
        || input.pipeline != job.pipeline
        || !matches!(&job.origin, SpeechJobOrigin::Record { record_id } if record_id == &input.baseline.record_id)
    {
        return Err("SPEECH_RECORD_CANDIDATE_INVALID");
    }
    Ok(input)
}

impl SpeechRecognitionManager {
    pub(crate) async fn cancel_record_processing(
        self: &Arc<Self>,
        record_id: &str,
    ) -> Result<(), String> {
        validate_job_id(record_id).map_err(str::to_string)?;
        let manager = self.clone();
        let record_id = record_id.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let mut state = manager.state.lock().map_err(|_| "SPEECH_MANAGER_UNAVAILABLE".to_owned())?;
            let jobs: Vec<_> = state.jobs.values().filter(|job| !job.state.is_terminal()
                && matches!(&job.origin, SpeechJobOrigin::Record{record_id: id} if id == &record_id)).cloned().collect();
            for job in jobs {
                manager.request_cloud_cancel(&mut state,job).map_err(str::to_string)?;
            }
            Ok(())
        }).await.map_err(|_| "SPEECH_MANAGER_UNAVAILABLE".to_owned())?
    }
}

pub(super) fn cleanup_record_private(root: &Path, processing_id: &str) {
    if validate_job_id(processing_id).is_err() {
        return;
    }
    for id in [
        processing_id.to_owned(),
        format!("{processing_id}_diarization"),
    ] {
        let path = root.join("private").join(id);
        if fs::symlink_metadata(&path)
            .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        {
            let _ = fs::remove_dir_all(path);
        }
    }
}
