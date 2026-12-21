use super::*;

#[test]
fn sharded_snapshot_survives_unpublished_wal() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    store.locked(|files, _| {
        let mut c = Catalog::default();
        for n in 0..10000 {
            c.entries.insert(format!("src_{n:016}"), Entry::legacy("pool", vec!["a".repeat(220)]));
        }
        for id in ["src_0000000000000001", "src_0000000000009999"] {
            c.entries.get_mut(id).unwrap().scopes.insert("project:x".into());
        }
        assert!(serde_json::to_vec(&c.entries).unwrap().len() > MAX_JSON_BYTES as usize);
        let root = files.prepare_memory(&c, None)?;
        assert!(root.parts.len() > 1);
        assert!(files.snapshot()?.entries.is_empty());
        files.write_json(ROOT, &root)?;
        assert_eq!(files.snapshot()?.entries.len(), 10000);
        c.entries.clear();
        files.prepare_memory(&c, None)?;
        assert_eq!(files.snapshot()?.entries.len(), 10000);
        Ok(())
    }).unwrap();
    let grants = BTreeSet::from(["project:x".to_string()]);
    let mut reader = Reader { actor: "a", session: "s", generation: 1, policy: 2,
        audience: "private", purpose: "read", grants: &grants, sensitive: false };
    let (first, next) = store.memory_page(&reader, None, 1).unwrap();
    assert_eq!(first, ["src_0000000000000001"]);
    let token = next.unwrap();
    assert_eq!(store.memory_page(&reader, Some(&token), 1).unwrap().0, ["src_0000000000009999"]);
    reader.policy += 1;
    assert!(store.memory_page(&reader, Some(&token), 1).is_err());
    reader.audience = "im_group";
    assert!(store.memory_page(&reader, None, 1).is_err());
}

#[test]
fn aliases_and_evidence_only_narrow_access() {
    let mut c = Catalog::default();
    let aliases = vec!["record-mac".into(), "plaud-mac".into()];
    let mut a = Entry::legacy("pool", aliases.clone());
    a.scopes.insert("project:p".into());
    a.sensitivity = Sensitivity::Sensitive;
    c.entries.insert("a".into(), a.clone());
    a.scopes.insert("user".into());
    a.sensitivity = Sensitivity::Normal;
    c.entries.insert("b".into(), a);
    assert!(c.derive(Kind::AgentNote, &[], None).is_err());
    let fact = c.derive(Kind::Fact, &["a".into(), "b".into()], None).unwrap();
    assert!(fact.sensitivity == Sensitivity::Sensitive && !fact.scopes.contains("user"));
    assert!(!fact.allowed("project:p", true, true));
    c.entries.insert("fact".into(), fact);
    c.forget("a", &aliases);
    assert!(aliases.iter().all(|key| c.denied.contains(key)));
    assert_eq!(c.entries["fact"].state, State::Archived);
    assert!(!c.entries.contains_key("a"));
}

#[test]
fn authenticated_page_rejects_changed_query_and_version() {
    let token = seal("20", &("query", 1)).unwrap();
    assert_eq!(open(&token, &("query", 1)).unwrap(), "20");
    assert!(open(&token, &("other", 1)).is_err());
    assert!(open(&token, &("query", 2)).is_err());
}

#[test]
fn real_dual_alias_tombstone_blocks_relinked_record_after_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let pool = store.ensure_pool().unwrap();
    let mapping = |id: &str| {
        let state = serde_json::json!({"connectedAtMs":1, "items": {"global:voice": {"recordId": id}}});
        fs::write(tmp.path().join("plaud_connector.json"), state.to_string()).unwrap();
    };
    let publish = |store: &KnowledgeStore, id: &str| store.publish_projected_source(
        None, "record", SourceOwner { kind: "record".into(), id: id.into(), revision: 1 },
        "title", "sample", 10).unwrap();
    mapping("first");
    let source = publish(&store, "first").unwrap();
    store.dismiss_pool_source(&source.id).unwrap();
    let upgraded = serde_json::json!({"connectedAtMs":2,"accountId":"A",
        "items":{"global@A:voice":{"recordId":"second","accountId":"A"}}});
    fs::write(tmp.path().join("plaud_connector.json"), upgraded.to_string()).unwrap();
    let again = KnowledgeStore::new(tmp.path().into());
    assert!(publish(&again, "second").is_none());
    assert!(again.list_sources(&pool).unwrap().is_empty());
}

