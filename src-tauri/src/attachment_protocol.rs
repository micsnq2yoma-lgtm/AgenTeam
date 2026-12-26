// Custom `agenteam-resource://` URI scheme for binary attachment delivery.
//
// Regular user attachments are served directly from the app data directory.
// Tool attachments are proxied to the session sidecar because the sidecar owns
// the external-attachment registry and path validation logic.
//
// URL forms:
//   macOS / Linux: agenteam-resource://attachment/<sessionId>/<filename.ext>
//   Windows:       http://agenteam-resource.localhost/attachment/<sessionId>/<filename.ext>
//   macOS / Linux: agenteam-resource://tool-attachment/<sessionId>/<turnId>/<filename.ext>
//   Windows:       http://agenteam-resource.localhost/tool-attachment/<sessionId>/<turnId>/<filename.ext>
//   macOS / Linux: agenteam-resource://record-media/<recordId>/<track>.opus
//   Windows:       http://agenteam-resource.localhost/record-media/<recordId>/<track>.opus
//
// The pre-rename `myagents-resource://` scheme and the older
// `myagents://attachment` / `myagents://tool-attachment` forms stay registered
// in `lib.rs` as permanent aliases of this handler, so URLs stored in old
// transcripts keep loading. OS deep links never reach this handler.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri::http::{Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::app_dirs::agenteam_data_dir;
use crate::record::{AudioTrackKind, ManagedRecordStore, ResolvedRecordMedia};
use crate::sidecar::ManagedSidecarManager;

const RECORD_MEDIA_CHUNK_BYTES: u64 = 2 * 1024 * 1024;

fn attachments_root() -> Option<PathBuf> {
    agenteam_data_dir().map(|d| d.join("attachments"))
}

fn tool_attachments_root() -> Option<PathBuf> {
    agenteam_data_dir().map(|d| d.join("generated").join("tool-attachments"))
}

fn mime_from_ext(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "opus" | "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        "txt" | "log" | "md" => "text/plain; charset=utf-8",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(Vec::new())
        .unwrap()
}

fn extract_path_after_marker(uri: &str, marker: &str) -> Option<String> {
    let idx = uri.find(marker)?;
    let rest = &uri[idx + marker.len()..];
    let rest = rest.split('?').next().unwrap_or(rest);
    let rest = rest.split('#').next().unwrap_or(rest);
    if rest.is_empty() {
        return None;
    }
    Some(percent_decode(rest))
}

fn extract_relative_path(uri: &str) -> Option<String> {
    extract_path_after_marker(uri, "://attachment/")
        .or_else(|| extract_path_after_marker(uri, "/attachment/"))
}

fn extract_tool_attachment_segments(uri: &str) -> Option<(String, String, String)> {
    let rel = extract_path_after_marker(uri, "://tool-attachment/")
        .or_else(|| extract_path_after_marker(uri, "/tool-attachment/"))?;
    let segments: Vec<&str> = rel.split('/').collect();
    if segments.len() != 3 || segments.iter().any(|segment| has_unsafe_segment(segment)) {
        return None;
    }
    Some((
        segments[0].to_string(),
        segments[1].to_string(),
        segments[2].to_string(),
    ))
}

fn extract_record_media_segments(uri: &str) -> Option<(String, AudioTrackKind)> {
    let rel = extract_path_after_marker(uri, "://record-media/")
        .or_else(|| extract_path_after_marker(uri, "/record-media/"))?;
    let segments: Vec<&str> = rel.split('/').collect();
    if segments.len() != 2 || segments.iter().any(|segment| has_unsafe_segment(segment)) {
        return None;
    }
    let track = match segments[1] {
        "microphone.opus" => AudioTrackKind::Microphone,
        "system.opus" => AudioTrackKind::System,
        "mixed.opus" => AudioTrackKind::Mixed,
        _ => return None,
    };
    Some((segments[0].to_string(), track))
}

