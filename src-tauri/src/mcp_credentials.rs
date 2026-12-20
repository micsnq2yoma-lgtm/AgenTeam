//! MCP connector credential vault (connector catalog C2).
//!
//! Rust owns MCP connector secrets (OAuth access / refresh tokens, client
//! secrets). They live in the OS keychain; Node keeps only non-secret OAuth
//! metadata (expiry, scope, revision) in `mcp_oauth_state.json`.
//!
//! Access goes through the existing management API, but NOT with the internal
//! CLI token: that token is deliberately inherited by Agent child processes
//! (the `agenteam` CLI needs it), so an Agent's Bash could replay it. Instead
//! every Sidecar spawn gets a fresh credential capability written once to its
//! stdin (never an env var, never a file), and only callers presenting a live
//! capability can read or write secrets.
//!
//! When the keychain is unavailable (e.g. Linux without a Secret Service), the
//! vault falls back to a Rust-owned 0600 file. The backend is chosen once per
//! process so a transient keychain failure cannot split secrets across two
//! stores.

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const KEYCHAIN_SERVICE: &str = "AgenTeam.McpCredentials.v1";
/// Request header carrying a Sidecar credential capability.
pub const CAPABILITY_HEADER: &str = "x-agenteam-credential-capability";
/// Non-secret flag telling Node to read its capability from stdin.
pub const CAPABILITY_STDIN_ENV: &str = "AGENTEAM_CREDENTIAL_CAPABILITY_STDIN";
/// Upper bound for one stored secret document.
pub const MAX_SECRET_BYTES: usize = 64 * 1024;
const NAMESPACES: &[&str] = &["mcp-oauth", "mcp-env"];

// ------------------------------------------------------------ capabilities

fn capabilities() -> &'static Mutex<HashSet<[u8; 32]>> {
    static CAPS: OnceLock<Mutex<HashSet<[u8; 32]>>> = OnceLock::new();
    CAPS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn digest(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

/// Mint a capability for one Sidecar process. Only its digest is retained.
pub fn issue_capability() -> Zeroizing<String> {
    let token = Zeroizing::new(format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    ));
    capabilities().lock().unwrap().insert(digest(&token));
    token
}

pub fn is_valid_capability(token: &str) -> bool {
    !token.is_empty() && capabilities().lock().unwrap().contains(&digest(token))
}

/// Prepare a Sidecar command: stdin becomes a pipe that carries the
/// capability. Call [`deliver_capability`] right after spawning.
pub fn prepare_command(cmd: &mut std::process::Command) -> Zeroizing<String> {
    cmd.env(CAPABILITY_STDIN_ENV, "1");
    cmd.stdin(std::process::Stdio::piped());
    issue_capability()
}

/// Write the capability as one line and close stdin. Failure only disables
/// credential access for this Sidecar; it is logged, never fatal.
pub fn deliver_capability(child: &mut std::process::Child, token: &str) {
    let Some(mut stdin) = child.stdin.take() else {
        crate::ulog_warn!("[mcp-credentials] sidecar stdin unavailable; credential access disabled");
        return;
    };
    let line = Zeroizing::new(format!("{token}\n"));
    if let Err(error) = stdin.write_all(line.as_bytes()) {
        crate::ulog_warn!("[mcp-credentials] failed to deliver capability: {}", error);
    }
    // Dropping stdin closes the pipe so the Sidecar sees EOF.
}

// ------------------------------------------------------------------ keys

/// `namespace:id`, namespace from a fixed list, id limited to MCP id chars.
pub fn validate_key(key: &str) -> Result<(), &'static str> {
    let (namespace, id) = key.split_once(':').ok_or("invalid_key")?;
    if !NAMESPACES.contains(&namespace) {
        return Err("invalid_key");
    }
    if id.is_empty()
        || id.len() > 128
        || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("invalid_key");
    }
    Ok(())
}

/// Secret documents are flat string maps (Node owns their meaning).
pub fn validate_document(doc: &Map<String, Value>) -> Result<(), &'static str> {
    if !doc.values().all(Value::is_string) {
        return Err("invalid_secret");
    }
    let size = serde_json::to_vec(doc).map_err(|_| "invalid_secret")?.len();
    if size > MAX_SECRET_BYTES {
        return Err("secret_too_large");
    }
    Ok(())
}

