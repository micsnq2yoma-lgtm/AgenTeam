//! Loopback tests for the IMAP transport against a strict mock server.
//!
//! The mock enforces its own wire policy, independent of what each test
//! expects: any command outside it panics the server thread (failing the
//! test) and every received command is recorded so tests can also assert that
//! nothing that writes, moves or deletes mail was ever sent.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use base64::Engine as _;
use io_imap::client::{ImapClient, ImapClientStd};

use super::error::MailErrorCode;
use super::transport::{
    Admission, Credential, GatedStream, ImapSession, ImapTransport, SearchQuery, TransportOptions,
};

const HEADERS: [(u32, &str, &str, &str, bool); 3] = [
    (
        1,
        "Quarterly invoice",
        "Billing <billing@example.invalid>",
        "Mon, 30 Nov 2026 10:00:00 +0000",
        true,
    ),
    (
        2,
        "Lunch on Friday?",
        "Alex <alex@example.invalid>",
        "Tue, 01 Dec 2026 09:30:00 +0000",
        false,
    ),
    (
        3,
        "Invoice reminder",
        "Billing <billing@example.invalid>",
        "Wed, 02 Dec 2026 08:15:00 +0000",
        false,
    ),
];
const FULL_MESSAGE: &[u8] = b"From: Billing <billing@example.invalid>\r\nMessage-ID: <m3@example.invalid>\r\nSubject: Invoice reminder\r\n\r\nPlease pay.\r\n";
/// The SASL XOAUTH2 initial response the mock accepts (Google's documented form).
const XOAUTH2_EXPECTED: &str = "user=me@gmail.example\x01auth=Bearer good-token\x01\x01";
const UID_VALIDITY: u32 = 7;
const DRAFT: &[u8] = b"To: billing@example.invalid\r\nSubject: Re: Invoice reminder\r\n\r\nOn it.";

/// Commands the mock will answer. Anything else is a test failure.
fn allowed(command: &str) -> bool {
    // Reads must PEEK: a plain BODY[] or RFC822 fetch would mark mail as read.
    let peek_stripped = command.replace("BODY.PEEK[", "");
    let reads_peek_only = !peek_stripped.contains("BODY[") && !peek_stripped.contains("RFC822");
    command == "EXAMINE INBOX"
        || command == "LIST \"\" \"*\""
        || command.starts_with("UID SEARCH ")
        || (command.starts_with("UID FETCH ") && command.contains("BODY.PEEK[") && reads_peek_only)
        || command.starts_with("APPEND Drafts (\\Draft) {")
        || command == "LOGOUT"
        || command.starts_with("LOGIN ")
        || command.starts_with("AUTHENTICATE XOAUTH2")
}

/// A real server numbers messages 1..n in arrival order, independent of their
/// UIDs. The mock does the same, so a UID mistaken for a sequence number (or the
/// reverse) can no longer pass by coincidence.
const SEQUENCE_OFFSET: u32 = 100;

fn uids_in(command: &str) -> Vec<u32> {
    let set = command
        .trim_start_matches("UID FETCH ")
        .split(' ')
        .next()
        .unwrap_or("");
    let mut out = Vec::new();
    for part in set.split(',') {
        match part.split_once(':') {
            Some((a, b)) => {
                let (a, b): (u32, u32) = (a.parse().unwrap(), b.parse().unwrap());
                out.extend(a.min(b)..=a.max(b));
            }
            None => out.push(part.parse().unwrap()),
        }
    }
    out
}

struct Mock {
    addr: std::net::SocketAddr,
    log: Arc<Mutex<Vec<String>>>,
    handle: JoinHandle<()>,
}

impl Mock {
    fn commands(&self) -> Vec<String> {
        self.log.lock().unwrap().clone()
    }

    fn finish(self) -> Vec<String> {
        self.handle.join().unwrap();
        let log = self.log.lock().unwrap().clone();
        log
    }
}

