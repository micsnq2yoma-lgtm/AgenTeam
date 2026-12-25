//! Bounded download primitives. Resource owners validate URLs and signatures;
//! this module owns byte limits, deadlines, hashing and file completion only.
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

// Per-transfer budgets; retry/fallback policy remains with each resource owner.
pub(crate) const RESOURCE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
pub(crate) const SKILL_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug)]
pub(crate) enum DownloadError {
    Http(u16),
    Transport(String),
    SizeLimit,
    Integrity(String),
    Storage(String),
}
impl std::fmt::Display for DownloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Http(status) => write!(f, "[resource-download] HTTP {status}"),
            Self::Transport(message) | Self::Integrity(message) | Self::Storage(message) => {
                f.write_str(message)
            }
            Self::SizeLimit => f.write_str("[resource-download] Artifact exceeded max size"),
        }
    }
}

pub(crate) async fn fetch_limited_bytes(
    client: &reqwest::Client,
    url: &str,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, DownloadError> {
    let mut response = client.get(url).send().await.map_err(|e| {
        DownloadError::Transport(format!(
            "[resource-download] Failed to fetch {}: {}",
            label, e
        ))
    })?;
    if !response.status().is_success() {
        return Err(DownloadError::Http(response.status().as_u16()));
    }
    if response.content_length().unwrap_or(0) > max_bytes {
        return Err(DownloadError::SizeLimit);
    }
    let mut out = Vec::new();
    let mut total = 0u64;
    loop {
        let Some(chunk) = response.chunk().await.map_err(|e| {
            DownloadError::Transport(format!(
                "[resource-download] Failed to read {}: {}",
                label, e
            ))
        })?
        else {
            break;
        };
        total += chunk.len() as u64;
        if total > max_bytes {
            return Err(DownloadError::SizeLimit);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

use reqwest::{header::*, RequestBuilder, Response};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct Record {
    // Signed URLs may carry credentials. Persist the exact URL identity, never the query.
    url_sha256: String,
    validator: String,
    total: u64,
    written: u64,
}

pub(crate) struct Partial {
    path: PathBuf,
    meta: PathBuf,
    _lock: File,
    file: Option<File>,
    identity: String,
    state: Option<Record>,
    pub(crate) written: u64,
    limit: u64,
}
#[derive(PartialEq, Debug)]
pub(crate) enum Action {
    Stream,
    Complete,
    Restart,
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid partial download")
}
fn strong(s: &str) -> bool {
    (s.len() >= 2
        && s.starts_with('"')
        && s.ends_with('"')
        && s[1..s.len() - 1]
            .bytes()
            .all(|b| b == 33 || (35..=126).contains(&b)))
        || (s.ends_with(" GMT") && chrono::DateTime::parse_from_rfc2822(s).is_ok())
}
fn header(r: &Response, h: HeaderName) -> Option<&str> {
    r.headers().get(h)?.to_str().ok()
}
fn validator(r: &Response) -> Option<&str> {
    if let Some(tag) = header(r, ETAG) {
        return tag.starts_with('"').then_some(tag).filter(|s| strong(s));
    }
    let modified = header(r, LAST_MODIFIED)?;
    let parse = |s: &str| chrono::DateTime::parse_from_rfc2822(s).ok();
    // RFC 9110 section 8.8.2.2: a client needs a sufficiently older Last-Modified.
    (strong(modified)
        && parse(header(r, DATE)?)?
            .signed_duration_since(parse(modified)?)
            .num_seconds()
            >= 60)
        .then_some(modified)
}
impl Partial {
    pub(crate) fn open(
        root: &Path,
        key: &str,
        url: &str,
        limit: u64,
        expected: Option<u64>,
    ) -> io::Result<Self> {
        let path = root.join(format!(".{:x}.part", Sha256::digest(key)));
        let meta = path.with_extension("part.json");
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.with_extension("part.lock"))?;
        fs4::FileExt::try_lock_exclusive(&lock)?;
        let identity = format!("{:x}", Sha256::digest(url));
        let mut p = Self {
            path,
            meta,
            _lock: lock,
            file: None,
            identity,
            state: None,
            written: 0,
            limit,
        };
        let regular = |path: &Path| {
            fs::symlink_metadata(path)
                .ok()
                .filter(|m| m.is_file())
                .map(|m| m.len())
        };
        if regular(&p.meta).is_some_and(|n| n <= 8192) {
            if let Some(r) = fs::read(&p.meta)
                .ok()
                .and_then(|b| serde_json::from_slice::<Record>(&b).ok())
            {
                if r.url_sha256 == p.identity
                    && strong(&r.validator)
                    && r.written > 0
                    && r.written <= r.total
                    && r.total <= limit
                    && expected.is_none_or(|v| v == r.total)
                    && regular(&p.path)
                        .is_some_and(|actual| actual >= r.written && actual <= r.total)
                {
                    p.written = fs::metadata(&p.path)?.len();
                    p.state = Some(r);
                }
            }
        }
        Ok(p)
    }
    pub(crate) fn request(&self, b: RequestBuilder) -> RequestBuilder {
        let b = b.header(ACCEPT_ENCODING, "identity");
        match &self.state {
            Some(r) => b
                .header(RANGE, format!("bytes={}-", self.written))
                .header(IF_RANGE, &r.validator),
            None => b,
        }
    }
    pub(crate) fn reset(&mut self) {
        self.file = None;
        self.state = None;
        self.written = 0;
        let _ = fs::remove_file(&self.meta);
        let _ = fs::remove_file(&self.path);
    }
    pub(crate) fn accept(
        &mut self,
        r: &Response,
        expected: Option<u64>,
    ) -> Result<(Action, Option<u64>), DownloadError> {
        let storage = |e: io::Error| DownloadError::Storage(e.to_string());
        let status = r.status().as_u16();
        let range = header(r, CONTENT_RANGE)
            .and_then(|s| s.split_once(' '))
            .filter(|(u, _)| u.eq_ignore_ascii_case("bytes"))
            .map(|(_, s)| s);
        if status == 416 {
            if let Some(old) = &self.state {
                if self.written == old.total && range == Some(format!("*/{}", old.total).as_str()) {
                    return Ok((Action::Complete, Some(old.total)));
                }
            }
            self.reset();
            return Ok((Action::Restart, None));
        }
        if r.headers().contains_key(CONTENT_ENCODING)
            && header(r, CONTENT_ENCODING) != Some("identity")
        {
            return Err(DownloadError::Integrity(
                "Unexpected artifact content encoding".into(),
            ));
        }
        let len = r.content_length();
        if status == 206 {
            let old = self.state.as_ref().ok_or_else(|| {
                DownloadError::Integrity("Unexpected 206 response without partial state".into())
            })?;
            let total = old.total;
            let key = if old.validator.starts_with('"') {
                ETAG
            } else {
                LAST_MODIFIED
            };
            if range != Some(format!("{}-{}/{}", self.written, total - 1, total).as_str())
                || self.written >= total
                || len.is_some_and(|n| n != total - self.written)
                || header(r, key).is_some_and(|v| v != old.validator)
            {
                self.reset();
                return Ok((Action::Restart, None));
            }
            self.file = Some(
                OpenOptions::new()
                    .append(true)
                    .open(&self.path)
                    .map_err(storage)?,
            );
            return Ok((Action::Stream, Some(total)));
        }
        if status != 200 || r.headers().contains_key(CONTENT_RANGE) {
            return Err(DownloadError::Integrity(
                "Unexpected HTTP response for artifact".into(),
            ));
        }
        self.reset();
        if len.is_some_and(|n| n > self.limit) || expected.is_some_and(|n| n > self.limit) {
            return Err(DownloadError::SizeLimit);
        }
        if expected.zip(len).is_some_and(|(a, b)| a != b) {
            return Err(DownloadError::Integrity(
                "Artifact content length mismatch".into(),
            ));
        }
        let total = expected.or(len);
        self.file = Some(File::create_new(&self.path).map_err(storage)?);
        if let (Some(total), Some(v)) = (total, validator(r)) {
            self.state = Some(Record {
                url_sha256: self.identity.clone(),
                validator: v.to_owned(),
                total,
                written: 0,
            });
        }
        Ok((Action::Stream, total))
    }
    fn checkpoint(&mut self) -> io::Result<()> {
        if let Some(r) = &mut self.state {
            if r.written != self.written {
                let tmp = self.meta.with_extension("tmp");
                let _ = fs::remove_file(&tmp);
                let mut f = File::create_new(&tmp)?;
                r.written = self.written;
                f.write_all(&serde_json::to_vec(r)?)?;
                drop(f);
                fs::rename(tmp, &self.meta)?;
            }
        }
        Ok(())
    }
    pub(crate) fn write(&mut self, b: &[u8]) -> Result<(), DownloadError> {
        let storage = |e: io::Error| DownloadError::Storage(e.to_string());
        let next = self
            .written
            .checked_add(b.len() as u64)
            .ok_or(DownloadError::SizeLimit)?;
        if next > self.limit || self.state.as_ref().is_some_and(|r| next > r.total) {
            self.reset();
            return Err(DownloadError::SizeLimit);
        }
        self.file
            .as_mut()
            .ok_or_else(|| DownloadError::Storage("Partial download file is not open".into()))?
            .write_all(b)
            .map_err(storage)?;
        self.written = next;
        if self
            .state
            .as_ref()
            .is_some_and(|r| r.written == 0 || next - r.written >= 1024 * 1024 || next == r.total)
        {
            self.checkpoint().map_err(storage)?;
        }
        Ok(())
    }
    pub(crate) fn digest(&mut self) -> io::Result<String> {
        if let Some(f) = self.file.take() {
            f.sync_all()?
        }
        let mut hash = Sha256::new();
        if io::copy(&mut File::open(&self.path)?, &mut hash)? != self.written {
            return Err(invalid());
        }
        Ok(format!("{:x}", hash.finalize()))
    }
    pub(crate) fn verify_cached(&self, verify: impl FnOnce(&[u8]) -> bool) -> bool {
        fs::read(&self.path).is_ok_and(|b| b.len() as u64 == self.written && verify(&b))
    }
    pub(crate) fn publish(&mut self, to: &Path) -> io::Result<()> {
        fs::rename(&self.path, to)?;
        self.state = None;
        let _ = fs::remove_file(&self.meta);
        Ok(())
    }
}
impl Drop for Partial {
    fn drop(&mut self) {
        if self.state.is_some() {
            let _ = self.checkpoint();
        } else if self.file.is_some() {
            self.reset()
        }
    }
}
pub(crate) struct Artifact<'a> {
    pub url: &'a str,
    pub path: &'a Path,
    pub resume_dir: &'a Path,
    pub max_bytes: u64,
    pub size: Option<u64>,
    pub sha256: &'a str,
}
pub(crate) async fn download_to_file_with_hash(
    client: &reqwest::Client,
    artifact: Artifact<'_>,
    attempt_timeout: Duration,
    validate: impl Fn(&str) -> Result<(), String>,
    mut on_progress: impl FnMut(u64, Option<u64>),
) -> Result<(u64, String), DownloadError> {
    let Artifact {
        url,
        path,
        resume_dir,
        max_bytes,
        size,
        sha256,
    } = artifact;
    let storage = |e: std::io::Error| DownloadError::Storage(e.to_string());
    tokio::time::timeout(attempt_timeout, async {
        let mut part = Partial::open(resume_dir, sha256, url, max_bytes, size).map_err(storage)?;
        for attempt in 0..2 {
            let mut response = part
                .request(client.get(url))
                .send()
                .await
                .map_err(|e| DownloadError::Transport(e.without_url().to_string()))?;
            validate(response.url().as_str()).map_err(DownloadError::Integrity)?;
            match response.status().as_u16() {
                200 | 206 | 416 => {}
                s => return Err(DownloadError::Http(s)),
            }
            let declared_content_length = response.content_length();
            let (action, total) = part.accept(&response, size)?;
            if action == Action::Restart {
                continue;
            }
            on_progress(part.written, total);
            if action == Action::Stream {
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|e| DownloadError::Transport(e.without_url().to_string()))?
                {
                    part.write(&chunk)?;
                    on_progress(part.written, total);
                }
            }
            if total.is_some_and(|n| n != part.written) {
                if declared_content_length.is_none() && size.is_some_and(|n| n != part.written) {
                    part.reset();
                    return Err(DownloadError::Integrity(
                        "Artifact size mismatch".into(),
                    ));
                }
                return Err(DownloadError::Transport(
                    "Incomplete artifact stream".into(),
                ));
            }
            let digest = part.digest().map_err(storage)?;
            if !digest.eq_ignore_ascii_case(sha256) {
                part.reset();
                if action == Action::Complete && attempt == 0 {
                    continue;
                }
                return Err(DownloadError::Integrity("Artifact SHA-256 mismatch".into()));
            }
            part.publish(path).map_err(storage)?;
            return Ok((part.written, digest));
        }
        Err(DownloadError::Transport("Invalid range response".into()))
    })
    .await
    .map_err(|_| {
        DownloadError::Transport(format!(
            "Artifact download attempt exceeded {} seconds",
            attempt_timeout.as_secs()
        ))
    })?
}
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn bounded_fetch_retains_http_status_for_resource_owner_diagnostics() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tauri::async_runtime::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).await.unwrap() > 0);
            stream
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
        });
        let result = fetch_limited_bytes(
            &crate::local_http::json_client(Duration::from_secs(2)),
            &format!("http://{address}/manifest"),
            1024,
            "test manifest",
        )
        .await;
        assert!(matches!(result, Err(DownloadError::Http(404))));
        server.await.unwrap();
    }
}

