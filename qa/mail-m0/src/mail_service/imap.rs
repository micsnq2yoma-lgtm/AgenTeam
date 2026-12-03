#[cfg(test)]
use io_imap::{
    client::{ImapClient, ImapClientStd, ImapStream},
    rfc3501::search::ImapMessageSearchOptions,
    types::{core::Vec1, mailbox::Mailbox, search::SearchKey},
};
#[cfg(test)]
use std::{
    any::Any,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    thread,
    time::Duration,
};

#[cfg(windows)]
mod live_support;

#[cfg(all(test, windows))]
#[test]
fn netease_draft_mailbox_is_encoded_once_on_the_wire() {
    use io_imap::{
        codec::fragmentizer::Fragmentizer,
        coroutine::{ImapCoroutine, ImapCoroutineState, ImapYield},
        rfc3501::append::{ImapMessageAppend, ImapMessageAppendOptions},
        types::flag::Flag,
    };

    let mut append = ImapMessageAppend::new(
        Mailbox::try_from(live_support::provider("163").unwrap().drafts).unwrap(),
        b"fixture".to_vec(),
        ImapMessageAppendOptions {
            flags: vec![Flag::Draft],
            ..Default::default()
        },
    );
    let mut fragments = Fragmentizer::new(1024);
    assert!(matches!(
        append.resume(&mut fragments, None),
        ImapCoroutineState::Yielded(ImapYield::WantsTag)
    ));
    let ImapCoroutineState::Yielded(ImapYield::WantsWrite(header)) =
        append.resume(&mut fragments, Some(b"A1"))
    else {
        panic!("expected APPEND command header");
    };
    assert_eq!(header, b"A1 APPEND &g0l6P3ux- (\\Draft) {7}\r\n");
}