fn serve() -> Mock {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    let handle = thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(sock.try_clone().unwrap());
        sock.write_all(b"* OK [CAPABILITY IMAP4rev1] ready\r\n")
            .unwrap();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                break;
            }
            let (tag, command) = line.trim_end().split_once(' ').unwrap();
            seen.lock().unwrap().push(command.to_string());
            assert!(
                allowed(command),
                "command outside the mock policy: {command}"
            );
            if command.starts_with("AUTHENTICATE XOAUTH2") {
                // Initial response inline (SASL-IR) or after a continuation.
                let encoded = match command.split_whitespace().nth(2) {
                    Some(inline) => inline.to_string(),
                    None => {
                        sock.write_all(b"+ \r\n").unwrap();
                        let mut reply = String::new();
                        reader.read_line(&mut reply).unwrap();
                        reply.trim_end().to_string()
                    }
                };
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .unwrap();
                if decoded != XOAUTH2_EXPECTED.as_bytes() {
                    write!(sock, "{tag} NO [AUTHENTICATIONFAILED] rejected\r\n").unwrap();
                    continue;
                }
            } else if command.starts_with("UID SEARCH") {
                let mut hits: Vec<u32> = HEADERS
                    .iter()
                    .filter(|h| !command.contains("UNSEEN") || !h.4)
                    .map(|h| h.0)
                    .collect();
                hits.sort_unstable();
                let ids: Vec<String> = hits.iter().map(u32::to_string).collect();
                write!(sock, "* SEARCH {}\r\n", ids.join(" ")).unwrap();
            } else if command.starts_with("UID FETCH") && command.contains("HEADER.FIELDS") {
                for uid in uids_in(command) {
                    let (_, subject, from, date, seen_flag) =
                        HEADERS.iter().find(|h| h.0 == uid).unwrap();
                    let header = format!(
                        "Subject: {subject}\r\nFrom: {from}\r\nDate: {date}\r\nMessage-ID: <m{uid}@example.invalid>\r\n\r\n"
                    );
                    let flags = if *seen_flag { "\\Seen" } else { "" };
                    write!(
                        sock,
                        "* {} FETCH (UID {uid} FLAGS ({flags}) BODY[HEADER.FIELDS (SUBJECT FROM DATE MESSAGE-ID REPLY-TO)] {{{}}}\r\n",
                        uid + SEQUENCE_OFFSET,
                        header.len()
                    )
                    .unwrap();
                    sock.write_all(header.as_bytes()).unwrap();
                    sock.write_all(b")\r\n").unwrap();
                }
            } else if command.starts_with("UID FETCH") {
                let uid = uids_in(command)[0];
                if uid == 3 {
                    write!(
                        sock,
                        "* {} FETCH (UID 3 BODY[] {{{}}}\r\n",
                        3 + SEQUENCE_OFFSET,
                        FULL_MESSAGE.len()
                    )
                    .unwrap();
                    sock.write_all(FULL_MESSAGE).unwrap();
                    sock.write_all(b")\r\n").unwrap();
                }
            } else if command.starts_with("APPEND") {
                sock.write_all(b"+ ready\r\n").unwrap();
                let mut data = vec![0; DRAFT.len()];
                reader.read_exact(&mut data).unwrap();
                assert_eq!(data, DRAFT);
                let mut end = [0; 2];
                reader.read_exact(&mut end).unwrap();
            } else if command.starts_with("EXAMINE") {
                write!(sock, "* OK [UIDVALIDITY {UID_VALIDITY}] numbering\r\n").unwrap();
            } else if command.starts_with("LIST") {
                sock.write_all(b"* LIST (\\HasNoChildren) \"/\" INBOX\r\n")
                    .unwrap();
                sock.write_all(b"* LIST (\\HasNoChildren \\Drafts) \"/\" \"Entw&APw-rfe\"\r\n")
                    .unwrap();
                sock.write_all(b"* LIST (\\HasNoChildren) \"/\" Drafts\r\n")
                    .unwrap();
            } else if command == "LOGOUT" {
                sock.write_all(b"* BYE done\r\n").unwrap();
            }
            write!(sock, "{tag} OK done\r\n").unwrap();
            if command == "LOGOUT" {
                break;
            }
        }
    });
    Mock { addr, log, handle }
}

fn session(mock: &Mock, gate: Arc<Admission>, server_side_filters: bool) -> ImapTransport {
    let socket = TcpStream::connect(mock.addr).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut client = ImapClientStd::new(GatedStream {
        stream: socket,
        gate: gate.clone(),
    });
    client.greeting().unwrap();
    client
        .login("fixture", "fixture", Default::default())
        .unwrap();
    ImapTransport::over(
        client,
        gate,
        TransportOptions {
            server_side_filters,
        },
    )
}

