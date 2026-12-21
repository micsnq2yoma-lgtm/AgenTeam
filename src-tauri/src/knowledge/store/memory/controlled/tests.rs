use super::*;
use serde_json::json;

fn actor(project: Option<&str>) -> Principal {
    Principal {
        agent: "worker".into(),
        project: project.map(str::to_owned),
        session: "s".into(),
        generation: 1,
        audience: Audience::Desktop,
    }
}

#[test]
fn notes_require_project_and_cursors_cannot_cross_boundaries() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    let mut a = actor(None);
    let call = |a: &Principal, action: &str, body| store.controlled(a, action, body);
    assert!(call(&a, "note", json!({"text":"hello"})).is_err());
    a.project = Some("A".into());
    let id = call(&a, "note", json!({"text":"hello"})).unwrap()["id"].clone();
    call(&a, "remember", json!({"text":"hello two"})).unwrap();
    let page = call(&a, "search", json!({"query":"hello","limit":1})).unwrap();
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert!(call(
        &a,
        "search",
        json!({"query":"other","limit":1,"cursor":page["nextCursor"]})
    )
    .is_err());
    assert!(call(&actor(Some("B")), "read", json!({"id":id})).is_err());
    assert!(call(&a, "read", json!({"id":id})).is_ok());
    assert!(call(&a, "note", json!({"text":"x","scope":"user"})).is_err());
    call(&a, "forget", json!({"id":id})).unwrap();
    assert!(call(&a, "read", json!({"id":id})).is_err());
}

#[test]
fn approval_survives_sync_and_user_switch_is_live() {
    let tmp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(tmp.path().into());
    store.ensure_pool().unwrap();
    let a = actor(Some("A"));
    let state = json!({"connectedAtMs":1,"items":{"ai:voice":{"recordId":"one"}}});
    fs::write(tmp.path().join("plaud_connector.json"), state.to_string()).unwrap();
    let publish = |revision| {
        store
            .publish_projected_source(
                None,
                "record",
                SourceOwner {
                    kind: "record".into(),
                    id: "one".into(),
                    revision,
                },
                "title",
                "sample",
                1,
            )
            .unwrap()
    };
    let id = publish(1).unwrap().id;
    assert!(store.controlled(&a, "read", json!({"id":id})).is_err());
    store.controlled(&a, "approve", json!({"id":id})).unwrap();
    assert_eq!(
        publish(2).unwrap().provenance.unwrap().admission,
        Admission::Admitted
    );
    let mut b = actor(Some("B"));
    b.agent = "other".into();
    b.audience = Audience::Private;
    assert!(store.controlled(&b, "read", json!({"id":id})).is_ok());
    store
        .controlled(&a, "access", json!({"enabled":false}))
        .unwrap();
    assert!(store.controlled(&a, "read", json!({"id":id})).is_err());
    assert!(store.controlled(&b, "read", json!({"id":id})).is_ok());
    store
        .controlled(&a, "access", json!({"enabled":true}))
        .unwrap();
    let proposal = |op: &str| json!({"proposal":{"section":"preferences","baseRev":0,"operationId":op,"sources":[id],"text":"sample"}});
    store.controlled(&a, "propose", proposal("one")).unwrap();
    store.controlled(&a, "propose", proposal("one")).unwrap();
    assert!(store.controlled(&a, "propose", proposal("two")).is_err());
    let review = store.review_profiles(Default::default()).unwrap();
    let row = &review["profiles"][0];
    assert_eq!(review["proposals"][0]["operationId"], "one");
    let approve = || {
        store.review_profiles(serde_json::from_value(json!({"identity":row["identity"],"expected":row["expected"],"version":row["version"],"action":"approve","section":"preferences","operationId":"one"})).unwrap())
    };
    approve().unwrap();
    assert!(approve().is_err());
    let file = store.app_data_dir.join("profile/USER.md");
    assert!(fs::read_to_string(&file).unwrap().contains("sample"));
    store.controlled(&a, "forget", json!({"id":id})).unwrap();
    assert!(!fs::read_to_string(file).unwrap().contains("sample"));
    assert!(publish(3).is_none());
}

#[test]
fn profile_access_withdraws_only_the_managed_projection() {
    let temp = tempfile::tempdir().unwrap();
    let app = temp.path();
    let home = app.join("projects/team");
    let repo = app.join("external");
    for path in [&home, &repo] {
        fs::create_dir_all(path.join(".claude/rules")).unwrap();
        fs::write(path.join(".claude/rules/03-USER.md"), "team private").unwrap();
    }
    fs::write(
        app.join("projects.json"),
        json!([{"agentId":"alice","path":repo,"teamHomePath":home}]).to_string(),
    )
    .unwrap();
    let store = KnowledgeStore::new(app.to_owned());
    let actor = Principal {
        agent: "alice".into(),
        project: None,
        session: "s".into(),
        generation: 1,
        audience: Audience::Desktop,
    };
    store
        .controlled(&actor, "access", json!({"enabled":false}))
        .unwrap();
    assert_eq!(
        fs::read_to_string(home.join(".claude/rules/03-USER.md")).unwrap(),
        ""
    );
    assert_eq!(
        fs::read_to_string(repo.join(".claude/rules/03-USER.md")).unwrap(),
        "team private"
    );
    store
        .controlled(&actor, "access", json!({"enabled":true}))
        .unwrap();
    assert_eq!(
        fs::read_to_string(home.join(".claude/rules/03-USER.md")).unwrap(),
        "team private"
    );
    assert!(!app.join("profile/USER.md").exists());
}
