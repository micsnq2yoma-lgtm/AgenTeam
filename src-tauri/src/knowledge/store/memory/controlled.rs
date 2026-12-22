use super::*;
pub(crate) mod profile;
pub(crate) mod center;
use serde_json::{json, Value};
use KnowledgeErrorCode::{KbAccessDenied, KbJobConflict};

#[derive(Serialize, Clone, Copy, PartialEq)]
pub(crate) enum Audience {
    Desktop,
    Private,
    Curator,
}
#[derive(Serialize)]
pub(crate) struct Principal {
    pub agent: String,
    pub project: Option<String>,
    pub session: String,
    pub generation: u64,
    pub audience: Audience,
}
#[derive(Default, Serialize, Deserialize)]
struct Policy {
    epoch: u64,
    blocked: BTreeSet<String>,
}
const POLICY: &str = "memory/reader-policy.json";
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Input {
    query: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
    id: Option<String>,
    text: Option<String>,
    enabled: Option<bool>,
    proposal: Option<Proposal>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    section: String,
    base_rev: u64,
    operation_id: String,
    sources: Vec<String>,
    text: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Queue {
    rev: u64,
    operations: BTreeMap<String, Value>,
}

fn readable(e: &Entry, a: &Principal, user: bool) -> bool {
    if e.sensitivity != Sensitivity::Normal || !e.live() {
        return false;
    }
    (user && e.scopes.contains("user"))
        || (a.audience != Audience::Curator
            && e.scopes.contains(&format!("agent_private:{}", a.agent)))
        || a.project
            .as_ref()
            .is_some_and(|p| e.scopes.contains(&format!("project:{p}")))
}
fn pending(e: &Entry) -> bool {
    e.pending && e.visible_in_inbox() && e.sensitivity == Sensitivity::Normal && e.scopes.is_empty()
}
pub(super) fn body(files: &StoreFiles, e: &Entry, id: &str) -> StoreResult<String> {
    files
        .read_text(
            &format!("{}/sources/{id}/content.md", e.home),
            MAX_JSON_BYTES,
        )?
        .ok_or(KbNotFound)
}
fn propose(
    files: &StoreFiles,
    c: &Catalog,
    a: &Principal,
    user: bool,
    mut p: Proposal,
) -> StoreResult<Value> {
    if profile::chapter(&p.section).is_none()
        || p.operation_id.is_empty()
        || p.operation_id.len() > 96
        || !p
            .operation_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        || p.text.lines().any(|l| l.trim_start().starts_with('#'))
        || p.text.trim().is_empty()
        || p.text.len() > 8192
        || p.sources.is_empty()
        || p.sources.len() > 32
    {
        return Err(KbInvalidInput);
    }
    // A user profile cannot inherit private or project-only evidence.
    for id in &p.sources {
        let e = c.entries.get(id).ok_or(KbAccessDenied)?;
        if !user || !e.scopes.contains("user") || !readable(e, a, user) {
            return Err(KbAccessDenied);
        }
    }
    p.text = crate::privacy::project(&p.text);
    let path = format!("memory/proposals/{}.json", p.section);
    let mut q: Queue = files.read_json(&path)?.unwrap_or_default();
    let op = p.operation_id.clone();
    let value = json!({"agent":a.agent,"proposal":p});
    if let Some(old) = q.operations.get(&op) {
        if old != &value {
            return Err(KbJobConflict);
        }
        return Ok(json!({"revision":p.base_rev+1}));
    }
    if p.base_rev != q.rev {
        return Err(KbJobConflict);
    }
    q.rev = q.rev.checked_add(1).ok_or(KbLimitExceeded)?;
    q.operations.insert(op, value);
    files.write_json(&path, &q)?;
    Ok(json!({"revision":q.rev}))
}

impl KnowledgeStore {
    pub(crate) fn controlled(
        &self,
        a: &Principal,
        action: &str,
        request: Value,
    ) -> StoreResult<Value> {
        if a.agent.is_empty()
            || a.session.is_empty()
            || !valid_scope(&format!("agent_private:{}", a.agent))
        {
            return Err(KbAccessDenied);
        }
        let input: Input = serde_json::from_value(request).map_err(|_| KbInvalidInput)?;
        if matches!(action, "note" | "remember") {
            if a.audience == Audience::Curator {
                return Err(KbAccessDenied);
            }
            let project = a.project.as_deref().ok_or(KbAccessDenied)?;
            let scope = format!("project:{project}");
            if !valid_scope(&scope) {
                return Err(KbAccessDenied);
            }
            self.ensure_pool()?;
            let source = pool::MemoryIngestGateway::note(
                self,
                scope,
                input.text.as_deref().ok_or(KbInvalidInput)?,
            )?;
            return Ok(json!({"id":source.id}));
        }
        if matches!(
            action,
            "access" | "inbox" | "approve" | "dismiss" | "forget"
        ) && a.audience != Audience::Desktop
        {
            return Err(KbAccessDenied);
        }
        let reference = input
            .id
            .as_deref()
            .and_then(crate::knowledge::types::parse_knowledge_ref);
        if reference.is_some() && action != "read" {
            return Err(KbInvalidInput);
        }
        let id = reference
            .as_ref()
            .map(|r| r.source_id.as_str())
            .or(input.id.as_deref())
            .unwrap_or_default();
        let result = self.locked(|files, registry| {
            let mut policy: Policy = files.read_json(POLICY)?.unwrap_or_default();
            if action == "access" {
                let enabled = input.enabled.ok_or(KbInvalidInput)?;
                if enabled {
                    policy.blocked.remove(&a.agent);
                } else {
                    policy.blocked.insert(a.agent.clone());
                }
                policy.epoch = policy.epoch.checked_add(1).ok_or(KbLimitExceeded)?;
                files.write_json(POLICY, &policy)?;
                profile::sync(files, &policy, &Default::default())?;
                return Ok(json!({"enabled":enabled}));
            }
            let user = !policy.blocked.contains(&a.agent);
            let mut c = files.snapshot()?;
            if action == "propose" {
                if input.proposal.is_none() && user {
                    let mut revisions = BTreeMap::new();
                    for &(section, _) in profile::SECTIONS {
                        let q: Queue = files
                            .read_json(&format!("memory/proposals/{section}.json"))?
                            .unwrap_or_default();
                        revisions.insert(section, q.rev);
                    }
                    return Ok(json!({"revisions":revisions}));
                }
                return propose(files, &c, a, user, input.proposal.ok_or(KbInvalidInput)?);
            }
            if matches!(action, "approve" | "dismiss" | "forget") {
                let e = c.entries.get_mut(id).ok_or(KbNotFound)?;
                if !user && action != "forget" {
                    return Err(KbAccessDenied);
                }
                if !(if action == "forget" {
                    readable(e, a, user)
                } else {
                    pending(e)
                }) {
                    return Err(KbNotFound);
                }
                let kb = e.home.clone();
                if action == "forget" && c.derived.contains_key(id) {
                    c.forget(id, &[]);
                    c.publish(files)?;
                    return Ok(json!({"ok":true}));
                }
                if !registry.contains(&kb) || files.read_kb(&kb)?.role != KbRole::Pool {
                    return Err(KbAccessDenied);
                }
                let mut record = files.require_record(&kb, id)?;
                let provenance = record.source.provenance.as_mut().ok_or(KbInvalidInput)?;
                if action == "approve" {
                    if provenance.admission != Admission::Pending {
                        return Err(KbJobConflict);
                    }
                    let content = body(files, e, id)?;
                    provenance.admission = Admission::Admitted;
                    e.pending = false;
                    e.scopes.insert("user".into());
                    let source = record.source.clone();
                    files.commit_memory(
                        &c,
                        Projection {
                            kb: kb.clone(),
                            id: id.into(),
                            value: Some((record, content)),
                        },
                    )?;
                    self.source_upserted(&kb, &source);
                } else {
                    let owner = provenance.owner.as_ref().ok_or(KbInvalidInput)?;
                    let aliases = files.aliases(&kb, &provenance.feed, owner)?;
                    c.forget(id, &aliases);
                    files.commit_memory(
                        &c,
                        Projection {
                            kb: kb.clone(),
                            id: id.into(),
                            value: None,
                        },
                    )?;
                    let _ = self.changes.send(KnowledgeChange::SourceRemoved {
                        kb_id: kb.clone(),
                        source_id: id.into(),
                    });
                    self.emit_ui("source-removed", &kb, Some(id));
                }
                return Ok(json!({"ok":true}));
            }
            if !matches!(action, "read" | "timeline" | "inbox" | "search") {
                return Err(KbInvalidInput);
            }
            let limit = input.limit.unwrap_or(10);
            if !(1..=20).contains(&limit) {
                return Err(KbInvalidInput);
            }
            let query = if action == "search" {
                let q = input.query.as_deref().ok_or(KbInvalidInput)?;
                if q.trim().is_empty() || q.len() > 4096 {
                    return Err(KbInvalidInput);
                }
                crate::privacy::OutboundMemoryGate::query(&[q])
                    .ok_or(KbInvalidInput)?
                    .to_lowercase()
            } else {
                String::new()
            };
            let tx = files.manifest()?.map(|m| m.tx);
            let context = (
                "memory-cli",
                a,
                policy.epoch,
                action,
                &input.id,
                &query,
                limit,
                tx,
            );
            let start = input
                .cursor
                .as_deref()
                .map(|s| {
                    open(s, &context)?
                        .parse::<usize>()
                        .map_err(|_| KbInvalidInput)
                })
                .transpose()?
                .unwrap_or(0);
            let mut rows = Vec::new();
            for (key, e) in &c.entries {
                if action == "read"
                    && (key != id || reference.as_ref().is_some_and(|r| r.kb_id != e.home))
                {
                    continue;
                }
                let visible = if action == "inbox" {
                    user && pending(e)
                } else {
                    readable(e, a, user)
                };
                if !visible || !registry.contains(&e.home) {
                    continue;
                }
                let derived = c.derived.get(key);
                let (title, at) = if let Some(d) = derived {
                    if !d.valid(files, &c)? {
                        continue;
                    }
                    (d.text.chars().take(60).collect(), d.at)
                } else {
                    let source = files.require_source(&e.home, key)?;
                    if source.facts.status != SourceStatus::Ready {
                        continue;
                    }
                    let title = source.display_title().to_owned();
                    let at = source.provenance.as_ref().map_or(0, |p| p.occurred_at_ms);
                    (title, at)
                };
                let content = || match derived {
                    Some(d) => Ok(d.text.clone()),
                    None => body(files, e, key),
                };
                if action == "read" {
                    let text = content()?;
                    if start > text.len() || !text.is_char_boundary(start) {
                        return Err(KbInvalidInput);
                    }
                    let end = text.floor_char_boundary((start + 65536).min(text.len()));
                    let next = (end < text.len())
                        .then(|| seal(&end.to_string(), &context))
                        .transpose()?;
                    return Ok(
                        json!({"id":key,"title":title,"text":&text[start..end],"nextCursor":next}),
                    );
                }
                if action == "search"
                    && !title.to_lowercase().contains(&query)
                    && !content()?.to_lowercase().contains(&query)
                {
                    continue;
                }
                rows.push((at, key, title, e.kind));
            }
            if action == "read" {
                return Err(KbNotFound);
            }
            rows.sort_unstable_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1)));
            let next = (start + limit < rows.len())
                .then(|| seal(&(start + limit).to_string(), &context))
                .transpose()?;
            let items: Vec<_> = rows
                .into_iter()
                .skip(start)
                .take(limit)
                .map(|(at, key, title, kind)| json!({"id":key,"title":title,"kind":kind,"at":at}))
                .collect();
            Ok(json!({"items":items,"nextCursor":next}))
        })?;
        if matches!(action, "forget" | "dismiss") {
            self.unpin_everywhere(id)?;
            if self.app_data_dir.join("knowledge").join("memory").join("profiles").exists() {
                self.review_profiles(Default::default())?;
            }
        }
        Ok(crate::privacy::OutboundMemoryGate::json(result))
    }
}
#[cfg(test)]
mod tests;
