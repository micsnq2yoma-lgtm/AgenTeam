use std::{
    env, fs,
    path::{Path, PathBuf},
};
#[path = "src/resource_signature_core.rs"]
mod resource_signature;
mod build_cliproxy;
#[path = "src/cliproxy_policy.rs"]
mod cliproxy_policy;

const MANAGED_CODEX_RUNTIME_LOCK_PATH: &str = "../src/shared/managed-codex-runtime.json";
const MANAGED_BROWSER_RUNTIME_LOCK_PATH: &str = "../src/shared/managed-browser-runtime.json";

fn main() {
    // Build-script executables can outlive their compilation checkout. Cargo's
    // invocation environment owns the inputs for the build running now.
    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .expect("CARGO_MANIFEST_DIR is required");
    let package_path = manifest_dir.join("../package.json");
    println!("cargo:rerun-if-changed={}", package_path.display());
    let package: serde_json::Value = serde_json::from_str(&fs::read_to_string(package_path).expect("package.json")).expect("package.json JSON");
    let sdk = package["dependencies"]["@anthropic-ai/claude-agent-sdk"].as_str().expect("pinned Claude SDK version");
    println!("cargo:rustc-env=AGENTEAM_CLAUDE_SDK_VERSION={sdk}");
    build_cliproxy::verify_bundle(package["version"].as_str().expect("App version"));
    expose_managed_codex_runtime_lock();
    expose_managed_browser_runtime_lock();
    tauri_build::build()
}

