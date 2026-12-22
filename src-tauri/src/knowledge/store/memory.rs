//! Immutable memory metadata. Only ROOT selects a committed WAL.
//! Source directories are recoverable projections for legacy KB readers.
use super::*;
pub(crate) mod controlled;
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

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Sensitivity { Normal, Sensitive }

pub(super) fn valid_scope(scope: &str) -> bool {
    scope == "user" || scope.split_once(':').is_some_and(|(kind, id)| {
        matches!(kind, "team" | "project" | "agent_private")
            && !id.is_empty() && id.len() <= 128 && !id.contains(':')
            && !id.chars().any(char::is_whitespace)
    })
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Entry {
    home: String,
    kind: Kind,
    state: State,
    scopes: BTreeSet<String>,
    sensitivity: Sensitivity,
    evidence: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) watermark: Option<String>,
    aliases: Vec<String>,
    effective_from: Option<i64>,
    effective_until: Option<i64>,
    supersedes: Option<String>,
    superseded_by: Option<String>,
    #[serde(default,skip_serializing_if="std::ops::Not::not")]
    retained: bool,
    #[serde(default,skip_serializing_if="Option::is_none")]
    lease_until: Option<i64>,
}

impl Entry {
    // Empty scopes mean legacy KB ACL only. Never infer a user grant.
    pub(super) fn legacy(home: &str, aliases: Vec<String>) -> Self {
        Self {
            home: home.into(), kind: Kind::Episode, state: State::Active,
            scopes: BTreeSet::new(), sensitivity: Sensitivity::Normal, evidence: BTreeSet::new(),
            pending: false, watermark: None, aliases, effective_from: None, effective_until: None,
            supersedes: None, superseded_by: None, retained:false, lease_until:None,
        }
    }

    pub(super) fn set_feed_expiry(&mut self, days:i64) {
        if days>0 && self.kind==Kind::Episode {
            self.effective_until=Some(Utc::now().timestamp_millis().saturating_add(days.saturating_mul(86400000)));
        }
    }
    pub(super) fn set_note(&mut self, scope:&str) {
        self.kind = Kind::AgentNote;
        self.scopes = BTreeSet::from([scope.to_owned()]);
    }

    fn live(&self) -> bool {
        !self.pending && self.visible_in_inbox()
    }

    fn visible_in_inbox(&self) -> bool {
        let now = Utc::now().timestamp_millis();
        self.state == State::Active && self.superseded_by.is_none()
            && self.effective_from.is_none_or(|t| now >= t)
            && self.effective_until.is_none_or(|t| now < t)
    }

    fn allowed(&self, scope: &str, group: bool, sensitive: bool) -> bool {
        !group && self.live() && valid_scope(scope)
            && (self.sensitivity == Sensitivity::Normal || sensitive) && self.scopes.contains(scope)
    }
}

#[derive(Default, Clone)]
pub(super) struct Catalog {
    pub(super) entries: BTreeMap<String, Entry>,
    pub(super) denied: BTreeSet<String>,
    pub(super) owners: BTreeMap<String, String>,
    forgotten: BTreeSet<(String, String)>,
    derived: BTreeMap<String, curator::Derived>,
    rounds: BTreeMap<String, curator::Round>,
    receipts: BTreeMap<String, curator::Receipt>,
    archives: BTreeMap<String, curator::Archive>,
    reverse: BTreeMap<String, BTreeSet<String>>,
}