#[cfg(test)]
mod resume_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn weak_or_missing_validator_discards_partial_and_http_date_needs_age() {
        let response = |tag: Option<&str>, date: &str| {
            let mut builder = tauri::http::Response::builder()
                .header("date", date)
                .header("last-modified", "Wed, 21 Oct 2015 07:28:00 GMT");
            if let Some(tag) = tag {
                builder = builder.header("etag", tag)
            }
            builder.body("abc").unwrap().into()
        };
        let old = "Wed, 21 Oct 2015 07:29:01 GMT";
        assert_eq!(
            validator(&response(None, old)),
            Some("Wed, 21 Oct 2015 07:28:00 GMT")
        );
        assert!(validator(&response(None, "Wed, 21 Oct 2015 07:28:59 GMT")).is_none());
        let dir = tempfile::tempdir().unwrap();
        let open = || Partial::open(dir.path(), "id", "url", 3, Some(3)).unwrap();
        let mut p = open();
        p.accept(&response(Some("W/\"x\""), old), Some(3)).unwrap();
        p.write(b"a").unwrap();
        drop(p);
        assert_eq!(open().written, 0);
    }

    #[test]
    fn wrong_range_or_unsatisfied_total_restarts_without_append() {
        let dir = tempfile::tempdir().unwrap();
        for (status, range) in [
            (206, "bytes 0-2/3"),
            (206, "bytes 1-2/4"),
            (416, "bytes */2"),
        ] {
            let mut p = Partial::open(dir.path(), "id", "url", 3, Some(3)).unwrap();
            let first = tauri::http::Response::builder()
                .header("etag", "\"abc\"")
                .body("abc")
                .unwrap()
                .into();
            p.accept(&first, Some(3)).unwrap();
            p.write(b"a").unwrap();
            let next = tauri::http::Response::builder()
                .status(status)
                .header("content-range", range)
                .body("bc")
                .unwrap()
                .into();
            assert_eq!(p.accept(&next, Some(3)).unwrap().0, Action::Restart);
            assert_eq!(p.written, 0);
            assert!(!p.path.exists());
        }
    }

    async fn scenario(reply: &'static str, full: bool, tamper: bool) {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("archive.zip");
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", server.local_addr().unwrap());
        let task = tauri::async_runtime::spawn(async move {
            let mut last = String::new();
            for response in [
                if full {
                    "200 OK\r\nTransfer-Encoding: chunked\r\nETag: \"v1\"\r\n\r\n6\r\nabcdef\r\n"
                } else {
                    "200 OK\r\nContent-Length: 6\r\nETag: \"v1\"\r\n\r\nabc"
                },
                reply,
            ] {
                let (mut s, _) = server.accept().await.unwrap();
                let mut buf = [0; 4096];
                let len = s.read(&mut buf).await.unwrap();
                last = String::from_utf8_lossy(&buf[..len]).to_ascii_lowercase();
                s.write_all(format!("HTTP/1.1 {response}").as_bytes())
                    .await
                    .unwrap();
                tokio::time::sleep(Duration::from_millis(60)).await;
            }
            last
        });
        let transfer = || async {
            let client = crate::local_http::json_client(Duration::from_secs(3));
            download_to_file_with_hash(
                &client,
                Artifact {
                    url: &url,
                    path: &dest,
                    resume_dir: dir.path(),
                    max_bytes: 6,
                    size: Some(6),
                    sha256: &format!("{:x}", Sha256::digest(b"abcdef")),
                },
                Duration::from_secs(3),
                |_| Ok(()),
                |_, _| {},
            )
            .await
        };
        assert!(transfer().await.is_err());
        let result = transfer().await;
        let req = task.await.unwrap();
        assert!(
            req.contains(if full {
                "range: bytes=6-"
            } else {
                "range: bytes=3-"
            }),
            "{req}"
        );
        assert!(req.contains("if-range: \"v1\""));
        if tamper {
            assert!(matches!(result, Err(DownloadError::Integrity(_))));
            assert!(!dest.exists())
        } else {
            result.unwrap();
            assert_eq!(std::fs::read(dest).unwrap(), b"abcdef")
        }
    }
    #[tokio::test]
    async fn restart_206() {
        scenario(
            "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\n\r\ndef",
            false,
            false,
        )
        .await
    }
    #[tokio::test]
    async fn changed_200() {
        scenario("200 OK\r\nContent-Length: 6\r\n\r\nabcdef", false, false).await
    }
    #[tokio::test]
    async fn complete_416() {
        scenario(
            "416 Range Not Satisfiable\r\nContent-Range: bytes */6\r\nContent-Length: 0\r\n\r\n",
            true,
            false,
        )
        .await
    }
    #[tokio::test]
    async fn tampered_206() {
        scenario(
            "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\n\r\nxyz",
            false,
            true,
        )
        .await
    }
}