#[test]
fn recovery_uses_only_committed_body_and_record() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let kb = store.ensure_pool().unwrap();
    let old = store.publish_projected_source(None, "record",
        SourceOwner { kind: "record".into(), id: "x".into(), revision: 1 },
        "old", "before", 1).unwrap().unwrap();
    for commit in [false, true] {
        store.locked(|files, _| {
            let mut record = files.require_record(&kb, &old.id)?;
            record.source.display_name = Some("new".into());
            record.source.facts.content_hash = Some(format!("{:x}", Sha256::digest(b"after")));
            let pending = Projection {
                kb: kb.clone(), id: old.id.clone(), value: Some((record, "after".into())),
            };
            let root = files.prepare_memory(&files.snapshot()?, Some(&pending))?;
            if commit { files.write_json(ROOT, &root)?; }
            Ok(())
        }).unwrap();
        let reopened = KnowledgeStore::new(tmp.path().into());
        let current = reopened.get_source(&kb, &old.id).unwrap();
        let body = reopened.read_published_content(&kb, &current).unwrap();
        let expected = if commit { ("new", "after") } else { ("old", "before") };
        assert_eq!((current.display_name.as_deref().unwrap(), body.as_str()), expected);
    }
}

#[test]
fn existing_library_is_not_promoted_and_private_notes_require_project() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let kb = store.create(KnowledgeBasePatch {
        name: Some("Scoped".into()), ..Default::default()
    }).unwrap();
    let note = store.create_source(&kb.id, SourceFacts {
        kind: SourceKind::Note, current_path: None, content_hash: None,
        file_fingerprint: None, status: SourceStatus::Ready,
    }).unwrap();
    let grants = BTreeSet::from(["user".to_string()]);
    let spec = |project| MemorySpec {
        kind: Kind::AgentNote, grants: &grants, project, evidence: &[],
        sensitivity: Sensitivity::Normal, effective_from: None, effective_until: None, supersedes: None,
    };
    let mut reader = Reader { actor: "a", session: "s", generation: 1, policy: 2,
        audience: "private", purpose: "read", grants: &grants, sensitive: false };
    assert!(store.memory_page(&reader, None, 20).unwrap().0.is_empty());
    assert!(store.attach_memory(&kb.id, &note.id, spec(None)).is_err());
    store.attach_memory(&kb.id, &note.id, spec(Some("p"))).unwrap();
    assert!(store.memory_page(&reader, None, 20).unwrap().0.is_empty());
    let project = BTreeSet::from(["project:p".to_string()]);
    reader.grants = &project;
    assert_eq!(store.memory_page(&reader, None, 20).unwrap().0, vec![note.id]);
    assert_eq!(store.get(&kb.id).unwrap().scope, kb.scope);
}

#[test]
fn private_record_is_removed_from_all_legacy_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let kb = store.ensure_pool().unwrap();
    let src = store.publish_projected_source(None, "record",
        SourceOwner {kind:"record".into(),id:"test".into(),revision:1},
        "fixture", "password=private alice@example.org", 1).unwrap().unwrap();
    let dir = tmp.path().join("knowledge").join(&kb).join("sources").join(&src.id);
    let text = std::fs::read_to_string(dir.join("content.md")).unwrap();
    assert!(!text.contains("private") && !text.contains("alice"));
    let rev = src.facts.content_hash.unwrap();
    let bytes = store.raw_bytes(&kb,&src.id,&rev).unwrap();
    assert!(!bytes.windows(5).any(|s| s==b"alice"));
    assert!(store.allows_record("test").unwrap());
    store.locked(|files,_| {
        let mut catalog = files.snapshot()?;
        catalog.entries.get_mut(&src.id).unwrap().sensitivity = Sensitivity::Sensitive;
        let root = files.prepare_memory(&catalog,None)?;
        files.write_json(ROOT,&root)
    }).unwrap();
    assert!(!store.allows_record("test").unwrap());
    assert!(store.memory_denials().unwrap().contains(&(kb,src.id)));
}

#[test]
fn stable_plaud_identity_survives_region_change() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    store.ensure_pool().unwrap();
    let publish = |region: &str, id: &str| {
        let key = format!("{region}@A:voice");
        let state = serde_json::json!({"connectedAtMs":1,"accountId":"A",
            "items":{(key): {"accountId":"A","recordId":id}}});
        fs::write(tmp.path().join("plaud_connector.json"), state.to_string()).unwrap();
        store.publish_projected_source(None, "record",
            SourceOwner { kind: "record".into(), id: id.into(), revision: 1 },
            "title", "sample", 10).unwrap()
    };
    let source = publish("ai", "first").unwrap();
    assert_eq!(source.provenance.unwrap().admission, Admission::Pending);
    assert!(!store.allows_record("first").unwrap());
    let page = store.stream(pool::KnowledgeStreamQuery::default()).unwrap();
    assert_eq!(page.items[0].admission, Admission::Pending);
    fs::remove_file(tmp.path().join("plaud_connector.json")).unwrap();
    store.set_feed_enabled("plaud", false).unwrap();
    store.dismiss_pool_source(&source.id).unwrap();
    store.set_feed_enabled("plaud", true).unwrap();
    assert!(publish("cn", "next").is_none());
}
