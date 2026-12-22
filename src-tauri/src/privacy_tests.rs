use super::*;

#[test]
fn hard_filter_and_local_numbers() {
    for value in ["4111 1111 1111 1111", "11010519491231002X", "sk-abcdef123456789",
        "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----", "password=secret123"] {
        assert!(!project(value).contains(value));
        assert!(!hard(value).contains(value));
    }
    assert_eq!(project("4111111111111112"), "4111111111111112");
    assert_eq!(project("13800138000 13800138000"), "[手机号#1] [手机号#1]");
    assert!(!OutboundMemoryGate::query(&["test", "Bearer abcd123456"]).is_some());
    assert!(OutboundMemoryGate::query(&["hello"]).is_some());
}

#[test]
fn encrypted_bytes_bind_source_and_revision() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("content.raw.enc");
    let key = derive("fixture pass", &[1;16]).unwrap();
    let data = b"alice@example.org";
    let bytes = seal(&key, "source", "rev", data).unwrap();
    std::fs::write(&file, bytes).unwrap();
    let mut bytes = std::fs::read(file).unwrap();
    assert!(!bytes.windows(data.len()).any(|v| v == data));
    assert_eq!(&**open(&key, "source", "rev", &bytes).unwrap(), data);
    assert!(open(&key, "other", "rev", &bytes).is_none());
    assert!(open(&key, "source", "rev2", &bytes).is_none());
    *bytes.last_mut().unwrap() ^= 1;
    assert!(open(&key, "source", "rev", &bytes).is_none());
}
#[test]
fn locked_envelope_never_falls_back_to_device_key() {
    let master = Zeroizing::new([7;32]);
    let blob = wrap(&master,"fixture pass").unwrap();
    assert!(unlock(&blob,None).is_none());
    assert!(unlock(&blob,Some("wrong")).is_none());
    assert_eq!(*unlock(&blob, Some("fixture pass")).unwrap(),*master);
}

#[test]
fn placeholder_only_fields_are_missing_even_after_decryption() {
    let bytes = encrypted("13800138000 alice@example.org password=secret", "kb/src","r", &["phone".into()], false)
        .unwrap().expect("retained email");
    let data = open(&device_key(None).unwrap(), "kb/src", "r", &bytes).unwrap();
    let text = std::str::from_utf8(&data).unwrap();
    assert!(!text.contains("13800138000") && !text.contains("secret"));
    assert!(text.contains("alice@example.org"));
}

#[test]
fn locked_republish_preserves_existing_ciphertext_until_unlock() {
    use crate::knowledge::store::{KnowledgeStore, SourceOwner};

    let temp = tempfile::tempdir().unwrap();
    let store = KnowledgeStore::new(temp.path().into());
    let kb = store.ensure_pool().unwrap();
    let original = "Contact alice@example.org";
    let publish = |revision| {
        let owner = SourceOwner { kind: "record".into(), id: "fixture".into(), revision };
        store.publish_projected_source(None, "record", owner, "fixture", original, 1)
            .unwrap().unwrap()
    };
    let first = publish(1);
    let id = &first.id;
    let rev = first.facts.content_hash.as_deref().unwrap();
    let file = temp.path().join("knowledge/vault").join(&kb).join(id).join(rev).join("content.raw.enc");
    let before = std::fs::read(&file).unwrap();
    assert!(!before.is_empty());

    // Exercise the real password envelope without changing other tests' credentials.
    let envelope = wrap(&device_key(None).unwrap(), "fixture pass").unwrap();
    TEST_CREDENTIAL.with(|slot| slot.replace(envelope));
    assert!(read_current_raw(&store, &kb, id, rev).is_none());
    let again = publish(2);
    assert_eq!(&again.id, id);
    assert_eq!(again.facts.content_hash.as_deref(), Some(rev));
    assert_eq!(std::fs::read(&file).unwrap(), before);

    // Even an empty field map cannot authorize cleanup while locked.
    store.set_placeholder_fields("record".into(), vec!["email".into()]).unwrap();
    publish(3);
    assert_eq!(std::fs::read(&file).unwrap(), before);

    let key = device_key(Some("fixture pass")).unwrap();
    TEST_CREDENTIAL.with(|slot| slot.replace(key.to_vec()));
    assert_eq!(read_current_raw(&store, &kb, id, rev).as_deref(), Some(original));
    publish(4);
    assert!(read_current_raw(&store, &kb, id, rev).is_none());
}

#[test]
fn qa_memory_vault_roundtrip() {
    // Sandbox config and the keyring builder are process-wide.
    if std::env::var_os("AGENTEAM_VAULT_TEST_CHILD").is_none() {
        let output = crate::process_cmd::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("AGENTEAM_VAULT_TEST_CHILD", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}"
        );
        return;
    }
    struct Forbidden;
    impl keyring::credential::CredentialBuilderApi for Forbidden {
        fn build(
            &self,
            _: Option<&str>,
            _: &str,
            _: &str,
        ) -> keyring::Result<Box<keyring::credential::Credential>> {
            panic!("sandbox attempted system keyring access")
        }
        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }
    keyring::set_default_credential_builder(Box::new(Forbidden));
    let root = tempfile::tempdir().unwrap();
    let args = [
        "qa".into(),
        "--qa-sandbox".into(),
        root.path().join("data").display().to_string(),
    ];
    let cfg = crate::qa_sandbox::init_from_args(&args).unwrap().unwrap();
    assert!(!vault_status().0);
    let key = device_key(None).unwrap();
    let blob = seal(&key, "test", "1", b"qa record").unwrap();
    assert!(cfg.vault_path.exists());
    assert_eq!(
        crate::qa_sandbox::vault_get_bytes(VAULT_SERVICE, VAULT_ACCOUNT)
            .unwrap()
            .unwrap()
            .len(),
        32
    );
    let pass = "sandbox-only";
    assert!(set_vault_session(Some(pass.into())));
    assert!(!vault_status().1);
    assert!(set_vault_session(None));
    assert!(vault_status().1);
    assert!(device_key(None).is_none());
    assert!(!set_vault_session(Some("wrong".into())));
    assert!(set_vault_session(Some(pass.into())));
    assert!(!vault_status().1);
    assert!(set_vault_session(None));
    let unlocked = device_key(Some(pass)).unwrap();
    assert_eq!(
        &**open(&unlocked, "test", "1", &blob).unwrap(),
        b"qa record"
    );
    assert!(open(&unlocked, "test", "2", &blob).is_none());
    std::fs::write(&cfg.vault_path, b"invalid").unwrap();
    assert!(device_key(None).is_none());
    assert!(vault_status().1);
}