fn expose_managed_browser_runtime_lock() {
    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .expect("CARGO_MANIFEST_DIR is required");
    let lock_path = manifest_dir.join(MANAGED_BROWSER_RUNTIME_LOCK_PATH);
    println!("cargo:rerun-if-changed={}", lock_path.display());
    let content = fs::read_to_string(&lock_path).unwrap_or_else(|error| {
        panic!(
            "Failed to read Browser runtime lock {}: {error}",
            lock_path.display()
        )
    });
    let lock: serde_json::Value = serde_json::from_str(&content).unwrap_or_else(|error| {
        panic!(
            "Invalid Browser runtime lock {}: {error}",
            lock_path.display()
        )
    });
    if lock
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(2)
    {
        panic!(
            "Browser runtime lock {} requires schemaVersion 2",
            lock_path.display()
        );
    }
    let runtime_set = required_runtime_lock_string(&lock, "runtimeSet", &lock_path);
    let revision = required_runtime_lock_string(&lock, "chromiumRevision", &lock_path);
    let browser_version = required_runtime_lock_string(&lock, "chromiumBrowserVersion", &lock_path);
    let playwright_mcp_version =
        required_runtime_lock_string(&lock, "playwrightMcpVersion", &lock_path);
    let playwright_core_version =
        required_runtime_lock_string(&lock, "playwrightCoreVersion", &lock_path);
    if !runtime_set
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    {
        panic!("Browser runtimeSet contains unsupported characters: {runtime_set:?}");
    }
    if !revision.bytes().all(|byte| byte.is_ascii_digit()) {
        panic!("Browser chromiumRevision must be numeric: {revision:?}");
    }
    let artifacts = lock
        .get("officialArtifacts")
        .and_then(serde_json::Value::as_object)
        .unwrap_or_else(|| {
            panic!(
                "Browser runtime lock {} requires officialArtifacts",
                lock_path.display()
            )
        });
    let supported_platforms = [
        "darwin-arm64",
        "darwin-x64",
        "win32-x64",
        "linux-x64",
        "linux-arm64",
    ];
    if artifacts.len() != supported_platforms.len() {
        panic!(
            "Browser runtime lock {} must contain exactly the supported official artifacts",
            lock_path.display()
        );
    }
    for platform in supported_platforms {
        let artifact = artifacts.get(platform).unwrap_or_else(|| {
            panic!(
                "Browser runtime lock {} is missing official artifact {platform}",
                lock_path.display()
            )
        });
        validate_browser_official_artifact(
            artifact,
            platform,
            browser_version,
            revision,
            &lock_path,
        );
    }
    let target_platform = match (
        env::var("CARGO_CFG_TARGET_OS").as_deref(),
        env::var("CARGO_CFG_TARGET_ARCH").as_deref(),
    ) {
        (Ok("macos"), Ok("aarch64")) => Some("darwin-arm64"),
        (Ok("macos"), Ok("x86_64")) => Some("darwin-x64"),
        (Ok("windows"), Ok("x86_64")) => Some("win32-x64"),
        (Ok("linux"), Ok("x86_64")) => Some("linux-x64"),
        (Ok("linux"), Ok("aarch64")) => Some("linux-arm64"),
        _ => None,
    };
    let target_artifact = target_platform.and_then(|platform| artifacts.get(platform));
    let artifact_string = |key: &str| {
        target_artifact
            .and_then(|artifact| artifact.get(key))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
    };
    let archive_size = target_artifact
        .and_then(|artifact| artifact.get("archiveSizeBytes"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let unpacked_size = target_artifact
        .and_then(|artifact| artifact.get("unpackedSizeBytes"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let entry_count = target_artifact
        .and_then(|artifact| artifact.get("entryCount"))
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    println!("cargo:rustc-env=AGENTEAM_BROWSER_RUNTIME_SET={runtime_set}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_REVISION={revision}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_VERSION={browser_version}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_PLAYWRIGHT_MCP_VERSION={playwright_mcp_version}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_PLAYWRIGHT_CORE_VERSION={playwright_core_version}");
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_ARTIFACT_SOURCE_URL={}",
        artifact_string("sourceUrl")
    );
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_ARTIFACT_URL={}",
        artifact_string("url")
    );
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_ARTIFACT_MIRROR_URL={}",
        artifact_string("mirrorUrl")
    );
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_ARTIFACT_SHA256={}",
        artifact_string("sha256")
    );
    println!("cargo:rustc-env=AGENTEAM_BROWSER_ARTIFACT_SIZE={archive_size}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_UNPACKED_SIZE={unpacked_size}");
    println!("cargo:rustc-env=AGENTEAM_BROWSER_ENTRY_COUNT={entry_count}");
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_ARCHIVE_ROOT={}",
        artifact_string("archiveRoot")
    );
    println!(
        "cargo:rustc-env=AGENTEAM_BROWSER_EXECUTABLE_RELATIVE_PATH={}",
        artifact_string("executableRelativePath")
    );
}

