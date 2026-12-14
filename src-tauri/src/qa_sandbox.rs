//! ISS-022 Native `--qa-sandbox` 10-layer isolation core.
//!
//! Security & fail-closed invariants:
//! 1. Activated ONLY when `--qa-sandbox <abs-dir>` is explicitly supplied at
//!    process entry (`main.rs`), BEFORE CLI dispatch, stderr redirection, or
//!    Tauri builder initialization.
//! 2. Without `--qa-sandbox`, all other `--qa-*` flags (`--qa-cdp-port`,
//!    `--qa-no-focus`, `--qa-mock-hub-url`) are physically ignored and frozen
//!    to `None` so production behavior has zero change.
//! 3. Sandbox path validation is strictly fail-closed: rejects empty, relative,
//!    UNC (`\\server\share`), device/verbatim prefix, symlink/NTFS junction,
//!    and any path equal to, inside, or an ancestor of the real
//!    `dirs::home_dir()/.agenteam` (case-insensitive on Windows).
//! 4. In QA sandbox mode, OS credential stores (Windows Credential Manager /
//!    macOS Keychain) are never touched; all 8 credential namespaces route to
//!    `<sandbox>/qa-vault.json`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QaSandboxConfig {
    pub data_dir: PathBuf,
    pub webview_dir: PathBuf,
    pub vault_path: PathBuf,
    pub cdp_port: Option<u16>,
    pub no_focus: bool,
    pub mock_hub_url: Option<String>,
}

static QA_SANDBOX: OnceLock<Option<QaSandboxConfig>> = OnceLock::new();
static QA_VAULT_LOCK: Mutex<()> = Mutex::new(());

/// Parse and freeze QA sandbox configuration from process arguments (excluding
/// `argv[0]`). Must be called once at the very start of `main()`.
pub fn init_from_args(args: &[String]) -> Result<Option<&'static QaSandboxConfig>, String> {
    let real_agenteam = dirs::home_dir().map(|h| h.join(".agenteam"));
    let parsed = parse_and_validate_args(args, real_agenteam.as_deref())?;
    let _ = QA_SANDBOX.set(parsed);
    Ok(config())
}

pub fn config() -> Option<&'static QaSandboxConfig> {
    QA_SANDBOX.get().and_then(|opt| opt.as_ref())
}

pub fn is_qa_sandbox() -> bool {
    config().is_some()
}

pub fn data_dir() -> Option<&'static Path> {
    config().map(|c| c.data_dir.as_path())
}

pub fn webview_dir() -> Option<&'static Path> {
    config().map(|c| c.webview_dir.as_path())
}

pub fn cdp_port() -> Option<u16> {
    config().and_then(|c| c.cdp_port)
}

pub fn no_focus() -> bool {
    config().is_some_and(|c| c.no_focus)
}

pub fn mock_hub_url() -> Option<&'static str> {
    config().and_then(|c| c.mock_hub_url.as_deref())
}

