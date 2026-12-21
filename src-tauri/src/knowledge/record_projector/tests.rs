use std::sync::Arc;

use tempfile::{tempdir, TempDir};

use super::*;
use crate::knowledge::store::pool::{KnowledgeStreamQuery, IMPORTED_FEED};
use crate::knowledge::store::{
    KbRole, KnowledgeBasePatch, SourceFacts, SourceKind, SourceStatus,
};
use crate::record::{TextRecordCreateInput, TextRecordUpdateInput};

struct World {
    _dir: TempDir,
    store: Arc<KnowledgeStore>,
    records: Arc<RecordStore>,
}

impl World {
    fn new() -> Self {
        let dir = tempdir().unwrap();
        let store = Arc::new(KnowledgeStore::new(dir.path().join("data")));
        let records = Arc::new(RecordStore::new(dir.path().join("records"), None));
        store.ensure_pool().unwrap();
        Self {
            _dir: dir,
            store,
            records,
        }
    }

    fn projector(&self) -> RecordProjector {
        RecordProjector {
            store: Arc::clone(&self.store),
            records: Arc::clone(&self.records),
            locale: SupportedLocale::ZhCn,
        }
    }

    async fn text(&self, content: &str) -> String {
        self.records
            .create_text(TextRecordCreateInput {
                content: content.into(),
                images: Vec::new(),
            })
            .await
            .unwrap()
            .id
    }

    fn pool(&self) -> String {
        self.store.pool_id().unwrap().unwrap()
    }

    fn projections(&self) -> BTreeMap<String, ProjectedEntry> {
        self.store.projected_entries(RECORD_OWNER_KIND).unwrap()
    }

    fn user_kb(&self, name: &str) -> String {
        self.store
            .create(KnowledgeBasePatch {
                name: Some(name.into()),
                ..KnowledgeBasePatch::default()
            })
            .unwrap()
            .id
    }
}

fn doc(kind: RecordKind, content: &str, media_ms: Option<u64>) -> RecordSearchDocument {
    RecordSearchDocument {
        record_id: "rec".into(),
        kind,
        title: "周会".into(),
        tags: vec!["项目".into()],
        content: content.into(),
        media_ms,
    }
}

#[test]
fn renders_text_and_audio_records_and_skips_audio_without_text() {
    let (title, markdown) =
        render_record(&[doc(RecordKind::Text, "要点一\n要点二", None)], SupportedLocale::ZhCn)
            .unwrap();
    assert_eq!(title, "周会");
    assert_eq!(markdown, "# 周会\n\n#项目\n\n要点一\n要点二\n");

    let audio = [
        doc(RecordKind::Audio, "", None),
        doc(RecordKind::Audio, "张三\n先看预算", Some(65_000)),
        doc(RecordKind::Audio, "现场备注", Some(5_000)),
    ];
    let (_, markdown) = render_record(&audio, SupportedLocale::ZhCn).unwrap();
    assert_eq!(
        markdown,
        "# 周会\n\n#项目\n\n## 转写\n\n00:05\n现场备注\n\n**张三** 01:05\n先看预算\n"
    );

    assert!(render_record(&[doc(RecordKind::Audio, "", None)], SupportedLocale::ZhCn).is_none());
    assert!(render_record(&[doc(RecordKind::Text, "  ", None)], SupportedLocale::ZhCn).is_none());
}

