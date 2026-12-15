use base64::engine::general_purpose::{STANDARD as BASE64_STD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zeroize::Zeroizing;

use crate::mcp_credentials::SecretStore;

const IDENTITY_SCHEMA_VERSION: u32 = 2;
const IDENTITY_FILE_NAME: &str = "browser-identity-store.json";
const IDENTITY_ENVELOPE_VERSION: u32 = 1;
const IDENTITY_ENVELOPE_ALG: &str = "hmac-sha256-ctr";
const BROWSER_IDENTITY_KEYCHAIN_SERVICE: &str = "AgenTeam.BrowserIdentity.v1";
const BROWSER_IDENTITY_MASTER_KEY_NAME: &str = "master-key:v1";

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedIdentityEnvelope {
    envelope_version: u32,
    alg: String,
    nonce: String,
    ciphertext: String,
    tag: String,
}

#[cfg(not(test))]
fn secret_store() -> Option<&'static dyn SecretStore> {
    static STORE: OnceLock<Option<Box<dyn SecretStore>>> = OnceLock::new();
    STORE
        .get_or_init(|| {
            crate::mcp_credentials::select_store(
                BROWSER_IDENTITY_KEYCHAIN_SERVICE,
                "browser_identity_vault.json",
                "browser-identity-store",
            )
        })
        .as_deref()
}

#[cfg(test)]
mod test_vault {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use zeroize::Zeroizing;

    use crate::mcp_credentials::{SecretStore, VaultUnavailable};

    pub struct MemorySecretStore {
        entries: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl MemorySecretStore {
        pub fn new() -> Self {
            Self {
                entries: Mutex::new(HashMap::new()),
            }
        }
    }

    impl SecretStore for MemorySecretStore {
        fn load(&self, key: &str) -> Result<Option<Zeroizing<Vec<u8>>>, VaultUnavailable> {
            let guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Ok(guard.get(key).cloned().map(Zeroizing::new))
        }

        fn save(&self, key: &str, bytes: &[u8]) -> Result<(), VaultUnavailable> {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(key.to_string(), bytes.to_vec());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), VaultUnavailable> {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(key);
            Ok(())
        }
    }
}

#[cfg(test)]
fn secret_store() -> Option<&'static dyn SecretStore> {
    static STORE: OnceLock<Box<dyn SecretStore>> = OnceLock::new();
    Some(STORE.get_or_init(|| Box::new(test_vault::MemorySecretStore::new())).as_ref())
}