fn validate_browser_official_artifact(
    artifact: &serde_json::Value,
    platform: &str,
    browser_version: &str,
    _revision: &str,
    lock_path: &Path,
) {
    let field = |key: &str| {
        artifact
            .get(key)
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                panic!(
                    "Browser runtime lock {} artifact {platform} requires {key}",
                    lock_path.display()
                )
            })
    };
    let source_url = field("sourceUrl");
    let url = field("url");
    let mirror_url = field("mirrorUrl");
    let sha256 = field("sha256");
    let archive_root = field("archiveRoot");
    let executable = field("executableRelativePath");
    let archive_size = artifact
        .get("archiveSizeBytes")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let unpacked_size = artifact
        .get("unpackedSizeBytes")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let entry_count = artifact
        .get("entryCount")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let (expected_suffix, expected_root, expected_executable) = match platform {
        "darwin-arm64" => (
            "mac-arm64/chrome-mac-arm64.zip",
            "chrome-mac-arm64",
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        "darwin-x64" => (
            "mac-x64/chrome-mac-x64.zip",
            "chrome-mac-x64",
            "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ),
        "win32-x64" => (
            "win64/chrome-win64.zip",
            "chrome-win64",
            "chrome-win64/chrome.exe",
        ),
        "linux-x64" => (
            "linux64/chrome-linux64.zip",
            "chrome-linux64",
            "chrome-linux64/chrome",
        ),
        "linux-arm64" => (
            "linux-arm64/chrome-linux-arm64.zip",
            "chrome-linux-arm64",
            "chrome-linux-arm64/chrome",
        ),
        _ => unreachable!("supported Browser platform"),
    };
    let official_source = source_url.starts_with("https://cdn.playwright.dev/")
        && source_url.contains(&format!("/builds/cft/{browser_version}/"));
    let official_download = url
        .starts_with("https://storage.googleapis.com/chrome-for-testing-public/")
        || url.starts_with("https://playwright.download.prss.microsoft.com/")
        || url.starts_with("https://cdn.playwright.dev/builds/chromium/");
    let locked_download_version = url.contains(&format!("/{browser_version}/"));
    let expected_mirror_url =
        format!("https://cdn.npmmirror.com/binaries/chrome-for-testing/{browser_version}/{expected_suffix}");
    if !official_source
        || !official_download
        || !locked_download_version
        || !source_url.ends_with(expected_suffix)
        || !url.ends_with(expected_suffix)
        || mirror_url != expected_mirror_url
        || sha256.len() != 64
        || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        || archive_size == 0
        || archive_size > 512 * 1024 * 1024
        || unpacked_size == 0
        || unpacked_size > 1024 * 1024 * 1024
        || entry_count == 0
        || entry_count > 6000
        || archive_root.contains('/')
        || archive_root.contains('\\')
        || archive_root != expected_root
        || executable != expected_executable
        || executable.contains("..")
        || executable.contains('\\')
    {
        panic!(
            "Browser runtime lock {} has invalid official artifact {platform}",
            lock_path.display()
        );
    }
}

fn expose_managed_codex_runtime_lock() {
    let manifest_dir = env::var_os("CARGO_MANIFEST_DIR")
        .map(PathBuf::from)
        .expect("CARGO_MANIFEST_DIR is required");
    let lock_path = manifest_dir.join(MANAGED_CODEX_RUNTIME_LOCK_PATH);
    println!("cargo:rerun-if-changed={}", lock_path.display());

    let content = fs::read_to_string(&lock_path).unwrap_or_else(|error| {
        panic!(
            "Failed to read Managed Codex runtime lock {}: {error}",
            lock_path.display()
        )
    });
    let lock: serde_json::Value = serde_json::from_str(&content).unwrap_or_else(|error| {
        panic!(
            "Invalid Managed Codex runtime lock {}: {error}",
            lock_path.display()
        )
    });
    let version = required_runtime_lock_string(&lock, "version", &lock_path);

    if !is_canonical_runtime_version(version) {
        panic!("Managed Codex version must be canonical semver without surrounding whitespace: {version:?}");
    }
    let runtime_set = format!("codex-{version}");

    println!("cargo:rustc-env=AGENTEAM_MANAGED_CODEX_VERSION={version}");
    println!("cargo:rustc-env=AGENTEAM_MANAGED_CODEX_RUNTIME_SET={runtime_set}");
}

fn is_canonical_runtime_version(version: &str) -> bool {
    if version.is_empty() || version.trim() != version {
        return false;
    }
    let (core, prerelease) = match version.split_once('-') {
        Some((core, prerelease)) => (core, Some(prerelease)),
        None => (version, None),
    };
    let mut core_parts = core.split('.');
    let core_valid = (0..3).all(|_| {
        core_parts
            .next()
            .map(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .unwrap_or(false)
    }) && core_parts.next().is_none();
    let prerelease_valid = prerelease
        .map(|value| {
            !value.is_empty()
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
        })
        .unwrap_or(true);
    core_valid && prerelease_valid
}

fn required_runtime_lock_string<'a>(
    lock: &'a serde_json::Value,
    key: &str,
    path: &Path,
) -> &'a str {
    lock.get(key)
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            panic!(
                "Managed Codex runtime lock {} requires non-empty string field {key}",
                path.display()
            )
        })
}