fn has_unsafe_segment(segment: &str) -> bool {
    segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.contains("..")
        || segment
            .chars()
            .any(|ch| ch < ' ' || ch == '/' || ch == '\\')
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn build_attachment_response(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri_str = request.uri().to_string();
    let Some(rel) = extract_relative_path(&uri_str) else {
        return empty(StatusCode::NOT_FOUND);
    };

    let Some(root) = attachments_root() else {
        return empty(StatusCode::NOT_FOUND);
    };
    let candidate = root.join(&rel);

    let canonical = match candidate.canonicalize() {
        Ok(p) => p,
        Err(_) => return empty(StatusCode::NOT_FOUND),
    };
    let root_canonical = match root.canonicalize() {
        Ok(p) => p,
        Err(_) => return empty(StatusCode::NOT_FOUND),
    };
    if !canonical.starts_with(&root_canonical) {
        return empty(StatusCode::FORBIDDEN);
    }

    let bytes = match std::fs::read(&canonical) {
        Ok(b) => b,
        Err(_) => return empty(StatusCode::NOT_FOUND),
    };

    let mime = mime_from_ext(&canonical);
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .header("Content-Length", bytes.len().to_string())
        .header("Cache-Control", "public, max-age=31536000, immutable")
        .header("Access-Control-Allow-Origin", "*")
        .body(bytes)
        .unwrap()
}

fn build_tool_attachment_response(
    port: u16,
    session_id: &str,
    turn_id: &str,
    filename: &str,
) -> Response<Vec<u8>> {
    let url = format!(
        "http://127.0.0.1:{}/api/attachment/tool/{}/{}/{}",
        port,
        percent_encode_path_segment(session_id),
        percent_encode_path_segment(turn_id),
        percent_encode_path_segment(filename)
    );

    let client = match crate::local_http::blocking_builder()
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(client) => client,
        Err(_) => return empty(StatusCode::BAD_GATEWAY),
    };

    let response = match client.get(url).send() {
        Ok(response) => response,
        Err(_) => return empty(StatusCode::BAD_GATEWAY),
    };

    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();
    let cache_control = response
        .headers()
        .get(reqwest::header::CACHE_CONTROL)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);

    let bytes = match response.bytes() {
        Ok(bytes) => bytes.to_vec(),
        Err(_) => return empty(StatusCode::BAD_GATEWAY),
    };

    let mut builder = Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .header("Content-Length", bytes.len().to_string())
        .header("Access-Control-Allow-Origin", "*");
    if let Some(cache_control) = cache_control {
        builder = builder.header("Cache-Control", cache_control);
    }
    builder.body(bytes).unwrap()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ByteRange {
    start: u64,
    end: u64,
}

fn parse_single_range(raw: &str, size: u64) -> Result<ByteRange, ()> {
    let value = raw.strip_prefix("bytes=").ok_or(())?;
    if value.contains(',') || size == 0 {
        return Err(());
    }
    let (start, end) = value.split_once('-').ok_or(())?;
    let range = if start.is_empty() {
        let suffix = end.parse::<u64>().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        ByteRange {
            start: size.saturating_sub(suffix.min(size)),
            end: size - 1,
        }
    } else {
        let start = start.parse::<u64>().map_err(|_| ())?;
        if start >= size {
            return Err(());
        }
        let requested_end = if end.is_empty() {
            size - 1
        } else {
            end.parse::<u64>().map_err(|_| ())?.min(size - 1)
        };
        if requested_end < start {
            return Err(());
        }
        ByteRange {
            start,
            end: requested_end,
        }
    };
    Ok(ByteRange {
        start: range.start,
        end: range
            .end
            .min(range.start.saturating_add(RECORD_MEDIA_CHUNK_BYTES - 1)),
    })
}

fn record_media_error(status: StatusCode, size: Option<u64>) -> Response<Vec<u8>> {
    let mut builder = Response::builder()
        .status(status)
        .header("Accept-Ranges", "bytes")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "private, no-cache");
    if let Some(size) = size {
        builder = builder.header("Content-Range", format!("bytes */{size}"));
    }
    builder.body(Vec::new()).unwrap()
}