fn load_or_create_master_key(store: &dyn SecretStore) -> Result<Zeroizing<[u8; 32]>, String> {
    if let Ok(Some(raw)) = store.load(BROWSER_IDENTITY_MASTER_KEY_NAME) {
        if let Ok(text) = std::str::from_utf8(&raw) {
            if let Ok(decoded) = BASE64_STD.decode(text.trim()) {
                if decoded.len() == 32 {
                    let mut key = [0u8; 32];
                    key.copy_from_slice(&decoded);
                    return Ok(Zeroizing::new(key));
                }
            }
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(uuid::Uuid::new_v4().as_bytes());
    hasher.update(uuid::Uuid::new_v4().as_bytes());
    hasher.update(uuid::Uuid::new_v4().as_bytes());
    let digest = hasher.finalize();
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    let encoded = Zeroizing::new(BASE64_STD.encode(key));
    store
        .save(BROWSER_IDENTITY_MASTER_KEY_NAME, encoded.as_bytes())
        .map_err(|_| "Cannot persist Browser Identity Store master key".to_string())?;
    Ok(Zeroizing::new(key))
}

fn derive_subkey(master_key: &[u8; 32], label: &[u8], nonce: &[u8; 16]) -> Zeroizing<[u8; 32]> {
    let mut mac = HmacSha256::new_from_slice(master_key).expect("HMAC-SHA256 accepts 32-byte keys");
    mac.update(label);
    mac.update(nonce);
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Zeroizing::new(out)
}

fn apply_ctr_keystream(enc_key: &[u8; 32], nonce: &[u8; 16], data: &mut [u8]) {
    for (counter, chunk) in data.chunks_mut(32).enumerate() {
        let mut hasher = Sha256::new();
        hasher.update(enc_key);
        hasher.update(nonce);
        hasher.update((counter as u64).to_be_bytes());
        let mask = hasher.finalize();
        for (byte, mask_byte) in chunk.iter_mut().zip(mask.iter()) {
            *byte ^= *mask_byte;
        }
    }
}

fn seal_envelope(plaintext: &[u8], master_key: &[u8; 32]) -> Result<Vec<u8>, String> {
    let nonce = *uuid::Uuid::new_v4().as_bytes();
    let enc_key = derive_subkey(master_key, b"agenteam-browser-identity-enc-v1", &nonce);
    let mac_key = derive_subkey(master_key, b"agenteam-browser-identity-mac-v1", &nonce);

    let mut ciphertext = plaintext.to_vec();
    apply_ctr_keystream(&enc_key, &nonce, &mut ciphertext);

    let mut mac = HmacSha256::new_from_slice(&*mac_key).expect("HMAC-SHA256 accepts 32-byte keys");
    mac.update(b"v1");
    mac.update(&nonce);
    mac.update(&ciphertext);
    let tag = mac.finalize().into_bytes();

    let envelope = EncryptedIdentityEnvelope {
        envelope_version: IDENTITY_ENVELOPE_VERSION,
        alg: IDENTITY_ENVELOPE_ALG.to_string(),
        nonce: BASE64_STD.encode(nonce),
        ciphertext: BASE64_STD.encode(&ciphertext),
        tag: BASE64_STD.encode(tag),
    };
    serde_json::to_vec(&envelope)
        .map_err(|_| "Cannot serialize encrypted Browser Identity Store".to_string())
}

fn open_envelope(
    envelope: &EncryptedIdentityEnvelope,
    master_key: &[u8; 32],
) -> Result<Zeroizing<Vec<u8>>, String> {
    if envelope.envelope_version != IDENTITY_ENVELOPE_VERSION
        || envelope.alg != IDENTITY_ENVELOPE_ALG
    {
        return Err("Unsupported Browser Identity Store envelope".to_string());
    }
    let nonce_vec = BASE64_STD
        .decode(envelope.nonce.trim())
        .map_err(|_| "Invalid Browser Identity Store nonce".to_string())?;
    if nonce_vec.len() != 16 {
        return Err("Invalid Browser Identity Store nonce length".to_string());
    }
    let mut nonce = [0u8; 16];
    nonce.copy_from_slice(&nonce_vec);

    let mut ciphertext = BASE64_STD
        .decode(envelope.ciphertext.trim())
        .map_err(|_| "Invalid Browser Identity Store ciphertext".to_string())?;
    let tag = BASE64_STD
        .decode(envelope.tag.trim())
        .map_err(|_| "Invalid Browser Identity Store tag".to_string())?;

    let mac_key = derive_subkey(master_key, b"agenteam-browser-identity-mac-v1", &nonce);
    let mut mac = HmacSha256::new_from_slice(&*mac_key).expect("HMAC-SHA256 accepts 32-byte keys");
    mac.update(b"v1");
    mac.update(&nonce);
    mac.update(&ciphertext);
    mac.verify_slice(&tag)
        .map_err(|_| "Browser Identity Store integrity verification failed".to_string())?;

    let enc_key = derive_subkey(master_key, b"agenteam-browser-identity-enc-v1", &nonce);
    apply_ctr_keystream(&enc_key, &nonce, &mut ciphertext);
    Ok(Zeroizing::new(ciphertext))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentity {
    schema_version: u32,
    revision: u64,
    state: Value,
    key_revisions: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovery: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IdentitySnapshot {
    pub revision: u64,
    pub state: Value,
    pub recovery: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IdentityCheckpoint {
    pub revision: u64,
    pub state: Value,
    pub conflict_count: usize,
}

fn empty_state() -> Value {
    json!({ "cookies": [], "origins": [] })
}

fn empty_store() -> StoredIdentity {
    StoredIdentity {
        schema_version: IDENTITY_SCHEMA_VERSION,
        revision: 0,
        state: empty_state(),
        key_revisions: BTreeMap::new(),
        recovery: None,
    }
}

fn encoded_key(kind: &str, parts: &[&str]) -> String {
    let encoded = parts
        .iter()
        .map(|part| URL_SAFE_NO_PAD.encode(part.as_bytes()))
        .collect::<Vec<_>>()
        .join(".");
    format!("{kind}:{encoded}")
}

fn cookie_key(object: &Map<String, Value>) -> Result<String, String> {
    let name = required_string(object, "name")?;
    let domain = required_string(object, "domain")?;
    let path = required_string(object, "path")?;
    let partition = object
        .get("partitionKey")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    Ok(match partition {
        Some(partition) => encoded_key(
            "cookie",
            &[
                name,
                domain,
                path,
                partition,
                // Match the installed Chromium adapter's restore default.
                if object
                    .get("_crHasCrossSiteAncestor")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
                {
                    "true"
                } else {
                    "false"
                },
            ],
        ),
        None => encoded_key("cookie", &[name, domain, path]),
    })
}

fn legacy_cookie_fence(key: &str) -> Option<String> {
    let parts = key
        .strip_prefix("cookie:")?
        .split('.')
        .take(3)
        .collect::<Vec<_>>();
    Some(format!("cookie-legacy:{}", parts.join(".")))
}

/// Schema 1 collapsed all cookie partitions into one revision key. Deleted
/// payloads cannot reveal their former partition, so retain those revisions as
/// immutable family fences. New writes use exact keys and do not advance them.
fn decode_store(bytes: &[u8]) -> Result<(StoredIdentity, bool), String> {
    let mut stored: StoredIdentity = serde_json::from_slice(bytes)
        .map_err(|_| "Cannot parse Browser Identity Store".to_string())?;
    if stored.schema_version != 1 && stored.schema_version != IDENTITY_SCHEMA_VERSION {
        return Err("Unsupported Browser Identity Store schema".to_string());
    }
    flatten_state(&stored.state)?;
    let migrated = stored.schema_version == 1;
    if migrated {
        stored.key_revisions = stored
            .key_revisions
            .into_iter()
            .map(|(key, revision)| (legacy_cookie_fence(&key).unwrap_or(key), revision))
            .collect();
        stored.schema_version = IDENTITY_SCHEMA_VERSION;
    }
    Ok((stored, migrated))
}

fn required_string<'a>(object: &'a Map<String, Value>, field: &str) -> Result<&'a str, String> {
    object
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Browser identity {field} must be a non-empty string"))
}

fn object_without(object: &Map<String, Value>, field: &str) -> Value {
    Value::Object(
        object
            .iter()
            .filter(|(key, _)| key.as_str() != field)
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}

fn value_at_plain_key_path<'a>(value: &'a Value, key_path: &str) -> Option<&'a Value> {
    key_path
        .split('.')
        .try_fold(value, |current, part| current.as_object()?.get(part))
}

fn value_at_encoded_key_path<'a>(value: &'a Value, key_path: &str) -> Option<&'a Value> {
    key_path.split('.').try_fold(value, |current, part| {
        current
            .as_object()?
            .get("o")?
            .as_array()?
            .iter()
            .find_map(|property| {
                let property = property.as_object()?;
                (property.get("k")?.as_str()? == part)
                    .then(|| property.get("v"))
                    .flatten()
            })
    })
}

