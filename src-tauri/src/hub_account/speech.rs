//! Authenticated speech transport. The job owner persists the origin, member,
//! idempotency key and accepted job id before advancing its local state.
use super::*;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct SpeechOwner {
    pub base_url: String,
    pub user_id: String,
}

#[derive(Deserialize)]
pub struct Segment {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub speaker: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Queued,
    Running,
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Deserialize)]
pub struct Job {
    pub job_id: Uuid,
    pub state: JobState,
    pub segments: Option<Vec<Segment>>,
}

enum Operation<'a> {
    Upload {
        key: Uuid,
        file: &'a Path,
        mime: &'a str,
        diarization: bool,
        config: &'a Path,
    },
    Poll(Uuid),
    Delete(Uuid),
}

fn denied() -> HubAccountError {
    HubAccountError::new("speech_consent_required", "请先确认上传音频至 AgenTeam Hub")
}

fn invalid() -> HubAccountError {
    HubAccountError::new(codes::INVALID_RESPONSE, "Hub 返回了无效的语音响应")
}

pub fn consent_at(path: &Path) -> bool {
    std::fs::File::open(path)
        .ok()
        .and_then(|file| serde_json::from_reader::<_, Value>(file).ok())
        .and_then(|config| {
            config
                .get("cloudSpeechUploadConsent")
                .and_then(Value::as_bool)
        })
        == Some(true)
}

impl HubAccountManager {
    pub async fn speech_owner(&self) -> Result<SpeechOwner, HubAccountError> {
        let inner = self.inner.lock().await;
        if inner.file.state != AccountState::SignedIn {
            return Err(Self::needs_relogin_error());
        }
        Ok(SpeechOwner {
            base_url: Self::base(&inner)?,
            user_id: inner
                .file
                .user_id
                .clone()
                .ok_or_else(Self::needs_relogin_error)?,
        })
    }

    async fn speech_request(
        &self,
        owner: &SpeechOwner,
        op: Operation<'_>,
    ) -> Result<Vec<u8>, HubAccountError> {
        let (mut base, mut token) = self.access_token().await?;
        for attempt in 0..2 {
            {
                let inner = self.inner.lock().await;
                if inner.file.state != AccountState::SignedIn
                    || base != owner.base_url
                    || inner.file.user_id.as_deref() != Some(owner.user_id.as_str())
                    || inner
                        .tokens
                        .as_ref()
                        .is_none_or(|t| t.access_token != token)
                {
                    return Err(Self::needs_relogin_error());
                }
            }
            let request = match op {
                Operation::Upload {
                    key,
                    file,
                    mime,
                    diarization,
                    config,
                } => {
                    if !consent_at(config) {
                        return Err(denied());
                    }
                    let file = crate::workspace_files::path_safety::open_regular_file_no_follow(
                        file,
                        "speech upload",
                    )
                    .map_err(|_| HubAccountError::new("invalid_request", "音频文件不可读"))?;
                    let len = file.metadata().map_err(|_| invalid())?.len();
                    self.client()?
                        .post(format!("{base}/v1/speech/jobs?diarization={diarization}"))
                        .header("idempotency-key", key.to_string())
                        .header("content-type", mime)
                        .header("content-length", len)
                        .timeout(Duration::from_secs(900))
                        .body(tokio::fs::File::from_std(file))
                }
                Operation::Poll(id) => self.client()?.get(format!("{base}/v1/speech/jobs/{id}")),
                Operation::Delete(id) => self.client()?.delete(format!("{base}/v1/speech/jobs/{id}")),
            };
            let network = || HubAccountError::new(codes::NETWORK, "无法连接 AgenTeam Hub");
            let mut resp = request
                .bearer_auth(&token)
                .send()
                .await
                .map_err(|_| network())?;
            let status = resp.status();
            if status == StatusCode::UNAUTHORIZED {
                if attempt == 0 {
                    (base, token) = self.access_token_after_rejection(&token).await?;
                    continue;
                }
                let mut inner = self.inner.lock().await;
                if inner
                    .tokens
                    .as_ref()
                    .is_some_and(|t| t.access_token == token)
                {
                    self.invalidate(&mut inner).await;
                }
                return Err(Self::needs_relogin_error());
            }
            let limit = if status.is_success() {
                32 * 1024 * 1024
            } else {
                8192
            };
            if resp.content_length().is_some_and(|n| n > limit as u64) {
                return Err(invalid());
            }
            let mut body = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|_| network())? {
                if chunk.len() > limit - body.len() {
                    return Err(invalid());
                }
                body.extend_from_slice(&chunk);
            }
            if status.is_success() {
                return Ok(body);
            }
            let parsed = serde_json::from_slice::<WireErrorBody>(&body).ok();
            let code = match parsed.as_ref().map(|p| p.error.code.as_str()) {
                Some(
                    value @ ("invalid_request"
                    | "job_not_found"
                    | "idempotency_conflict"
                    | "payload_too_large"
                    | "unsupported_media_type"
                    | "speech_not_enabled"
                    | "quota_exceeded"
                    | "rate_limited"
                    | "upstream_unavailable"
                    | "internal"),
                ) => value,
                _ if status == StatusCode::FORBIDDEN => "speech_not_enabled",
                _ => return Err(invalid()),
            };
            let message = if code == "speech_not_enabled" {
                "未开通云转写，请使用本地模型或加入组织"
            } else {
                "Hub 未完成语音请求"
            };
            let mut error = HubAccountError::new(code, message);
            error.retry_after_seconds = parsed.and_then(|p| p.error.retry_after_seconds);
            return Err(error);
        }
        Err(Self::needs_relogin_error())
    }

    pub async fn upload_speech(
        &self,
        owner: &SpeechOwner,
        key: Uuid,
        file: &Path,
        mime: &str,
        diarization: bool,
        config: &Path,
    ) -> Result<Uuid, HubAccountError> {
        #[derive(Deserialize)]
        struct Accepted {
            job_id: Uuid,
        }
        let body = self
            .speech_request(
                owner,
                Operation::Upload {
                    key,
                    file,
                    mime,
                    diarization,
                    config,
                },
            )
            .await?;
        serde_json::from_slice::<Accepted>(&body)
            .map(|r| r.job_id)
            .map_err(|_| invalid())
    }

    pub async fn poll_speech(&self, owner: &SpeechOwner, id: Uuid) -> Result<Job, HubAccountError> {
        let body = self.speech_request(owner, Operation::Poll(id)).await?;
        let job: Job = serde_json::from_slice(&body).map_err(|_| invalid())?;
        if job.job_id != id {
            return Err(invalid());
        }
        Ok(job)
    }

    pub async fn delete_speech(
        &self,
        owner: &SpeechOwner,
        id: Uuid,
    ) -> Result<(), HubAccountError> {
        self.speech_request(owner, Operation::Delete(id))
            .await
            .map(|_| ())
    }
}