#[cfg(test)]
struct Socket(TcpStream);
#[cfg(test)]
impl Read for Socket {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        self.0.read(b)
    }
}
#[cfg(test)]
impl Write for Socket {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
#[cfg(test)]
impl ImapStream for Socket {
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
    fn set_read_timeout(&self, t: Option<Duration>) -> io::Result<()> {
        self.0.set_read_timeout(t)
    }
}

fn client_id() -> io_imap::rfc2971::id::ImapServerIdOptions {
    io_imap::rfc2971::id::ImapServerIdOptions {
        parameters: Some(vec![
            ("name".try_into().unwrap(), "AgenTeam".try_into().unwrap()),
            (
                "version".try_into().unwrap(),
                env!("CARGO_PKG_VERSION").try_into().unwrap(),
            ),
        ]),
    }
}

// Synthetic fixtures: the sender differs from Reply-To and there is a parent reference.
#[cfg(test)]
const ORIGINAL: &[u8] = b"From: sender@example.invalid\r\nReply-To: replies@example.invalid\r\nMessage-ID: <original@example.invalid>\r\nReferences: <parent@example.invalid>\r\nSubject: Fixture\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=fixture\r\n\r\n--fixture\r\nContent-Type: text/plain\r\n\r\nOriginal\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=tiny.bin\r\n\r\nfile\r\n--fixture--\r\n";
#[cfg(test)]
const REPLY: &[u8] = b"To: replies@example.invalid\r\nSubject: Re: Fixture\r\nIn-Reply-To: <original@example.invalid>\r\nReferences: <parent@example.invalid> <original@example.invalid>\r\n\r\nTest reply";

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Command {
    Id,
    Login,
    Authenticate,
    Examine,
    Select,
    Search,
    Body,
    Attachment,
    Append,
    Logout,
}

// This is the mock peer's wire policy, independent of the expected sequence. Exact
// operands bind the two PEEK requests and APPEND target to this session's fixture.
#[cfg(test)]
fn allowed_command(command: &str) -> Option<Command> {
    match command {
        concat!(
            "ID (\"name\" \"AgenTeam\" \"version\" \"",
            env!("CARGO_PKG_VERSION"),
            "\")"
        ) => Some(Command::Id),
        "LOGIN fixture fixture" => Some(Command::Login),
        "AUTHENTICATE PLAIN" => Some(Command::Authenticate),
        "EXAMINE INBOX" => Some(Command::Examine),
        "SELECT INBOX" => Some(Command::Select),
        "UID SEARCH ALL" => Some(Command::Search),
        "UID FETCH 1 BODY.PEEK[]" | "UID FETCH 1 (BODY.PEEK[])" => Some(Command::Body),
        "UID FETCH 1 BODY.PEEK[2]" | "UID FETCH 1 (BODY.PEEK[2])" => Some(Command::Attachment),
        "LOGOUT" => Some(Command::Logout),
        line if line == format!("APPEND Drafts (\\Draft) {{{}}}", REPLY.len()) => {
            Some(Command::Append)
        }
        _ => None,
    }
}

#[test]
fn wire_allowlist_rejects_extra_commands_and_broader_operands() {
    let wrong_destination = format!("APPEND INBOX (\\Draft) {{{}}}", REPLY.len());
    for line in [
        "ID NIL",
        "CAPABILITY",
        "UID MOVE 1 Trash",
        "UID STORE 1 +FLAGS (\\Seen)",
        "UID FETCH 1 BODY[]",
        "UID FETCH 1 (BODY.PEEK[] BODY[])",
        "UID FETCH 1:20 BODY.PEEK[2]",
        "EXPUNGE",
        "DELETE Drafts",
        "LOGOUT NOOP",
        &wrong_destination,
    ] {
        assert_eq!(
            allowed_command(line),
            None,
            "fixture should be rejected: {line}"
        );
    }
}

#[test]
fn loopback_command_contract() {
    exercise_session(Command::Login, Command::Examine, true);
}

#[test]
fn loopback_same_login_without_id() {
    exercise_session(Command::Login, Command::Examine, false);
}

#[test]
fn loopback_authenticate_select_without_id() {
    exercise_session(Command::Authenticate, Command::Select, false);
}

#[cfg(test)]
fn exercise_session(auth: Command, open: Command, with_id: bool) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(sock.try_clone().unwrap());
        sock.write_all(b"* OK [CAPABILITY IMAP4rev1 ID AUTH=PLAIN] ready\r\n")
            .unwrap();
        let optional_id = with_id.then_some(Command::Id);
        for expected in optional_id.into_iter().chain([
            auth,
            open,
            Command::Search,
            Command::Body,
            Command::Attachment,
            Command::Append,
            Command::Logout,
        ]) {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let (tag, cmd) = line.strip_suffix("\r\n").unwrap().split_once(' ').unwrap();
            let allowed = allowed_command(cmd).expect("command outside the fixture allowlist");
            assert_eq!(allowed, expected);
            match allowed {
                Command::Id => sock.write_all(b"* ID NIL\r\n").unwrap(),
                Command::Authenticate => {
                    sock.write_all(b"+ \r\n").unwrap();
                    let mut response = String::new();
                    reader.read_line(&mut response).unwrap();
                    // The SASL continuation contains the two synthetic fixture values.
                    assert!(response == "AGZpeHR1cmUAZml4dHVyZQ==\r\n");
                }
                Command::Login | Command::Examine | Command::Select => {}
                Command::Search => sock.write_all(b"* SEARCH 1\r\n").unwrap(),
                Command::Body => {
                    write!(sock, "* 1 FETCH (UID 1 BODY[] {{{}}}\r\n", ORIGINAL.len()).unwrap();
                    sock.write_all(ORIGINAL).unwrap();
                    sock.write_all(b")\r\n").unwrap();
                }
                Command::Attachment => sock
                    .write_all(b"* 1 FETCH (UID 1 BODY[2] {4}\r\nfile)\r\n")
                    .unwrap(),
                Command::Append => {
                    sock.write_all(b"+ ready\r\n").unwrap();
                    let mut data = vec![0; REPLY.len()];
                    reader.read_exact(&mut data).unwrap();
                    assert_eq!(data, REPLY);
                    let mut ending = [0; 2];
                    reader.read_exact(&mut ending).unwrap();
                    assert_eq!(&ending, b"\r\n");
                }
                Command::Logout => sock.write_all(b"* BYE done\r\n").unwrap(),
            }
            write!(sock, "{tag} OK done\r\n").unwrap();
        }
        assert_eq!(
            reader.read(&mut [0]).unwrap(),
            0,
            "extra bytes after LOGOUT"
        );
    });

    let sock = TcpStream::connect(addr).unwrap();
    sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut client = ImapClientStd::new(Socket(sock));
    client.greeting().unwrap();
    if with_id {
        client.id(client_id()).unwrap();
    }
    match auth {
        Command::Login => {
            client
                .login("fixture", "fixture", Default::default())
                .unwrap();
        }
        Command::Authenticate => {
            client
                .auth_plain(None, "fixture", "fixture", Default::default())
                .unwrap();
        }
        _ => unreachable!(),
    }
    match open {
        Command::Examine => {
            client.examine(Mailbox::Inbox, Default::default()).unwrap();
        }
        Command::Select => {
            client.select(Mailbox::Inbox, Default::default()).unwrap();
        }
        _ => unreachable!(),
    }
    let ids = client
        .search(
            Vec1::from(SearchKey::All),
            ImapMessageSearchOptions { uid: true },
        )
        .unwrap()
        .data;
    let mut body = Vec::new();
    client.fetch_body_stream(ids[0], true, &mut body).unwrap();
    assert_eq!(body, ORIGINAL);
    use io_imap::types::fetch::{
        MacroOrMessageDataItemNames, MessageDataItem, MessageDataItemName, Part, Section,
    };
    let part = MessageDataItemName::BodyExt {
        section: Some(Section::Part(Part(Vec1::from(
            std::num::NonZeroU32::new(2).unwrap(),
        )))),
        partial: None,
        peek: true,
    };
    let fetched = client
        .fetch(
            io_imap::types::sequence::SequenceSet::try_from(ids.as_slice()).unwrap(),
            MacroOrMessageDataItemNames::MessageDataItemNames(vec![part]),
            io_imap::rfc3501::fetch::ImapMessageFetchOptions {
                uid: true,
                ..Default::default()
            },
        )
        .unwrap();
    let items = fetched.data[&ids[0]].as_ref();
    let [MessageDataItem::Uid(_), MessageDataItem::BodyExt { data, .. }] = items else {
        panic!("missing attachment part")
    };
    let bytes: &[u8] = data.0.as_ref().unwrap().as_ref();
    assert_eq!(bytes, b"file");
    client
        .append(
            Mailbox::try_from("Drafts").unwrap(),
            REPLY,
            io_imap::rfc3501::append::ImapMessageAppendOptions {
                flags: vec![io_imap::types::flag::Flag::Draft],
                ..Default::default()
            },
        )
        .unwrap();
    client.logout().unwrap();
    drop(client); // Let the peer also reject extra bytes after LOGOUT.
    server.join().unwrap();
}

