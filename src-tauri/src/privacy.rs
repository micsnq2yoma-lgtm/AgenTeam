//! The readable projection is also the only model-facing representation.
use regex::Regex;
use ring::{aead, hmac, rand::{SecureRandom, SystemRandom}};
use std::{collections::HashMap, sync::{LazyLock, Mutex}};
use zeroize::Zeroizing;

fn valid_number(s: &str) -> bool {
    let d: Vec<_> = s.bytes().filter(|b| !matches!(b, b' '|b'-')).collect();
    if d.len() == 18 && d[..17].iter().all(u8::is_ascii_digit) {
        let weights = [7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2];
        let sum: usize = d.iter().zip(weights).map(|(&b,w)| (b-b'0') as usize*w).sum();
        if b"10X98765432"[sum%11] == d[17].to_ascii_uppercase() { return true; }
    }
    if !(13..=19).contains(&d.len()) || !d.iter().all(u8::is_ascii_digit) { return false; }
    d.iter().rev().enumerate().map(|(i,&b)| {
        let n = (b-b'0') as usize * (1+i%2);
        if n>9 { n-9 } else { n }
    }).sum::<usize>() % 10 == 0
}

static HARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?is)-----BEGIN [^-\n]*PRIVATE KEY-----.*?(?:-----END [^-\n]*PRIVATE KEY-----|\z)|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w.-]{6,}|bearer\s+[^\s"',;]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|passwd|pwd|密码|api[_-]?key|access[_-]?token|secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)"#
).unwrap());
static NUMBERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)[0-9]{17}x|[0-9]{13,19}|(?:[0-9]{4}[ -]){3}[0-9]{1,7}"
).unwrap());

static CREDENTIAL_HITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static VERIFIED_NUMBER_HITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub(crate) fn vault_status() -> (bool, bool, u64) {
    use std::sync::atomic::Ordering;
    let protected = read_device_secret()
        .map(|secret| secret.is_some_and(|bytes| Zeroizing::new(bytes).len() != 32))
        .unwrap_or(true);
    let locked = protected && SESSION.lock().map_or(true,|g| g.is_none());
    (protected, locked, CREDENTIAL_HITS.load(Ordering::Relaxed).saturating_add(VERIFIED_NUMBER_HITS.load(Ordering::Relaxed)))
}

pub(crate) fn hard(input: &str) -> String {
    use std::sync::atomic::Ordering;

    let clean = HARD.replace_all(input, |_: &regex::Captures<'_>| {
        CREDENTIAL_HITS.fetch_add(1,Ordering::Relaxed);
        "[凭据]"
    });
    NUMBERS.replace_all(&clean, |c: &regex::Captures<'_>| {
        if valid_number(&c[0]) {
            VERIFIED_NUMBER_HITS.fetch_add(1,Ordering::Relaxed);
            "[证件或卡号]".to_owned()
        } else { c[0].to_owned() }
    }).into_owned()
}

static FIELDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)(?P<email>[\w.+-]+@[\w.-]+\.[a-z]{2,})|(?P<phone>(?:\+?86[ -]?)?1[3-9][0-9]{9})|(?P<address>(?:地址|address)\s*[:：=]\s*[^\n,，;]+)|(?:姓名\s*[:：=]|\bname\s*[:：])\s*[^\n,，;]+"
).unwrap());

fn mask(clean: &str) -> (String, HashMap<String,String>) {
    let mut map = HashMap::new();
    let mut counts = HashMap::new();
    let text = FIELDS.replace_all(clean, |c: &regex::Captures<'_>| {
        let label = if c.name("phone").is_some() { "手机号" }
            else if c.name("email").is_some() { "邮箱" }
            else if c.name("address").is_some() { "地址" } else { "姓名" };
        map.entry(c[0].to_owned()).or_insert_with(|| {
            let n = counts.entry(label).or_insert(0);
            *n += 1;
            format!("[{label}#{n}]")
        }).clone()
    });
    (text.into_owned(),map)
}
pub(crate) fn project(input: &str) -> String { mask(&hard(input)).0 }