// --------------------------------------------------------------- backends

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultUnavailable;

pub trait SecretStore: Send + Sync {
    fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable>;
    fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable>;
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable>;
}

/// OS keychain entries under one service name.
struct OsKeychain {
    service: &'static str,
}

impl OsKeychain {
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    fn entry(&self, key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        #[cfg(target_os = "macos")]
        let builder = keyring::macos::default_credential_builder();
        #[cfg(target_os = "windows")]
        let builder = keyring::windows::default_credential_builder();
        #[cfg(target_os = "linux")]
        let builder = keyring::secret_service::default_credential_builder();
        let credential = builder
            .build(None, self.service, key)
            .map_err(|_| VaultUnavailable)?;
        Ok(keyring::Entry::new_with_credential(credential))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    fn entry(&self, _key: &str) -> Result<keyring::Entry, VaultUnavailable> {
        Err(VaultUnavailable)
    }

    fn available(&self) -> bool {
        if crate::qa_sandbox::is_qa_sandbox() {
            return true;
        }
        match self.entry("probe:availability").and_then(|e| match e.get_secret() {
            Ok(_) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultUnavailable),
        }) {
            Ok(()) => true,
            Err(_) => false,
        }
    }
}

impl SecretStore for OsKeychain {
    fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_get_bytes(self.service, key)
                .map(|opt| opt.map(Zeroizing::new))
                .map_err(|_| VaultUnavailable);
        }
        match self.entry(key)?.get_secret() {
            Ok(bytes) => Ok(Some(Zeroizing::new(bytes))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(VaultUnavailable),
        }
    }
    fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_set_bytes(self.service, key, bytes)
                .map_err(|_| VaultUnavailable);
        }
        self.entry(key)?.set_secret(bytes).map_err(|_| VaultUnavailable)
    }
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_delete(self.service, key)
                .map_err(|_| VaultUnavailable);
        }
        match self.entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(VaultUnavailable),
        }
    }
}

/// Rust-owned 0600 JSON file, used only when no keychain is available.
pub struct FileStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl FileStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, lock: Mutex::new(()) }
    }

    fn read_all(&self) -> HashMap<String, String> {
        std::fs::read(&self.path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&Zeroizing::new(bytes)).ok())
            .unwrap_or_default()
    }

    fn write_all(&self, entries: &HashMap<String, String>) -> Result<(), VaultUnavailable> {
        let dir = self.path.parent().ok_or(VaultUnavailable)?;
        std::fs::create_dir_all(dir).map_err(|_| VaultUnavailable)?;
        let tmp = dir.join(format!(".vault.{}.tmp", std::process::id()));
        let bytes = Zeroizing::new(serde_json::to_vec(entries).map_err(|_| VaultUnavailable)?);
        {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&tmp).map_err(|_| VaultUnavailable)?;
            file.write_all(&bytes).map_err(|_| VaultUnavailable)?;
            file.sync_all().map_err(|_| VaultUnavailable)?;
        }
        std::fs::rename(&tmp, &self.path).map_err(|_| VaultUnavailable)
    }
}

impl SecretStore for FileStore {
    fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable> {
        let _guard = self.lock.lock().unwrap();
        Ok(self.read_all().remove(key).map(|v| Zeroizing::new(v.into_bytes())))
    }
    fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable> {
        let _guard = self.lock.lock().unwrap();
        let mut entries = self.read_all();
        let text = std::str::from_utf8(bytes).map_err(|_| VaultUnavailable)?;
        entries.insert(key.to_string(), text.to_string());
        self.write_all(&entries)
    }
    fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
        let _guard = self.lock.lock().unwrap();
        let mut entries = self.read_all();
        if entries.remove(key).is_none() {
            return Ok(());
        }
        self.write_all(&entries)
    }
}

pub(crate) fn os_keychain(service: &'static str) -> Option<Box<dyn SecretStore>> {
    let keychain = OsKeychain { service };
    if keychain.available() {
        Some(Box::new(keychain))
    } else {
        None
    }
}

