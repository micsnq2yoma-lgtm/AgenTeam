//! MEM-5: the catalog root is the commit point for entries, journal and receipts.
//! Only the desktop can configure or undo. No agent-supplied ACL or raw text.
use super::*;
use crate::privacy::OutboundMemoryGate;
use KnowledgeErrorCode::KbAccessDenied;
mod retention;
pub(super) use retention::Archive;
#[cfg(test)]
use retention::{reclaimable, GRACE};
mod budget;
use budget::Day;
pub(crate) use budget::Policy;
#[cfg(test)]
mod tests;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Derived {
    pub(super) text: String,
    refs: BTreeMap<String, String>,
    pub(super) at: i64,
    rev: String,
    user_locked: bool,
}
fn revision(f: &StoreFiles, e: &Entry, id: &str) -> StoreResult<String> {
    let s = f.require_source(&e.home, id)?;
    if s.facts.status != SourceStatus::Ready {
        return Err(KbNotFound);
    }
    hash(&(
        &s.facts.content_hash,
        &e.watermark,
        &e.scopes,
        e.sensitivity,
        controlled::body(f, e, id)?,
    ))
}
impl Derived {
    pub(super) fn valid(&self, f: &StoreFiles, c: &Catalog) -> StoreResult<bool> {
        for (id, r) in &self.refs {
            let Some(e) = c.entries.get(id).filter(|e| e.live()) else {
                return Ok(false);
            };
            if revision(f, e, id).as_ref().ok() != Some(r) {
                return Ok(false);
            }
        }
        Ok(!self.refs.is_empty())
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Change {
    id: String,
    kind: Kind,
    before: Option<Derived>,
    after: Derived,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Round {
    pub(super) round_id: String,
    at: i64,
    changes: Vec<Change>,
    deferred: Option<String>,
    reserved: u64,
    settled: Option<u64>,
    examined: usize,
}
#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    undone: Vec<String>,
    skipped_user_locked: Vec<String>,
    missing: Vec<String>,
    conflicts: Vec<String>,
    at: i64,
}
impl Catalog {
    pub(super) fn invalidate_dependents(&mut self, id: &str) {
        let mut q = vec![id.to_owned()];
        while let Some(parent) = q.pop() {
            for (id, e) in &mut self.entries {
                if e.state == State::Active && e.evidence.contains(&parent) {
                    e.state = State::Archived;
                    q.push(id.clone());
                }
            }
        }
    }
    pub(super) fn scrub_history(&mut self) {
        // Never replay content from a forgotten or replaced source.
        let dead: BTreeSet<_> = self
            .derived
            .keys()
            .filter(|id| self.entries.get(*id).is_none_or(|e| !e.live()))
            .cloned()
            .collect();
        for id in &dead {
            self.derived.remove(id);
        }
        for round in self.rounds.values_mut() {
            for change in &mut round.changes {
                if dead.contains(&change.id)
                    || self
                        .forgotten
                        .iter()
                        .any(|(_, id)| id == &change.id || change.after.refs.contains_key(id))
                {
                    change.after.text.clear();
                    change.before = None;
                } else if change
                    .before
                    .as_ref()
                    .is_some_and(|b| b.refs.keys().any(|k| !self.entries.contains_key(k)))
                {
                    change.before = None;
                }
            }
        }
    }
    pub(super) fn publish(&mut self, f: &StoreFiles) -> StoreResult<()> {
        self.scrub_history();
        let root = f.prepare_memory(self, None)?;
        let old = f.snapshot()?;
        f.write_json(ROOT, &root)?;
        f.queue_removed(&old, self);
        Ok(())
    }
    fn install(&mut self, id: &str, kind: Kind, d: Derived) -> StoreResult<()> {
        let ids: Vec<_> = d.refs.keys().cloned().collect();
        let mut e = self.derive(kind, &ids, None)?;
        e.home = self.entries[&ids[0]].home.clone();
        if ids.iter().any(|k| self.entries[k].home != e.home)
            || self.forgotten.contains(&(e.home.clone(), id.into()))
        {
            return Err(KbAccessDenied);
        }
        self.entries.insert(id.into(), e);
        self.derived.insert(id.into(), d);
        Ok(())
    }
    fn apply(
        &mut self,
        f: &StoreFiles,
        r: &mut Round,
        kind: Kind,
        label: &str,
        text: &str,
        refs: BTreeMap<String, String>,
    ) -> StoreResult<()> {
        let Some(first) = refs.keys().next() else {
            return Ok(());
        };
        let Some(first_entry) = self.entries.get(first) else {
            return Ok(());
        };
        let home = &first_entry.home;
        let id = format!("src_{}", &hash(&("curator-v1", home, kind, label))?[..16]);
        if self.forgotten.contains(&(home.clone(), id.clone()))
            || (self.entries.contains_key(&id)
                && !self.derived.contains_key(&id)
                && (self.entries[&id].state != State::Archived || self.entries[&id].kind != kind))
        {
            return Ok(());
        }
        let text = crate::privacy::project(text);
        if text.trim().is_empty() || text.len() > 8192 {
            return Ok(());
        }
        let before = self.derived.get(&id).cloned();
        if before
            .as_ref()
            .is_some_and(|b| b.user_locked || (b.refs == refs && b.text == text))
        {
            return Ok(());
        }
        let after = Derived {
            text,
            refs,
            at: r.at,
            rev: Uuid::new_v4().to_string(),
            user_locked: false,
        };
        if !after.valid(f, self)? {
            return Ok(());
        }
        match self.install(&id, kind, after.clone()) {
            Ok(()) => r.changes.push(Change {
                id,
                kind,
                before,
                after,
            }),
            Err(KbAccessDenied) => (),
            Err(e) => return Err(e),
        }
        Ok(())
    }
}

impl KnowledgeStore {
    pub(crate) fn edit_derived(&self, id: &str, text: &str) -> StoreResult<()> {
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            if text.trim().is_empty() || text.len() > 8192 {
                return Err(KbInvalidInput);
            }
            let d = c.derived.get(id).ok_or(KbNotFound)?;
            if !d.valid(f, &c)? {
                return Err(KbNotFound);
            }
            let d = c.derived.get_mut(id).ok_or(KbNotFound)?;
            d.text = crate::privacy::project(text);
            d.rev = Uuid::new_v4().to_string();
            d.user_locked = true;
            c.publish(f)
        })
    }
    pub(crate) fn undo_curator(&self, round: &str, item: Option<&str>) -> StoreResult<Receipt> {
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            if item.is_some_and(|i| !is_knowledge_source_id(i)) {
                return Err(KbInvalidInput);
            }
            let key = format!("{round}:{}", item.unwrap_or("*"));
            if let Some(prev) = c.receipts.get(&key) {
                return Ok(prev.clone());
            }
            let r = c.rounds.get(round).ok_or(KbNotFound)?.clone();
            if item.is_some_and(|i| !r.changes.iter().any(|x| x.id == i)) {
                return Err(KbNotFound);
            }
            let mut out = Receipt {
                at: Utc::now().timestamp_millis(),
                ..Default::default()
            };
            for x in r
                .changes
                .into_iter()
                .rev()
                .filter(|x| item.is_none_or(|i| i == x.id))
            {
                let id = x.id;
                let Some(d) = c.derived.get(&id) else {
                    out.missing.push(id);
                    continue;
                };
                if d.user_locked {
                    out.skipped_user_locked.push(id);
                    continue;
                }
                if d.rev != x.after.rev
                    || c.entries
                        .values()
                        .any(|e| e.live() && e.evidence.contains(&id))
                {
                    out.conflicts.push(id);
                    continue;
                }
                if x.after.text.is_empty() || !d.valid(f, &c)? {
                    out.missing.push(id);
                    continue;
                }
                if let Some(before) = x.before {
                    if !before.valid(f, &c)? {
                        out.missing.push(id);
                        continue;
                    }
                    c.install(&id, x.kind, before)?;
                } else {
                    c.remove(&id);
                }
                out.undone.push(id);
            }
            c.receipts.insert(key, out.clone());
            c.publish(f)?;
            Ok(out)
        })
    }
    pub(crate) fn curate(
        &self,
        policy: Policy,
        send: impl FnOnce(&str, &str, u64, &BTreeMap<String, String>) -> Option<(String, u64)>,
    ) -> StoreResult<Round> {
        self.maintain(Utc::now().timestamp_millis(), policy.kb.as_deref())?;
        let mut r = Round {
            round_id: Uuid::new_v4().to_string(),
            at: Utc::now().timestamp_millis(),
            changes: vec![],
            deferred: None,
            reserved: 0,
            settled: None,
            examined: 0,
        };
        let (batch, call) = self.locked(|f, _| {
            let mut c = f.snapshot()?;
            let mut groups: BTreeMap<(String, String), BTreeMap<String, (String, String)>> =
                BTreeMap::new();
            let mut batch = BTreeMap::new();
            let mut prompt = String::new();
            for (id, e) in &c.entries {
                if policy.kb.as_ref().is_some_and(|kb| kb != &e.home) {
                    continue;
                }
                if !matches!(e.kind, Kind::Episode | Kind::Material)
                    || !e.live()
                    || e.scopes.is_empty()
                    || e.sensitivity == Sensitivity::Sensitive
                {
                    continue;
                }
                let rev = match revision(f, e, id) {
                    Ok(v) => v,
                    Err(KbNotFound) => continue,
                    Err(err) => return Err(err),
                };
                let content = controlled::body(f, e, id)?;
                r.examined += 1;
                for line in content.lines().map(str::trim).filter(|s| !s.is_empty()) {
                    let Some(label) = line
                        .split_whitespace()
                        .next()
                        .filter(|w| w.starts_with(['@', '#']) && w.len() > 1 && w.len() <= 128)
                    else {
                        continue;
                    };
                    let key = (e.home.clone(), label.to_lowercase());
                    let fragment =
                        crate::privacy::project(&line.chars().take(256).collect::<String>());
                    let part = groups
                        .entry(key)
                        .or_default()
                        .entry(id.clone())
                        .or_insert_with(|| (rev.clone(), String::new()));
                    if part.1.len() + fragment.len() < 8192
                        && !part.1.lines().any(|s| s == fragment)
                    {
                        if !part.1.is_empty() {
                            part.1.push('\n');
                        }
                        part.1.push_str(&fragment);
                    }
                }
                if !policy.local_rules_only
                    && e.sensitivity == Sensitivity::Normal
                    && e.scopes.contains("user")
                    && policy.kb.as_deref() == Some(&e.home)
                {
                    if let Some(clean) = OutboundMemoryGate::query(&[content]) {
                        if !clean.is_empty() && prompt.len() + clean.len() < 32768 {
                            prompt.push_str(&clean);
                            prompt.push('\n');
                            batch.insert(id.clone(), rev);
                        }
                    }
                }
            }
            for ((_, label), parts) in groups {
                let fragments = parts
                    .values()
                    .map(|(_, s)| s.as_str())
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect::<Vec<_>>()
                    .join("\n");
                let refs = parts.into_iter().map(|(k, (v, _))| (k, v)).collect();
                c.apply(f, &mut r, Kind::Entity, &label, &fragments, refs)?;
            }
            // Bound a journal row independently of source sizes.
            if serde_json::to_vec_pretty(&r)
                .map_err(|_| KbStoreCorrupt)?
                .len() as u64
                > MAX_JSON_BYTES / 2
            {
                return Err(KbLimitExceeded);
            }
            let call = if batch.is_empty() {
                None
            } else {
                policy.prepare(f, &mut r, &prompt)?
            };
            c.rounds.insert(r.round_id.clone(), r.clone());
            c.publish(f)?;
            Ok((batch, call))
        })?;
        let Some((path, body)) = call else {
            return Ok(r);
        };
        let reply = send(&policy.model, &body, policy.output_cap, &batch);
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            r = c.rounds.get(&r.round_id).ok_or(KbNotFound)?.clone();
            if let Some((text, used)) = reply {
                if used == 0 && text.is_empty() {
                    r.deferred = Some("model_unavailable".into());
                }
                let mut day = f.read_json::<Day>(&path)?.ok_or(KbStoreCorrupt)?;
                day.settle(&r.round_id, used)?;
                f.write_json(&path, &day)?;
                r.settled = Some(used);
                let evidence = Derived {
                    text: String::new(),
                    at: r.at,
                    rev: String::new(),
                    refs: batch.clone(),
                    user_locked: false,
                };
                let selected = f.read_json::<Policy>(SETTINGS)?;
                if selected.as_ref().is_none_or(|current| current == &policy)
                    && !c.receipts.contains_key(&format!("{}:*", r.round_id))
                    && evidence.valid(f, &c)?
                {
                    let output =
                        serde_json::from_str::<serde_json::Value>(&text).unwrap_or_default();
                    for (kind, field) in [(Kind::Fact, "fact"), (Kind::Review, "review")] {
                        if let Some(text) = output[field].as_str() {
                            c.apply(f, &mut r, kind, &hash(&batch)?, text, batch.clone())?;
                        }
                    }
                }
            } else {
                r.deferred = Some("pending_reconcile".into());
            }
            c.rounds.insert(r.round_id.clone(), r.clone());
            c.publish(f)?;
            Ok(r)
        })
    }
}