/// Pure, testable CLI parser + fail-closed validator.
///
/// If `--qa-sandbox` is absent, ALL `--qa-*` flags are ignored and `Ok(None)`
/// is returned (production safety invariant).
pub(crate) fn parse_and_validate_args(
    args: &[String],
    real_home_agenteam: Option<&Path>,
) -> Result<Option<QaSandboxConfig>, String> {
    let mut sandbox_raw: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--qa-sandbox" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "--qa-sandbox requires an absolute directory path".to_string())?;
            sandbox_raw = Some(val.clone());
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--qa-sandbox=") {
            sandbox_raw = Some(val.to_string());
            i += 1;
            continue;
        }
        i += 1;
    }

    // Fail-closed production invariant: without `--qa-sandbox`, ALL other
    // `--qa-*` options (even malformed/valueless trailing ones) are physically
    // ignored so production launches have zero behavior change.
    let Some(raw_dir) = sandbox_raw else {
        return Ok(None);
    };

    let mut cdp_port_raw: Option<String> = None;
    let mut no_focus = false;
    let mut mock_hub_raw: Option<String> = None;

    i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--qa-sandbox" {
            i += 2;
            continue;
        }
        if arg.starts_with("--qa-sandbox=") {
            i += 1;
            continue;
        }
        if arg == "--qa-cdp-port" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "--qa-cdp-port requires a port number".to_string())?;
            cdp_port_raw = Some(val.clone());
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--qa-cdp-port=") {
            cdp_port_raw = Some(val.to_string());
            i += 1;
            continue;
        }
        if arg == "--qa-no-focus" {
            no_focus = true;
            i += 1;
            continue;
        }
        if arg == "--qa-mock-hub-url" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "--qa-mock-hub-url requires a loopback URL".to_string())?;
            mock_hub_raw = Some(val.clone());
            i += 2;
            continue;
        }
        if let Some(val) = arg.strip_prefix("--qa-mock-hub-url=") {
            mock_hub_raw = Some(val.to_string());
            i += 1;
            continue;
        }
        i += 1;
    }

    let data_dir = validate_and_prepare_sandbox_dir(&raw_dir, real_home_agenteam)?;

    let cdp_port = match cdp_port_raw {
        Some(raw) => {
            let port: u16 = raw
                .trim()
                .parse()
                .map_err(|_| format!("Invalid --qa-cdp-port value: '{raw}'"))?;
            if port == 0 {
                return Err("--qa-cdp-port must be between 1 and 65535".to_string());
            }
            Some(port)
        }
        None => None,
    };

    let mock_hub_url = match mock_hub_raw {
        Some(raw) => Some(validate_loopback_hub_url(&raw)?),
        None => None,
    };

    let webview_dir = data_dir.join("webview");
    fs::create_dir_all(&webview_dir)
        .map_err(|e| format!("Failed to create QA webview dir {}: {e}", webview_dir.display()))?;
    let vault_path = data_dir.join("qa-vault.json");

    Ok(Some(QaSandboxConfig {
        data_dir,
        webview_dir,
        vault_path,
        cdp_port,
        no_focus,
        mock_hub_url,
    }))
}

/// Fail-closed validation of a `--qa-sandbox` directory path.
pub(crate) fn validate_and_prepare_sandbox_dir(
    raw: &str,
    real_home_agenteam: Option<&Path>,
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("--qa-sandbox path cannot be empty".to_string());
    }
    if trimmed.starts_with(r"\\") || trimmed.starts_with("//") {
        return Err(format!(
            "--qa-sandbox rejects UNC / device paths: '{trimmed}'"
        ));
    }

    let candidate = PathBuf::from(trimmed);
    if !candidate.is_absolute() {
        return Err(format!(
            "--qa-sandbox requires an absolute path, got relative path: '{trimmed}'"
        ));
    }

    // Reject parent-dir traversal segments before touching disk.
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "--qa-sandbox path must not contain '..' traversal segments: '{trimmed}'"
        ));
    }

    // Fail-closed: real `~/.agenteam` must be resolvable so overlap protection
    // can never degrade to fail-open.
    let real_dir = real_home_agenteam.ok_or_else(|| {
        "--qa-sandbox cannot verify isolation because real user home directory is unavailable"
            .to_string()
    })?;

    // Reject symlinks / NTFS junctions on any existing prefix of the path BEFORE
    // creating any directory on disk.
    check_no_symlink_or_reparse_ancestors(&candidate)?;

    // Resolve nearest existing ancestor via canonicalize + append remaining
    // segments and verify non-overlap BEFORE touching disk (zero side effects
    // inside real `~/.agenteam` on rejection).
    let canonical_real = resolve_canonical_with_missing_tail(real_dir)?;
    let preflight_candidate = resolve_canonical_with_missing_tail(&candidate)?;
    if paths_overlap(&preflight_candidate, &canonical_real) {
        return Err(format!(
            "--qa-sandbox directory '{}' overlaps real AgenTeam data directory '{}'",
            preflight_candidate.display(),
            canonical_real.display()
        ));
    }

    // Only after all safety checks pass, create the sandbox root and re-verify
    // canonicalized paths against TOCTOU symlink swaps.
    fs::create_dir_all(&candidate)
        .map_err(|e| format!("Failed to create --qa-sandbox directory '{trimmed}': {e}"))?;
    check_no_symlink_or_reparse_ancestors(&candidate)?;

    let canonical_sandbox = fs::canonicalize(&candidate).map_err(|e| {
        format!(
            "Failed to canonicalize --qa-sandbox directory '{}': {e}",
            candidate.display()
        )
    })?;
    if paths_overlap(&canonical_sandbox, &canonical_real) {
        return Err(format!(
            "--qa-sandbox directory '{}' overlaps real AgenTeam data directory '{}'",
            canonical_sandbox.display(),
            canonical_real.display()
        ));
    }

    Ok(strip_verbatim_prefix(&canonical_sandbox))
}

