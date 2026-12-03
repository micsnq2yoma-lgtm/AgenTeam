//! Attachment-specific preparation and publication for the existing speech queue.
use super::*;
use crate::hub_account::speech::Segment;
use crate::workspace_files::path_safety::open_regular_file_no_follow;

pub(super) const MAX_BYTES: u64 = 200 * 1024 * 1024;

pub(super) fn provenance() -> RecordSpeechProvenance {
    RecordSpeechProvenance {
        provider: "hub".into(),
        model_pack_revision: String::new(),
        onnx_runtime_version: String::new(),
        algorithm_revision: None,
    }
}

pub(super) fn admission_error(code: &str) -> &'static str {
    match code {
        "speech_consent_required" => "SPEECH_CONSENT_REQUIRED",
        "not_logged_in" | "needs_relogin" | "unauthorized" | "auth_required" => {
            "SPEECH_LOGIN_REQUIRED"
        }
        "SPEECH_SOURCE_CHANGED" => "SPEECH_SOURCE_CHANGED",
        "SPEECH_SOURCE_READ_FAILED" => "SPEECH_SOURCE_READ_FAILED",
        "SPEECH_MEDIA_LIMIT_EXCEEDED" => "SPEECH_MEDIA_LIMIT_EXCEEDED",
        "SPEECH_PRIVATE_STORAGE_UNAVAILABLE" => "SPEECH_PRIVATE_STORAGE_UNAVAILABLE",
        _ => "SPEECH_MANAGER_UNAVAILABLE",
    }
}

// Use the file's container signature, independent of its extension. Hub validates
// every stream before billing. For Ogg, identify the first page's Opus header.
pub(super) fn identify(file: &mut File) -> Result<&'static str, &'static str> {
    file.rewind().map_err(|_| "SPEECH_SOURCE_READ_FAILED")?;
    let mut prefix = Vec::new();
    file.take(4096)
        .read_to_end(&mut prefix)
        .map_err(|_| "SPEECH_SOURCE_READ_FAILED")?;
    identify_prefix(&prefix).ok_or("SPEECH_UNSUPPORTED_CODEC")
}

fn identify_prefix(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"OggS") {
        let n = usize::from(*b.get(26)?);
        return (b.get(4) == Some(&0)
            && n > 0
            && b.get(27) >= Some(&8)
            && b.get(27 + n..35 + n) == Some(b"OpusHead"))
        .then_some("audio/ogg");
    }
    if (b.starts_with(b"RIFF") || b.starts_with(b"RF64")) && b.get(8..12) == Some(b"WAVE") {
        return Some("audio/wav");
    }
    if b.starts_with(b"ID3")
        || b.get(..2)
            .is_some_and(|p| p[0] == 0xff && p[1] & 0xe0 == 0xe0 && p[1] & 6 != 0)
    {
        return Some("audio/mpeg");
    }
    if b.get(4..8) == Some(b"ftyp") {
        return Some("audio/mp4");
    }
    if b.starts_with(b"fLaC") {
        return Some("audio/flac");
    }
    if b.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && b.windows(7).any(|w| w == b"\x42\x82\x84webm") {
        return Some("audio/webm");
    }
    None
}

fn stored_mime(job: &SpeechJob) -> Result<&'static str, &'static str> {
    [
        "audio/ogg",
        "audio/wav",
        "audio/mpeg",
        "audio/mp4",
        "audio/flac",
        "audio/webm",
    ]
    .into_iter()
    .find(|mime| job.source.media_kind.as_deref() == Some(*mime))
    .ok_or("SPEECH_UNSUPPORTED_CODEC")
}

impl SpeechRecognitionManager {
    pub(super) async fn cloud_attachment_upload(
        &self,
        job: &SpeechJob,
    ) -> Result<(PathBuf, &'static str), String> {
        let mime = stored_mime(job)?;
        validate_job_id(&job.job_id)?;
        let path = self
            .root
            .join("private")
            .join(&job.job_id)
            .join("source.media");
        let expected = job.source.sha256.clone().ok_or("SPEECH_SOURCE_CHANGED")?;
        let size = job.source.size_bytes;
        tauri::async_runtime::spawn_blocking(move || {
            let mut file = open_regular_file_no_follow(&path, "private speech input")
                .map_err(|_| "SPEECH_SOURCE_UNSAFE")?;
            if size == 0
                || size > MAX_BYTES
                || file
                    .metadata()
                    .map_err(|_| "SPEECH_SOURCE_READ_FAILED")?
                    .len()
                    != size
            {
                return Err("SPEECH_SOURCE_CHANGED".to_owned());
            }
            let mut digest = Sha256::new();
            let n = std::io::copy(
                &mut std::io::Read::by_ref(&mut file).take(size + 1),
                &mut digest,
            )
            .map_err(|_| "SPEECH_SOURCE_READ_FAILED")?;
            if n != size || format!("{:x}", digest.finalize()) != expected {
                return Err("SPEECH_SOURCE_CHANGED".into());
            }
            Ok((path, mime))
        })
        .await
        .map_err(|_| "SPEECH_MANAGER_UNAVAILABLE")?
    }