pub(crate) fn safe_bytes(bytes: &[u8]) -> bool {
    use std::io::{Cursor, Read};
    fn clean(bytes: &[u8]) -> bool {
        let text = String::from_utf8_lossy(bytes);
        if HARD.is_match(&text) || FIELDS.is_match(&text)
            || NUMBERS.find_iter(&text).any(|m| valid_number(m.as_str())) { return false; }
        if bytes.windows(4).any(|v| v[1]==0 && v[3]==0 && v[0].is_ascii_alphanumeric() && v[2].is_ascii_alphanumeric()) {
            let compact = text.replace('\0',"");
            return project(&compact) == compact;
        }
        true
    }
    if !bytes.starts_with(b"PK\x03\x04") { return clean(bytes); }
    // Inspect Office/ODF/EPUB members before the converter receives a file.
    // Bound actual decompressed bytes as well as the advertised sizes.
    let Ok(mut zip) = zip::ZipArchive::new(Cursor::new(bytes)) else { return false; };
    if zip.len()>4096 { return false; }
    let mut remaining = 128u64*1024*1024;
    for i in 0..zip.len() {
        let Ok(file) = zip.by_index(i) else { return false; };
        if file.size()>remaining || !clean(file.name().as_bytes()) { return false; }
        let mut buf = Vec::new();
        if file.take(remaining+1).read_to_end(&mut buf).is_err()
            || buf.len() as u64>remaining || !clean(&buf) { return false; }
        if buf.starts_with(b"<?xml") || buf.starts_with(b"<") {
            static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
            let text = String::from_utf8_lossy(&buf);
            if !clean(TAG.replace_all(&text,"").as_bytes()) { return false; }
        }
        remaining -= buf.len() as u64;
    }
    true
}

pub(crate) struct OutboundMemoryGate;
impl OutboundMemoryGate {
    pub(crate) fn record(id: &str) -> bool {
        let Some(records) = crate::record::get_record_store() else { return cfg!(test); };
        let Some(root) = records.root_dir().parent() else { return false; };
        crate::knowledge::store::KnowledgeStore::new(root.to_owned()).allows_record(id).unwrap_or(false)
    }

    pub(crate) fn query<T: AsRef<str>>(parts: &[T]) -> Option<String> {
        let mut queries = Vec::new();
        for part in parts {
            let s = part.as_ref().trim();
            if hard(s) != s || s.contains("[凭据]") || s.contains("[证件或卡号]") { return None; }
            if !s.is_empty() { queries.push(project(s)); }
        }
        Some(queries.join("\n"))
    }
    pub(crate) fn json(mut data: serde_json::Value) -> serde_json::Value {
        use serde_json::Value::*;
        match &mut data {
            String(s) => *s = project(s),
            Array(items) => for v in items { *v = Self::json(v.take()); },
            Object(obj) => for v in obj.values_mut() { *v = Self::json(v.take()); },
            _ => {}
        }
        data
    }
}

type Key = Zeroizing<[u8;32]>;
fn derive(pass: &str, salt: &[u8]) -> Option<Key> {
    let mut key = Zeroizing::new([0;32]);
    argon2::Argon2::default().hash_password_into(pass.as_bytes(), salt, &mut *key).ok()?;
    Some(key)
}
fn cipher(key: &Key, source: &str) -> Option<aead::LessSafeKey> {
    let domain = hmac::Key::new(hmac::HMAC_SHA256, &**key);
    let subkey = hmac::sign(&domain, format!("memory/raw/v1/{source}").as_bytes());
    Some(aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM,subkey.as_ref()).ok()?))
}
fn seal(key: &Key, source: &str, rev: &str, input: &[u8]) -> Option<Vec<u8>> {
    let mut nonce = [0;12];
    SystemRandom::new().fill(&mut nonce).ok()?;
    let mut body = input.to_vec();
    cipher(key,source)?.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::from(format!("{source}:{rev}").as_bytes()),&mut body).ok()?;
    let mut out = nonce.to_vec();
    out.extend(body);
    Some(out)
}
fn open(key: &Key, source: &str, rev: &str, bytes: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let nonce = aead::Nonce::try_assume_unique_for_key(bytes.get(..12)?).ok()?;
    let mut body = Zeroizing::new(bytes[12..].to_vec());
    let len = cipher(key,source)?.open_in_place(nonce,
        aead::Aad::from(format!("{source}:{rev}").as_bytes()),&mut body).ok()?.len();
    body.truncate(len);
    Some(body)
}