/// Canonicalize the nearest existing ancestor of `path` and re-append any
/// non-existent tail segments (lexically normalized). Allows overlap checks
/// BEFORE creating directories on disk.
fn resolve_canonical_with_missing_tail(path: &Path) -> Result<PathBuf, String> {
    let normalized = lexical_normalize(path);
    let mut existing = normalized.as_path();
    let mut missing_tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else {
            return Ok(normalized);
        };
        missing_tail.push(name.to_os_string());
        let Some(parent) = existing.parent() else {
            return Ok(normalized);
        };
        existing = parent;
    }
    let mut resolved = fs::canonicalize(existing).map_err(|e| {
        format!(
            "Failed to canonicalize ancestor '{}': {e}",
            existing.display()
        )
    })?;
    for seg in missing_tail.into_iter().rev() {
        resolved.push(seg);
    }
    Ok(resolved)
}

fn check_no_symlink_or_reparse_ancestors(path: &Path) -> Result<(), String> {
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component);
        if matches!(component, Component::Prefix(_) | Component::RootDir) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                if is_symlink_or_reparse(&meta) {
                    return Err(format!(
                        "--qa-sandbox rejects symlink/junction component '{}'",
                        current.display()
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
            Err(err) => {
                return Err(format!(
                    "Failed to inspect --qa-sandbox path component '{}': {err}",
                    current.display()
                ));
            }
        }
    }
    Ok(())
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let s = path.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path.to_path_buf()
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn normalize_for_overlap(path: &Path) -> PathBuf {
    let cleaned = strip_verbatim_prefix(path);
    #[cfg(windows)]
    {
        PathBuf::from(cleaned.to_string_lossy().to_lowercase())
    }
    #[cfg(not(windows))]
    {
        cleaned
    }
}

/// Returns `true` if `a` and `b` are equal, or either is an ancestor of the other.
pub(crate) fn paths_overlap(a: &Path, b: &Path) -> bool {
    let na = normalize_for_overlap(a);
    let nb = normalize_for_overlap(b);
    na == nb || na.starts_with(&nb) || nb.starts_with(&na)
}

/// Validate `--qa-mock-hub-url`: strictly requires loopback `http://127.0.0.1:<port>`
/// or `http://localhost:<port>` (or `[::1]`).
pub(crate) fn validate_loopback_hub_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| format!("Invalid --qa-mock-hub-url '{trimmed}': {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "--qa-mock-hub-url must use http/https scheme: '{trimmed}'"
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("--qa-mock-hub-url must not include credentials".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "--qa-mock-hub-url missing host".to_string())?;
    let is_loopback = matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1");
    if !is_loopback {
        return Err(format!(
            "--qa-mock-hub-url must point to a loopback address (127.0.0.1 / localhost), got '{host}'"
        ));
    }
    if parsed.port().is_none() {
        return Err(format!(
            "--qa-mock-hub-url must specify an explicit loopback port: '{trimmed}'"
        ));
    }
    Ok(trimmed.to_string())
}

// ---------------------------------------------------------------------------
// Q-06: Sandboxed file-backed credential vault (`<sandbox>/qa-vault.json`)
// ---------------------------------------------------------------------------

fn vault_key(service: &str, account: &str) -> String {
    format!("{service}::{account}")
}

pub fn vault_get(service: &str, account: &str) -> Result<Option<String>, String> {
    let cfg = config().ok_or_else(|| "QA sandbox vault called outside sandbox mode".to_string())?;
    vault_get_at(&cfg.vault_path, service, account)
}

pub fn vault_set(service: &str, account: &str, secret: &str) -> Result<(), String> {
    let cfg = config().ok_or_else(|| "QA sandbox vault called outside sandbox mode".to_string())?;
    vault_set_at(&cfg.vault_path, service, account, secret)
}

pub fn vault_delete(service: &str, account: &str) -> Result<(), String> {
    let cfg = config().ok_or_else(|| "QA sandbox vault called outside sandbox mode".to_string())?;
    vault_delete_at(&cfg.vault_path, service, account)
}

pub fn vault_get_bytes(service: &str, account: &str) -> Result<Option<Vec<u8>>, String> {
    use base64::Engine;
    let Some(encoded) = vault_get(service, account)? else {
        return Ok(None);
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.as_bytes())
        .map_err(|e| format!("Failed to decode QA vault secret: {e}"))?;
    Ok(Some(bytes))
}

pub fn vault_set_bytes(service: &str, account: &str, secret: &[u8]) -> Result<(), String> {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(secret);
    vault_set(service, account, &encoded)
}

pub(crate) fn vault_get_at(
    vault_path: &Path,
    service: &str,
    account: &str,
) -> Result<Option<String>, String> {
    let _guard = QA_VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let map = load_vault_map(vault_path)?;
    Ok(map.get(&vault_key(service, account)).cloned())
}

pub(crate) fn vault_set_at(
    vault_path: &Path,
    service: &str,
    account: &str,
    secret: &str,
) -> Result<(), String> {
    let _guard = QA_VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut map = load_vault_map(vault_path)?;
    map.insert(vault_key(service, account), secret.to_string());
    save_vault_map(vault_path, &map)
}

pub(crate) fn vault_delete_at(
    vault_path: &Path,
    service: &str,
    account: &str,
) -> Result<(), String> {
    let _guard = QA_VAULT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut map = load_vault_map(vault_path)?;
    if map.remove(&vault_key(service, account)).is_some() {
        save_vault_map(vault_path, &map)?;
    }
    Ok(())
}

fn load_vault_map(vault_path: &Path) -> Result<BTreeMap<String, String>, String> {
    match fs::read_to_string(vault_path) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|e| format!("Failed to parse QA sandbox vault {}: {e}", vault_path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(err) => Err(format!(
            "Failed to read QA sandbox vault {}: {err}",
            vault_path.display()
        )),
    }
}

fn save_vault_map(vault_path: &Path, map: &BTreeMap<String, String>) -> Result<(), String> {
    if let Some(parent) = vault_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create QA vault parent dir: {e}"))?;
    }
    let body = serde_json::to_string_pretty(map)
        .map_err(|e| format!("Failed to serialize QA sandbox vault: {e}"))?;
    let tmp = vault_path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&tmp, body).map_err(|e| format!("Failed to write QA vault temp file: {e}"))?;
    #[cfg(windows)]
    if vault_path.exists() {
        let _ = fs::remove_file(vault_path);
    }
    fs::rename(&tmp, vault_path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("Failed to persist QA sandbox vault: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_mode_physically_ignores_all_qa_flags_without_qa_sandbox() {
        let args: Vec<String> = vec![
            "--qa-cdp-port".into(),
            "9222".into(),
            "--qa-no-focus".into(),
            "--qa-mock-hub-url".into(),
            "http://127.0.0.1:18080".into(),
        ];
        let parsed = parse_and_validate_args(&args, None).unwrap();
        assert!(
            parsed.is_none(),
            "without --qa-sandbox, all other --qa-* flags MUST be physically ignored"
        );

        // Even a trailing valueless --qa-cdp-port / --qa-mock-hub-url must be
        // ignored without failing production startup when --qa-sandbox is absent.
        let malformed_prod_args: Vec<String> = vec!["--qa-cdp-port".into()];
        assert!(parse_and_validate_args(&malformed_prod_args, None)
            .unwrap()
            .is_none());
    }

    #[test]
    fn sandbox_path_validation_rejects_empty_relative_unc_traversal_and_overlap() {
        let temp = tempfile::tempdir().unwrap();
        let fake_home = temp.path().join("fake-home");
        let fake_real_agenteam = fake_home.join(".agenteam");
        fs::create_dir_all(&fake_real_agenteam).unwrap();

        // Empty / whitespace
        assert!(validate_and_prepare_sandbox_dir("", Some(&fake_real_agenteam)).is_err());
        assert!(validate_and_prepare_sandbox_dir("   ", Some(&fake_real_agenteam)).is_err());

        // Relative
        assert!(
            validate_and_prepare_sandbox_dir("relative/sandbox", Some(&fake_real_agenteam))
                .is_err()
        );

        // UNC / device
        assert!(
            validate_and_prepare_sandbox_dir(r"\\server\share\qa", Some(&fake_real_agenteam))
                .is_err()
        );
        assert!(
            validate_and_prepare_sandbox_dir("//server/share/qa", Some(&fake_real_agenteam))
                .is_err()
        );

        // Traversal
        let traversal = format!("{}/../escape", temp.path().display());
        assert!(validate_and_prepare_sandbox_dir(&traversal, Some(&fake_real_agenteam)).is_err());

        // Equal to real .agenteam
        assert!(validate_and_prepare_sandbox_dir(
            &fake_real_agenteam.to_string_lossy(),
            Some(&fake_real_agenteam)
        )
        .is_err());

        // Child of real .agenteam — must fail AND never create the directory on disk
        let child = fake_real_agenteam.join("sub-sandbox");
        assert!(validate_and_prepare_sandbox_dir(
            &child.to_string_lossy(),
            Some(&fake_real_agenteam)
        )
        .is_err());
        assert!(
            !child.exists(),
            "rejected sandbox path inside real .agenteam must NEVER be created on disk"
        );

        // Missing real home dir must fail-closed (never skip overlap check)
        let sibling_when_no_home = temp.path().join("no-home-sandbox");
        assert!(validate_and_prepare_sandbox_dir(&sibling_when_no_home.to_string_lossy(), None).is_err());
        assert!(!sibling_when_no_home.exists());

        // Ancestor of real .agenteam
        assert!(validate_and_prepare_sandbox_dir(
            &fake_home.to_string_lossy(),
            Some(&fake_real_agenteam)
        )
        .is_err());

        // Windows case-insensitive equivalence
        #[cfg(windows)]
        {
            let upper = fake_real_agenteam.to_string_lossy().to_uppercase();
            assert!(validate_and_prepare_sandbox_dir(&upper, Some(&fake_real_agenteam)).is_err());
        }

        // Valid sibling directory succeeds
        let ok_sandbox = temp.path().join("clean-qa-sandbox");
        let validated = validate_and_prepare_sandbox_dir(
            &ok_sandbox.to_string_lossy(),
            Some(&fake_real_agenteam),
        )
        .expect("clean sibling sandbox must pass");
        assert!(validated.exists());
    }

    #[cfg(unix)]
    #[test]
    fn sandbox_path_validation_rejects_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let fake_real_agenteam = temp.path().join("fake-home").join(".agenteam");
        fs::create_dir_all(&fake_real_agenteam).unwrap();
        let target = temp.path().join("real-target");
        fs::create_dir_all(&target).unwrap();
        let link = temp.path().join("symlink-sandbox");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(validate_and_prepare_sandbox_dir(
            &link.to_string_lossy(),
            Some(&fake_real_agenteam)
        )
        .is_err());
        let nested = link.join("nested");
        assert!(validate_and_prepare_sandbox_dir(
            &nested.to_string_lossy(),
            Some(&fake_real_agenteam)
        )
        .is_err());
    }

    #[test]
    fn mock_hub_url_rejects_non_loopback_and_accepts_loopback_with_port() {
        assert!(validate_loopback_hub_url("https://api.agenteamhub.com").is_err());
        assert!(validate_loopback_hub_url("http://192.168.1.5:8080").is_err());
        assert!(validate_loopback_hub_url("http://127.0.0.1").is_err());
        assert!(validate_loopback_hub_url("http://user:pass@127.0.0.1:8080").is_err());
        assert_eq!(
            validate_loopback_hub_url("http://127.0.0.1:18080/").unwrap(),
            "http://127.0.0.1:18080"
        );
        assert_eq!(
            validate_loopback_hub_url("http://localhost:19090").unwrap(),
            "http://localhost:19090"
        );
    }

    #[test]
    fn qa_vault_file_roundtrips_and_isolates_by_service_and_account() {
        let temp = tempfile::tempdir().unwrap();
        let vault = temp.path().join("qa-vault.json");
        assert_eq!(vault_get_at(&vault, "svc-a", "acc-1").unwrap(), None);

        vault_set_at(&vault, "svc-a", "acc-1", "secret-1").unwrap();
        vault_set_at(&vault, "svc-b", "acc-1", "secret-2").unwrap();
        assert_eq!(
            vault_get_at(&vault, "svc-a", "acc-1").unwrap().as_deref(),
            Some("secret-1")
        );
        assert_eq!(
            vault_get_at(&vault, "svc-b", "acc-1").unwrap().as_deref(),
            Some("secret-2")
        );

        vault_delete_at(&vault, "svc-a", "acc-1").unwrap();
        assert_eq!(vault_get_at(&vault, "svc-a", "acc-1").unwrap(), None);
        assert_eq!(
            vault_get_at(&vault, "svc-b", "acc-1").unwrap().as_deref(),
            Some("secret-2")
        );
    }

    #[test]
    fn no_production_rust_source_joins_dot_agenteam_onto_raw_home_dir() {
        fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
            for entry in fs::read_dir(dir).expect("read src-tauri/src") {
                let path = entry.expect("dir entry").path();
                if path.is_dir() {
                    collect_rs_files(&path, out);
                } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
                    out.push(path);
                }
            }
        }

        let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        collect_rs_files(&src_root, &mut files);

        let mut violations = Vec::new();
        for path in files {
            let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if matches!(file_name, "app_dirs.rs" | "qa_sandbox.rs")
                || file_name.contains("test")
            {
                continue;
            }
            let content = fs::read_to_string(&path).expect("read rust source");
            let prod = content.split("#[cfg(test)]").next().unwrap_or(&content);
            let lines: Vec<&str> = prod.lines().collect();
            for (idx, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("//") {
                    continue;
                }
                if trimmed.contains("dirs::home_dir") {
                    // Check this line and the next 4 lines for `.agenteam` join.
                    let window_end = (idx + 5).min(lines.len());
                    let window = lines[idx..window_end].join(" ");
                    if window.contains("\".agenteam\"") || window.contains(".agenteam/") {
                        violations.push(format!("{}:{}", path.display(), idx + 1));
                    }
                }
            }
        }

        assert!(
            violations.is_empty(),
            "Production Rust files must use crate::app_dirs::agenteam_data_dir() instead of dirs::home_dir().join(\".agenteam\"): {:?}",
            violations
        );
    }
}