#[tokio::test]
async fn reconcile_projects_every_record_once_and_follows_edits_and_deletes() {
    let world = World::new();
    let projector = world.projector();
    let first = world.text("第一条想法").await;
    let second = world.text("第二条想法").await;

    projector.reconcile().await.unwrap();
    let entries = world.projections();
    assert_eq!(entries.len(), 2);
    let source_id = entries[&first].source_id.clone();
    let hash = entries[&first].content_hash.clone();

    // An unchanged revision is not republished.
    projector.reconcile().await.unwrap();
    assert_eq!(world.projections()[&first].content_hash, hash);

    world
        .records
        .update_text(TextRecordUpdateInput {
            id: first.clone(),
            content: Some("改过的想法".into()),
            images: None,
            converted_task_ids: None,
        })
        .await
        .unwrap();
    projector
        .on_change(&first, RecordChangeKind::Upsert)
        .await
        .unwrap();
    let updated = &world.projections()[&first];
    assert_eq!(updated.source_id, source_id, "the projection keeps its id");
    assert_ne!(updated.content_hash, hash);
    let pool = world.pool();
    let source = world.store.get_source(&pool, &source_id).unwrap();
    assert_eq!(source.facts.kind, SourceKind::Record);
    assert_eq!(source.display_title(), "改过的想法");

    world.records.delete(&second).await.unwrap();
    projector
        .on_change(&second, RecordChangeKind::Delete)
        .await
        .unwrap();
    assert!(!world.projections().contains_key(&second));

    // A Record deleted while nothing listened is removed by the next baseline.
    world.store.set_feed_enabled(RECORD_FEED, false).unwrap();
    world.records.delete(&first).await.unwrap();
    projector.reconcile().await.unwrap();
    assert!(world.projections().is_empty());
}

#[tokio::test]
async fn a_dismissed_projection_never_returns_and_its_record_stays() {
    let world = World::new();
    let projector = world.projector();
    let id = world.text("不想进知识库").await;
    projector.reconcile().await.unwrap();
    let source_id = world.projections()[&id].source_id.clone();

    world.store.dismiss_pool_source(&source_id).unwrap();
    assert!(world.projections().is_empty());
    assert!(world.records.get(&id).await.is_some());

    world
        .records
        .update_text(TextRecordUpdateInput {
            id: id.clone(),
            content: Some("改了也不要".into()),
            images: None,
            converted_task_ids: None,
        })
        .await
        .unwrap();
    projector.on_change(&id, RecordChangeKind::Upsert).await.unwrap();
    projector.reconcile().await.unwrap();
    assert!(world.projections().is_empty());
}

#[tokio::test]
async fn a_disabled_feed_captures_nothing_new() {
    let world = World::new();
    world.store.set_feed_enabled(RECORD_FEED, false).unwrap();
    world.text("关闭时写的").await;
    world.projector().reconcile().await.unwrap();
    assert!(world.projections().is_empty());
}

#[tokio::test]
async fn scopes_decide_which_pool_items_a_knowledge_base_reaches() {
    let world = World::new();
    let projector = world.projector();
    let id = world.text("会议纪要正文").await;
    projector.reconcile().await.unwrap();
    let pool = world.pool();
    let source_id = world.projections()[&id].source_id.clone();
    let kb = world.user_kb("项目 A");
    let other = world.user_kb("周报");

    // The pool is internal: never listed, never editable, never a binding.
    assert!(world.store.list().unwrap().iter().all(|kb| kb.role == KbRole::User));
    assert_eq!(world.store.list().unwrap().len(), 2);
    assert!(world
        .store
        .update(&pool, KnowledgeBasePatch::default())
        .is_err());
    assert!(world.store.delete(&pool).is_err());
    let (scopes, pool_id) = world
        .store
        .resolve_scopes(&[pool.clone(), kb.clone()])
        .unwrap();
    assert_eq!(pool_id.as_deref(), Some(pool.as_str()));
    assert_eq!(scopes.len(), 1, "the pool itself never resolves as a scope");

    // Existing knowledge bases do not silently gain Records.
    assert_eq!(
        world.store.locate_source(&kb, &source_id),
        Err(KnowledgeErrorCode::KbNotFound)
    );
    let reference = format!("kb://{kb}/{source_id}");
    assert!(world.store.resolve_ref(&reference).is_err());

    world
        .store
        .set_scope_rules(&kb, vec![RECORD_FEED.into()], Vec::new())
        .unwrap();
    assert_eq!(world.store.locate_source(&kb, &source_id).unwrap(), pool);
    let resolved = world.store.resolve_ref(&reference).unwrap();
    assert_eq!(resolved.reference.kb_id, kb, "the reference keeps the bound base");
    assert_eq!(resolved.source.id, source_id);
    assert!(world.store.locate_source(&other, &source_id).is_err());

    world.store.pin_pool_source(&other, &source_id).unwrap();
    assert_eq!(world.store.locate_source(&other, &source_id).unwrap(), pool);
    world.store.unpin_pool_source(&other, &source_id).unwrap();
    assert!(world.store.locate_source(&other, &source_id).is_err());

    assert!(world
        .store
        .set_scope_rules(&kb, vec!["browser".into()], Vec::new())
        .is_err());
    assert!(world.store.set_scope_rules(&pool, Vec::new(), Vec::new()).is_err());

    // Removing the projection unpins it everywhere.
    world.store.pin_pool_source(&other, &source_id).unwrap();
    world.store.dismiss_pool_source(&source_id).unwrap();
    let other_kb = world
        .store
        .list()
        .unwrap()
        .into_iter()
        .find(|candidate| candidate.id == other)
        .unwrap();
    assert!(other_kb.scope.pinned.is_empty());
}