fn open_gate() -> Arc<Admission> {
    Admission::new(|| true)
}

#[test]
fn search_returns_newest_first_summaries_with_unread_state() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    let found = transport
        .search("INBOX", &SearchQuery::default(), 10)
        .unwrap();
    assert_eq!(found.uid_validity, Some(UID_VALIDITY));
    let found = found.messages;
    let uids: Vec<u32> = found.iter().map(|s| s.uid).collect();
    assert_eq!(uids, vec![3, 2, 1]);
    assert_eq!(found[0].subject, "Invoice reminder");
    assert_eq!(found[0].from, "Billing <billing@example.invalid>");
    assert_eq!(found[0].message_id.as_deref(), Some("m3@example.invalid"));
    assert!(found[0].date_ms.is_some());
    // \Seen on message 1 only.
    assert!(!found[2].unread && found[1].unread && found[0].unread);
    transport.logout();
    let commands = mock.finish();
    assert!(
        commands.iter().any(|c| c == "EXAMINE INBOX"),
        "reads must use EXAMINE"
    );
}

#[test]
fn unseen_only_and_the_limit_are_honoured() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    let query = SearchQuery {
        unseen_only: true,
        ..Default::default()
    };
    let found = transport.search("INBOX", &query, 1).unwrap().messages;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].uid, 3);
    transport.logout();
    assert!(mock.finish().iter().any(|c| c.contains("UNSEEN")));
}

#[test]
fn when_the_server_cannot_filter_terms_and_dates_are_matched_locally() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), false);
    let query = SearchQuery {
        terms: vec!["INVOICE".into()],
        ..Default::default()
    };
    let found = transport.search("INBOX", &query, 10).unwrap().messages;
    let uids: Vec<u32> = found.iter().map(|s| s.uid).collect();
    assert_eq!(
        uids,
        vec![3, 1],
        "both invoice mails, newest first, case-insensitively"
    );
    // A since filter keeps the same calendar-day granularity as the server's.
    let since = 1_764_547_200_000; // 2025-12-01 00:00 UTC is before every fixture
    let none = transport
        .search(
            "INBOX",
            &SearchQuery {
                since_ms: Some(since + 400 * 86_400_000),
                ..Default::default()
            },
            10,
        )
        .unwrap()
        .messages;
    assert!(none.is_empty());
    transport.logout();
    let commands = mock.finish();
    assert!(
        commands
            .iter()
            .filter(|c| c.starts_with("UID SEARCH"))
            .all(|c| !c.contains("TEXT") && !c.contains("SINCE") && !c.contains("SUBJECT")),
        "unreliable server filters must not be sent: {commands:?}"
    );
}

#[test]
fn a_whole_message_is_fetched_with_peek_and_oversize_is_refused() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    let message = transport.fetch_message("INBOX", 3, None, 4096).unwrap();
    assert_eq!(message.raw, FULL_MESSAGE);
    assert_eq!(message.uid_validity, Some(UID_VALIDITY));
    let same = transport
        .fetch_message("INBOX", 3, Some(UID_VALIDITY), 4096)
        .unwrap();
    assert_eq!(same.raw, FULL_MESSAGE);
    let renumbered = transport
        .fetch_message("INBOX", 3, Some(UID_VALIDITY + 1), 4096)
        .unwrap_err();
    assert_eq!(renumbered.code, MailErrorCode::MessageNotFound);
    let error = transport.fetch_message("INBOX", 3, None, 16).unwrap_err();
    assert_eq!(error.code, MailErrorCode::TooLarge);
    transport.logout();
    let commands = mock.finish();
    assert!(
        commands
            .iter()
            .filter(|c| c.starts_with("UID FETCH"))
            .all(|c| c.contains("BODY.PEEK[")),
        "{commands:?}"
    );
}

#[test]
fn a_missing_message_is_reported_not_returned_empty() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    let error = transport
        .fetch_message("INBOX", 99, None, 4096)
        .unwrap_err();
    assert_eq!(error.code, MailErrorCode::MessageNotFound);
    assert_eq!(
        transport
            .fetch_message("INBOX", 0, None, 4096)
            .unwrap_err()
            .code,
        MailErrorCode::InvalidRequest
    );
    transport.logout();
    mock.finish();
}

