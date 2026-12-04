//! Runtime resource verification. Build scripts import the shared core directly,
//! so file streaming and its runtime-only callers stay in the application crate.

#[path = "resource_signature_core.rs"]
mod core;
pub(crate) use core::{names_retired_upstream_key, verify_minisign_bytes};
#[cfg(any(target_os = "windows", target_os = "macos"))]
pub(crate) use core::verify_with_key;
use core::{public_keys, signature};
use minisign_verify::{Error as MinisignError, PublicKey, Signature};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

pub(crate) fn verify_minisign_file(path: &Path, signature_value: &str) -> Result<(), String> {
    let signature = signature(signature_value, "artifact signature")?;
    let mut last_error = "artifact signature mismatch: no trusted key".to_string();
    for public_key in public_keys()? {
        match verify_file_with(&public_key, path, &signature) {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

fn verify_file_with(public_key: &PublicKey, path: &Path, signature: &Signature) -> Result<(), String> {
    match public_key.verify_stream(signature) {
        Ok(mut verifier) => {
            let mut file = File::open(path).map_err(|error| format!("open artifact: {error}"))?;
            let mut buffer = [0_u8; 64 * 1024];
            loop {
                let read = file
                    .read(&mut buffer)
                    .map_err(|error| format!("read artifact: {error}"))?;
                if read == 0 {
                    break;
                }
                verifier.update(&buffer[..read]);
            }
            verifier
                .finalize()
                .map_err(|error| format!("artifact signature mismatch: {error}"))
        }
        Err(MinisignError::UnsupportedLegacyMode) => {
            let bytes = fs::read(path).map_err(|error| format!("read artifact: {error}"))?;
            public_key
                .verify(&bytes, signature, true)
                .map_err(|error| format!("artifact signature mismatch: {error}"))
        }
        Err(error) => Err(format!(
            "cannot initialize artifact signature verifier: {error}"
        )),
    }
}
