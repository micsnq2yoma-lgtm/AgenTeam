//! One signed manifest names exactly one Windows x64 executable, online or offline.
use crate::resource_download::{download_to_file_with_hash, Artifact};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io,
    os::windows::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};
const MAX: u64 = 64 * 1024 * 1024;
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    component: String,
    protocol: u32,
    min_host: [u32; 3],
    url: String,
    size: u64,
    sha256: String,
    certificate_sha256: String,
}
pub(super) fn origin(value: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(value).map_err(|_| "invalid URL")?;
    if url.scheme() == "https"
        && url.host_str() == Some("download.agenteamhub.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.path().starts_with("/components/cua-pilot/")
    {
        Ok(())
    } else {
        Err("invalid component origin".into())
    }
}
pub(super) fn manifest(bytes: &[u8], signature: &[u8]) -> Result<Manifest, ()> {
    if bytes.len() > 16384 || signature.len() > 4096 {
        return Err(());
    }
    crate::resource_signature::verify_minisign_bytes(
        bytes,
        std::str::from_utf8(signature).map_err(|_| ())?,
        "cua-pilot",
    )
    .map_err(|_| ())?;
    let m: Manifest = serde_json::from_slice(bytes).map_err(|_| ())?;
    let version = [
        env!("CARGO_PKG_VERSION_MAJOR"),
        env!("CARGO_PKG_VERSION_MINOR"),
        env!("CARGO_PKG_VERSION_PATCH"),
    ]
    .map(|v| v.parse::<u32>().expect("cargo version"));
    origin(&m.url).map_err(|_| ())?;
    if m.component != "cua-pilot-windows-x86_64"
        || m.protocol != 1
        || m.min_host > version
        || !(1..=MAX).contains(&m.size)
        || [&m.sha256, &m.certificate_sha256]
            .iter()
            .any(|v| v.len() != 64 || !v.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(());
    }
    Ok(m)
}
pub(super) struct VerifiedImage {
    pub(super) path: PathBuf,
    _guard: File,
}
impl Manifest {
    pub(super) async fn download(
        &self,
        path: &Path,
        resume_dir: &Path,
    ) -> Result<VerifiedImage, ()> {
        // The redirect policy runs before each request, including resumed transfers.
        #[allow(clippy::disallowed_methods)]
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() < 4 && origin(attempt.url().as_str()).is_ok() {
                    attempt.follow()
                } else {
                    attempt.error("blocked redirect")
                }
            }))
            .build()
            .map_err(|_| ())?;
        download_to_file_with_hash(
            &client,
            Artifact {
                url: &self.url,
                path,
                resume_dir,
                max_bytes: MAX,
                size: Some(self.size),
                sha256: &self.sha256,
            },
            Duration::from_secs(120),
            origin,
            |_, _| {},
        )
        .await
        .map_err(|_| ())?;
        self.open(path)
    }
    // Keep the image read-locked through CreateProcessW. Offline media uses this same path.
    pub(super) fn open(&self, path: &Path) -> Result<VerifiedImage, ()> {
        let path = path.canonicalize().map_err(|_| ())?;
        if path.file_name().and_then(|s| s.to_str()) != Some("cua-pilot.exe") {
            return Err(());
        }
        let mut file = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .map_err(|_| ())?;
        if file.metadata().map_err(|_| ())?.len() != self.size {
            return Err(());
        }
        let mut digest = Sha256::new();
        io::copy(&mut file, &mut digest).map_err(|_| ())?;
        if !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(&self.sha256) {
            return Err(());
        }
        let signer = crate::managed_codex::publisher_digest(&path).map_err(|_| ())?;
        if !signer.eq_ignore_ascii_case(&self.certificate_sha256) {
            return Err(());
        }
        Ok(VerifiedImage { path, _guard: file })
    }
}
