//! Structural proofs that the mail connector cannot send, delete, move or flag
//! mail. These read the source and the manifest, so adding a forbidden call or
//! widening the surface fails the build's tests instead of relying on review.

use std::fs;
use std::path::{Path, PathBuf};

const PROTOCOL_TOKEN: &str = concat!("io_", "imap");
/// Files allowed to name the protocol crate: the transport itself and the
/// tests that drive it.
const PROTOCOL_OWNERS: [&str; 3] = ["transport.rs", "transport_tests.rs", "surface_tests.rs"];

fn module_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("src/mail_service")
}

fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// Source text with LF line endings: a Windows checkout may use CRLF, and these
/// tests locate block ends by line.
fn read_source(path: &Path) -> String {
    fs::read_to_string(path).unwrap().replace("\r\n", "\n")
}

fn without_whitespace(source: &str) -> String {
    source.chars().filter(|c| !c.is_whitespace()).collect()
}

/// Every `<something>client.verb(` call in `source`, ignoring line breaks.
fn client_verbs(source: &str) -> Vec<String> {
    let compact = without_whitespace(source);
    let mut verbs = Vec::new();
    for chunk in compact.split("client.").skip(1) {
        let verb: String = chunk
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '#')
            .collect();
        if chunk[verb.len()..].starts_with('(') {
            verbs.push(verb);
        }
    }
    verbs
}

/// `list` is read-only: it names the folders and their RFC 6154 markers so a
/// draft lands in the folder the server marks as drafts.
const ALLOWED_CLIENT_VERBS: [&str; 12] = [
    "id",
    "login",
    "auth_xoauth2",
    "examine",
    "list",
    "search",
    "fetch",
    "fetch_body_stream",
    "append",
    "logout",
    "run",
    "greeting",
];

#[test]
fn the_verb_scan_catches_writes_even_across_formatted_line_breaks() {
    let sneaky = "fn f(&mut self) {
    self.client
        .store(set, kind, flags, opts);
    client.r#move(set, mb, opts);
    self
        .client
        .uid_expunge(set);
}";
    let verbs = client_verbs(sneaky);
    assert_eq!(verbs, vec!["store", "r#move", "uid_expunge"], "{verbs:?}");
    assert!(verbs
        .iter()
        .all(|v| !ALLOWED_CLIENT_VERBS.contains(&v.as_str())));
}

#[test]
fn the_transport_only_calls_read_search_and_draft_verbs_on_the_imap_client() {
    // ImapClientStd also offers store, copy, move, delete, expunge, create,
    // rename and subscribe; the transport may call none of them.
    let verbs = client_verbs(&read_source(&module_dir().join("transport.rs")));
    for verb in &verbs {
        assert!(
            ALLOWED_CLIENT_VERBS.contains(&verb.as_str()),
            "the transport calls `{verb}` on the IMAP client"
        );
    }
    for needed in [
        "examine",
        "search",
        "fetch",
        "fetch_body_stream",
        "append",
        "login",
    ] {
        assert!(
            verbs.iter().any(|v| v == needed),
            "expected a `{needed}` call"
        );
    }
}

#[test]
fn no_mail_source_names_a_write_move_or_delete_protocol_type() {
    let mut files = Vec::new();
    rust_files(&module_dir(), &mut files);
    for file in files {
        let name = file.file_name().unwrap().to_string_lossy().to_string();
        if name == "surface_tests.rs" || name == "transport_tests.rs" {
            continue;
        }
        let source = read_source(&file);
        for forbidden in [
            "ImapMessageStore",
            "ImapMessageCopy",
            "ImapMessageMove",
            "ImapMessageExpunge",
            "ImapMailboxDelete",
            "ImapMailboxCreate",
            "ImapMailboxRename",
            "ImapMailboxSubscribe",
            "StoreType",
            "lettre",
            "SmtpTransport",
            "sendmail",
        ] {
            assert!(!source.contains(forbidden), "{name} mentions `{forbidden}`");
        }
    }
}

#[test]
fn the_protocol_crate_is_private_to_the_transport() {
    let mut files = Vec::new();
    rust_files(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut files,
    );
    let mut found_owner = false;
    for file in files {
        let name = file.file_name().unwrap().to_string_lossy().to_string();
        let in_mail = file.starts_with(module_dir());
        if in_mail && PROTOCOL_OWNERS.contains(&name.as_str()) {
            found_owner |= name == "transport.rs";
            continue;
        }
        let source = read_source(&file);
        assert!(
            !source.contains(PROTOCOL_TOKEN),
            "protocol dependency escaped into {}",
            file.display()
        );
    }
    assert!(
        found_owner,
        "transport.rs must exist and own the dependency"
    );
}

#[test]
fn the_manifest_declares_the_protocol_crate_once_unrenamed_and_no_mail_sender() {
    let manifest =
        fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml")).unwrap();
    let declarations = manifest
        .lines()
        .filter(|line| line.trim_start().starts_with("io-imap"))
        .count();
    assert_eq!(declarations, 1, "io-imap must be declared exactly once");
    assert!(
        !manifest.contains("package = \"io-imap\"") && !manifest.contains("package = 'io-imap'"),
        "io-imap must not be renamed"
    );
    for dependency in manifest
        .lines()
        .map(str::trim_start)
        .filter(|line| !line.starts_with('#'))
    {
        let name = dependency.split('=').next().unwrap_or("").trim();
        assert!(
            !matches!(name, "lettre" | "mail-send" | "smtp-client" | "async-smtp"),
            "an outgoing-mail dependency was added: {name}"
        );
    }
}

#[test]
fn the_session_surface_is_exactly_search_fetch_find_drafts_and_append_draft() {
    let source = read_source(&module_dir().join("transport.rs"));
    let start = source.find("pub trait ImapSession {").unwrap();
    let body = &source[start..source[start..].find("\n}\n").map(|i| start + i).unwrap()];
    let verbs: Vec<&str> = body
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix("fn "))
        .map(|rest| rest.split(['(', '<']).next().unwrap())
        .collect();
    assert_eq!(
        verbs,
        vec!["search", "fetch_message", "drafts_mailbox", "append_draft"]
    );
}

#[test]
fn the_service_exposes_only_the_account_list_and_the_four_mail_abilities() {
    let source = read_source(&module_dir().join("service.rs"));
    let start = source.find("impl MailService {").unwrap();
    let end = start
        + source[start..]
            .find(
                "
}
",
            )
            .unwrap();
    let mut verbs: Vec<&str> = source[start..end]
        .lines()
        .filter_map(|line| line.trim_start().strip_prefix("pub fn "))
        .map(|rest| rest.split(['(', '<']).next().unwrap())
        .collect();
    verbs.sort_unstable();
    assert_eq!(
        verbs,
        vec![
            "accounts",
            "draft_reply",
            "new",
            "read",
            "save_attachment",
            "search",
            // Settings only (M1-surface-design.md §5): sign in + LIST.
            "test_connection",
            "with_oauth"
        ],
        "a new public MailService method is a new ability and needs a design review"
    );
}