const SETTINGS: &str = "memory/curator-settings.json";
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Request {
    Configure {
        policy: Policy,
    },
    Run,
    History,
    Edit {
        id: String,
        text: String,
    },
    Undo {
        round_id: String,
        item: Option<String>,
    },
    Retain {
        id: String,
        enabled: bool,
    },
    ReadLease {
        id: String,
    },
    Restore {
        id: String,
    },
}
impl KnowledgeStore {
    pub(crate) fn scheduled_curator(
        &self,
        task: &crate::task::Task,
    ) -> StoreResult<Option<String>> {
        let Some(policy) = self.locked(|f, _| f.read_json::<Policy>(SETTINGS))? else {
            return Ok(None);
        };
        let kb = crate::knowledge::curator_task::validate_execution(self, task)?;
        let mut selected = policy;
        if selected.local_rules_only {
            selected.kb = Some(kb);
        } else if selected.kb.as_ref() != Some(&kb) {
            return Ok(None);
        }
        let r = self.run_selected(selected)?;
        Ok(Some(serde_json::json!({"roundId":r.round_id,"changes":r.changes.len(),"deferred":r.deferred}).to_string()))
    }
    pub(crate) fn curator_request(&self, request: Request) -> StoreResult<serde_json::Value> {
        use serde_json::json;
        let result = match request {
            Request::Configure { policy } => {
                policy
                    .timezone
                    .parse::<chrono_tz::Tz>()
                    .map_err(|_| KbInvalidInput)?;
                self.locked(|f, _| f.write_json(SETTINGS, &policy))?;
                json!({"ok":true})
            }
            Request::Run => {
                let policy = self
                    .locked(|f, _| f.read_json::<Policy>(SETTINGS))?
                    .unwrap_or_default();
                json!(self.run_selected(policy)?)
            }
            Request::History => self.locked(|f, _| {
                let c = f.snapshot()?;
                let mut rounds = c.rounds.values().collect::<Vec<_>>();
                rounds.sort_by_key(|r| std::cmp::Reverse(r.at));
                let policy = f.read_json::<Policy>(SETTINGS)?.unwrap_or_default();
                Ok(json!({"rounds":rounds,"receipts":c.receipts,"archives":c.archives,
                    "policy":policy,"used":policy.usage(f)?}))
            })?,
            Request::Edit { id, text } => {
                self.edit_derived(&id, &text)?;
                json!({"ok":true})
            }
            Request::Undo { round_id, item } => {
                json!(self.undo_curator(&round_id, item.as_deref())?)
            }
            Request::Retain { id, enabled } => {
                self.hold_material(&id, Some(enabled), None)?;
                json!({"ok":true})
            }
            Request::ReadLease { id } => {
                let until = Utc::now().timestamp_millis() + 300_000;
                self.hold_material(&id, None, Some(until))?;
                json!({"until":until})
            }
            Request::Restore { id } => {
                self.restore_archived(&id)?;
                json!({"ok":true})
            }
        };
        Ok(OutboundMemoryGate::json(result))
    }
}
