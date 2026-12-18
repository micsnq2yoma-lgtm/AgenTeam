//! Safe attachment whitelist validation for authorized 1v1 private IM,
//! same-team 1-hop delegation, and fingerprint-authorized scheduled Tasks
//! (Mail Connector Phase 2, Plan AAA).
//!
//! Only `.pdf`, `.ofd`, `.png`, `.jpg`, `.jpeg` are permitted, verified by BOTH
//! filename extension (rejecting double extensions and dangerous segments) AND
//! real magic bytes / bounded `.ofd` ZIP central-directory inspection. Never
//! trusts email `Content-Type`. Validation runs BEFORE any file is created so a
//! rejected attachment writes zero bytes to disk.

use std::io::{Cursor, Read};
use std::path::Path;

use zip::ZipArchive;

use super::error::{MailError, MailErrorCode, MailResult};

/// Single safe attachment size cap (25 MiB).
pub const SAFE_ATTACHMENT_MAX_BYTES: usize = 25 * 1024 * 1024;
/// Maximum number of safe attachments written in a single turn.
pub const MAX_SAFE_ATTACHMENTS_PER_TURN: usize = 10;
/// Maximum ZIP entries inside an `.ofd` container.
const OFD_MAX_ENTRIES: usize = 512;
/// Maximum total uncompressed size across all entries inside an `.ofd` container (50 MiB).
const OFD_MAX_UNCOMPRESSED_BYTES: u64 = 50 * 1024 * 1024;
/// Maximum expansion ratio (uncompressed / compressed) for `.ofd` zip-bomb defense.
const OFD_MAX_EXPANSION_RATIO: u64 = 100;

const ALLOWED_EXTENSIONS: [&str; 5] = ["pdf", "ofd", "png", "jpg", "jpeg"];

/// Dangerous extensions rejected both as standalone/double extensions on the
/// outer attachment name and as nested entries inside an `.ofd` archive.
const DANGEROUS_EXTENSIONS: [&str; 44] = [
    "exe", "dll", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "ps1", "psm1", "vbs", "vbe",
    "js", "jse", "wsf", "wsh", "sh", "bash", "zsh", "py", "rb", "pl", "php", "jar", "app", "dmg",
    "pkg", "deb", "rpm", "docm", "xlsm", "pptm", "dotm", "xltm", "potm", "zip", "rar", "7z",
    "tar", "gz", "bz2", "xz", "iso",
];

const EXTRA_DISALLOWED_NESTED: [&str; 6] = ["lnk", "hta", "reg", "inf", "html", "htm"];

fn rejected(detail: &'static str) -> MailError {
    MailError::new(MailErrorCode::InvalidRequest, detail)
}

fn is_dangerous_segment(ext: &str) -> bool {
    DANGEROUS_EXTENSIONS.contains(&ext) || EXTRA_DISALLOWED_NESTED.contains(&ext)
}

/// Extract and validate the final extension of an attachment file name.
/// Rejects empty names, path separators, control chars, double extensions with
/// dangerous segments, and any extension outside `.pdf/.ofd/.png/.jpg/.jpeg`.
fn validate_file_name_extension(file_name: &str) -> MailResult<String> {
    let name = file_name.trim();
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.chars().any(char::is_control)
    {
        return Err(rejected("attachment filename is invalid for safe whitelist"));
    }

    let segments: Vec<&str> = name.split('.').collect();
    if segments.len() < 2 {
        return Err(rejected(
            "only .pdf, .ofd, .png, .jpg, .jpeg attachments are allowed in this context",
        ));
    }

    let final_ext = segments
        .last()
        .copied()
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !ALLOWED_EXTENSIONS.contains(&final_ext.as_str()) {
        return Err(rejected(
            "only .pdf, .ofd, .png, .jpg, .jpeg attachments are allowed in this context",
        ));
    }

    // Reject double-extension smuggling (e.g. `invoice.exe.pdf`, `a.zip.ofd`, `doc.docm.pdf`).
    for middle in &segments[1..segments.len() - 1] {
        let lower = middle.to_ascii_lowercase();
        if is_dangerous_segment(lower.as_str()) {
            return Err(rejected(
                "attachment with double or dangerous extension is not allowed",
            ));
        }
    }

    Ok(final_ext)
}