static SESSION: Mutex<Option<Key>> = Mutex::new(None);

// A 32-byte keyring value is the initial device key. Opting in replaces it
// with a salt and an authenticated envelope. A locked envelope is never
// treated as a missing key and cannot silently fall back to device mode.
fn wrap(key: &Key, pass: &str) -> Option<Vec<u8>> {
    let mut salt = [0;16];
    SystemRandom::new().fill(&mut salt).ok()?;
    let mut out = salt.to_vec();
    out.extend(seal(&derive(pass,&salt)?, "master","v1",&**key)?);
    Some(out)
}
fn unlock(bytes: &[u8], pass: Option<&str>) -> Option<Key> {
    if bytes.len()==32 { return Some(Zeroizing::new(bytes.try_into().ok()?)); }
    if bytes.len()!=76 { return None; }
    let key = derive(pass?, &bytes[..16])?;
    let secret = open(&key,"master","v1",&bytes[16..])?;
    Some(Zeroizing::new(secret.as_slice().try_into().ok()?))
}
const VAULT_SERVICE: &str = "com.agenteam.memory.v1";
const VAULT_ACCOUNT: &str = "raw";

// Only an absent credential permits initialization. A failed QA read must
// never fall back to the host keyring or replace an existing envelope.
fn read_device_secret() -> Result<Option<Vec<u8>>, ()> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return crate::qa_sandbox::vault_get_bytes(VAULT_SERVICE, VAULT_ACCOUNT).map_err(|_| ());
    }
    #[cfg(test)]
    return TEST_CREDENTIAL.with(|slot| Ok(Some(slot.borrow().clone())));
    #[cfg(not(test))]
    match keyring::Entry::new(VAULT_SERVICE, VAULT_ACCOUNT).map_err(|_| ())?.get_secret() {
        Ok(bytes) => Ok(Some(bytes)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(()),
    }
}

fn write_device_secret(bytes: &[u8]) -> Option<()> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return crate::qa_sandbox::vault_set_bytes(VAULT_SERVICE, VAULT_ACCOUNT, bytes).ok();
    }
    #[cfg(test)]
    return TEST_CREDENTIAL.with(|slot| { slot.replace(bytes.to_vec()); Some(()) });
    #[cfg(not(test))]
    keyring::Entry::new(VAULT_SERVICE, VAULT_ACCOUNT).ok()?.set_secret(bytes).ok()
}

fn device_key(password: Option<&str>) -> Option<Key> {
    let key = match read_device_secret().ok()? {
        Some(bytes) => {
            let bytes = Zeroizing::new(bytes);
            if bytes.len()!=32 || password.is_none() { return unlock(&bytes,password); }
            unlock(&bytes,None)?
        }
        None => {
            let mut key = Zeroizing::new([0;32]);
            SystemRandom::new().fill(&mut *key).ok()?;
            key
        }
    };
    if let Some(pass) = password {
        write_device_secret(&wrap(&key,pass)?)?;
    } else {
        write_device_secret(&*key)?;
    }
    Some(key)
}
#[cfg(test)]
thread_local! {
    static TEST_CREDENTIAL: std::cell::RefCell<Vec<u8>> = std::cell::RefCell::new(vec![5; 32]);
}

#[tauri::command]
pub(crate) fn memory_placeholder_fields(window: tauri::WebviewWindow,
    store: tauri::State<'_,std::sync::Arc<crate::knowledge::store::KnowledgeStore>>,
    feed: String, fields: Vec<String>) -> bool {
    window.label()=="main" && store.set_placeholder_fields(feed,fields).is_ok()
}

#[derive(Debug)]
pub(crate) struct VaultUnavailable;

