use super::*;

fn legacy() -> Task {
    serde_json::from_value(serde_json::json!({
        "id":"t","name":"每周提醒","executor":"agent","workspaceId":"ws",
        "executionMode":"recurring","cronExpression":"0 9 * * 1","cronTimezone":"Asia/Shanghai",
        "sessionIds":[],"status":"running","tags":[],"createdAt":1,"updatedAt":1,
        "statusHistory":[],"dispatchOrigin":"direct"
    }))
    .unwrap()
}

#[test]
fn managed_kinds_match_shared_contract() {
    let kinds: Vec<String> = serde_json::from_str(include_str!(
        "../../../src/shared/fixtures/managed-task-kinds.json"
    ))
    .unwrap();
    assert_eq!(
        kinds,
        [
            MANAGED_KIND_MEMORY_GARDENER,
            MANAGED_KIND_MEMORY_MOLT,
            MANAGED_KIND_MEMORY_AUTO_UPDATE_BATCH,
            MANAGED_KIND_KNOWLEDGE_CURATOR
        ]
    );
    assert!(kinds.iter().all(|kind| is_supported_managed_kind(kind)));
}

#[tokio::test]
async fn read_only_classification_preserves_legacy_job() {
    let dir = tempfile::tempdir().unwrap();
    let mut row = legacy();
    let path = dir.path().join("tasks.jsonl");
    let bytes = serde_json::to_vec(&row).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    let store = TaskStore::new(dir.path().into());
    let loaded = store.get("t").await.unwrap();
    assert_eq!(loaded.audience, None);
    assert_eq!(
        classify_task_audience(&loaded),
        TaskAudience::UserAutomation
    );
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    row.name = "PR #388 CI 巡检".into();
    assert_eq!(classify_task_audience(&row), TaskAudience::InternalWatcher);
    row.name = "PR/CI巡检".into();
    assert_eq!(classify_task_audience(&row), TaskAudience::InternalWatcher);
    row.execution_mode = TaskExecutionMode::Once;
    row.name = "检查".into();
    assert_eq!(classify_task_audience(&row), TaskAudience::Unclassified);
    row.audience = Some(TaskAudience::UserAutomation);
    row.managed_kind = Some("knowledge_curator".into());
    assert_eq!(classify_task_audience(&row), TaskAudience::System);
    store
        .set_audience("t", TaskAudience::InternalWatcher, Some("跟进".into()))
        .await
        .unwrap();
    let row = TaskStore::new(dir.path().into()).get("t").await.unwrap();
    assert_eq!(row.status, TaskStatus::Running);
    assert_eq!(row.cron_expression, loaded.cron_expression);
    assert_eq!(row.cron_timezone, loaded.cron_timezone);
    assert_eq!(row.audience, Some(TaskAudience::InternalWatcher));
    assert!(row.lease_policy.is_none());
}

#[tokio::test]
async fn only_explicit_exclusive_same_generation_watchers_retire() {
    let dir = tempfile::tempdir().unwrap();
    let store = TaskStore::new(dir.path().into());
    let mut expected = HashMap::new();
    for (id, audience) in [
        ("old", None),
        ("rule", Some(TaskAudience::UserAutomation)),
        ("system", Some(TaskAudience::System)),
        ("unknown", Some(TaskAudience::Unclassified)),
        ("stale", Some(TaskAudience::InternalWatcher)),
        ("shared", Some(TaskAudience::InternalWatcher)),
        ("owned", Some(TaskAudience::InternalWatcher)),
        ("managed", Some(TaskAudience::InternalWatcher)),
    ] {
        let mut row = legacy();
        row.id = id.into();
        row.audience = audience;
        row.trigger = Some(
            serde_json::from_value(serde_json::json!({
                "source":{"type":"time"},
                "detector":{"type":"command","command":{"executable":"detector"}}
            }))
            .unwrap(),
        );
        let state = crate::task_trigger::TaskTriggerRuntimeState {
            checkpoint_revision: 42,
            pending_activation: Some(
                serde_json::from_value(serde_json::json!({
                    "event":{"id":"late","kind":"changed","occurredAt":"2026-01-01T00:00:00Z"},
                    "handoff":{"summary":"test"},
                    "reason":{"code":"test","message":"test"},
                    "detectedAt":1,"taskUpdatedAt":1,"deliveryState":"pending"
                }))
                .unwrap(),
            ),
            ..Default::default()
        };
        write_atomic_text(
            &store.trigger_state_path(id).unwrap(),
            &serde_json::to_string(&state).unwrap(),
        )
        .unwrap();
        if id == "managed" {
            row.managed_kind = Some("knowledge_curator".into());
        }
        row.parent_matter_id = Some("m".into());
        row.lease_policy = Some(TaskLeasePolicy {
            kind: if id == "shared" {
                LeaseKind::SharedWatchers
            } else {
                LeaseKind::ExclusiveSingleMatter
            },
            generation: 7,
            parent_ids: if id == "shared" {
                vec!["m".into(), "other".into()]
            } else {
                vec!["m".into()]
            },
        });
        store.inner.write().await.insert(row.id.clone(), row);
        expected.insert(id.to_string(), if id == "stale" { 6 } else { 7 });
    }
    store
        .retire_internal_watchers_for_matter("m", &expected)
        .await
        .unwrap();
    let reopened = TaskStore::new(dir.path().into());
    for id in expected.keys() {
        let row = reopened.get(id).await.unwrap();
        let state = reopened.read_trigger_state(id).await.unwrap();
        assert_eq!(state.checkpoint_revision, 42);
        assert_eq!(state.pending_activation.is_none(), id == "owned");
        if id == "owned" {
            assert_eq!(row.status, TaskStatus::Stopped);
            assert!(row.continuity.require_ordinary_access(row.status).is_err());
        } else {
            assert_eq!(row.status, TaskStatus::Running);
            assert!(!row.continuity.revoked);
            assert_eq!(
                row.parent_matter_id.as_deref(),
                Some(if id == "shared" { "other" } else { "m" })
            );
        }
    }
}