#[cfg(all(windows, feature = "desktop-qa"))]
pub use live::run_desktop_acceptance;

#[cfg(windows)]
mod live {
    use super::{client_id, live_support::*};
    use crate::{AcceptanceInput, AcceptanceReport};
    use io_imap::{
        client::{ImapClient, ImapClientStd, ImapStream},
        rfc3501::{
            append::ImapMessageAppendOptions, greeting::ImapGreetingGet,
            search::ImapMessageSearchOptions,
        },
        types::{core::Vec1, flag::Flag, mailbox::Mailbox, search::SearchKey},
    };
    use keyring::Entry;
    use mail_parser::MessageParser;
    use native_tls::{TlsConnector, TlsStream};
    use sha2::{Digest, Sha256};
    use std::{
        any::Any,
        io::{self, Read, Write},
        net::{TcpStream, ToSocketAddrs},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        time::Duration,
    };
    use zeroize::Zeroizing;
    const WAIT: Duration = Duration::from_secs(15);

    struct Admission {
        check_owner: Box<dyn Fn() -> bool + Send + Sync>,
        cancelled: AtomicBool,
    }

    impl Admission {
        fn new(check_owner: impl Fn() -> bool + Send + Sync + 'static) -> Arc<Self> {
            Arc::new(Self {
                check_owner: Box::new(check_owner),
                cancelled: AtomicBool::new(false),
            })
        }