fn record_identity(store: &Map<String, Value>, record: &Value) -> Result<String, String> {
    let record_object = record
        .as_object()
        .ok_or_else(|| "Browser identity IndexedDB record must be an object".to_string())?;
    if let Some(key) = record_object
        .get("key")
        .or_else(|| record_object.get("keyEncoded"))
    {
        return serde_json::to_string(key)
            .map_err(|_| "Cannot serialize Browser identity IndexedDB key".to_string());
    }

    let key_paths = store
        .get("keyPathArray")
        .and_then(Value::as_array)
        .map(|paths| {
            paths
                .iter()
                .map(|path| {
                    path.as_str()
                        .filter(|path| !path.is_empty())
                        .ok_or_else(|| {
                            "Browser identity IndexedDB keyPathArray must contain strings"
                                .to_string()
                        })
                })
                .collect::<Result<Vec<_>, _>>()
        })
        .transpose()?
        .or_else(|| {
            store
                .get("keyPath")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
                .map(|path| vec![path])
        })
        .ok_or_else(|| "Browser identity IndexedDB record is missing its key".to_string())?;
    let keys = if let Some(value) = record_object.get("value") {
        key_paths
            .iter()
            .map(|path| {
                value_at_plain_key_path(value, path)
                    .cloned()
                    .ok_or_else(|| "Browser identity IndexedDB inline key is missing".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?
    } else if let Some(value) = record_object.get("valueEncoded") {
        key_paths
            .iter()
            .map(|path| {
                value_at_encoded_key_path(value, path)
                    .cloned()
                    .ok_or_else(|| {
                        "Browser identity IndexedDB encoded inline key is missing".to_string()
                    })
            })
            .collect::<Result<Vec<_>, _>>()?
    } else {
        return Err("Browser identity IndexedDB record is missing its value".to_string());
    };
    let identity = if keys.len() == 1 {
        keys.into_iter().next().expect("one inline IndexedDB key")
    } else {
        Value::Array(keys)
    };
    serde_json::to_string(&identity)
        .map_err(|_| "Cannot serialize Browser identity IndexedDB key".to_string())
}

/// Flatten Playwright storage state into conflict-addressable entities. Cookie
/// and localStorage keys are exact; IndexedDB records use database/store/key
/// identity while schema metadata remains separately versioned.
fn flatten_state(state: &Value) -> Result<BTreeMap<String, Value>, String> {
    let root = state
        .as_object()
        .ok_or_else(|| "Browser identity state must be an object".to_string())?;
    let cookies = root
        .get("cookies")
        .and_then(Value::as_array)
        .ok_or_else(|| "Browser identity cookies must be an array".to_string())?;
    let origins = root
        .get("origins")
        .and_then(Value::as_array)
        .ok_or_else(|| "Browser identity origins must be an array".to_string())?;
    let mut entities = BTreeMap::new();

    for cookie in cookies {
        let object = cookie
            .as_object()
            .ok_or_else(|| "Browser identity cookie must be an object".to_string())?;
        entities.insert(cookie_key(object)?, cookie.clone());
    }

    for origin_value in origins {
        let origin_object = origin_value
            .as_object()
            .ok_or_else(|| "Browser identity origin must be an object".to_string())?;
        let origin = required_string(origin_object, "origin")?;
        let local_storage = origin_object
            .get("localStorage")
            .and_then(Value::as_array)
            .ok_or_else(|| "Browser identity localStorage must be an array".to_string())?;
        for item in local_storage {
            let item_object = item.as_object().ok_or_else(|| {
                "Browser identity localStorage item must be an object".to_string()
            })?;
            let name = required_string(item_object, "name")?;
            if !item_object.get("value").is_some_and(Value::is_string) {
                return Err("Browser identity localStorage value must be a string".to_string());
            }
            entities.insert(
                encoded_key("local", &[origin, name]),
                json!({ "origin": origin, "item": item }),
            );
        }

        let indexed_db = origin_object
            .get("indexedDB")
            .map(|value| {
                value
                    .as_array()
                    .ok_or_else(|| "Browser identity indexedDB must be an array".to_string())
            })
            .transpose()?
            .cloned()
            .unwrap_or_default();
        for database in indexed_db {
            let database_object = database.as_object().ok_or_else(|| {
                "Browser identity IndexedDB database must be an object".to_string()
            })?;
            let database_name = required_string(database_object, "name")?;
            let stores = database_object
                .get("stores")
                .and_then(Value::as_array)
                .ok_or_else(|| "Browser identity IndexedDB stores must be an array".to_string())?;
            entities.insert(
                encoded_key("idb-db", &[origin, database_name]),
                json!({
                    "origin": origin,
                    "database": object_without(database_object, "stores"),
                }),
            );
            for store in stores {
                let store_object = store.as_object().ok_or_else(|| {
                    "Browser identity IndexedDB store must be an object".to_string()
                })?;
                let store_name = required_string(store_object, "name")?;
                let records = store_object
                    .get("records")
                    .and_then(Value::as_array)
                    .ok_or_else(|| {
                        "Browser identity IndexedDB records must be an array".to_string()
                    })?;
                entities.insert(
                    encoded_key("idb-store", &[origin, database_name, store_name]),
                    json!({
                        "origin": origin,
                        "databaseName": database_name,
                        "store": object_without(store_object, "records"),
                    }),
                );
                for record in records {
                    let identity = record_identity(store_object, record)?;
                    entities.insert(
                        encoded_key(
                            "idb-record",
                            &[origin, database_name, store_name, &identity],
                        ),
                        json!({
                            "origin": origin,
                            "databaseName": database_name,
                            "storeName": store_name,
                            "record": record,
                        }),
                    );
                }
            }
        }
    }
    Ok(entities)
}

fn wrapped_string<'a>(value: &'a Value, field: &str) -> Result<&'a str, String> {
    value
        .as_object()
        .and_then(|object| object.get(field))
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Browser identity entity is missing {field}"))
}

fn wrapped_value<'a>(value: &'a Value, field: &str) -> Result<&'a Value, String> {
    value
        .as_object()
        .and_then(|object| object.get(field))
        .ok_or_else(|| format!("Browser identity entity is missing {field}"))
}

