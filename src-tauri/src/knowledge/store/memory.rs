//! Immutable memory metadata. Only ROOT selects a committed WAL.
//! Source directories are recoverable projections for legacy KB readers.
use super::*;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const ROOT: &str = "memory/root.json";
const KEY: &str = "memory/domain.json";

fn hash<T: Serialize>(value: &T) -> StoreResult<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(value).map_err(|_| KbStoreCorrupt)?)))
}

fn mac<T: Serialize>(key: &[u8], value: &T) -> StoreResult<String> {
    let mut h = Hmac::<Sha256>::new_from_slice(key).map_err(|_| KbStoreUnavailable)?;
    h.update(&serde_json::to_vec(value).map_err(|_| KbInvalidInput)?);
    Ok(format!("{:x}", h.finalize().into_bytes()))
}

// Process session key. Desktop commands have one fixed local user/audience.
// No token is portable to a new process or an Agent session.
pub(crate) fn seal<T: Serialize>(position: &str, context: &T) -> StoreResult<String> {
    static SESSION: OnceLock<Uuid> = OnceLock::new();
    let tag = mac(SESSION.get_or_init(Uuid::new_v4).as_bytes(),
        &("desktop", "owner", "policy-v1", position, context))?;
    Ok(format!("{position}.{tag}"))
}