#[test]
fn a_draft_is_appended_flagged_draft_to_the_named_mailbox_only() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    transport.append_draft("Drafts", DRAFT).unwrap();
    transport.logout();
    let commands = mock.finish();
    let appends: Vec<_> = commands
        .iter()
        .filter(|c| c.starts_with("APPEND"))
        .collect();
    assert_eq!(appends.len(), 1);
    assert_eq!(
        appends[0],
        &format!("APPEND Drafts (\\Draft) {{{}}}", DRAFT.len())
    );
}

#[test]
fn a_refused_admission_stops_all_traffic_and_stays_refused() {
    let mock = serve();
    let allow = Arc::new(AtomicBool::new(true));
    let flag = allow.clone();
    let gate = Admission::new(move || flag.load(Ordering::SeqCst));
    let mut transport = session(&mock, gate.clone(), true);
    transport
        .search("INBOX", &SearchQuery::default(), 5)
        .unwrap();
    let before = mock.commands().len();

    allow.store(false, Ordering::SeqCst);
    let error = transport
        .search("INBOX", &SearchQuery::default(), 5)
        .unwrap_err();
    assert_eq!(error.code, MailErrorCode::EgressBlocked);
    // Restoring the policy must not revive the session or retry a write.
    allow.store(true, Ordering::SeqCst);
    assert_eq!(
        transport.append_draft("Drafts", DRAFT).unwrap_err().code,
        MailErrorCode::EgressBlocked
    );
    assert_eq!(
        mock.commands().len(),
        before,
        "no command may reach the server after refusal"
    );
    drop(transport);
    mock.finish();
}

#[test]
fn mailbox_names_and_search_text_are_validated_before_the_wire() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    for bad in ["", "in\nbox"] {
        let error = transport
            .search(bad, &SearchQuery::default(), 5)
            .unwrap_err();
        assert_eq!(error.code, MailErrorCode::InvalidRequest, "{bad:?}");
    }
    assert_eq!(mock.commands().len(), 1, "only LOGIN was sent");
    transport.logout();
    mock.finish();
}

fn bare_client(mock: &Mock, gate: &Arc<Admission>) -> ImapClientStd {
    let socket = TcpStream::connect(mock.addr).unwrap();
    socket
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut client = ImapClientStd::new(GatedStream {
        stream: socket,
        gate: gate.clone(),
    });
    client.greeting().unwrap();
    client
}

#[test]
fn xoauth2_sends_the_bearer_token_in_google_s_format_and_nothing_else() {
    let mock = serve();
    let gate = open_gate();
    let mut client = bare_client(&mock, &gate);
    ImapTransport::authenticate_for_test(
        &mut client,
        "me@gmail.example",
        Credential::AccessToken("good-token"),
        &gate,
    )
    .unwrap();
    let transport = ImapTransport::over(
        client,
        gate,
        TransportOptions {
            server_side_filters: true,
        },
    );
    transport.logout();
    let commands = mock.finish();
    assert!(
        commands[0].starts_with("AUTHENTICATE XOAUTH2"),
        "{commands:?}"
    );
    assert!(
        commands.iter().all(|c| !c.starts_with("LOGIN")),
        "an OAuth account must never fall back to a password LOGIN: {commands:?}"
    );
}

#[test]
fn a_rejected_access_token_is_an_auth_failure() {
    let mock = serve();
    let gate = open_gate();
    let mut client = bare_client(&mock, &gate);
    let error = ImapTransport::authenticate_for_test(
        &mut client,
        "me@gmail.example",
        Credential::AccessToken("expired-token"),
        &gate,
    )
    .unwrap_err();
    assert_eq!(error.code, MailErrorCode::AuthFailed);
    drop(client);
    mock.finish();
}

#[test]
fn the_drafts_folder_comes_from_the_server_s_drafts_marker_with_a_read_only_list() {
    let mock = serve();
    let mut transport = session(&mock, open_gate(), true);
    // The marked folder wins over the documented name, decoded from modified
    // UTF-7 to the canonical Unicode name the append path expects.
    assert_eq!(transport.drafts_mailbox("Drafts").unwrap(), "Entw\u{fc}rfe");
    transport.logout();
    let commands = mock.finish();
    assert!(
        commands.iter().any(|c| c == "LIST \"\" \"*\""),
        "{commands:?}"
    );
    assert!(
        commands.iter().all(|c| !c.starts_with("CREATE")),
        "a drafts folder is never created"
    );
}