        fn check(&self) -> Outcome<()> {
            if !self.cancelled.load(Ordering::Acquire) && (self.check_owner)() {
                return Ok(());
            }
            // Once the session loses its admission, a later policy change must not
            // resurrect an IMAP session authenticated under the previous decision.
            self.cancelled.store(true, Ordering::Release);
            Err("egress_blocked")
        }
    }

    struct GatedStream<S> {
        stream: S,
        gate: Arc<Admission>,
    }
    impl<S: Read> Read for GatedStream<S> {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            self.gate.check().map_err(io::Error::other)?;
            self.stream.read(bytes)
        }
    }
    impl<S: Write> Write for GatedStream<S> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.gate.check().map_err(io::Error::other)?;
            self.stream.write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.gate.check().map_err(io::Error::other)?;
            self.stream.flush()
        }
    }

    impl ImapStream for GatedStream<TlsStream<GatedStream<TcpStream>>> {
        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
        fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
            self.stream.get_ref().stream.set_read_timeout(timeout)
        }
    }

    fn connect(host: &str, gate: &Arc<Admission>) -> Outcome<ImapClientStd> {
        gate.check()?;
        for addr in (host, 993).to_socket_addrs().map_err(|_| "dns_failed")? {
            gate.check()?;
            let Ok(sock) = TcpStream::connect_timeout(&addr, WAIT) else {
                continue;
            };
            sock.set_read_timeout(Some(WAIT))
                .map_err(|_| "socket_timeout")?;
            sock.set_write_timeout(Some(WAIT))
                .map_err(|_| "socket_timeout")?;
            gate.check()?;
            // Also guard raw TLS frames. Handshakes, buffered flushes and any
            // shutdown traffic all use the same owner decision as IMAP writes.
            let transport = GatedStream {
                stream: sock,
                gate: gate.clone(),
            };
            let stream = TlsConnector::builder()
                .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
                .build()
                .map_err(|_| "tls_unavailable")?
                .connect(host, transport)
                .map_err(|_| "tls_verification_or_handshake_failed")?;
            let mut client = ImapClientStd::new(GatedStream {
                stream,
                gate: gate.clone(),
            });
            // The high-level greeting can emit CAPABILITY when no capabilities
            // were included in the server greeting. No extra command is needed.
            client
                .run(ImapGreetingGet::new(Default::default()))
                .map_err(|_| "imap_greeting")?;
            return Ok(client);
        }
        Err("network_unreachable")
    }

    fn search_unread(
        client: &mut ImapClientStd,
        subject: &str,
    ) -> Outcome<Vec<std::num::NonZeroU32>> {
        let criteria = Vec1::try_from(vec![
            SearchKey::Unseen,
            SearchKey::Subject(
                subject
                    .to_owned()
                    .try_into()
                    .map_err(|_| "unsupported_subject")?,
            ),
        ])
        .map_err(|_| "invalid_search")?;
        let ids = client
            .search(criteria, ImapMessageSearchOptions { uid: true })
            .map_err(|_| "uid_search_failed")?
            .data;
        if !ids.is_empty() {
            return Ok(ids);
        }
        // NetEase 163 answers every SUBJECT search with an empty result, even for
        // ASCII subjects. Fall back to UNSEEN and compare the exact subject locally
        // through BODY.PEEK, which leaves the \Seen flag untouched.
        let unseen = client
            .search(
                Vec1::from(SearchKey::Unseen),
                ImapMessageSearchOptions { uid: true },
            )
            .map_err(|_| "uid_search_failed")?
            .data;
        if unseen.len() > 20 {
            return Err("too_many_unread_for_local_subject_filter");
        }
        let mut hits = Vec::new();
        for uid in unseen {
            let mut source = LimitedBody::default();
            client
                .fetch_body_stream(uid, true, &mut source)
                .map_err(|_| "peek_failed_or_message_too_large")?;
            let matches = MessageParser::default()
                .parse(&source.0)
                .and_then(|m| m.subject().map(|s| s == subject))
                .unwrap_or(false);
            if matches {
                hits.push(uid);
            }
        }
        Ok(hits)
    }

    fn run(
        input: &AcceptanceInput,
        gate: &Arc<Admission>,
        confirm_append: impl FnOnce(&Provider) -> Outcome<bool>,
        report: &mut AcceptanceReport,
    ) -> Outcome<()> {
        let p = provider(&input.provider)?;
        if input.send_id && p.tag != "163" {
            return Err("invalid_comparison_mode");
        }
        let subject = &input.subject;
        if subject.is_empty() || subject.len() > 180 || subject.chars().any(char::is_control) {
            return Err("invalid_subject");
        }
        let digest = parse_digest(&input.expected_sha256)?;
        gate.check()?;
        let target = format!("AgenTeam-Mail-M0-{}", p.tag);
        let entry = Entry::new_with_target(&target, "AgenTeam-Mail-M0", p.tag)
            .map_err(|_| "keychain_unavailable")?;
        let account = entry
            .get_attributes()
            .map_err(|_| "keychain_entry_missing")?
            .remove("username")
            .ok_or("keychain_username_missing")?;
        check_address(&account)?;
        let mut client = connect(p.host, gate)?;
        if input.send_id {
            client.id(client_id()).map_err(|_| "id_rejected")?;
        }
        {
            gate.check()?;
            let secret = Zeroizing::new(
                entry
                    .get_password()
                    .map_err(|_| "keychain_secret_unavailable")?,
            );
            gate.check()?;
            client
                .login(&account, &secret, Default::default())
                .map_err(|_| "login_failed_or_rejected")?;
        }
        client
            .examine(Mailbox::Inbox, Default::default())
            .map_err(|_| "examine_failed")?;
        let ids = search_unread(&mut client, subject)?;
        let [uid] = ids.as_slice() else {
            return Err(if ids.is_empty() {
                "no_matching_unread_message"
            } else {
                "multiple_matching_unread_messages"
            });
        };

        let mut source = LimitedBody::default();
        client
            .fetch_body_stream(*uid, true, &mut source)
            .map_err(|_| "peek_failed_or_message_too_large")?;
        let raw = MessageParser::default()
            .parse(&source.0)
            .ok_or("mime_parse_failed")?;
        if raw.subject() != Some(subject.as_str()) {
            return Err("exact_subject_mismatch");
        }
        report.search_passed = true;
        if !search_unread(&mut client, subject)?.contains(uid) {
            return Err("unread_after_peek_failed");
        }
        report.unread_after_peek = true;
        if raw.attachment_count() != 1 {
            return Err("expected_exactly_one_attachment");
        }
        let attachment = raw.attachments().next().ok_or("missing_attachment")?;
        if Sha256::digest(attachment.contents()).as_slice() != digest.as_slice() {
            return Err("attachment_sha256_mismatch");
        }
        report.attachment_sha256_match = true;
        if input.append_consent && confirm_append(&p)? {
            let bytes = draft(&raw, &account, subject)?;
            gate.check()?;
            client
                .append(
                    Mailbox::try_from(p.drafts).map_err(|_| "draft_mailbox_invalid")?,
                    &bytes,
                    ImapMessageAppendOptions {
                        flags: vec![Flag::Draft],
                        ..Default::default()
                    },
                )
                .map_err(|_| "append_unconfirmed_check_web_before_retry")?;
            report.draft_acknowledged = true;
        }
        client.logout().map_err(|_| {
            if report.draft_acknowledged {
                "logout_failed_draft_already_acknowledged"
            } else {
                "logout_failed"
            }
        })?;
        Ok(())
    }

    fn collect(
        input: AcceptanceInput,
        admit: impl Fn() -> bool + Send + Sync + 'static,
        confirm_append: impl FnOnce(&Provider) -> Outcome<bool>,
    ) -> AcceptanceReport {
        let gate = Admission::new(admit);
        let mut report = AcceptanceReport::default();
        if let Err(category) = run(&input, &gate, confirm_append, &mut report) {
            // A disconnect at APPEND can have happened after the draft was
            // stored. Never turn that uncertainty into a retryable denial.
            report.error_category = Some(
                if gate.cancelled.load(Ordering::Acquire)
                    && !report.draft_acknowledged
                    && category != "append_unconfirmed_check_web_before_retry"
                {
                    "egress_blocked"
                } else {
                    category
                },
            );
        }
        report
    }

    #[cfg(feature = "desktop-qa")]
    pub fn run_desktop_acceptance(
        input: AcceptanceInput,
        admit: impl Fn() -> bool + Send + Sync + 'static,
    ) -> AcceptanceReport {
        collect(input, admit, |_| Ok(true))
    }

    #[test]
    fn denied_owner_check_precedes_keychain_and_transport() {
        let input = AcceptanceInput {
            provider: "gmail".into(),
            send_id: false,
            subject: "fixture".into(),
            expected_sha256: "00".repeat(32),
            append_consent: true,
        };
        let report = collect(input, || false, |_| panic!("unexpected write"));
        assert_eq!(report.error_category, Some("egress_blocked"));
        assert!(!report.search_passed && !report.unread_after_peek);
        assert!(!report.attachment_sha256_match && !report.draft_acknowledged);
    }

    #[test]
    fn revoked_session_blocks_writes_reads_and_buffered_flushes_until_drop() {
        let permitted = Arc::new(AtomicBool::new(true));
        let host = permitted.clone();
        let gate = Admission::new(move || host.load(Ordering::Acquire));
        let mut stream = GatedStream {
            stream: io::Cursor::new(Vec::new()),
            gate,
        };
        stream.write_all(b"admitted").unwrap();
        permitted.store(false, Ordering::Release);
        assert!(stream.write_all(b"revoked").is_err());
        permitted.store(true, Ordering::Release);
        assert!(stream.flush().is_err());
        assert!(stream.read(&mut [0; 1]).is_err());
        assert!(stream.write_all(b"restored").is_err());
        assert_eq!(stream.stream.into_inner(), b"admitted");
    }

    #[cfg(test)]
    fn standalone() -> Outcome<()> {
        use std::io::IsTerminal;
        if !io::stdin().is_terminal() {
            return Err("interactive_owner_terminal_required");
        }
        let p = provider(&prompt("Provider: gmail / 163 / qq")?)?;
        let send_id = p.tag == "163"
            && match prompt("163 control: type id or no-id")?.as_str() {
                "id" => true,
                "no-id" => false,
                _ => return Err("invalid_comparison_mode"),
            };
        let input = AcceptanceInput {
            provider: p.tag.to_owned(),
            send_id,
            subject: prompt("Exact subject of your one unread test message:")?,
            expected_sha256: prompt("Paste SHA-256 of the local reference attachment:")?,
            append_consent: true,
        };
        let policy = dirs::home_dir()
            .ok_or("profile_missing")?
            .join(".agenteam/config.json");
        admit(&policy)?;
        let report = collect(
            input,
            move || admit(&policy).is_ok(),
            |p| {
                println!(
                    "One reply draft will be appended to {} for {}.",
                    p.drafts, p.tag
                );
                if prompt("Verify the Drafts folder and type APPEND to confirm:")? == "APPEND" {
                    Ok(true)
                } else {
                    Err("draft_cancelled")
                }
            },
        );
        if report.search_passed {
            println!("uid_search=pass");
        }
        if report.unread_after_peek {
            println!("peek_unread=pass");
        }
        if report.attachment_sha256_match {
            println!("attachment_sha256=match");
        }
        if report.draft_acknowledged {
            println!("draft_append=acknowledged; confirm thread and Sent in web client");
        }
        match report.error_category {
            Some(category) => Err(category),
            None => Ok(()),
        }
    }

    #[test]
    #[ignore = "requires account holder, Windows Credential Manager, and live provider"]
    fn owner_acceptance() {
        if let Err(category) = standalone() {
            panic!("M0 acceptance: {category}")
        }
    }
}