fn validate_ofd_zip(contents: &[u8]) -> MailResult<()> {
    if !contents.starts_with(b"PK\x03\x04") {
        return Err(rejected("invalid .ofd container header"));
    }
    let mut archive = ZipArchive::new(Cursor::new(contents))
        .map_err(|_| rejected("corrupt or unreadable .ofd container"))?;
    let entry_count = archive.len();
    if entry_count == 0 || entry_count > OFD_MAX_ENTRIES {
        return Err(rejected(".ofd container entry count is out of safe bounds"));
    }

    let mut has_valid_ofd_xml = false;
    let mut total_uncompressed: u64 = 0;
    let compressed_len = contents.len() as u64;
    let max_ratio_bytes = compressed_len.saturating_mul(OFD_MAX_EXPANSION_RATIO);
    let effective_limit = OFD_MAX_UNCOMPRESSED_BYTES.min(max_ratio_bytes);

    for idx in 0..entry_count {
        let entry = archive
            .by_index(idx)
            .map_err(|_| rejected("unreadable entry in .ofd container"))?;
        let raw_name = entry.name().to_string();
        if raw_name.is_empty()
            || raw_name.starts_with('/')
            || raw_name.starts_with('\\')
            || raw_name.contains('\\')
            || raw_name.contains(':')
            || raw_name.contains('\0')
            || raw_name.chars().any(char::is_control)
        {
            return Err(rejected(".ofd container contains an unsafe entry path"));
        }
        if raw_name.split('/').any(|part| part == "..") {
            return Err(rejected(".ofd container contains path traversal"));
        }
        // Reject POSIX symlink entries (S_IFLNK = 0o120000).
        if entry
            .unix_mode()
            .is_some_and(|mode| (mode & 0o170000) == 0o120000)
        {
            return Err(rejected(".ofd container must not contain symlinks"));
        }

        let is_dir = raw_name.ends_with('/');
        if !is_dir {
            if let Some(ext) = Path::new(&raw_name)
                .extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
            {
                if is_dangerous_segment(&ext) {
                    return Err(rejected(
                        ".ofd container contains a disallowed executable or archive entry",
                    ));
                }
            }
        }

        // Pre-check declared header size before streaming.
        let declared_total = total_uncompressed.saturating_add(entry.size());
        if declared_total > OFD_MAX_UNCOMPRESSED_BYTES {
            return Err(rejected(".ofd container uncompressed size exceeds safe limit"));
        }
        if compressed_len == 0 || declared_total > max_ratio_bytes {
            return Err(rejected(".ofd container expansion ratio exceeds safe limit"));
        }

        // Stream actual decompressed bytes with a strict ceiling so forged
        // central-directory sizes cannot bypass the zip-bomb guard.
        let remaining = effective_limit.saturating_sub(total_uncompressed);
        let mut bounded = entry.take(remaining.saturating_add(1));
        let mut actual_bytes: u64 = 0;
        let is_root_ofd_xml = !is_dir && raw_name.eq_ignore_ascii_case("OFD.xml");
        let mut ofd_xml_sample = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            let n = bounded
                .read(&mut buf)
                .map_err(|_| rejected("corrupt compressed stream in .ofd container"))?;
            if n == 0 {
                break;
            }
            actual_bytes = actual_bytes.saturating_add(n as u64);
            if actual_bytes > remaining {
                return Err(rejected(
                    ".ofd container decompressed bytes exceed safe limit",
                ));
            }
            if is_root_ofd_xml && ofd_xml_sample.len() < 4096 {
                let take = (4096 - ofd_xml_sample.len()).min(n);
                ofd_xml_sample.extend_from_slice(&buf[..take]);
            }
        }
        total_uncompressed = total_uncompressed.saturating_add(actual_bytes);

        if is_root_ofd_xml {
            let xml_head = std::str::from_utf8(&ofd_xml_sample)
                .map_err(|_| rejected(".ofd container OFD.xml is not valid UTF-8"))?;
            if xml_head.contains("<ofd:OFD") || xml_head.contains("<OFD") {
                has_valid_ofd_xml = true;
            }
        }
    }

    if !has_valid_ofd_xml {
        return Err(rejected(".ofd container is missing a valid root OFD.xml"));
    }

    Ok(())
}