fn origin_delete_key(origin: &str) -> String {
    encoded_key("origin-delete", &[origin])
}

fn entity_origin(value: &Value) -> Option<&str> {
    value
        .as_object()
        .and_then(|object| object.get("origin"))
        .and_then(Value::as_str)
}

fn rebuild_state(entities: &BTreeMap<String, Value>) -> Result<Value, String> {
    let mut cookies = Vec::new();
    let mut local_by_origin: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut db_meta: BTreeMap<(String, String), Value> = BTreeMap::new();
    let mut store_meta: BTreeMap<(String, String, String), Value> = BTreeMap::new();
    let mut records: BTreeMap<(String, String, String), Vec<Value>> = BTreeMap::new();

    for (key, value) in entities {
        if key.starts_with("cookie:") {
            cookies.push(value.clone());
        } else if key.starts_with("local:") {
            local_by_origin
                .entry(wrapped_string(value, "origin")?.to_string())
                .or_default()
                .push(wrapped_value(value, "item")?.clone());
        } else if key.starts_with("idb-db:") {
            let origin = wrapped_string(value, "origin")?.to_string();
            let database = wrapped_value(value, "database")?.clone();
            let name = database
                .as_object()
                .ok_or_else(|| "Browser identity database metadata must be an object".to_string())
                .and_then(|object| required_string(object, "name").map(str::to_string))?;
            db_meta.insert((origin, name), database);
        } else if key.starts_with("idb-store:") {
            let origin = wrapped_string(value, "origin")?.to_string();
            let database_name = wrapped_string(value, "databaseName")?.to_string();
            let store = wrapped_value(value, "store")?.clone();
            let store_name = store
                .as_object()
                .ok_or_else(|| "Browser identity store metadata must be an object".to_string())
                .and_then(|object| required_string(object, "name").map(str::to_string))?;
            store_meta.insert((origin, database_name, store_name), store);
        } else if key.starts_with("idb-record:") {
            records
                .entry((
                    wrapped_string(value, "origin")?.to_string(),
                    wrapped_string(value, "databaseName")?.to_string(),
                    wrapped_string(value, "storeName")?.to_string(),
                ))
                .or_default()
                .push(wrapped_value(value, "record")?.clone());
        }
    }

    let mut origin_names = BTreeSet::new();
    origin_names.extend(local_by_origin.keys().cloned());
    origin_names.extend(db_meta.keys().map(|(origin, _)| origin.clone()));
    let mut origins = Vec::new();
    for origin in origin_names {
        let mut databases = Vec::new();
        for ((db_origin, db_name), db_value) in &db_meta {
            if db_origin != &origin {
                continue;
            }
            let mut database = db_value.as_object().cloned().ok_or_else(|| {
                "Browser identity database metadata must be an object".to_string()
            })?;
            let mut stores = Vec::new();
            for ((store_origin, store_db_name, store_name), store_value) in &store_meta {
                if store_origin != &origin || store_db_name != db_name {
                    continue;
                }
                let mut store = store_value.as_object().cloned().ok_or_else(|| {
                    "Browser identity store metadata must be an object".to_string()
                })?;
                store.insert(
                    "records".to_string(),
                    Value::Array(
                        records
                            .get(&(origin.clone(), db_name.clone(), store_name.clone()))
                            .cloned()
                            .unwrap_or_default(),
                    ),
                );
                stores.push(Value::Object(store));
            }
            database.insert("stores".to_string(), Value::Array(stores));
            databases.push(Value::Object(database));
        }
        origins.push(json!({
            "origin": origin,
            "localStorage": local_by_origin.remove(&origin).unwrap_or_default(),
            "indexedDB": databases,
        }));
    }
    Ok(json!({ "cookies": cookies, "origins": origins }))
}