impl Catalog {
    pub(super) fn has_entry(&self, kb: &str, id: &str) -> bool {
        self.entries.get(id).is_some_and(|e| e.home == kb)
    }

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
            if src.sensitivity == Sensitivity::Sensitive { out.sensitivity = Sensitivity::Sensitive; }
            if let Some(end) = src.effective_until {
                out.effective_until = Some(out.effective_until.map_or(end, |t| t.min(end)));
            }
            out.evidence.insert(id.clone());
        }
        if out.scopes.is_empty() || !out.scopes.iter().all(|s| valid_scope(s)) { return Err(KnowledgeErrorCode::KbAccessDenied); }
        Ok(out)
    }

    pub(super) fn forget(&mut self, id: &str, aliases: &[String]) {
        self.denied.extend(aliases.iter().cloned());
        if let Some(old) = self.entries.remove(id) {
            self.denied.extend(old.aliases);
            self.forgotten.insert((old.home, id.into()));
        }
        self.remove(id);
    }

    pub(super) fn upsert_projection(&mut self, id: &str, home: &str, aliases: &[String]) {
        let entry = self.entries.entry(id.into()).or_insert_with(|| Entry::legacy(home, vec![]));
        for key in aliases {
            if !entry.aliases.contains(key) { entry.aliases.push(key.clone()); }
        }
    }

    pub(super) fn remove(&mut self, id: &str) {
        self.entries.remove(id);
        self.derived.remove(id);
        self.archives.remove(id);
        self.owners.retain(|_, v| v != id);
        let mut visited = BTreeSet::new();
        let mut queue = vec![id.to_owned()];
        while let Some(parent) = queue.pop() {
            if !visited.insert(parent.clone()) { continue; }
            for (key, item) in &mut self.entries {
                if item.evidence.contains(&parent) {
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
    Derived(String, curator::Derived),
    Round(curator::Round),
    Receipt(String, curator::Receipt),
    Archive(String, curator::Archive),
}

#[derive(Serialize, Deserialize)]
pub(super) struct Manifest {
    tx: String,
    previous: Option<String>,
    parts: Vec<String>,
    starts: BTreeMap<String, usize>,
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

    fn load_part(&self, part: &str) -> StoreResult<Vec<Row>> {
        if part.len() != 64 || !part.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(KbStoreCorrupt);
        }
        let rows = self.read_json::<Vec<Row>>(&format!("memory/{part}.part"))?.ok_or(KbStoreCorrupt)?;
        if hash(&rows)? != part { return Err(KbStoreCorrupt); }
        Ok(rows)
    }

    pub(super) fn snapshot(&self) -> StoreResult<Catalog> {
        let mut c = Catalog::default();
        let Some(root) = self.manifest()? else { return Ok(c) };
        for part in root.parts {
            for row in self.load_part(&part)? {
                match row {
                    Row::Derived(id,d) => { c.derived.insert(id,d); }
                    Row::Round(r) => { c.rounds.insert(r.round_id.clone(),r); }
                    Row::Receipt(k,r) => { c.receipts.insert(k,r); }
                    Row::Archive(k,r) => { c.archives.insert(k,r); }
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
        rows.extend(c.derived.iter().map(|(id,d)| Row::Derived(id.clone(),d.clone())));
        rows.extend(c.rounds.values().cloned().map(Row::Round));
        rows.extend(c.receipts.iter().map(|(id,r)| Row::Receipt(id.clone(),r.clone())));
        rows.extend(c.archives.iter().map(|(id,r)| Row::Archive(id.clone(),r.clone())));
        let tx = Uuid::new_v4().to_string();
        let mut parts = Vec::new();
        let mut starts = BTreeMap::new();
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
            if let Some(Row::Item(id, _)) = page.first() {
                starts.insert(id.clone(), parts.len());
            }
            parts.push(part);
        }
        let pending = if let Some(change) = change {
            self.write_json("memory/pending.json", change)?;
            Some(hash(change)?)
        } else { None };
        let root = Manifest { tx, previous: old.map(|r| r.tx), parts, starts, pending };
        self.write_json(&format!("memory/{}.wal", root.tx), &(&root, hash(&root)?))?;
        Ok(root)
    }

    pub(super) fn commit_memory(&self, c: &Catalog, change: Projection) -> StoreResult<()> {
        let current = self.snapshot()?;
        let mut next = c.clone();
        if change.value.is_some() && current.entries.contains_key(&change.id) {
            next.invalidate_dependents(&change.id);
        }
        next.scrub_history();
        let root = self.prepare_memory(&next, Some(&change))?;
        self.write_json(ROOT, &root)?;
        self.queue_removed(&current,&next);
        self.replay_memory()
    }

    fn queue_removed(&self, old:&Catalog, next:&Catalog) {
        for (id,e) in &old.entries {
            if next.entries.get(id).is_none_or(|n|n.state!=State::Active && n.state!=e.state) {
                self.purge.borrow_mut().insert((e.home.clone(),id.clone()));
            }
        }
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

    pub(super) fn connector_state(&self) -> StoreResult<crate::plaud_connector::state::ConnectorState> {
        match fs::symlink_metadata(self.app.join("plaud_connector.json")) {
            Ok(_) => {
                let (_, bytes) = read_workspace_file_no_follow(&self.app, "plaud_connector.json", MAX_JSON_BYTES)
                    .map_err(|_| KbStoreUnavailable)?;
                serde_json::from_slice(&bytes).map_err(|_| KbStoreCorrupt)
            }
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Default::default()),
            Err(_) => Err(KbStoreUnavailable),
        }
    }

    pub(super) fn aliases(&self, domain: &str, feed: &str, owner: &SourceOwner) -> StoreResult<Vec<String>> {
        let key = match self.read_json::<String>(KEY)? {
            Some(key) => key,
            None if self.snapshot()?.denied.is_empty() && self.snapshot()?.owners.is_empty() => {
                let key = format!("{}{}", Uuid::new_v4(), Uuid::new_v4());
                self.write_json(KEY, &key)?;
                key
            }
            None => return Err(KbStoreCorrupt),
        };
        if owner.kind == "agent_note" {
            return Ok(vec![mac(key.as_bytes(), &(domain, "agent_note", "local", "note", &owner.id))?]);
        }
        let mut aliases = vec![
            mac(key.as_bytes(), &(domain, &owner.kind, "local", pool::RECORD_FEED, &owner.id))?,
            mac(key.as_bytes(), &(domain, "agenteam.record", "local", pool::RECORD_FEED, &owner.id))?,
        ];
        for (item, link) in self.connector_state()?.items {
            if link.record_id.as_deref() != Some(owner.id.as_str()) { continue; }
            let (region, external) = item.split_once(':').ok_or(KbStoreCorrupt)?;
            let region = region.split('@').next().ok_or(KbStoreCorrupt)?;
            if external.is_empty() || external.len() > 1024 || aliases.len() > 2 { return Err(KbStoreCorrupt); }
            aliases.push(mac(key.as_bytes(), &(domain, "plaud", region, "plaud", external))?);
            if let Some(account) = link.account_id {
                aliases.push(mac(key.as_bytes(), &(domain, "agenteam.plaud", account, "plaud", external))?);
            }
        }
        if feed == "plaud" && aliases.len() == 2 && self.app.join("plaud_connector.json").try_exists().map_err(|_| KbStoreUnavailable)? { return Err(KbStoreCorrupt); }
        Ok(aliases)
    }
}

/// Built by the trusted caller. This is deliberately not a deserializable request.
#[derive(Serialize)]
pub(crate) struct Reader<'a> {
    pub actor: &'a str,
    pub audience: &'a str,
    pub session: &'a str,
    pub generation: u64,
    pub policy: u64,
    pub purpose: &'a str,
    pub grants: &'a BTreeSet<String>,
    pub sensitive: bool,
}

/// Metadata for a source already staged by the trusted Rust writer.
/// No IPC deserialization: scope and project are resolved by the host.
pub(crate) struct MemorySpec<'a> {
    pub kind: Kind,
    pub grants: &'a BTreeSet<String>,
    pub project: Option<&'a str>,
    pub evidence: &'a [String],
    pub sensitivity: Sensitivity,
    pub effective_from: Option<i64>,
    pub effective_until: Option<i64>,
    pub supersedes: Option<&'a str>,
}

impl KnowledgeStore {
    pub(crate) fn attach_memory(&self, kb: &str, id: &str, spec: MemorySpec<'_>) -> StoreResult<()> {
        self.locked_kb(kb, Some(id), |files, _| {
            let source = files.require_source(kb, id)?;
            let mut catalog = files.snapshot()?;
            if spec.evidence.iter().any(|src| !catalog.has_entry(kb, src)) {
                return Err(KnowledgeErrorCode::KbAccessDenied);
            }
            if catalog.entries.contains_key(id) || catalog.forgotten.contains(&(kb.into(), id.into()))
                || source.provenance.is_some() || source.facts.status != SourceStatus::Ready {
                return Err(KbInvalidInput);
            }
            let mut entry = match spec.kind {
                Kind::Episode | Kind::Material => {
                    if !spec.evidence.is_empty() || spec.grants.is_empty()
                        || !spec.grants.iter().all(|s| valid_scope(s)) { return Err(KbInvalidInput); }
                    let mut raw = Entry::legacy(kb, vec![]);
                    raw.kind = spec.kind;
                    raw.scopes.clone_from(spec.grants);
                    raw
                }
                _ => catalog.derive(spec.kind, spec.evidence, spec.project)?,
            };
            entry.home = kb.into();
            if spec.sensitivity == Sensitivity::Sensitive { entry.sensitivity = spec.sensitivity; }
            if let Some(end) = spec.effective_until {
                entry.effective_until = Some(entry.effective_until.map_or(end, |t| t.min(end)));
            }
            entry.effective_from = spec.effective_from;
            if entry.effective_from.zip(entry.effective_until).is_some_and(|(a,b)| a >= b) {
                return Err(KbInvalidInput);
            }
            if let Some(old) = spec.supersedes {
                let fact = catalog.entries.get_mut(old).ok_or(KbNotFound)?;
                if spec.kind != Kind::Fact || fact.kind != Kind::Fact || !fact.live()
                    || fact.scopes != entry.scopes || fact.home != kb || entry.evidence.contains(old) {
                    return Err(KbInvalidInput);
                }
                fact.superseded_by = Some(id.into());
                entry.supersedes = Some(old.into());
            }
            catalog.entries.insert(id.into(), entry);
            let root = files.prepare_memory(&catalog, None)?;
            files.write_json(ROOT, &root)?;
            self.emit_ui("source-upserted",kb,Some(id));
            Ok(())
        })
    }

    /// Page the immutable directory. Seek by last authorized ID, never by
    /// unfiltered hit count. Legacy entries still require the KB resolver.
    pub(crate) fn memory_page(&self, reader: &Reader<'_>, cursor: Option<&str>, limit: usize)
        -> StoreResult<(Vec<String>, Option<String>)> {
        if !matches!(reader.audience, "desktop" | "private")
            || !matches!(reader.purpose, "read" | "search")
            || reader.actor.is_empty() || reader.session.is_empty() || !(1..=50).contains(&limit) {
            return Err(KnowledgeErrorCode::KbAccessDenied);
        }
        let files = StoreFiles { purge: Default::default(), app: self.app_data_dir.clone(), root: self.app_data_dir.join("knowledge") };
        let Some(root) = files.manifest()? else { return Ok((vec![], None)) };
        let context = ("memory", reader, limit, &root.tx);
        let after = cursor.map(|c| open(c, &context)).transpose()?.unwrap_or_default();
        let start = root.starts.range(..=after.clone()).next_back().map_or(0, |(_, n)| *n);
        let mut ids = Vec::new();
        'pages: for part in root.parts.iter().skip(start) {
            for row in files.load_part(part)? {
                let Row::Item(id, entry) = row else { break 'pages };
                if id > after && reader.grants.iter().any(|scope| entry.allowed(scope, false, reader.sensitive)) {
                    ids.push(id);
                    if ids.len() > limit { break 'pages; }
                }
            }
        }
        if files.manifest()?.is_none_or(|latest| latest.tx != root.tx) {
            return Err(KnowledgeErrorCode::KbAccessDenied);
        }
        let next = if ids.len() > limit {
            ids.truncate(limit);
            Some(seal(&ids[limit - 1], &context)?)
        } else { None };
        Ok((ids, next))
    }

    pub(crate) fn memory_generation(&self) -> StoreResult<String> {
        let files = StoreFiles { purge: Default::default(), app: self.app_data_dir.clone(), root: self.app_data_dir.join("knowledge") };
        Ok(files.manifest()?.map(|m| m.tx).unwrap_or_default())
    }

    pub(crate) fn allows_record(&self, record: &str) -> StoreResult<bool> {
        let files = StoreFiles { purge: Default::default(), app: self.app_data_dir.clone(), root: self.app_data_dir.join("knowledge") };
        let catalog = files.snapshot()?;
        if catalog.owners.is_empty() && catalog.denied.is_empty() { return Ok(true); }
        let Some(pool) = self.pool_id()? else { return Ok(false); };
        let key = files.read_json::<String>(KEY)?.ok_or(KbStoreCorrupt)?;
        let alias = mac(key.as_bytes(), &(&pool, "record", "local", pool::RECORD_FEED, record))?;
        if catalog.denied.contains(&alias) { return Ok(false); }
        let Some(id) = catalog.owners.get(&alias) else { return Ok(true); };
        Ok(catalog.entries.get(id).is_some_and(|entry| entry.live()
            && entry.sensitivity == Sensitivity::Normal && entry.scopes.is_empty()))
    }

    pub(crate) fn memory_denials(&self) -> StoreResult<BTreeSet<(String, String)>> {
        self.projection_denials(false)
    }

    pub(super) fn projection_denials(&self, inbox: bool) -> StoreResult<BTreeSet<(String, String)>> {
        let files = StoreFiles { purge: Default::default(), app: self.app_data_dir.clone(), root: self.app_data_dir.join("knowledge") };
        let c = files.snapshot()?;
        let mut denied = c.forgotten;
        for (id, entry) in c.entries {
            if !entry.visible_in_inbox() || (!inbox && entry.pending) || entry.sensitivity == Sensitivity::Sensitive || !entry.scopes.is_empty() {
                denied.insert((entry.home, id));
            }
        }
        Ok(denied)
    }
}

#[cfg(test)]
#[path = "memory_tests.rs"]
mod tests;
pub(crate) mod curator;
