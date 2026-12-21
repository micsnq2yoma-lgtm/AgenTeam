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
    r#"(?is)-----BEGIN [^-\n]*PRIVATE KEY-----.*?(?:-----END [^-\n]*PRIVATE KEY-----|\z)|(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w.-]{6,}|bearer\s+[^\s"',;]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|passwd|pwd|密码|api[_-]?key|access[_-]?token|secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)"#
).unwrap());
static NUMBERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)[0-9]{17}[0-9x]|[0-9]{13,19}|(?:[0-9]{4}[ -]){3}[0-9]{1,7}"
).unwrap());

pub(crate) fn hard(input: &str) -> String {
    let clean = HARD.replace_all(input, "[凭据]");
    NUMBERS.replace_all(&clean, |c: &regex::Captures<'_>| {
        if valid_number(&c[0]) { "[证件或卡号]".to_owned() } else { c[0].to_owned() }
    }).into_owned()
}

static FIELDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)(?P<email>[\w.+-]+@[\w.-]+\.[a-z]{2,})|(?P<phone>(?:\+?86[ -]?)?1[3-9][0-9]{9})|(?P<address>(?:地址|address)\s*[:：=]\s*[^\n,，;]+)|(?:姓名|name)\s*[:：=]\s*[^\n,，;]+"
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
    let text = String::from_utf8_lossy(bytes);
    project(&text) == text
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

#[cfg(not(test))]
fn device_key() -> Option<Key> {
    let entry = keyring::Entry::new("com.agenteam.memory.v1", "raw").ok()?;
    match entry.get_secret() {
        Ok(bytes) => Some(Zeroizing::new(Zeroizing::new(bytes).as_slice().try_into().ok()?)),
        Err(keyring::Error::NoEntry) => {
            let mut key = Zeroizing::new([0;32]);
            SystemRandom::new().fill(&mut *key).ok()?;
            entry.set_secret(&*key).ok()?;
            Some(key)
        }
        _ => None,
    }
}
#[cfg(test)]
fn device_key() -> Option<Key> { Some(Zeroizing::new([5;32])) }

pub(crate) fn encrypted(input: &str, source: &str, rev: &str) -> Option<Vec<u8>> {
    let clean = hard(input);
    let (_,map) = mask(&clean);
    if map.is_empty() { return None; }
    let data = Zeroizing::new(serde_json::to_vec(&(clean,map)).ok()?);
    let guard = SESSION.lock().ok()?;
    let key = device_key()?;
    let mut output = vec![u8::from(guard.is_some())];
    output.extend(seal(guard.as_ref().unwrap_or(&key), source, rev, &data)?);
    Some(output)
}

#[tauri::command]
pub(crate) fn memory_vault_lock(window: tauri::WebviewWindow, password: Option<String>) -> bool {
    if window.label() != "main" { return false; }
    let Ok(mut guard) = SESSION.lock() else { return false; };
    *guard = None;
    let Some(pass) = password.map(Zeroizing::new) else { return true; };
    if pass.is_empty() { return false; }
    let Some(salt) = device_key() else { return false; };
    *guard = derive(&pass, &*salt);
    guard.is_some()
}

#[tauri::command]
pub(crate) fn memory_vault_read(window: tauri::WebviewWindow,
    store: tauri::State<'_,std::sync::Arc<crate::knowledge::store::KnowledgeStore>>,
    kb: String, source: String, revision: String) -> Option<String> {
    if window.label() != "main" { return None; }
    let bytes = store.raw_bytes(&kb,&source,&revision)?;
    let guard = SESSION.lock().ok()?;
    let key = match *bytes.first()? {
        0 => device_key()?,
        1 => guard.as_ref()?.clone(),
        _ => return None,
    };
    let body = open(&key,&format!("{kb}/{source}"),&revision,&bytes[1..])?;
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