fn identity_root() -> Result<PathBuf, String> {
    let root = crate::app_dirs::agenteam_data_dir()
        .ok_or_else(|| "Cannot determine AgenTeam data directory".to_string())?;
    fs::create_dir_all(&root)
        .map_err(|_| "Cannot create Browser Identity Store root".to_string())?;
    let metadata = fs::symlink_metadata(&root)
        .map_err(|_| "Cannot inspect Browser Identity Store root".to_string())?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("Browser Identity Store root is not a trusted directory".to_string());
    }
    let canonical_root = fs::canonicalize(&root)
        .map_err(|_| "Cannot resolve Browser Identity Store root".to_string())?;
    if !crate::qa_sandbox::is_qa_sandbox() {
        let home = crate::app_dirs::user_home_dir()
            .ok_or_else(|| "Cannot determine user home".to_string())?;
        let canonical_home =
            fs::canonicalize(home).map_err(|_| "Cannot resolve user home".to_string())?;
        if !canonical_root.starts_with(canonical_home) {
            return Err("Browser Identity Store root escapes the user home".to_string());
        }
    }
    Ok(root)
}

fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err("Browser Identity Store target is not a regular file".to_string())
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Cannot inspect Browser Identity Store target".to_string()),
    }
}

fn synced_atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    reject_symlink(path)?;
    let temp = path.with_extension(format!("json.tmp-{}", uuid::Uuid::new_v4().simple()));
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temp)
            .map_err(|_| "Cannot create Browser Identity Store temp file".to_string())?
    };
    #[cfg(not(unix))]
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)
        .map_err(|_| "Cannot create Browser Identity Store temp file".to_string())?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Cannot persist Browser Identity Store: {error}"));
    }
    drop(file);
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("Cannot commit Browser Identity Store: {error}"));
    }
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "Cannot sync Browser Identity Store directory".to_string())?;
    }
    Ok(())
}

fn quarantine(path: &Path) {
    let quarantine =
        path.with_extension(format!("json.quarantine-{}", uuid::Uuid::new_v4().simple()));
    let _ = fs::rename(path, quarantine);
}

fn load_store() -> Result<(PathBuf, StoredIdentity), String> {
    let root = identity_root()?;
    let path = root.join(IDENTITY_FILE_NAME);
    let stored = load_store_from_path(&path, secret_store())?;
    Ok((path, stored))
}

fn load_store_from_path(
    path: &Path,
    store: Option<&dyn SecretStore>,
) -> Result<StoredIdentity, String> {
    let mut current_corrupt = false;
    reject_symlink(path)?;
    if path.exists() {
        let bytes =
            fs::read(path).map_err(|_| "Cannot read Browser Identity Store".to_string())?;
        if let Ok(envelope) = serde_json::from_slice::<EncryptedIdentityEnvelope>(&bytes) {
            if let Some(secret_store) = store {
                if let Ok(master_key) = load_or_create_master_key(secret_store) {
                    if let Ok(plaintext) = open_envelope(&envelope, &master_key) {
                        if let Ok((stored, migrated)) = decode_store(&plaintext) {
                            if migrated {
                                persist_store_to_path(path, &stored, store)?;
                            }
                            return Ok(stored);
                        }
                    }
                }
            }
            quarantine(path);
            current_corrupt = true;
        } else if let Ok((stored, migrated)) = decode_store(&bytes) {
            if migrated || store.is_some() {
                // Smoothly upgrade legacy plaintext store to an encrypted envelope.
                let _ = persist_store_to_path(path, &stored, store);
            }
            return Ok(stored);
        } else {
            quarantine(path);
            current_corrupt = true;
        }
    }

    let mut stored = empty_store();
    if current_corrupt {
        stored.recovery = Some("corrupt-current".to_string());
    }
    persist_store_to_path(path, &stored, store)?;
    Ok(stored)
}

fn persist_store(path: &Path, stored: &StoredIdentity) -> Result<(), String> {
    persist_store_to_path(path, stored, secret_store())
}

fn persist_store_to_path(
    path: &Path,
    stored: &StoredIdentity,
    store: Option<&dyn SecretStore>,
) -> Result<(), String> {
    let plaintext = Zeroizing::new(
        serde_json::to_vec(stored)
            .map_err(|_| "Cannot serialize Browser Identity Store".to_string())?,
    );
    if let Some(secret_store) = store {
        match load_or_create_master_key(secret_store)
            .and_then(|key| seal_envelope(&plaintext, &key))
        {
            Ok(sealed) => return synced_atomic_write(path, &sealed),
            Err(_) => {
                crate::ulog_warn!(
                    "[browser-identity-store] secret store unavailable; falling back to 0600 file persistence"
                );
            }
        }
    }
    synced_atomic_write(path, &plaintext)
}

fn store_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub fn read_identity() -> Result<IdentitySnapshot, String> {
    let _guard = store_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (_, stored) = load_store()?;
    Ok(IdentitySnapshot {
        revision: stored.revision,
        state: stored.state,
        recovery: stored.recovery,
    })
}

