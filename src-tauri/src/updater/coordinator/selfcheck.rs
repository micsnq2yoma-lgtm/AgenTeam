//! Disposable Windows release runner only. Never enter the normal app setup,
//! coordinator state machine, public feed, download or install paths.
use super::{
    build_plugin_update_from_manifest, evaluate_stable_manifest_value, updater_pubkey,
    ManifestDecision,
};
use crate::updater::{get_update_target, verify::verify_with_key};
use std::{fs, time::Duration};
use tauri_plugin_updater::UpdaterExt;

pub fn run_updater_selfcheck(args: &[String]) -> Result<(), String> {
    // Compile on Windows debug CI too, but never accept its relaxed HTTP policy.
    if cfg!(debug_assertions)
        || std::env::var("GITHUB_ACTIONS").as_deref() != Ok("true")
        || std::env::var("RUNNER_OS").as_deref() != Ok("Windows")
        || std::env::var("GITHUB_REPOSITORY").as_deref() != Ok("micsnq2yoma-lgtm/AgenTeam")
    {
        return Err("requires a Windows Release runner".into());
    }
    let [package, sig_path, baseline] = args else {
        return Err("expected baseline package, signature and version".into());
    };
    let target = get_update_target();
    let signature = fs::read_to_string(sig_path).map_err(|e| e.to_string())?;
    // The candidate is unsigned until after upgrade succeeds. Exercise the
    // signed baseline as an offline update from a synthetic older version.
    let raw = serde_json::json!({
        "version": baseline,
        "platforms": {
            "windows-x86_64": {
                "url": format!("https://download.agenteamhub.com/releases/v{baseline}/AgenTeam_{baseline}_x64-setup.exe"),
                "signature": signature.trim()
            }
        }
    });
    let ManifestDecision::Candidate(manifest) =
        evaluate_stable_manifest_value(&raw, target, "0.0.0")?
    else {
        return Err("invalid baseline version".into());
    };

    // No setup hook, single-instance plugin, configured windows or event loop.
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(crate::app_context())
        .map_err(|e| e.to_string())?;
    let handle = app.handle();
    let key = updater_pubkey(handle).ok_or("missing packaged updater public key")?;
    let plain =
        reqwest::Url::parse("http://127.0.0.1:1/manifest.json").map_err(|e| e.to_string())?;
    if !matches!(
        handle.updater_builder().endpoints(vec![plain]),
        Err(tauri_plugin_updater::Error::InsecureTransportProtocol)
    ) {
        return Err("Release HTTP rejection control failed".into());
    }

    tauri::async_runtime::block_on(async {
        let update =
            build_plugin_update_from_manifest(handle, target, &raw, Duration::from_secs(10))
                .await?;
        if update.version != manifest.version
            || update.signature != manifest.signature
            || update.download_url.as_str() != manifest.url
        {
            return Err("plugin update differs from signed fixture".to_string());
        }
        let mut bytes = fs::read(package).map_err(|e| e.to_string())?;
        verify_with_key(&bytes, &update.signature, &key, "baseline")?;
        // Ensure verification cannot silently degrade into accepting any file.
        *bytes.first_mut().ok_or("empty package")? ^= 1;
        if verify_with_key(&bytes, &update.signature, &key, "tampered baseline").is_ok() {
            return Err("tampered installer accepted".into());
        }
        Ok(())
    })
}