    pub(super) fn commit_cloud_attachment(
        &self,
        job: &SpeechJob,
        generation: u64,
        segments: Vec<Segment>,
    ) -> Result<(), String> {
        validate_job_id(&job.job_id)?;
        let SpeechJobOrigin::Agent {
            workspace_identity, ..
        } = &job.origin
        else {
            return Err("SPEECH_SOURCE_UNSAFE".into());
        };
        let workspace =
            validate_workspace_root(workspace_identity).map_err(|_| "SPEECH_WORKSPACE_UNSAFE")?;
        let output = job
            .output
            .root_directory
            .as_ref()
            .ok_or("SPEECH_OUTPUT_PATH_UNSAFE")?;
        let (root, root_file) = ensure_workspace_directory_no_follow(&workspace, output)
            .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
        if job.output.job_directory.as_deref().map(Path::new)
            != Some(root.join(&job.job_id).as_path())
        {
            return Err("SPEECH_OUTPUT_PATH_UNSAFE".into());
        }
        let staging_dir = root.join(format!(".myagents-speech-{}.staging", job.job_id));
        let private_dir = self.root.join("private").join(&job.job_id);
        let token = read_agent_token(
            &private_dir.join(AGENT_PRIVATE_STAGING_TOKEN),
            "speech storage marker",
        )
        .ok_or("SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?;
        // Pin the workspace directories using the same checks as admission.
        let staging_identity =
            same_file::Handle::from_path(&staging_dir).map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
        let staging = staging_dir
            .to_str()
            .ok_or("SPEECH_PATH_ENCODING_UNSUPPORTED")?;
        let (_, dir_file) = ensure_workspace_directory_no_follow(&workspace, staging)
            .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?;
        if same_file::Handle::from_file(dir_file).map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?
            != staging_identity
        {
            return Err("SPEECH_OUTPUT_PATH_UNSAFE".into());
        }
        validate_agent_directory(&staging_dir, &staging_identity, &token)?;
        let input =
            open_regular_file_no_follow(&private_dir.join("source.media"), "private speech input")
                .map_err(|_| "SPEECH_SOURCE_CHANGED")?;
        let version =
            agent_source_version(&input.metadata().map_err(|_| "SPEECH_SOURCE_READ_FAILED")?);
        let pending = PendingAgentJob {
            // The queue owns cleanup after the terminal metadata commit. A
            // superseded poll must leave its successor's input and staging intact.
            cleanup_on_drop: false,
            source: same_file::Handle::from_file(input).map_err(|_| "SPEECH_SOURCE_READ_FAILED")?,
            source_version: version,
            prepared_source: None,
            private_identity: same_file::Handle::from_path(&private_dir)
                .map_err(|_| "SPEECH_PRIVATE_STORAGE_UNAVAILABLE")?,
            private_dir,
            staging_dir,
            staging_identity,
            staging_token: token,
            output_root_identity: same_file::Handle::from_file(root_file)
                .map_err(|_| "SPEECH_OUTPUT_PATH_UNSAFE")?,
        };
        let mut data = SensitiveTranscriptSegments(Vec::with_capacity(segments.len()));
        for (i, seg) in segments.into_iter().enumerate() {
            if seg.text.trim().is_empty() || seg.end_ms <= seg.start_ms {
                return Err("transcription_failed".into());
            }
            data.0.push(RecordTranscriptSegment {
                segment_id: format!("segment-{i}"),
                track: AudioTrackKind::Mixed,
                start_sample: seg.start_ms.checked_mul(16).ok_or("transcription_failed")?,
                end_sample: seg.end_ms.checked_mul(16).ok_or("transcription_failed")?,
                text: seg.text,
                language: None,
                revision: 1,
            });
        }
        let published =
            self.publish_agent_success(job, generation, &provenance(), data, None, &pending);
        // Windows keeps the private source pinned until its handle closes.
        drop(pending);
        if self.state.lock().is_ok_and(|state| {
            state
                .jobs
                .get(&job.job_id)
                .is_some_and(|current| current.state.is_terminal())
        }) {
            self.cleanup_cloud_attachment(job);
        }
        if published {
            Ok(())
        } else {
            Err("SPEECH_PUBLISH_FAILED".into())
        }
    }

    pub(super) fn cleanup_cloud_attachment(&self, job: &SpeechJob) {
        if !job.kind.is_agent() || validate_job_id(&job.job_id).is_err() {
            return;
        }
        let private = self.root.join("private").join(&job.job_id);
        if let Some(token) = read_agent_token(
            &private.join(AGENT_PRIVATE_STAGING_TOKEN),
            "speech storage marker",
        ) {
            if let Some(root) = job.output.root_directory.as_ref() {
                cleanup_agent_owned_directory(
                    &Path::new(root).join(format!(".myagents-speech-{}.staging", job.job_id)),
                    &token,
                );
            }
        }
        cleanup_agent_private_directory(&self.root, &private);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cloud_mime_uses_container_and_requires_opus_for_ogg() {
        for (prefix, mime) in [
            (&b"RIFFxxxxWAVE"[..], "audio/wav"),
            (b"ID3", "audio/mpeg"),
            (b"fLaC", "audio/flac"),
            (b"xxxxftyp", "audio/mp4"),
            (b"\x1a\x45\xdf\xa3\x42\x82\x84webm", "audio/webm"),
        ] {
            assert_eq!(identify_prefix(prefix), Some(mime));
        }
        let mut ogg = vec![0; 28];
        ogg[..4].copy_from_slice(b"OggS");
        ogg[26] = 1;
        ogg[27] = 19;
        ogg.extend_from_slice(b"OpusHead");
        assert_eq!(identify_prefix(&ogg), Some("audio/ogg"));
        ogg[28] = 0;
        assert_eq!(identify_prefix(&ogg), None);
        for prefix in [
            &b""[..],
            b"FORMxxxxAIFF",
            b"OggS",
            b"RIFFxxxxAVI ",
            b"\xff\xf1",
        ] {
            assert_eq!(identify_prefix(prefix), None);
        }
    }
}