fn merge_checkpoint(
    mut stored: StoredIdentity,
    base_revision: u64,
    base_state: &Value,
    observed_base_state: &Value,
    proposed_state: &Value,
) -> Result<(StoredIdentity, usize, bool), String> {
    if base_revision > stored.revision {
        return Err("Browser identity base revision is from the future".to_string());
    }
    let base = flatten_state(base_state)?;
    let observed_base = flatten_state(observed_base_state)?;
    let proposed = flatten_state(proposed_state)?;
    let mut current = flatten_state(&stored.state)?;
    if base_revision == stored.revision && base != current {
        return Err("Browser identity base does not match its revision".to_string());
    }

    let changed_keys = observed_base
        .keys()
        .chain(proposed.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter(|key| observed_base.get(*key) != proposed.get(*key))
        .cloned()
        .collect::<Vec<_>>();
    if changed_keys.is_empty() {
        return Ok((stored, 0, false));
    }

    let next_revision = stored.revision.saturating_add(1);
    let mut conflict_count = 0;
    let mut applied = false;
    for key in changed_keys {
        let direct_conflict = stored
            .key_revisions
            .get(&key)
            .is_some_and(|revision| *revision > base_revision);
        let legacy_conflict = legacy_cookie_fence(&key)
            .and_then(|key| stored.key_revisions.get(&key))
            .is_some_and(|revision| *revision > base_revision);
        let origin_conflict = proposed
            .get(&key)
            .or_else(|| observed_base.get(&key))
            .and_then(entity_origin)
            .and_then(|origin| stored.key_revisions.get(&origin_delete_key(origin)))
            .is_some_and(|revision| *revision > base_revision);
        if direct_conflict || legacy_conflict || origin_conflict {
            conflict_count += 1;
            continue;
        }
        if let Some(value) = proposed.get(&key) {
            current.insert(key.clone(), value.clone());
        } else {
            current.remove(&key);
        }
        stored.key_revisions.insert(key, next_revision);
        applied = true;
    }
    if applied {
        stored.revision = next_revision;
        stored.state = rebuild_state(&current)?;
    }
    Ok((stored, conflict_count, applied))
}

pub fn checkpoint_identity(
    base_revision: u64,
    base_state: &Value,
    observed_base_state: &Value,
    proposed_state: &Value,
) -> Result<IdentityCheckpoint, String> {
    let _guard = store_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let (path, stored) = load_store()?;
    let (stored, conflict_count, applied) = merge_checkpoint(
        stored,
        base_revision,
        base_state,
        observed_base_state,
        proposed_state,
    )?;
    if applied {
        persist_store(&path, &stored)?;
    }
    Ok(IdentityCheckpoint {
        revision: stored.revision,
        state: stored.state,
        conflict_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn partitioned_state() -> Value {
        json!({"cookies": [
            {"name":"sid", "value":"plain", "domain":"example.test", "path":"/"},
            {"name":"sid", "value":"a", "domain":"example.test", "path":"/", "partitionKey":"https://a.test"},
            {"name":"sid", "value":"b", "domain":"example.test", "path":"/", "partitionKey":"https://b.test"},
            {"name":"sid", "value":"a-same-site", "domain":"example.test", "path":"/", "partitionKey":"https://a.test", "_crHasCrossSiteAncestor":false}
        ], "origins":[]})
    }

    #[test]
    fn cookie_partitions_and_ancestor_bits_are_independent_cas_entities() {
        let initial = partitioned_state();
        let (stored, conflicts, _) =
            merge_checkpoint(empty_store(), 0, &empty_state(), &empty_state(), &initial).unwrap();
        assert_eq!(stored.state["cookies"].as_array().unwrap().len(), 4);
        assert_eq!(conflicts, 0);
        let mut changed_a = initial.clone();
        changed_a["cookies"][1]["value"] = json!("updated-a");
        let (stored, conflicts, _) =
            merge_checkpoint(stored, 1, &initial, &initial, &changed_a).unwrap();
        assert_eq!(conflicts, 0);
        let mut deleted_b = initial.clone();
        deleted_b["cookies"].as_array_mut().unwrap().remove(2);
        let (stored, conflicts, _) =
            merge_checkpoint(stored, 1, &initial, &initial, &deleted_b).unwrap();
        assert_eq!(conflicts, 0);
        assert_eq!(stored.state["cookies"].as_array().unwrap().len(), 3);
        assert!(stored.state["cookies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["value"] == "updated-a"));
        let (_, conflicts, applied) =
            merge_checkpoint(stored, 1, &initial, &initial, &changed_a).unwrap();
        assert_eq!(conflicts, 1);
        assert!(!applied);
    }

    #[test]
    fn legacy_cookie_revision_and_deletion_fences_survive_upgrade() {
        let legacy_key = encoded_key("cookie", &["sid", "example.test", "/"]);
        for state in [empty_state(), partitioned_state()] {
            let legacy = json!({
                "schemaVersion": 1, "revision": 7, "state": state,
                "keyRevisions": {legacy_key.clone(): 7, "origin-delete:existing": 4}
            });
            let (stored, migrated) = decode_store(&serde_json::to_vec(&legacy).unwrap()).unwrap();
            assert!(migrated);
            assert_eq!(stored.schema_version, 2);
            assert_eq!(stored.revision, 7);
            assert_eq!(stored.state, state);
            assert_eq!(stored.key_revisions["origin-delete:existing"], 4);
            let mut proposal = partitioned_state();
            for cookie in proposal["cookies"].as_array_mut().unwrap() {
                cookie["value"] = json!("stale");
            }
            let (_, conflicts, applied) =
                merge_checkpoint(stored.clone(), 6, &empty_state(), &empty_state(), &proposal)
                    .unwrap();
            assert_eq!(conflicts, 4);
            assert!(!applied);
            let (decoded, migrated) = decode_store(&serde_json::to_vec(&stored).unwrap()).unwrap();
            assert!(!migrated);
            assert_eq!(decoded.key_revisions, stored.key_revisions);
        }
    }

    #[test]
    fn upgraded_family_fences_do_not_conflict_with_new_independent_partition_writes() {
        let key = encoded_key("cookie", &["sid", "example.test", "/"]);
        let legacy =
            json!({"schemaVersion":1, "revision":7, "state":empty_state(), "keyRevisions":{key:7}});
        let (stored, _) = decode_store(&serde_json::to_vec(&legacy).unwrap()).unwrap();
        let cookies = partitioned_state();
        let a = json!({"cookies":[cookies["cookies"][1]], "origins":[]});
        let b = json!({"cookies":[cookies["cookies"][2]], "origins":[]});
        let (stored, conflicts, _) =
            merge_checkpoint(stored, 7, &empty_state(), &empty_state(), &a).unwrap();
        assert_eq!(conflicts, 0);
        let (stored, conflicts, _) =
            merge_checkpoint(stored, 7, &empty_state(), &empty_state(), &b).unwrap();
        assert_eq!(conflicts, 0);
        assert_eq!(stored.state["cookies"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn partition_restore_default_and_explicit_ancestor_have_the_same_key() {
        let state = partitioned_state();
        let mut cookie = state["cookies"][1].clone();
        let implicit = cookie_key(cookie.as_object().unwrap()).unwrap();
        cookie["_crHasCrossSiteAncestor"] = json!(true);
        assert_eq!(implicit, cookie_key(cookie.as_object().unwrap()).unwrap());
        cookie["_crHasCrossSiteAncestor"] = json!(false);
        assert_ne!(implicit, cookie_key(cookie.as_object().unwrap()).unwrap());
    }

    fn state(cookie: Option<&str>, local: Option<(&str, &str)>) -> Value {
        json!({
            "cookies": cookie.map(|value| vec![json!({
                "name": "sid", "value": value, "domain": ".example.com", "path": "/",
                "expires": -1, "httpOnly": true, "secure": true, "sameSite": "Lax"
            })]).unwrap_or_default(),
            "origins": local.map(|(name, value)| vec![json!({
                "origin": "https://example.org",
                "localStorage": [{ "name": name, "value": value }],
                "indexedDB": []
            })]).unwrap_or_default()
        })
    }

    #[test]
    fn entity_merge_preserves_unrelated_session_changes() {
        let base = state(None, None);
        let cookie = state(Some("a"), None);
        let local = state(None, Some(("token", "b")));
        let mut current = flatten_state(&base).unwrap();
        for (key, value) in flatten_state(&cookie).unwrap() {
            current.insert(key, value);
        }
        for (key, value) in flatten_state(&local).unwrap() {
            current.insert(key, value);
        }
        let rebuilt = rebuild_state(&current).unwrap();
        assert_eq!(flatten_state(&rebuilt).unwrap(), current);
    }

    #[test]
    fn indexed_db_records_have_independent_keys() {
        let state = json!({
            "cookies": [],
            "origins": [{
                "origin": "https://idb.example",
                "localStorage": [],
                "indexedDB": [{
                    "name": "auth", "version": 1,
                    "stores": [{
                        "name": "tokens", "keyPath": "id", "autoIncrement": false, "indexes": [],
                        "records": [
                            { "value": { "id": "a", "token": "one" } },
                            { "value": { "id": "b", "token": "two" } }
                        ]
                    }]
                }]
            }]
        });
        let flat = flatten_state(&state).unwrap();
        assert_eq!(
            flat.keys()
                .filter(|key| key.starts_with("idb-record:"))
                .count(),
            2
        );
        assert_eq!(flatten_state(&rebuild_state(&flat).unwrap()).unwrap(), flat);
    }

    #[test]
    fn indexed_db_compound_and_encoded_inline_keys_ignore_non_key_updates() {
        let compound_store = json!({
            "keyPathArray": ["tenant", "identity.id"]
        });
        let compound_store = compound_store.as_object().unwrap();
        let before = json!({
            "value": { "tenant": "a", "identity": { "id": 7 }, "token": "old" }
        });
        let after = json!({
            "value": { "tenant": "a", "identity": { "id": 7 }, "token": "new" }
        });
        assert_eq!(
            record_identity(compound_store, &before).unwrap(),
            record_identity(compound_store, &after).unwrap(),
        );

        let encoded_store = json!({ "keyPath": "id" });
        let encoded_store = encoded_store.as_object().unwrap();
        let encoded_before = json!({
            "valueEncoded": { "o": [
                { "k": "id", "v": { "d": "2026-08-22T00:00:00.000Z" } },
                { "k": "token", "v": "old" }
            ], "id": 1 }
        });
        let encoded_after = json!({
            "valueEncoded": { "o": [
                { "k": "id", "v": { "d": "2026-08-22T00:00:00.000Z" } },
                { "k": "token", "v": "new" }
            ], "id": 1 }
        });
        assert_eq!(
            record_identity(encoded_store, &encoded_before).unwrap(),
            record_identity(encoded_store, &encoded_after).unwrap(),
        );
    }

    #[test]
    fn newer_key_revision_blocks_stale_delete() {
        let base_state = state(Some("old"), None);
        let newer_state = state(Some("new"), None);
        let key = flatten_state(&base_state)
            .unwrap()
            .into_keys()
            .next()
            .unwrap();
        let stored = StoredIdentity {
            schema_version: 1,
            revision: 3,
            state: newer_state.clone(),
            key_revisions: BTreeMap::from([(key, 3)]),
            recovery: None,
        };
        let (merged, conflicts, applied) =
            merge_checkpoint(stored, 1, &base_state, &base_state, &state(None, None)).unwrap();
        assert_eq!(conflicts, 1);
        assert!(!applied);
        assert_eq!(merged.state, newer_state);
    }

    #[test]
    fn rejected_context_value_is_not_replayed_when_the_context_is_unchanged() {
        let original = state(Some("original"), None);
        let stale_context = state(Some("stale"), None);
        let winning_store = state(Some("winner"), None);
        let key = flatten_state(&winning_store)
            .unwrap()
            .into_keys()
            .next()
            .unwrap();
        let stored = StoredIdentity {
            schema_version: 1,
            revision: 2,
            state: winning_store.clone(),
            key_revisions: BTreeMap::from([(key, 2)]),
            recovery: None,
        };

        let (after_conflict, conflicts, applied) =
            merge_checkpoint(stored, 1, &original, &original, &stale_context).unwrap();
        assert_eq!(conflicts, 1);
        assert!(!applied);

        let (after_unchanged, conflicts, applied) = merge_checkpoint(
            after_conflict,
            2,
            &winning_store,
            &stale_context,
            &stale_context,
        )
        .unwrap();
        assert_eq!(conflicts, 0);
        assert!(!applied);
        assert_eq!(after_unchanged.state, winning_store);
    }

    #[test]
    fn stale_sessions_merge_different_entities() {
        let base_state = state(None, None);
        let first = state(Some("cookie"), None);
        let initial = StoredIdentity {
            schema_version: 1,
            revision: 0,
            state: base_state.clone(),
            key_revisions: BTreeMap::new(),
            recovery: None,
        };
        let (after_first, conflicts, applied) =
            merge_checkpoint(initial, 0, &base_state, &base_state, &first).unwrap();
        assert_eq!(conflicts, 0);
        assert!(applied);

        let second = state(None, Some(("token", "local")));
        let (after_second, conflicts, applied) =
            merge_checkpoint(after_first, 0, &base_state, &base_state, &second).unwrap();
        assert_eq!(conflicts, 0);
        assert!(applied);
        let entities = flatten_state(&after_second.state).unwrap();
        assert_eq!(
            entities
                .keys()
                .filter(|key| key.starts_with("cookie:"))
                .count(),
            1
        );
        assert_eq!(
            entities
                .keys()
                .filter(|key| key.starts_with("local:"))
                .count(),
            1
        );
    }

    #[test]
    fn persist_and_load_encrypts_cookies_on_disk_and_round_trips() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(IDENTITY_FILE_NAME);
        let vault = test_vault::MemorySecretStore::new();
        let stored = StoredIdentity {
            schema_version: IDENTITY_SCHEMA_VERSION,
            revision: 4,
            state: state(Some("super-secret-cookie-value"), Some(("auth", "jwt-secret"))),
            key_revisions: BTreeMap::new(),
            recovery: None,
        };

        persist_store_to_path(&path, &stored, Some(&vault)).unwrap();

        let disk_raw = fs::read_to_string(&path).unwrap();
        assert!(!disk_raw.contains("super-secret-cookie-value"));
        assert!(!disk_raw.contains("jwt-secret"));
        assert!(disk_raw.contains("envelopeVersion"));

        let restored = load_store_from_path(&path, Some(&vault)).unwrap();
        assert_eq!(restored.revision, 4);
        assert_eq!(restored.state, stored.state);
    }

    #[test]
    fn load_store_migrates_legacy_plaintext_file_to_encrypted_envelope() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(IDENTITY_FILE_NAME);
        let vault = test_vault::MemorySecretStore::new();
        let legacy = StoredIdentity {
            schema_version: IDENTITY_SCHEMA_VERSION,
            revision: 2,
            state: state(Some("legacy-cookie-secret"), None),
            key_revisions: BTreeMap::new(),
            recovery: None,
        };
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let restored = load_store_from_path(&path, Some(&vault)).unwrap();
        assert_eq!(restored.revision, 2);
        assert_eq!(restored.state, legacy.state);

        let disk_after = fs::read_to_string(&path).unwrap();
        assert!(!disk_after.contains("legacy-cookie-secret"));
        assert!(disk_after.contains("envelopeVersion"));
    }

    #[test]
    fn tampered_encrypted_envelope_is_rejected_and_quarantined() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(IDENTITY_FILE_NAME);
        let vault = test_vault::MemorySecretStore::new();
        let stored = StoredIdentity {
            schema_version: IDENTITY_SCHEMA_VERSION,
            revision: 1,
            state: state(Some("cookie-val"), None),
            key_revisions: BTreeMap::new(),
            recovery: None,
        };
        persist_store_to_path(&path, &stored, Some(&vault)).unwrap();

        let mut env: EncryptedIdentityEnvelope =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        env.tag = BASE64_STD.encode([0u8; 32]);
        fs::write(&path, serde_json::to_vec(&env).unwrap()).unwrap();

        let recovered = load_store_from_path(&path, Some(&vault)).unwrap();
        assert_eq!(recovered.revision, 0);
        assert_eq!(recovered.recovery.as_deref(), Some("corrupt-current"));
        assert!(temp
            .path()
            .read_dir()
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().contains("quarantine-")));
    }
}
