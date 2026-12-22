//! Main-window owner operations. No agent, group or management API route.
use super::*;
const RETENTION: &str = "memory/feed-retention.json";

#[tauri::command]
pub(crate) async fn memory_center(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, std::sync::Arc<KnowledgeStore>>,
    request: Value,
) -> StoreResult<Value> {
    if window.label() != "main" {
        return Err(KbAccessDenied);
    }
    let owner = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || owner.center(request))
        .await
        .map_err(|_| KbStoreUnavailable)?
}

impl KnowledgeStore {
    fn center(&self, req: Value) -> StoreResult<Value> {
        let action = req["action"].as_str().ok_or(KbInvalidInput)?;
        let id = req["id"].as_str().unwrap_or_default();
        let mut actor = Principal {
            agent: "desktop".into(),
            session: "main".into(),
            generation: 0,
            project: None,
            audience: Audience::Desktop,
        };
        match action {
            "access" => {
                let agent = req["agent"]
                    .as_str()
                    .filter(|s| valid_scope(&format!("agent_private:{s}")))
                    .ok_or(KbInvalidInput)?;
                actor.agent = agent.into();
                if let Some(enabled) = req["enabled"].as_bool() {
                    self.controlled(&actor, "access", json!({"enabled":enabled}))?;
                }
                self.locked(|f, _| {
                    let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
                    let shared = profile::targets(f)?
                        .values()
                        .any(|agents| agents.len() > 1 && agents.contains(agent));
                    Ok(json!({"enabled":!policy.blocked.contains(agent),"shared":shared}))
                })
            }
            "approve" | "dismiss" => self.controlled(&actor, action, json!({"id":id})),
            "forget" => {
                let derived = self.locked(|f, _| {
                    let mut c = f.snapshot()?;
                    if c.derived.contains_key(id) {
                        c.forget(id, &[]);
                        c.publish(f)?;
                        return Ok(true);
                    }
                    Ok(false)
                })?;
                if !derived {
                    self.dismiss_pool_source(id)?;
                }
                if self.app_data_dir.join("knowledge/memory/profiles").exists() {
                    self.review_profiles(Default::default())?;
                }
                Ok(json!(true))
            }
            "scope" => self.locked(|f, _| {
                let mut c = f.snapshot()?;
                let e = c
                    .entries
                    .get_mut(id)
                    .filter(|e| {
                        e.live() && e.evidence.is_empty() && e.scopes.iter().all(|s| s == "user")
                    })
                    .ok_or(KbAccessDenied)?;
                if f.require_source(&e.home, id)?.provenance.is_none() {
                    return Err(KbAccessDenied);
                }
                match req["scope"].as_str() {
                    Some("user") => {
                        e.sensitivity = Sensitivity::Normal;
                        e.scopes.insert("user".into());
                    }
                    Some("private") => e.sensitivity = Sensitivity::Sensitive,
                    Some("library") => {
                        e.sensitivity = Sensitivity::Normal;
                        e.scopes.clear();
                    }
                    _ => return Err(KbInvalidInput),
                }
                let home = e.home.clone();
                c.invalidate_dependents(id);
                c.publish(f)?;
                self.emit_ui("metadata-changed", &home, Some(id));
                let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
                profile::sync(f, &policy, &Default::default())?;
                Ok(json!(true))
            }),
            "retention" => self.locked(|f, _| {
                let feed = req["feed"]
                    .as_str()
                    .filter(|v| matches!(*v, "record" | "plaud"))
                    .ok_or(KbInvalidInput)?;
                let days = req["days"]
                    .as_i64()
                    .filter(|n| (0..=3650).contains(n))
                    .ok_or(KbInvalidInput)?;
                let mut rules: BTreeMap<String, i64> = f.read_json(RETENTION)?.unwrap_or_default();
                rules.insert(feed.into(), days);
                f.write_json(RETENTION, &rules)?;
                Ok(json!(true))
            }),
            "privacy" => {
                let (protected, locked, hits) = crate::privacy::vault_status();
                self.locked(|f,_|{
 let fields:BTreeMap<String,Vec<String>>=f.read_json("memory/redaction.json")?.unwrap_or_default();
 let retention:BTreeMap<String,i64>=f.read_json(RETENTION)?.unwrap_or_default();
 Ok(json!({"protected":protected,"locked":locked,"hits":hits,"fields":fields,"retention":retention}))
 })
            }
            "list" | "read" => self.center_items(action, id),
            _ => Err(KbInvalidInput),
        }
    }
    fn center_items(&self, action: &str, id: &str) -> StoreResult<Value> {
        self.locked(|files, registry| {
            let catalog = files.snapshot()?;
            let mut items = Vec::new();
            for (key, entry) in &catalog.entries {
                if !registry.contains(&entry.home) || (action == "read" && key != id) {
                    continue;
                }
                if let Some(archive) = catalog.archives.get(key) {
                    let row = json!(archive);
                    if row["purged"] == false {
                        let at = row["at"].as_i64().ok_or(KbStoreCorrupt)?;
                        items.push(json!({
                            "id":key, "title":row["summary"], "kind":entry.kind, "state":"archived",
                            "at":at, "restorable":Utc::now().timestamp_millis().saturating_sub(at) <= 7 * 86_400_000
                        }));
                    }
                    continue;
                }
                if !entry.visible_in_inbox() {
                    continue;
                }
                let scope = match (entry.sensitivity, entry.scopes.is_empty(), entry.scopes.contains("user")) {
                    (Sensitivity::Sensitive, _, _) => "private",
                    (_, true, _) => "library",
                    (_, _, true) => "user",
                    _ => "restricted",
                };
                if let Some(derived) = catalog.derived.get(key) {
                    if !derived.valid(files, &catalog)? {
                        continue;
                    }
                    if action == "read" {
                        return Ok(json!(derived.text));
                    }
                    items.push(json!({
                        "id":key, "title":derived.text, "at":derived.at, "kind":entry.kind,
                        "state":"active", "scope":scope, "evidence":entry.evidence, "removable":true
                    }));
                    continue;
                }
                let source = match files.require_source(&entry.home, key) {
                    Ok(s) if s.facts.status == SourceStatus::Ready => s,
                    Ok(_) | Err(KbNotFound) => continue,
                    Err(err) => return Err(err),
                };
                if action == "read" {
                    return Ok(json!(body(files, entry, key)?));
                }
                let at = source.provenance.as_ref().map_or(0, |p| p.occurred_at_ms);
                let editable = source.provenance.is_some() && scope != "restricted" && entry.evidence.is_empty();
                items.push(json!({
                    "id":key, "title":source.display_title(), "at":at, "kind":entry.kind, "scope":scope,
                    "state":if entry.pending {"pending"} else {"active"}, "kb":entry.home,
                    "revision":source.facts.content_hash, "editable":editable, "removable":source.provenance.is_some()
                }));
            }
            if action == "read" {
                return Err(KbNotFound);
            }
            items.sort_by_key(|r| std::cmp::Reverse(r["at"].as_i64().unwrap_or_default()));
            Ok(json!({"items":items}))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn desktop_feed_scope_rechecks_agent_access_and_forget() {
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::new(dir.path().into());
        store.ensure_pool().unwrap();
        let id = store
            .publish_projected_source(
                None,
                "record",
                SourceOwner {
                    kind: "record".into(),
                    id: "one".into(),
                    revision: 1,
                },
                "first",
                "example",
                1,
            )
            .unwrap()
            .unwrap()
            .id;
        let change = |scope: &str| store.center(json!({"action":"scope","id":id,"scope":scope}));
        let agent = Principal {
            agent: "worker".into(),
            project: None,
            session: "s".into(),
            generation: 1,
            audience: Audience::Private,
        };
        let read = || store.controlled(&agent, "read", json!({"id":id}));
        assert!(read().is_err());
        change("user").unwrap();
        assert!(read().is_ok());
        change("private").unwrap();
        assert!(read().is_err());
        store.center(json!({"action":"forget","id":id})).unwrap();
        assert!(store.center(json!({"action":"read","id":id})).is_err());
    }
    #[test]
    fn desktop_access_and_retention_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let store = KnowledgeStore::new(dir.path().into());
        let mut access = json!({"action":"access","agent":"worker"});
        assert_eq!(store.center(access.clone()).unwrap()["enabled"], true);
        access["enabled"] = json!(false);
        assert_eq!(store.center(access).unwrap()["enabled"], false);
        assert!(store
            .center(json!({"action":"retention","feed":"other","days":1}))
            .is_err());
        assert!(store
            .center(json!({"action":"scope","id":"missing","scope":"user"}))
            .is_err());
    }
}
