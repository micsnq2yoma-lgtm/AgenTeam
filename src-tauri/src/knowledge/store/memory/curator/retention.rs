use super::*;
pub(super) const GRACE: i64 = 7 * 24 * 60 * 60 * 1000;
pub(super) fn reclaimable(at: i64, now: i64, summary: &str) -> bool {
    now.saturating_sub(at) > GRACE && !summary.trim().is_empty()
}
#[derive(Clone, Serialize, Deserialize)]
pub(in crate::knowledge::store::memory) struct Archive {
    at: i64,
    summary: String,
    revision: String,
    purged: bool,
}
impl KnowledgeStore {
    pub(super) fn hold_material(
        &self,
        id: &str,
        retain: Option<bool>,
        lease: Option<i64>,
    ) -> StoreResult<()> {
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            if c.archives.get(id).is_some_and(|a| a.purged) {
                return Err(KbNotFound);
            }
            let e = c
                .entries
                .get_mut(id)
                .filter(|e| e.kind == Kind::Material)
                .ok_or(KbNotFound)?;
            if let Some(value) = retain {
                e.retained = value;
            }
            e.lease_until = e.lease_until.max(lease);
            c.publish(f)
        })
    }
    pub(crate) fn restore_archived(&self, id: &str) -> StoreResult<()> {
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            let a = c.archives.remove(id).ok_or(KbNotFound)?;
            let e = c.entries.get_mut(id).ok_or(KbNotFound)?;
            if a.purged || e.state != State::Archived || revision(f, e, id)? != a.revision {
                return Err(KbNotFound);
            }
            e.effective_until = None;
            e.state = State::Active;
            c.publish(f)
        })
    }
    pub(super) fn maintain(&self, now: i64, scope: Option<&str>) -> StoreResult<()> {
        self.locked(|f, _| {
            let mut c = f.snapshot()?;
            // Only explicitly expiring Material. Episodes, recordings and linked files
            // never participate. All content reads finish under the same store lock.
            let ids: Vec<_> = c
                .entries
                .iter()
                .filter(|(_, e)| {
                    scope.is_none_or(|s| s == e.home)
                        && e.kind == Kind::Material
                        && !e.retained
                        && e.lease_until.is_none_or(|until| until <= now)
                        && !e.pending
                        && e.sensitivity == Sensitivity::Normal
                        && e.effective_until.is_some_and(|t| t <= now)
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in ids {
                let e = &c.entries[&id];
                if e.superseded_by.is_some()
                    || c.archives.get(&id).is_some_and(|a| a.purged)
                    || c.entries
                        .values()
                        .any(|x| x.state == State::Active && x.evidence.contains(&id))
                    || c.rounds.values().any(|r| {
                        !c.receipts.contains_key(&format!("{}:*", r.round_id))
                            && r.changes.iter().any(|x| {
                                x.before.as_ref().is_some_and(|b| b.refs.contains_key(&id))
                            })
                    })
                {
                    continue;
                }
                let kb = e.home.clone();
                let source = f.require_source(&kb, &id)?;
                if source
                    .metadata
                    .values()
                    .any(|m| m.origin == KnowledgeMetadataOrigin::User)
                    || source.provenance.is_some()
                    || matches!(
                        source.facts.kind,
                        SourceKind::Record | SourceKind::LinkedFile
                    )
                    || source.facts.current_path.is_some()
                {
                    continue;
                }
                let rev = match revision(f, e, &id) {
                    Ok(v) => v,
                    Err(KbNotFound) => continue,
                    Err(err) => return Err(err),
                };
                if let Some(a) = c.archives.get_mut(&id) {
                    if e.state != State::Archived
                        || !reclaimable(a.at, now, &a.summary)
                        || a.revision != rev
                    {
                        continue;
                    }
                    a.purged = true;
                    f.commit_memory(
                        &c,
                        Projection {
                            kb: kb.clone(),
                            id: id.clone(),
                            value: None,
                        },
                    )?;
                } else {
                    if e.state != State::Active {
                        continue;
                    }
                    let body = controlled::body(f, e, &id)?;
                    let Some(clean) = OutboundMemoryGate::query(&[body]) else {
                        continue;
                    };
                    let summary = clean
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(256)
                        .collect::<String>();
                    if summary.is_empty() || revision(f, e, &id)? != rev {
                        continue;
                    }
                    c.archives.insert(
                        id.clone(),
                        Archive {
                            at: now,
                            summary,
                            revision: rev,
                            purged: false,
                        },
                    );
                    c.entries.get_mut(&id).ok_or(KbNotFound)?.state = State::Archived;
                    c.publish(f)?;
                }
                let _ = self.changes.send(KnowledgeChange::SourceRemoved {
                    kb_id: kb,
                    source_id: id,
                });
            }
            Ok(())
        })
    }
}