fn build_record_media_response(
    request: &Request<Vec<u8>>,
    media: ResolvedRecordMedia,
) -> Response<Vec<u8>> {
    let is_head = request.method() == tauri::http::Method::HEAD;
    let requested_range = request
        .headers()
        .get(tauri::http::header::RANGE)
        .and_then(|value| value.to_str().ok());
    let range = match requested_range {
        Some(value) => match parse_single_range(value, media.size_bytes) {
            Ok(range) => range,
            Err(()) => {
                return record_media_error(
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    Some(media.size_bytes),
                )
            }
        },
        None if media.size_bytes > 0 => ByteRange {
            start: 0,
            end: (media.size_bytes - 1).min(RECORD_MEDIA_CHUNK_BYTES - 1),
        },
        None => return record_media_error(StatusCode::NOT_FOUND, None),
    };
    let response_len = range.end - range.start + 1;
    let partial = requested_range.is_some() || response_len != media.size_bytes;
    let mut bytes = Vec::new();
    if !is_head {
        let mut file = match std::fs::File::open(&media.path) {
            Ok(file) => file,
            Err(_) => return record_media_error(StatusCode::NOT_FOUND, None),
        };
        let actual_size = match file.metadata() {
            Ok(metadata) if metadata.is_file() => metadata.len(),
            _ => return record_media_error(StatusCode::NOT_FOUND, None),
        };
        if actual_size != media.size_bytes || file.seek(SeekFrom::Start(range.start)).is_err() {
            return record_media_error(StatusCode::CONFLICT, None);
        }
        let Ok(length) = usize::try_from(response_len) else {
            return record_media_error(StatusCode::INTERNAL_SERVER_ERROR, None);
        };
        bytes.resize(length, 0);
        if file.read_exact(&mut bytes).is_err() {
            return record_media_error(StatusCode::CONFLICT, None);
        }
    }
    let mut builder = Response::builder()
        .status(if partial {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        })
        .header("Content-Type", media.mime_type)
        .header("Content-Length", response_len.to_string())
        .header("Accept-Ranges", "bytes")
        .header("Access-Control-Allow-Origin", "*")
        .header("Cache-Control", "private, no-cache")
        .header("ETag", format!("\"{}\"", media.sha256));
    if partial {
        builder = builder.header(
            "Content-Range",
            format!("bytes {}-{}/{}", range.start, range.end, media.size_bytes),
        );
    }
    builder.body(bytes).unwrap()
}

fn session_sidecar_port<R: Runtime>(
    ctx: &UriSchemeContext<'_, R>,
    session_id: &str,
) -> Option<u16> {
    let manager = ctx.app_handle().try_state::<ManagedSidecarManager>()?;
    let mut guard = manager.lock().ok()?;
    guard.get_session_port(session_id)
}

/// Matches Node `tool-attachments.ts::sanitizeSessionTurnSegment`:
/// collapses each run of characters outside `[a-zA-Z0-9_-]` into a single `_`.
fn sanitize_session_turn_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    let mut prev_invalid = false;
    for ch in seg.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
            prev_invalid = false;
        } else if !prev_invalid {
            out.push('_');
            prev_invalid = true;
        }
    }
    out
}

fn empty_safe(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn build_disk_tool_attachment_response_from_root(
    root: &Path,
    session_id: &str,
    turn_id: &str,
    filename: &str,
) -> Response<Vec<u8>> {
    if has_unsafe_segment(session_id)
        || has_unsafe_segment(turn_id)
        || has_unsafe_segment(filename)
    {
        return empty_safe(StatusCode::NOT_FOUND);
    }

    let Ok(root_canonical) = root.canonicalize() else {
        return empty_safe(StatusCode::NOT_FOUND);
    };

    let direct_candidate = root.join(session_id).join(turn_id).join(filename);
    let canonical = match direct_candidate.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            let sanitized_sid = sanitize_session_turn_segment(session_id);
            let sanitized_tid = sanitize_session_turn_segment(turn_id);
            if (sanitized_sid == session_id && sanitized_tid == turn_id)
                || has_unsafe_segment(&sanitized_sid)
                || has_unsafe_segment(&sanitized_tid)
            {
                return empty_safe(StatusCode::NOT_FOUND);
            }
            let sanitized_candidate = root.join(&sanitized_sid).join(&sanitized_tid).join(filename);
            match sanitized_candidate.canonicalize() {
                Ok(path) => path,
                Err(_) => return empty_safe(StatusCode::NOT_FOUND),
            }
        }
    };

    if !canonical.starts_with(&root_canonical) {
        return empty_safe(StatusCode::FORBIDDEN);
    }

    match std::fs::metadata(&canonical) {
        Ok(meta) if meta.is_file() => {}
        _ => return empty_safe(StatusCode::NOT_FOUND),
    }

    let Ok(bytes) = std::fs::read(&canonical) else {
        return empty_safe(StatusCode::NOT_FOUND);
    };

    let mime = mime_from_ext(&canonical);
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .header("Content-Length", bytes.len().to_string())
        .header("Cache-Control", "public, max-age=31536000, immutable")
        .header("Access-Control-Allow-Origin", "*")
        .body(bytes)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn resolve_tool_attachment_response_with_root(
    port: Option<u16>,
    root: Option<&Path>,
    session_id: &str,
    turn_id: &str,
    filename: &str,
) -> Response<Vec<u8>> {
    let fallback = || match root {
        Some(root) => {
            build_disk_tool_attachment_response_from_root(root, session_id, turn_id, filename)
        }
        None => empty_safe(StatusCode::NOT_FOUND),
    };
    match port {
        Some(port) => {
            let response = build_tool_attachment_response(port, session_id, turn_id, filename);
            if response.status() == StatusCode::BAD_GATEWAY
                || response.status() == StatusCode::NOT_FOUND
            {
                fallback()
            } else {
                response
            }
        }
        None => fallback(),
    }
}