/// Only Ok(None) authorizes clearing an existing slot. A locked vault or
/// encryption failure must leave the last recoverable ciphertext intact.
pub(crate) fn encrypted(
    input: &str,
    source: &str,
    rev: &str,
    fields: &[String],
    existing_slot: bool,
) -> Result<Option<Vec<u8>>, VaultUnavailable> {
    let clean = hard(input);
    let (_,mut map) = mask(&clean);
    let clean = FIELDS.replace_all(&clean, |c: &regex::Captures<'_>| {
        let kind = ["phone","email","address"].into_iter().find(|n| c.name(n).is_some()).unwrap_or("name");
        if fields.iter().any(|f| f==kind) { map[&c[0]].clone() } else { c[0].to_owned() }
    }).into_owned();
    map.retain(|_,token| !fields.iter().any(|field| match field.as_str() {
        "phone" => token.starts_with("[手机号#"),
        "email" => token.starts_with("[邮箱#"),
        "address" => token.starts_with("[地址#"),
        "name" => token.starts_with("[姓名#"),
        _ => false,
    }));
    // Avoid creating a device credential for ordinary text with no vault slot.
    if map.is_empty() && !existing_slot {
        return Ok(None);
    }
    let guard = SESSION.lock().map_err(|_| VaultUnavailable)?;
    let key = guard.clone().or_else(|| device_key(None)).ok_or(VaultUnavailable)?;
    if map.is_empty() {
        return Ok(None);
    }
    let data = Zeroizing::new(serde_json::to_vec(&(clean, map)).map_err(|_| VaultUnavailable)?);
    seal(&key, source, rev, &data).map(Some).ok_or(VaultUnavailable)
}

#[tauri::command]
pub(crate) fn memory_vault_lock(window: tauri::WebviewWindow, password: Option<String>) -> bool {
    if window.label() != "main" { return false; }
    set_vault_session(password)
}

fn set_vault_session(password: Option<String>) -> bool {
    let Ok(mut guard) = SESSION.lock() else { return false; };
    *guard = None;
    let Some(pass) = password.map(Zeroizing::new) else { return true; };
    if pass.is_empty() { return false; }
    *guard = device_key(Some(&pass));
    guard.is_some()
}

#[tauri::command]
pub(crate) fn memory_vault_read(window: tauri::WebviewWindow,
    store: tauri::State<'_,std::sync::Arc<crate::knowledge::store::KnowledgeStore>>,
    kb: String, source: String, revision: String) -> Option<String> {
    if window.label() != "main" { return None; }
    read_current_raw(&store, &kb, &source, &revision)
}

fn read_current_raw(
    store: &crate::knowledge::store::KnowledgeStore,
    kb: &str,
    source: &str,
    revision: &str,
) -> Option<String> {
    let bytes = store.raw_bytes(kb, source, revision)?;
    let guard = SESSION.lock().ok()?;
    let key = guard.clone().or_else(|| device_key(None))?;
    let body = open(&key,&format!("{kb}/{source}"),revision,&bytes)?;
    let (text,_): (String,HashMap<String,String>) = serde_json::from_slice(&body).ok()?;
    Some(text)
}

#[cfg(test)]
#[path="privacy_tests.rs"]
mod tests;

// Merge a deny ACE with the existing process DACL, preserving all unrelated grants.
// This cannot revoke inherited handles or protect against debug privilege.
#[cfg(windows)]
pub(crate) fn protect_process() {
    use windows_sys::Win32::{Foundation::LocalFree, Security::{*,Authorization::*},
        System::Threading::{GetCurrentProcess,PROCESS_VM_READ}};
    use std::ptr::null_mut;
    // SAFETY: the descriptor owns the old ACL until both API calls finish.
    // The SID buffer and trustee are live throughout SetEntriesInAclW.
    unsafe {
        let process = GetCurrentProcess();
        let mut sid = [0u32; 17];
        let mut len = std::mem::size_of_val(&sid) as u32;
        if CreateWellKnownSid(WinWorldSid,null_mut(),sid.as_mut_ptr().cast(),&mut len)==0 { return; }
        let mut old = null_mut();
        let mut descriptor = null_mut();
        if GetSecurityInfo(process,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,
            null_mut(),null_mut(),&mut old,null_mut(),&mut descriptor)!=0 { return; }
        if !old.is_null() {
            let mut rule: EXPLICIT_ACCESS_W = std::mem::zeroed();
            rule.grfAccessMode = DENY_ACCESS;
            rule.grfAccessPermissions = PROCESS_VM_READ;
            BuildTrusteeWithSidW(&mut rule.Trustee,sid.as_mut_ptr().cast());
            let mut new_acl = null_mut();
            if SetEntriesInAclW(1,&rule,old,&mut new_acl)==0 {
                SetSecurityInfo(process,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,
                    null_mut(),null_mut(),new_acl,null_mut());
                LocalFree(new_acl.cast());
            }
        }
        LocalFree(descriptor);
    }
}