/// Choose a vault backend once: the OS keychain under `service`, else a
/// Rust-owned 0600 file `~/.agenteam/credentials/<file_name>`. Callers keep
/// the result in a `OnceLock` so one process never splits secrets across two
/// stores. Shared with other Rust-owned secret owners (e.g. `brief_sources`).
pub fn select_store(service: &'static str, file_name: &str, log_tag: &str) -> Option<Box<dyn SecretStore>> {
    if let Some(keychain) = os_keychain(service) {
        crate::ulog_info!("[{}] using OS keychain", log_tag);
        return Some(keychain);
    }
    let path = crate::app_dirs::agenteam_data_dir()?.join("credentials").join(file_name);
    crate::ulog_warn!("[{}] OS keychain unavailable; using 0600 file vault", log_tag);
    Some(Box::new(FileStore::new(path)))
}

fn store() -> Option<&'static dyn SecretStore> {
    static STORE: OnceLock<Option<Box<dyn SecretStore>>> = OnceLock::new();
    STORE
        .get_or_init(|| select_store(KEYCHAIN_SERVICE, "mcp_vault.json", "mcp-credentials"))
        .as_deref()
}

// -------------------------------------------------------------- operations

pub fn get(key: &str) -> Result<Option<Map<String, Value>>, &'static str> {
    validate_key(key)?;
    let store = store().ok_or("vault_unavailable")?;
    let Some(bytes) = store.load(key).map_err(|_| "vault_unavailable")? else {
        return Ok(None);
    };
    // A corrupt entry is treated as absent: the user reconnects.
    Ok(serde_json::from_slice::<Map<String, Value>>(&bytes).ok())
}

pub fn put(key: &str, doc: &Map<String, Value>) -> Result<(), &'static str> {
    validate_key(key)?;
    validate_document(doc)?;
    let store = store().ok_or("vault_unavailable")?;
    if doc.is_empty() {
        return store.delete(key).map_err(|_| "vault_unavailable");
    }
    let bytes = Zeroizing::new(serde_json::to_vec(doc).map_err(|_| "invalid_secret")?);
    store.save(key, &bytes).map_err(|_| "vault_unavailable")
}

pub fn delete(key: &str) -> Result<(), &'static str> {
    validate_key(key)?;
    let store = store().ok_or("vault_unavailable")?;
    store.delete(key).map_err(|_| "vault_unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_are_only_valid_once_issued() {
        let token = issue_capability();
        assert!(is_valid_capability(&token));
        assert!(!is_valid_capability(""));
        assert!(!is_valid_capability("not-issued"));
        assert_eq!(token.len(), 64);
    }

    #[test]
    fn keys_are_namespaced_and_bounded() {
        assert!(validate_key("mcp-oauth:plugin-notion").is_ok());
        assert!(validate_key("mcp-env:my.server_1").is_ok());
        assert!(validate_key("hub:token").is_err());
        assert!(validate_key("mcp-oauth:").is_err());
        assert!(validate_key("mcp-oauth:../x").is_err());
        assert!(validate_key("mcp-oauth:a/b").is_err());
        assert!(validate_key(&format!("mcp-oauth:{}", "a".repeat(129))).is_err());
    }

    #[test]
    fn documents_must_be_small_string_maps() {
        let mut doc = Map::new();
        doc.insert("accessToken".into(), Value::String("x".into()));
        assert!(validate_document(&doc).is_ok());
        doc.insert("n".into(), Value::from(1));
        assert_eq!(validate_document(&doc), Err("invalid_secret"));
        let mut big = Map::new();
        big.insert("k".into(), Value::String("x".repeat(MAX_SECRET_BYTES)));
        assert_eq!(validate_document(&big), Err("secret_too_large"));
    }

    #[test]
    fn file_store_round_trips_with_private_mode() {
        let dir = std::env::temp_dir().join(format!("agenteam-vault-{}", uuid::Uuid::new_v4().simple()));
        let store = FileStore::new(dir.join("vault.json"));
        assert!(store.load("mcp-oauth:a").unwrap().is_none());
        store.save("mcp-oauth:a", br#"{"accessToken":"t"}"#).unwrap();
        store.save("mcp-oauth:b", br#"{"accessToken":"u"}"#).unwrap();
        assert_eq!(&**store.load("mcp-oauth:a").unwrap().unwrap(), br#"{"accessToken":"t"}"#);
        store.delete("mcp-oauth:a").unwrap();
        assert!(store.load("mcp-oauth:a").unwrap().is_none());
        assert!(store.load("mcp-oauth:b").unwrap().is_some());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join("vault.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
