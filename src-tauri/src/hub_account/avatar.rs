//! Account avatar: normalize a local image for upload, and cache Hub's copy.
//!
//! * Upload: decode, center-crop to a square, resize to 256 px and encode as
//!   lossless WebP (JPEG if that would exceed Hub's 256 KiB limit).
//! * Cache: `~/.agenteam/hub/avatar/<sha256>`; only the current hash is kept.
//!   The Renderer receives a `data:` URL and never touches the files.

use std::fs;
use std::io::Cursor;
use std::path::Path;

use base64::Engine as _;
use image::imageops::FilterType;
use sha2::{Digest, Sha256};

use super::types::{codes, HubAccountError};

/// Hub's upper bound for a stored avatar (bytes).
pub const MAX_AVATAR_BYTES: usize = 256 * 1024;
/// Upper bound for lossless WebP before switching to compact JPEG quality 88.
/// Keeps photographic avatars around 20–45 KiB instead of 150–220 KiB lossless WebP.
const WEBP_LOSSLESS_BUDGET_BYTES: usize = 48 * 1024;
/// Upper bound for a local image the user picks.
pub const MAX_SOURCE_BYTES: u64 = 20 * 1024 * 1024;
const SIDE: u32 = 256;

pub struct EncodedAvatar {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
}

fn invalid() -> HubAccountError {
    HubAccountError::new(
        codes::INVALID_AVATAR,
        "无法读取这张图片，请换一张 PNG、JPEG 或 WebP",
    )
}

pub fn normalize(source: &[u8]) -> Result<EncodedAvatar, HubAccountError> {
    let img = image::load_from_memory(source).map_err(|_| invalid())?;
    let side = img.width().min(img.height());
    if side == 0 {
        return Err(invalid());
    }
    let x = (img.width() - side) / 2;
    let y = (img.height() - side) / 2;
    let square = img
        .crop_imm(x, y, side, side)
        .resize_exact(SIDE, SIDE, FilterType::Lanczos3)
        .to_rgba8();

    let mut webp = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut webp)
        .encode(&square, SIDE, SIDE, image::ExtendedColorType::Rgba8)
        .map_err(|_| invalid())?;
    if webp.len() <= WEBP_LOSSLESS_BUDGET_BYTES {
        return Ok(EncodedAvatar {
            mime: "image/webp",
            bytes: webp,
        });
    }
    // Photographic / noisy images make lossless WebP bulky (150–220 KiB);
    // compact JPEG q=88 keeps them ~20–45 KiB and well below Hub & proxy limits.
    let rgb = image::DynamicImage::ImageRgba8(square).to_rgb8();
    let mut jpeg = Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 88)
        .encode_image(&rgb)
        .map_err(|_| invalid())?;
    let jpeg = jpeg.into_inner();
    if jpeg.len() > MAX_AVATAR_BYTES {
        return Err(invalid());
    }
    Ok(EncodedAvatar {
        mime: "image/jpeg",
        bytes: jpeg,
    })
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// MIME type from magic bytes; Hub accepts only these three.
pub fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else {
        None
    }
}

pub fn data_url(bytes: &[u8]) -> Option<String> {
    let mime = sniff_mime(bytes)?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

fn valid_hash(sha: &str) -> bool {
    sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Cached bytes for `sha`, verified against the hash.
pub fn load_cached(dir: &Path, sha: &str) -> Option<Vec<u8>> {
    if !valid_hash(sha) {
        return None;
    }
    let bytes = fs::read(dir.join(sha)).ok()?;
    (sha256_hex(&bytes) == sha).then_some(bytes)
}

/// Store `bytes` as the only cached avatar. Best effort: a failure only costs a
/// re-download.
pub fn store_cached(dir: &Path, sha: &str, bytes: &[u8]) {
    if !valid_hash(sha) || fs::create_dir_all(dir).is_err() {
        return;
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_str() != Some(sha) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let tmp = dir.join(format!(".{sha}.{}.tmp", std::process::id()));
    if fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, dir.join(sha)).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(width, height, |x, y| {
            image::Rgba([(x % 256) as u8, (y % 256) as u8, 128, 255])
        });
        let mut out = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn non_square_images_become_256_px_squares_within_the_limit() {
        let out = normalize(&png(800, 300)).unwrap();
        assert!(out.bytes.len() <= MAX_AVATAR_BYTES);
        assert_eq!(sniff_mime(&out.bytes), Some(out.mime));
        let decoded = image::load_from_memory(&out.bytes).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (256, 256));
    }

    #[test]
    fn noise_falls_back_to_a_jpeg_that_fits() {
        let mut state = 0x2545F491u32;
        let img = image::RgbaImage::from_fn(256, 256, |_, _| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            let b = state.to_le_bytes();
            image::Rgba([b[0], b[1], b[2], 255])
        });
        let mut src = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut src, image::ImageFormat::Png)
            .unwrap();
        let out = normalize(&src.into_inner()).unwrap();
        assert_eq!(out.mime, "image/jpeg");
        assert!(out.bytes.len() <= MAX_AVATAR_BYTES);
    }

    #[test]
    fn simple_solid_icon_keeps_compact_lossless_webp() {
        let img = image::RgbaImage::from_pixel(64, 64, image::Rgba([35, 107, 88, 255]));
        let mut src = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut src, image::ImageFormat::Png)
            .unwrap();
        let out = normalize(&src.into_inner()).unwrap();
        assert_eq!(out.mime, "image/webp");
        assert!(out.bytes.len() <= WEBP_LOSSLESS_BUDGET_BYTES);
    }

    #[test]
    fn garbage_is_rejected() {
        assert_eq!(
            normalize(b"not an image").err().unwrap().code,
            codes::INVALID_AVATAR
        );
    }

    #[test]
    fn cache_keeps_only_the_current_hash_and_verifies_content() {
        let dir = tempfile::tempdir().unwrap();
        let a = png(4, 4);
        let b = png(5, 5);
        let (ha, hb) = (sha256_hex(&a), sha256_hex(&b));
        store_cached(dir.path(), &ha, &a);
        assert_eq!(load_cached(dir.path(), &ha), Some(a.clone()));
        store_cached(dir.path(), &hb, &b);
        assert_eq!(load_cached(dir.path(), &ha), None, "old avatar removed");
        assert_eq!(load_cached(dir.path(), &hb), Some(b));
        fs::write(dir.path().join(&hb), b"tampered").unwrap();
        assert_eq!(load_cached(dir.path(), &hb), None);
        assert_eq!(load_cached(dir.path(), "../x"), None);
        assert!(data_url(&a).unwrap().starts_with("data:image/png;base64,"));
    }
}