#[tokio::test]
async fn the_stream_merges_the_pool_and_user_bases_newest_first() {
    let world = World::new();
    let projector = world.projector();
    let kb = world.user_kb("资料");
    let imported = world
        .store
        .create_source(
            &kb,
            SourceFacts {
                kind: SourceKind::Note,
                current_path: None,
                content_hash: None,
                file_fingerprint: None,
                status: SourceStatus::Ready,
            },
        )
        .unwrap();
    for content in ["一", "二", "三"] {
        world.text(content).await;
        // Distinct creation times keep the expected order deterministic.
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    projector.reconcile().await.unwrap();
    world
        .store
        .set_scope_rules(&kb, vec![RECORD_FEED.into()], Vec::new())
        .unwrap();

    let all = world.store.stream(KnowledgeStreamQuery::default()).unwrap();
    assert_eq!(all.items.len(), 4);
    assert!(all
        .items
        .windows(2)
        .all(|pair| pair[0].occurred_at_ms >= pair[1].occurred_at_ms));
    let records: Vec<_> = all
        .items
        .iter()
        .filter(|item| item.feed == RECORD_FEED)
        .collect();
    assert_eq!(
        records.iter().map(|item| item.title.as_str()).collect::<Vec<_>>(),
        ["三", "二", "一"]
    );
    assert!(records.iter().all(|item| item.in_kbs == [kb.clone()]));
    let note = all.items.iter().find(|item| item.source_id == imported.id).unwrap();
    assert_eq!(note.feed, IMPORTED_FEED);
    assert_eq!(note.home_kb_id, kb);

    let first = world
        .store
        .stream(KnowledgeStreamQuery {
            limit: Some(2),
            ..KnowledgeStreamQuery::default()
        })
        .unwrap();
    let rest = world
        .store
        .stream(KnowledgeStreamQuery {
            cursor: first.next_cursor.clone(),
            limit: Some(2),
            ..KnowledgeStreamQuery::default()
        })
        .unwrap();
    let paged: Vec<_> = first
        .items
        .iter()
        .chain(rest.items.iter())
        .map(|item| item.source_id.clone())
        .collect();
    assert_eq!(
        paged,
        all.items.iter().map(|item| item.source_id.clone()).collect::<Vec<_>>()
    );
    assert!(rest.next_cursor.is_none());

    let only_records = world
        .store
        .stream(KnowledgeStreamQuery {
            feed: Some(RECORD_FEED.into()),
            ..KnowledgeStreamQuery::default()
        })
        .unwrap();
    assert_eq!(only_records.items.len(), 3);
    assert!(world
        .store
        .stream(KnowledgeStreamQuery {
            limit: Some(51),
            ..KnowledgeStreamQuery::default()
        })
        .is_err());
}
