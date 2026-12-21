use super::*;
use serde_json::json;
fn source(store: &KnowledgeStore, name: &str, text: &str) -> String {
    store.ensure_pool().unwrap();
    let links = json!({"connectedAtMs":1,"items":{"ai:a":{"recordId":"a"},"ai:b":{"recordId":"b"},"ai:example":{"recordId":"example"}}});
    fs::write(
        store.app_data_dir.join("plaud_connector.json"),
        links.to_string(),
    )
    .unwrap();
    let id = store
        .publish_projected_source(
            None,
            "record",
            SourceOwner {
                kind: "record".into(),
                id: name.into(),
                revision: 1,
            },
            name,
            text,
            1,
        )
        .unwrap()
        .unwrap()
        .id;
    store
        .controlled(
            &controlled::Principal {
                agent: "local".into(),
                session: "test".into(),
                project: None,
                generation: 1,
                audience: controlled::Audience::Desktop,
            },
            "approve",
            json!({"id":id}),
        )
        .unwrap();
    id
}

#[test]
fn local_round_undo_preserves_locked_and_forgotten() {
    let dir = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(dir.path().into());
    let a = source(&store, "a", "@Alpha first\n@Beta second\n@Delta unlocked");
    let b = source(&store, "b", "@Alpha first\n@Gamma third");
    let r = store
        .curate(Policy::default(), |_, _, _, _| panic!("local outbound"))
        .unwrap();
    assert_eq!(r.changes.len(), 4);
    let id = |name: &str| {
        r.changes
            .iter()
            .find(|x| x.after.text.contains(name))
            .unwrap()
            .id
            .clone()
    };
    let alpha = id("Alpha");
    let beta = id("Beta");
    assert_eq!(
        r.changes
            .iter()
            .find(|x| x.id == alpha)
            .unwrap()
            .after
            .refs
            .len(),
        2
    );
    store.edit_derived(&beta, "manual").unwrap();
    store.dismiss_pool_source(&b).unwrap();
    let u = store.undo_curator(&r.round_id, None).unwrap();
    assert_eq!(u.skipped_user_locked, vec![beta.clone()]);
    assert!(!u.missing.is_empty());
    assert_eq!(u.undone, vec![id("Delta")]);
    assert_eq!(
        u,
        KnowledgeStore::new(dir.path().into())
            .undo_curator(&r.round_id, None)
            .unwrap()
    );
    store
        .locked(|f, _| {
            let c = f.snapshot()?;
            assert!(!c.entries.contains_key(&b));
            assert_eq!(c.derived[&beta].text, "manual");
            assert!(c.entries.contains_key(&a));
            Ok(())
        })
        .unwrap();
}

#[test]
fn reservation_settlement_and_unknown() {
    let mut d = Day::default();
    assert!(d.reserve("one", 60, 100));
    assert!(!d.reserve("two", 60, 100));
    d.settle("one", 20).unwrap();
    assert!(d.reserve("two", 60, 100));
    assert!(!d.reserve("three", 21, 100));
}

#[test]
fn archive_requires_summary_and_grace() {
    assert!(!reclaimable(1, GRACE, "summary"));
    assert!(!reclaimable(1, GRACE + 2, " "));
    assert!(reclaimable(1, GRACE + 2, "summary"));
}

#[test]
fn real_material_archive_restore_and_reclaim() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let kb = store
        .create(KnowledgeBasePatch {
            name: Some("offline".into()),
            ..Default::default()
        })
        .unwrap()
        .id;
    let make = |kind, text: &str| {
        let id = store
            .create_source(
                &kb,
                SourceFacts {
                    kind: SourceKind::Note,
                    current_path: None,
                    content_hash: Some("a".repeat(64)),
                    file_fingerprint: None,
                    status: SourceStatus::Ready,
                },
            )
            .unwrap()
            .id;
        store
            .locked(|f, _| f.write_text(&format!("{kb}/sources/{id}/content.md"), text))
            .unwrap();
        store
            .attach_memory(
                &kb,
                &id,
                MemorySpec {
                    kind,
                    grants: &BTreeSet::from(["user".into()]),
                    project: None,
                    evidence: &[],
                    sensitivity: Sensitivity::Normal,
                    effective_from: None,
                    effective_until: Some(1),
                    supersedes: None,
                },
            )
            .unwrap();
        id
    };
    let keep = make(Kind::Episode, "permanent");
    let empty = make(Kind::Material, " ");
    let restore = make(Kind::Material, "restore this");
    let expired = make(Kind::Material, "remove this");
    let leased = make(Kind::Material, "leased");
    let retained = make(Kind::Material, "retained");
    store.hold_material(&leased, None, Some(GRACE + 4)).unwrap();
    store.hold_material(&retained, Some(true), None).unwrap();
    store.maintain(2, None).unwrap();
    store.restore_archived(&restore).unwrap();
    store.maintain(GRACE + 2, None).unwrap();
    assert!(store.get_source(&kb, &expired).is_ok());
    store.maintain(GRACE + 3, None).unwrap();
    assert!(store.get_source(&kb, &expired).is_err());
    assert!(store.restore_archived(&expired).is_err());
    store
        .locked(|f, _| {
            let c = f.snapshot()?;
            for id in [&leased, &retained] {
                assert!(!c.archives.contains_key(id));
            }
            Ok(())
        })
        .unwrap();
    for id in [restore, keep, empty] {
        assert!(store.get_source(&kb, &id).is_ok());
    }
}

