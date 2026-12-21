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
}

#[test]
fn aliases_and_evidence_only_narrow_access() {
    let mut c = Catalog::default();
    let aliases = vec!["record-mac".into(), "plaud-mac".into()];
    let mut a = Entry::legacy("pool", aliases.clone());
    a.scopes.insert("project:p".into());
    a.sensitive = true;
    c.entries.insert("a".into(), a.clone());
    a.scopes.insert("user".into());
    a.sensitive = false;
    c.entries.insert("b".into(), a);
    assert!(c.derive(Kind::AgentNote, &[], None).is_err());
    let fact = c.derive(Kind::Fact, &["a".into(), "b".into()], None).unwrap();
    assert!(fact.sensitive && !fact.scopes.contains("user"));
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
        let state = serde_json::json!({"items": {"global:voice": {"recordId": id}}});
        fs::write(tmp.path().join("plaud_connector.json"), state.to_string()).unwrap();
    };
    let publish = |store: &KnowledgeStore, id: &str| store.publish_projected_source(
        None, "record", SourceOwner { kind: "record".into(), id: id.into(), revision: 1 },
        "title", "sample", 10).unwrap();
    mapping("first");
    let source = publish(&store, "first").unwrap();
    store.dismiss_pool_source(&source.id).unwrap();
    mapping("second");
    let again = KnowledgeStore::new(tmp.path().into());
    assert!(publish(&again, "second").is_none());
    assert!(again.list_sources(&pool).unwrap().is_empty());
}