pub(crate) fn open<T: Serialize>(token: &str, context: &T) -> StoreResult<String> {
    let (pos, _) = token.rsplit_once('.').ok_or(KbInvalidInput)?;
    if pos.len() > 128 || seal(pos, context)? != token {
        return Err(KbInvalidInput);
    }
    Ok(pos.into())
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Kind { Episode, Material, Fact, Entity, AgentNote, Profile, Review }

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum State { Active, Archived, Forgotten }

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Entry {
    home: String,
    kind: Kind,
    state: State,
    scopes: BTreeSet<String>,
    sensitive: bool,
    evidence: BTreeSet<String>,
    aliases: Vec<String>,
    effective_from: Option<i64>,
    effective_until: Option<i64>,
    supersedes: Option<String>,
    superseded_by: Option<String>,
}

impl Entry {
    // Empty scopes mean legacy KB ACL only. Never infer a user grant.
    pub(super) fn legacy(home: &str, aliases: Vec<String>) -> Self {
        Self {
            home: home.into(), kind: Kind::Episode, state: State::Active,
            scopes: BTreeSet::new(), sensitive: false, evidence: BTreeSet::new(),
            aliases, effective_from: None, effective_until: None,
            supersedes: None, superseded_by: None,
        }
    }

    fn live(&self) -> bool {
        let now = Utc::now().timestamp_millis();
        self.state == State::Active && self.superseded_by.is_none()
            && self.effective_from.is_none_or(|t| now >= t)
            && self.effective_until.is_none_or(|t| now < t)
    }

    fn allowed(&self, scope: &str, group: bool, sensitive: bool) -> bool {
        !group && self.live() && (!self.sensitive || sensitive) && self.scopes.contains(scope)
    }
}

#[derive(Default)]
pub(super) struct Catalog {
    pub(super) entries: BTreeMap<String, Entry>,
    pub(super) denied: BTreeSet<String>,
    pub(super) owners: BTreeMap<String, String>,
    forgotten: BTreeSet<(String, String)>,
    reverse: BTreeMap<String, BTreeSet<String>>,
}

impl Catalog {
    pub(super) fn derive(&self, kind: Kind, evidence: &[String], project: Option<&str>) -> StoreResult<Entry> {
        let mut out = Entry::legacy("", vec![]);
        out.kind = kind;
        if kind == Kind::AgentNote {
            let id = project.filter(|p| !p.trim().is_empty()).ok_or(KbInvalidInput)?;
            out.scopes.insert(format!("project:{id}"));
        } else if evidence.is_empty() || matches!(kind, Kind::Episode | Kind::Material) {
            return Err(KbInvalidInput);
        }
        for (n, id) in evidence.iter().enumerate() {
            let src = self.entries.get(id).filter(|e| e.live()).ok_or(KbInvalidInput)?;
            if n == 0 && kind != Kind::AgentNote {
                out.scopes.clone_from(&src.scopes);
            } else {
                out.scopes.retain(|s| src.scopes.contains(s));
            }
            out.sensitive |= src.sensitive;
            out.evidence.insert(id.clone());
        }
        if out.scopes.is_empty() { return Err(KnowledgeErrorCode::KbAccessDenied); }
        Ok(out)
    }

    pub(super) fn forget(&mut self, id: &str, aliases: &[String]) {
        self.denied.extend(aliases.iter().cloned());
        if let Some(old) = self.entries.remove(id) {
            self.denied.extend(old.aliases);
            self.forgotten.insert((old.home, id.into()));
        }
        self.owners.retain(|_, v| v != id);
        let mut queue = vec![id.to_owned()];
        while let Some(parent) = queue.pop() {
            for (key, item) in &mut self.entries {
                if item.evidence.contains(&parent) && item.state == State::Active {
                    item.state = State::Archived;
                    queue.push(key.clone());
                }
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
enum Row {
    Item(String, Entry),
    Deny(String),
    Owner(String, String),
    Edge(String, String),
    Removed(String, String),
}

#[derive(Serialize, Deserialize)]
pub(super) struct Manifest {
    tx: String,
    previous: Option<String>,
    parts: Vec<String>,
    pending: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Projection {
    pub(super) kb: String,
    pub(super) id: String,
    pub(super) value: Option<(SourceRecord, String)>,
}

impl StoreFiles {
    fn manifest(&self) -> StoreResult<Option<Manifest>> {
        let Some(root) = self.read_json::<Manifest>(ROOT)? else { return Ok(None) };
        Uuid::parse_str(&root.tx).map_err(|_| KbStoreCorrupt)?;
        let (wal, checksum) = self.read_json::<(Manifest, String)>(&format!("memory/{}.wal", root.tx))?
            .ok_or(KbStoreCorrupt)?;
        if hash(&root)? != checksum || hash(&wal)? != checksum { return Err(KbStoreCorrupt); }
        Ok(Some(root))
    }

    pub(super) fn snapshot(&self) -> StoreResult<Catalog> {
        let mut c = Catalog::default();
        let Some(root) = self.manifest()? else { return Ok(c) };
        for part in root.parts {
            let rows = self.read_json::<Vec<Row>>(&format!("memory/{part}.part"))?.ok_or(KbStoreCorrupt)?;
            if hash(&rows)? != part { return Err(KbStoreCorrupt); }
            for row in rows {
                match row {
                    Row::Item(id, e) => { c.entries.insert(id, e); }
                    Row::Deny(key) => { c.denied.insert(key); }
                    Row::Owner(key, id) => { c.owners.insert(key, id); }
                    Row::Edge(src, id) => { c.reverse.entry(src).or_default().insert(id); }
                    Row::Removed(kb, id) => { c.forgotten.insert((kb, id)); }
                }
            }
        }
        Ok(c)
    }

    fn prepare_memory(&self, c: &Catalog, change: Option<&Projection>) -> StoreResult<Manifest> {
        let old = self.manifest()?;
        let mut rows = Vec::new();
        for (id, entry) in &c.entries {
            rows.push(Row::Item(id.clone(), entry.clone()));
        }
        for (id, entry) in &c.entries {
            for src in &entry.evidence { rows.push(Row::Edge(src.clone(), id.clone())); }
        }
        rows.extend(c.owners.iter().map(|(k,v)| Row::Owner(k.clone(), v.clone())));
        rows.extend(c.denied.iter().cloned().map(Row::Deny));
        rows.extend(c.forgotten.iter().map(|(k,v)| Row::Removed(k.clone(), v.clone())));
        let tx = Uuid::new_v4().to_string();
        let mut parts = Vec::new();
        let mut pages = rows.chunks(128).rev().collect::<Vec<_>>();
        while let Some(page) = pages.pop() {
            if page.len() > 1 && serde_json::to_vec_pretty(page).map_err(|_| KbStoreCorrupt)?.len() as u64 > MAX_JSON_BYTES {
                let (a, b) = page.split_at(page.len() / 2);
                pages.extend([b, a]);
                continue;
            }
            let part = hash(&page)?;
            if !old.as_ref().is_some_and(|r| r.parts.contains(&part)) {
                self.write_json(&format!("memory/{part}.part"), &page)?;
            }
            parts.push(part);
        }
        let pending = if let Some(change) = change {
            self.write_json("memory/pending.json", change)?;
            Some(hash(change)?)
        } else { None };
        let root = Manifest { tx, previous: old.map(|r| r.tx), parts, pending };
        self.write_json(&format!("memory/{}.wal", root.tx), &(&root, hash(&root)?))?;
        Ok(root)
    }

    pub(super) fn commit_memory(&self, c: &Catalog, change: Projection) -> StoreResult<()> {
        let root = self.prepare_memory(c, Some(&change))?;
        self.write_json(ROOT, &root)?;
        self.replay_memory()
    }

    pub(super) fn replay_memory(&self) -> StoreResult<()> {
        let Some(root) = self.manifest()? else { return Ok(()) };
        let Some(expected) = root.pending else { return Ok(()) };
        if self.read_json::<String>("memory/applied.json")?.as_ref() == Some(&root.tx) {
            return Ok(());
        }
        let change = self.read_json::<Projection>("memory/pending.json")?.ok_or(KbStoreCorrupt)?;
        if hash(&change)? != expected || !is_knowledge_base_id(&change.kb)
            || !is_knowledge_source_id(&change.id) { return Err(KbStoreCorrupt); }
        let kb = &change.kb;
        let parent = self.root.join(kb).join("sources");
        self.source_parent(kb)?;
        self.recover_source_publication(&parent, &change.id)?;
        let exists = self.read_record(kb, &change.id)?.is_some();
        if let Some((record, text)) = change.value {
            if record.source.id != change.id { return Err(KbStoreCorrupt); }
            let stage = self.prepare_import(kb, text.len() as u64)?;
            let name = stage.path().file_name().and_then(|s| s.to_str()).ok_or(KbStoreUnavailable)?;
            self.write_text(&format!("{kb}/sources/{name}/content.md"), &text)?;
            self.publish_source_version(kb, &record, &stage, exists)?;
        } else if exists {
            let removed = self.detach(&parent, &change.id)?;
            self.cleanup(&removed);
        }
        self.write_json("memory/applied.json", &root.tx)?;
        self.write_json("memory/pending.json", &())
    }

    pub(super) fn aliases(&self, domain: &str, feed: &str, owner: &SourceOwner) -> StoreResult<Vec<String>> {
        let key = match self.read_json::<String>(KEY)? {
            Some(key) => key,
            None if self.manifest()?.is_none() => {
                let key = format!("{}{}", Uuid::new_v4(), Uuid::new_v4());
                self.write_json(KEY, &key)?;
                key
            }
            None => return Err(KbStoreCorrupt),
        };
        let mut aliases = vec![mac(key.as_bytes(), &(domain, &owner.kind, "local", feed, &owner.id))?];
        if feed == pool::RECORD_FEED {
            let path = self.app.join("plaud_connector.json");
            match fs::symlink_metadata(path) {
                Ok(_) => {
                    let (_, bytes) = read_workspace_file_no_follow(&self.app, "plaud_connector.json", MAX_JSON_BYTES)
                        .map_err(|_| KbStoreUnavailable)?;
                    let state: crate::plaud_connector::state::ConnectorState =
                        serde_json::from_slice(&bytes).map_err(|_| KbStoreCorrupt)?;
                    for (item, link) in state.items {
                        if link.record_id.as_deref() == Some(owner.id.as_str()) {
                            let (region, external) = item.split_once(':').ok_or(KbStoreCorrupt)?;
                            aliases.push(mac(key.as_bytes(), &(domain, "plaud", region, "plaud", external))?);
                        }
                    }
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(KbStoreUnavailable),
            }
        }
        Ok(aliases)
    }
}

impl KnowledgeStore {
    pub(crate) fn memory_denials(&self) -> StoreResult<BTreeSet<(String, String)>> {
        let files = StoreFiles { app: self.app_data_dir.clone(), root: self.app_data_dir.join("knowledge") };
        let c = files.snapshot()?;
        let mut denied = c.forgotten;
        for (id, entry) in c.entries {
            if !entry.live() || entry.sensitive || !entry.scopes.is_empty() {
                denied.insert((entry.home, id));
            }
        }
        Ok(denied)
    }
}

#[cfg(test)]
#[path = "memory_tests.rs"]
mod tests;