fn resolve_tool_attachment_response(
    port: Option<u16>,
    session_id: &str,
    turn_id: &str,
    filename: &str,
) -> Response<Vec<u8>> {
    let root = tool_attachments_root();
    resolve_tool_attachment_response_with_root(
        port,
        root.as_deref(),
        session_id,
        turn_id,
        filename,
    )
}

/// Async URI scheme handler. File I/O and loopback HTTP run on Tauri's pooled
/// blocking executor so large reads never block the webview thread.
pub fn handle<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let uri_str = request.uri().to_string();
    if let Some((record_id, track)) = extract_record_media_segments(&uri_str) {
        let store = ctx
            .app_handle()
            .try_state::<ManagedRecordStore>()
            .map(|state| state.inner().clone());
        tauri::async_runtime::spawn(async move {
            let media = match store {
                Some(store) => store.resolve_record_media(&record_id, track).await.ok(),
                None => None,
            };
            let response = match media {
                Some(media) => tauri::async_runtime::spawn_blocking(move || {
                    build_record_media_response(&request, media)
                })
                .await
                .unwrap_or_else(|_| record_media_error(StatusCode::INTERNAL_SERVER_ERROR, None)),
                None => record_media_error(StatusCode::NOT_FOUND, None),
            };
            responder.respond(response);
        });
        return;
    }
    if let Some((session_id, turn_id, filename)) = extract_tool_attachment_segments(&uri_str) {
        let port = session_sidecar_port(&ctx, &session_id);
        tauri::async_runtime::spawn_blocking(move || {
            let response = resolve_tool_attachment_response(port, &session_id, &turn_id, &filename);
            responder.respond(response);
        });
        return;
    }

    tauri::async_runtime::spawn_blocking(move || {
        let response = build_attachment_response(&request);
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use tempfile::tempdir;

    #[test]
    fn extract_macos_form() {
        let r = extract_relative_path("agenteam-resource://attachment/abc/file.png").unwrap();
        assert_eq!(r, "abc/file.png");
    }

    #[test]
    fn extract_windows_form() {
        let r = extract_relative_path("http://agenteam-resource.localhost/attachment/abc/file.png")
            .unwrap();
        assert_eq!(r, "abc/file.png");
    }

    #[test]
    fn strips_query_string() {
        let r = extract_relative_path("agenteam-resource://attachment/abc/file.png?v=1").unwrap();
        assert_eq!(r, "abc/file.png");
    }

    #[test]
    fn percent_decodes_spaces() {
        assert_eq!(percent_decode("foo%20bar"), "foo bar");
    }

    #[test]
    fn rejects_non_attachment_uri() {
        assert!(extract_relative_path("agenteam-resource://other/foo").is_none());
    }

    #[test]
    fn regular_attachment_rejects_tool_attachment_uri() {
        assert!(
            extract_relative_path("agenteam-resource://tool-attachment/s/t/file.png").is_none()
        );
    }

    #[test]
    fn extracts_tool_macos_form() {
        let r =
            extract_tool_attachment_segments("agenteam-resource://tool-attachment/s/t/file.png")
                .unwrap();
        assert_eq!(
            r,
            ("s".to_string(), "t".to_string(), "file.png".to_string())
        );
    }

    #[test]
    fn extracts_record_media_on_macos_and_windows() {
        assert_eq!(
            extract_record_media_segments(
                "agenteam-resource://record-media/record-1/microphone.opus"
            ),
            Some(("record-1".to_string(), AudioTrackKind::Microphone))
        );
        assert_eq!(
            extract_record_media_segments(
                "http://agenteam-resource.localhost/record-media/record-1/system.opus?v=2"
            ),
            Some(("record-1".to_string(), AudioTrackKind::System))
        );
        assert!(extract_record_media_segments(
            "agenteam-resource://record-media/record-1/../system.opus"
        )
        .is_none());
    }

    #[test]
    fn byte_ranges_are_bounded_and_reject_multi_range() {
        assert_eq!(
            parse_single_range("bytes=10-19", 100),
            Ok(ByteRange { start: 10, end: 19 })
        );
        assert_eq!(
            parse_single_range("bytes=-5", 100),
            Ok(ByteRange { start: 95, end: 99 })
        );
        assert!(parse_single_range("bytes=0-1,4-5", 100).is_err());
        assert!(parse_single_range("bytes=100-", 100).is_err());
        let bounded = parse_single_range("bytes=0-", RECORD_MEDIA_CHUNK_BYTES * 2).unwrap();
        assert_eq!(bounded.end + 1, RECORD_MEDIA_CHUNK_BYTES);
    }

    fn test_media(path: PathBuf, size_bytes: u64) -> ResolvedRecordMedia {
        ResolvedRecordMedia {
            timeline: None,
            capture_time_error: None,
            record_id: "record-1".to_string(),
            revision: 3,
            track: AudioTrackKind::Microphone,
            path,
            size_bytes,
            sha256: "abc123".to_string(),
            mime_type: "audio/ogg; codecs=opus",
        }
    }

    #[test]
    fn record_media_serves_head_zero_tail_and_rejects_invalid_ranges() {
        let root = tempdir().unwrap();
        let path = root.path().join("microphone.opus");
        let mut file = File::create(&path).unwrap();
        file.write_all(&(0_u8..100).collect::<Vec<_>>()).unwrap();
        file.sync_all().unwrap();

        let request = Request::builder()
            .uri("agenteam-resource://record-media/record-1/microphone.opus")
            .header("Range", "bytes=0-9")
            .body(Vec::new())
            .unwrap();
        let response = build_record_media_response(&request, test_media(path.clone(), 100));
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body(), &(0_u8..10).collect::<Vec<_>>());
        assert_eq!(response.headers()["Content-Range"], "bytes 0-9/100");

        let request = Request::builder()
            .uri("agenteam-resource://record-media/record-1/microphone.opus")
            .header("Range", "bytes=-4")
            .body(Vec::new())
            .unwrap();
        let response = build_record_media_response(&request, test_media(path.clone(), 100));
        assert_eq!(response.body(), &vec![96, 97, 98, 99]);

        let request = Request::builder()
            .method("HEAD")
            .uri("agenteam-resource://record-media/record-1/microphone.opus")
            .body(Vec::new())
            .unwrap();
        let response = build_record_media_response(&request, test_media(path.clone(), 100));
        assert_eq!(response.status(), StatusCode::OK);
        assert!(response.body().is_empty());
        assert_eq!(response.headers()["Content-Length"], "100");

        for range in ["bytes=100-", "bytes=0-1,4-5"] {
            let request = Request::builder()
                .uri("agenteam-resource://record-media/record-1/microphone.opus")
                .header("Range", range)
                .body(Vec::new())
                .unwrap();
            let response = build_record_media_response(&request, test_media(path.clone(), 100));
            assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
            assert_eq!(response.headers()["Content-Range"], "bytes */100");
        }

        std::fs::remove_file(&path).unwrap();
        let request = Request::builder()
            .uri("agenteam-resource://record-media/record-1/microphone.opus")
            .body(Vec::new())
            .unwrap();
        let response = build_record_media_response(&request, test_media(path, 100));
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn extracts_tool_windows_form() {
        let r = extract_tool_attachment_segments(
            "http://agenteam-resource.localhost/tool-attachment/s/t/file.png",
        )
        .unwrap();
        assert_eq!(
            r,
            ("s".to_string(), "t".to_string(), "file.png".to_string())
        );
    }

    #[test]
    fn tool_attachment_rejects_unsafe_segment() {
        assert!(extract_tool_attachment_segments(
            "agenteam-resource://tool-attachment/s/%2e%2e/file.png",
        )
        .is_none());
        assert!(extract_tool_attachment_segments(
            "agenteam-resource://tool-attachment/s/t/bad%5Cname.png",
        )
        .is_none());
    }

    #[test]
    fn legacy_resource_forms_remain_webview_compatible() {
        assert_eq!(
            extract_relative_path("myagents://attachment/abc/file.png").as_deref(),
            Some("abc/file.png")
        );
        assert_eq!(
            extract_tool_attachment_segments("myagents://tool-attachment/s/t/file.png"),
            Some(("s".into(), "t".into(), "file.png".into()))
        );
        assert_eq!(
            extract_relative_path("http://myagents.localhost/attachment/abc/file.png").as_deref(),
            Some("abc/file.png")
        );
        assert_eq!(
            extract_relative_path("myagents-resource://attachment/abc/file.png").as_deref(),
            Some("abc/file.png")
        );
        assert_eq!(
            extract_relative_path("http://myagents-resource.localhost/attachment/abc/file.png")
                .as_deref(),
            Some("abc/file.png")
        );
    }

    #[test]
    fn percent_encodes_path_segment() {
        assert_eq!(percent_encode_path_segment("a b.png"), "a%20b.png");
        assert_eq!(percent_encode_path_segment("a+b.png"), "a%2Bb.png");
    }

    #[test]
    fn cold_history_tool_attachment_serves_png_from_disk_when_no_sidecar() {
        let root = tempdir().unwrap();
        let file_dir = root.path().join("sess-cold-1").join("turn-1");
        std::fs::create_dir_all(&file_dir).unwrap();
        let png_bytes: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
        std::fs::write(file_dir.join("chart.png"), &png_bytes).unwrap();

        let response = resolve_tool_attachment_response_with_root(
            None,
            Some(root.path()),
            "sess-cold-1",
            "turn-1",
            "chart.png",
        );

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.body(), &png_bytes);
        assert_eq!(response.headers()["Content-Type"], "image/png");
        assert_eq!(
            response.headers()["Cache-Control"],
            "public, max-age=31536000, immutable"
        );
        assert_eq!(response.headers()["Access-Control-Allow-Origin"], "*");
        assert_eq!(
            response.headers()["Content-Length"],
            png_bytes.len().to_string().as_str()
        );
    }

    #[test]
    fn cold_history_tool_attachment_falls_back_to_sanitized_segment_and_audio_mimes() {
        let root = tempdir().unwrap();
        let file_dir = root.path().join("sess_colon_1").join("turn_space_2");
        std::fs::create_dir_all(&file_dir).unwrap();
        std::fs::write(file_dir.join("clip.m4a"), b"m4a-data").unwrap();
        std::fs::write(file_dir.join("voice.opus"), b"opus-data").unwrap();

        let m4a_resp = build_disk_tool_attachment_response_from_root(
            root.path(),
            "sess::colon:1",
            "turn space 2",
            "clip.m4a",
        );
        assert_eq!(m4a_resp.status(), StatusCode::OK);
        assert_eq!(m4a_resp.body(), b"m4a-data");
        assert_eq!(m4a_resp.headers()["Content-Type"], "audio/mp4");

        let opus_resp = build_disk_tool_attachment_response_from_root(
            root.path(),
            "sess::colon:1",
            "turn space 2",
            "voice.opus",
        );
        assert_eq!(opus_resp.status(), StatusCode::OK);
        assert_eq!(opus_resp.body(), b"opus-data");
        assert_eq!(opus_resp.headers()["Content-Type"], "audio/ogg");
    }

    #[test]
    fn dead_sidecar_port_falls_back_to_disk_while_403_is_preserved() {
        let root = tempdir().unwrap();
        let file_dir = root.path().join("sess-fb").join("turn-fb");
        std::fs::create_dir_all(&file_dir).unwrap();
        std::fs::write(file_dir.join("img.png"), b"png-fallback").unwrap();

        // Bind then drop to obtain an unreachable local port (causes 502 from sidecar proxy).
        let closed_port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let fallback_resp = resolve_tool_attachment_response_with_root(
            Some(closed_port),
            Some(root.path()),
            "sess-fb",
            "turn-fb",
            "img.png",
        );
        assert_eq!(fallback_resp.status(), StatusCode::OK);
        assert_eq!(fallback_resp.body(), b"png-fallback");

        // Spin up a one-shot HTTP server returning 403 Forbidden; must NOT bypass to disk.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let forbidden_port = listener.local_addr().unwrap().port();
        let server_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nforbidden",
                );
            }
        });
        let forbidden_resp = resolve_tool_attachment_response_with_root(
            Some(forbidden_port),
            Some(root.path()),
            "sess-fb",
            "turn-fb",
            "img.png",
        );
        let _ = server_handle.join();
        assert_eq!(forbidden_resp.status(), StatusCode::FORBIDDEN);

        // Spin up a one-shot HTTP server returning 404 Not Found; should fall back to disk.
        let not_found_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let not_found_port = not_found_listener.local_addr().unwrap().port();
        let nf_handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = not_found_listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
            }
        });
        let nf_fallback_resp = resolve_tool_attachment_response_with_root(
            Some(not_found_port),
            Some(root.path()),
            "sess-fb",
            "turn-fb",
            "img.png",
        );
        let _ = nf_handle.join();
        assert_eq!(nf_fallback_resp.status(), StatusCode::OK);
        assert_eq!(nf_fallback_resp.body(), b"png-fallback");
    }

    #[test]
    fn disk_tool_attachment_rejects_unsafe_segments_missing_file_and_symlink_escape() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        std::fs::write(outside.path().join("secret.png"), b"secret").unwrap();

        // Unsafe segments
        for (sid, tid, file) in [
            ("..", "turn-1", "a.png"),
            ("sess-1", "..", "a.png"),
            ("sess-1", "turn-1", ".."),
            ("sess-1", "turn-1", "sub\\a.png"),
            ("", "turn-1", "a.png"),
            ("sess-1", "turn-1", "a..b.png"),
        ] {
            let resp = build_disk_tool_attachment_response_from_root(root.path(), sid, tid, file);
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        }

        // Missing file
        let missing = build_disk_tool_attachment_response_from_root(
            root.path(),
            "sess-missing",
            "turn-1",
            "nope.png",
        );
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        // Directory instead of file
        let dir_target = root.path().join("sess-dir").join("turn-1").join("subdir.png");
        std::fs::create_dir_all(&dir_target).unwrap();
        let dir_resp = build_disk_tool_attachment_response_from_root(
            root.path(),
            "sess-dir",
            "turn-1",
            "subdir.png",
        );
        assert_eq!(dir_resp.status(), StatusCode::NOT_FOUND);

        // Cross-directory junction / symlink escape -> 403 FORBIDDEN
        let sess_dir = root.path().join("sess-escape");
        std::fs::create_dir_all(&sess_dir).unwrap();
        let escape_turn = sess_dir.join("turn-escape");

        #[cfg(windows)]
        {
            let status = crate::process_cmd::new("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &escape_turn.to_string_lossy(),
                    &outside.path().to_string_lossy(),
                ])
                .status()
                .unwrap();
            assert!(status.success(), "mklink /J failed");
            let escape_resp = build_disk_tool_attachment_response_from_root(
                root.path(),
                "sess-escape",
                "turn-escape",
                "secret.png",
            );
            // Always clean up junction before tempdir drops
            let _ = std::fs::remove_dir(&escape_turn);
            assert_eq!(escape_resp.status(), StatusCode::FORBIDDEN);
        }

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), &escape_turn).unwrap();
            let escape_resp = build_disk_tool_attachment_response_from_root(
                root.path(),
                "sess-escape",
                "turn-escape",
                "secret.png",
            );
            assert_eq!(escape_resp.status(), StatusCode::FORBIDDEN);
        }
    }
}
