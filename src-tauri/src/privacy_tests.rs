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