/// Validate an attachment's filename and raw bytes against the Plan AAA safe
/// whitelist before any byte is written to disk.
pub fn validate_safe_attachment(relative: &Path, contents: &[u8]) -> MailResult<()> {
    if contents.is_empty() || contents.len() > SAFE_ATTACHMENT_MAX_BYTES {
        return Err(rejected("attachment size is outside safe whitelist bounds"));
    }
    let file_name = relative
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| rejected("attachment filename is invalid for safe whitelist"))?;
    let ext = validate_file_name_extension(file_name)?;
    match ext.as_str() {
        "pdf" => {
            if !contents.starts_with(b"%PDF-") {
                return Err(rejected("attachment bytes do not match PDF magic header"));
            }
            Ok(())
        }
        "png" => {
            if !contents.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err(rejected("attachment bytes do not match PNG magic header"));
            }
            Ok(())
        }
        "jpg" | "jpeg" => {
            if !contents.starts_with(&[0xFF, 0xD8, 0xFF]) {
                return Err(rejected("attachment bytes do not match JPEG magic header"));
            }
            Ok(())
        }
        "ofd" => validate_ofd_zip(contents),
        _ => Err(rejected(
            "only .pdf, .ofd, .png, .jpg, .jpeg attachments are allowed in this context",
        )),
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    use super::*;

    fn build_zip(entries: &[(&str, &[u8], zip::CompressionMethod)]) -> Vec<u8> {
        let mut buf = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut buf);
            for (name, data, method) in entries {
                let options = SimpleFileOptions::default().compression_method(*method);
                writer.start_file(*name, options).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn admits_valid_pdf_png_jpeg_and_ofd() {
        assert!(validate_safe_attachment(Path::new("a/invoice.pdf"), b"%PDF-1.7\nbody").is_ok());
        assert!(validate_safe_attachment(
            Path::new("a/receipt.png"),
            b"\x89PNG\r\n\x1a\nrest"
        )
        .is_ok());
        assert!(
            validate_safe_attachment(Path::new("a/photo.jpg"), &[0xFF, 0xD8, 0xFF, 0xE0]).is_ok()
        );
        assert!(
            validate_safe_attachment(Path::new("a/photo.JPEG"), &[0xFF, 0xD8, 0xFF, 0xE1]).is_ok()
        );

        let valid_ofd = build_zip(&[
            (
                "OFD.xml",
                b"<ofd:OFD xmlns:ofd=\"http://www.ofdspec.org/2016\"/>",
                zip::CompressionMethod::Stored,
            ),
            (
                "Doc_0/Document.xml",
                b"<ofd:Document/>",
                zip::CompressionMethod::Stored,
            ),
        ]);
        assert!(validate_safe_attachment(Path::new("a/invoice.ofd"), &valid_ofd).is_ok());
    }

    #[test]
    fn rejects_disallowed_extensions_double_extensions_and_spoofed_magic() {
        for bad_name in [
            "a/run.exe",
            "a/script.ps1",
            "a/archive.zip",
            "a/macro.docm",
            "a/invoice.pdf.exe",
            "a/invoice.exe.pdf",
            "a/invoice.zip.ofd",
        ] {
            assert!(
                validate_safe_attachment(Path::new(bad_name), b"%PDF-1.7\nfake").is_err(),
                "{bad_name} must be rejected"
            );
        }

        // Plain text disguised as .pdf -> rejected
        assert!(validate_safe_attachment(Path::new("a/fake.pdf"), b"not a pdf").is_err());
        // Plain text disguised as .png / .jpg -> rejected
        assert!(validate_safe_attachment(Path::new("a/fake.png"), b"not a png").is_err());
        assert!(validate_safe_attachment(Path::new("a/fake.jpg"), b"not a jpg").is_err());

        // Plain .zip without OFD.xml disguised as .ofd -> rejected
        let plain_zip = build_zip(&[("readme.txt", b"hello", zip::CompressionMethod::Stored)]);
        assert!(validate_safe_attachment(Path::new("a/fake.ofd"), &plain_zip).is_err());
    }

    #[test]
    fn rejects_malicious_ofd_path_traversal_nested_executable_and_zip_bomb() {
        // Path traversal `../`
        let traversal_ofd = build_zip(&[
            ("OFD.xml", b"<OFD/>", zip::CompressionMethod::Stored),
            ("../escape.txt", b"pwn", zip::CompressionMethod::Stored),
        ]);
        assert!(validate_safe_attachment(Path::new("a/bad.ofd"), &traversal_ofd).is_err());

        // Nested executable
        let nested_exe_ofd = build_zip(&[
            ("OFD.xml", b"<OFD/>", zip::CompressionMethod::Stored),
            ("Doc_0/payload.exe", b"MZ", zip::CompressionMethod::Stored),
        ]);
        assert!(validate_safe_attachment(Path::new("a/bad.ofd"), &nested_exe_ofd).is_err());

        // High compression ratio zip-bomb (500 KiB of zeros compressed to ~500 bytes -> ratio > 100x)
        let zeros = vec![0u8; 512 * 1024];
        let bomb_ofd = build_zip(&[
            ("OFD.xml", b"<OFD/>", zip::CompressionMethod::Deflated),
            ("Doc_0/big.xml", &zeros, zip::CompressionMethod::Deflated),
        ]);
        assert!(validate_safe_attachment(Path::new("a/bomb.ofd"), &bomb_ofd).is_err());

        // Non-XML spoofed OFD.xml -> rejected
        let fake_xml_ofd = build_zip(&[(
            "OFD.xml",
            b"not actually an ofd xml document",
            zip::CompressionMethod::Stored,
        )]);
        assert!(validate_safe_attachment(Path::new("a/fake.ofd"), &fake_xml_ofd).is_err());

        // Absolute path entry -> rejected
        let abs_ofd = build_zip(&[
            ("OFD.xml", b"<OFD/>", zip::CompressionMethod::Stored),
            ("/etc/passwd", b"root", zip::CompressionMethod::Stored),
        ]);
        assert!(validate_safe_attachment(Path::new("a/abs.ofd"), &abs_ofd).is_err());

        // Backslash path entry -> rejected
        let backslash_ofd = build_zip(&[
            ("OFD.xml", b"<OFD/>", zip::CompressionMethod::Stored),
            ("Doc_0\\evil.txt", b"x", zip::CompressionMethod::Stored),
        ]);
        assert!(validate_safe_attachment(Path::new("a/bs.ofd"), &backslash_ofd).is_err());

        // POSIX symlink entry inside OFD -> rejected
        let mut sym_buf = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut sym_buf);
            let opts = SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            writer.start_file("OFD.xml", opts).unwrap();
            writer.write_all(b"<OFD/>").unwrap();
            writer.add_symlink("Doc_0/link", "/etc/passwd", opts).unwrap();
            writer.finish().unwrap();
        }
        let sym_bytes = sym_buf.into_inner();
        {
            let mut check_archive = ZipArchive::new(Cursor::new(&sym_bytes)).unwrap();
            let link_entry = check_archive.by_name("Doc_0/link").unwrap();
            assert!(
                link_entry
                    .unix_mode()
                    .is_some_and(|mode| (mode & 0o170000) == 0o120000),
                "fixture must encode a real POSIX symlink (S_IFLNK)"
            );
        }
        assert!(validate_safe_attachment(Path::new("a/sym.ofd"), &sym_bytes).is_err());
    }
}