#[test]
fn simultaneous_budget_and_single_undo_are_durable() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let source_id = source(&store, "example", "@Example memo");
    let p = Policy {
        local_rules_only: false,
        kb: store.pool_id().unwrap(),
        model: "selected".into(),
        provider: "test".into(),
        daily_budget: 2400,
        ..Policy::default()
    };
    let first = store
        .curate(p.clone(), |model, body, _, _| {
            assert_eq!(model, "selected");
            assert!(body.contains("memo"));
            let other = KnowledgeStore::new(tmp.path().into());
            let second = other
                .curate(p.clone(), |_, _, _, _| panic!("over budget"))
                .unwrap();
            assert_eq!(second.deferred.as_deref(), Some("daily_budget"));
            Some((json!({"fact":"first","review":"review"}).to_string(), 35))
        })
        .unwrap();
    assert_eq!(first.settled, Some(35));
    let fact = first.changes.iter().find(|x| x.kind == Kind::Fact).unwrap();
    let mut rx = store.subscribe_changes();
    let receipt = store.undo_curator(&first.round_id, Some(&fact.id)).unwrap();
    assert_eq!(receipt.undone, [fact.id.clone()]);
    assert!(
        matches!(rx.try_recv(),Ok(KnowledgeChange::SourceRemoved{source_id,..}) if source_id==fact.id)
    );
    let u = store.undo_curator(&first.round_id, None).unwrap();
    assert_eq!(u.undone.len(), 2);
    assert_eq!(u, store.undo_curator(&first.round_id, None).unwrap());
    let pending = store.curate(p.clone(), |_, _, _, _| None).unwrap();
    assert_eq!(pending.deferred.as_deref(), Some("pending_reconcile"));
    assert_eq!(
        store
            .curate(p, |_, _, _, _| panic!())
            .unwrap()
            .deferred
            .as_deref(),
        Some("daily_budget")
    );
    assert!(store
        .get_source(&store.pool_id().unwrap().unwrap(), &source_id)
        .is_ok());
}

#[test]
fn competing_stores_only_admit_one_unknown_request() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    source(&store, "a", "short context");
    let p = Policy {
        local_rules_only: false,
        kb: store.pool_id().unwrap(),
        model: "fixed".into(),
        provider: "test".into(),
        daily_budget: 2400,
        ..Policy::default()
    };
    let start = std::sync::Barrier::new(3);
    let calls = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..3 {
            s.spawn(|| {
                let client = KnowledgeStore::new(tmp.path().into());
                start.wait();
                client
                    .curate(p.clone(), |_, _, _, _| {
                        calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        None
                    })
                    .unwrap();
            });
        }
    });
    assert_eq!(calls.into_inner(), 1);
}

#[test]
fn revised_sources_invalidate_evidence_and_sensitive_never_leaves() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let id = source(&store, "a", "@Alpha first");
    let secret = source(&store, "b", "private-secret");
    store
        .locked(|f, _| {
            let mut c = f.snapshot()?;
            c.entries.get_mut(&secret).unwrap().sensitivity = Sensitivity::Sensitive;
            c.publish(f)
        })
        .unwrap();
    let p = Policy {
        local_rules_only: false,
        kb: store.pool_id().unwrap(),
        model: "fixed".into(),
        provider: "test".into(),
        daily_budget: 5000,
        ..Policy::default()
    };
    let r = store
        .curate(p, |_, body, _, _| {
            assert!(!body.contains("private-secret"));
            store
                .publish_projected_source(
                    Some(&id),
                    "record",
                    SourceOwner {
                        kind: "record".into(),
                        id: "a".into(),
                        revision: 2,
                    },
                    "a",
                    "@Alpha revised",
                    2,
                )
                .unwrap();
            Some((json!({"fact":"stale"}).to_string(), 20))
        })
        .unwrap();
    assert_eq!(r.changes.len(), 1);
    store
        .locked(|f, _| {
            let c = f.snapshot()?;
            assert!(c.derived.is_empty());
            Ok(())
        })
        .unwrap();
}

#[test]
fn undo_purges_published_vectors_across_reopen() {
    use crate::knowledge::{
        online_embedding::KnowledgeEmbeddingService,
        vector_index::{KnowledgeVectorIndex, VectorChunkEntry},
    };
    use std::sync::Arc;
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    source(&store, "a", "@Alias memo");
    let kb = store.pool_id().unwrap().unwrap();
    let r = store.run_selected(Policy::default()).unwrap();
    let id = r.changes[0].id.clone();
    let vectors = Arc::new(KnowledgeVectorIndex::new(tmp.path().into()));
    let engine = Arc::new(crate::search::SearchEngine::new(tmp.path().into()).unwrap());
    engine.attach_knowledge_embedding(
        vectors.clone(),
        Arc::new(KnowledgeEmbeddingService::new(tmp.path().into())),
    );
    assert!(store.search_engine.set(Arc::downgrade(&engine)).is_ok());
    vectors
        .publish_revision(
            &kb,
            "offline",
            1,
            vec![VectorChunkEntry {
                kb_id: kb.clone(),
                source_id: id.clone(),
                chunk_id: "chunk".into(),
                chunk_content_hash: "a".repeat(64),
                title: "offline".into(),
                prefix: String::new(),
                page: None,
                snippet: "memo".into(),
                vector: vec![1],
                scale: 1.0,
            }],
        )
        .unwrap();
    assert_eq!(vectors.current_entries(&kb, "offline").len(), 1);
    store.undo_curator(&r.round_id, None).unwrap();
    let reopened = KnowledgeVectorIndex::new(tmp.path().into());
    assert_eq!(reopened.active_generation(&kb).unwrap().entry_count, 0);
    assert!(reopened.current_entries(&kb, "offline").is_empty());
    assert!(store.search_document(&kb, &id).is_err());
}
