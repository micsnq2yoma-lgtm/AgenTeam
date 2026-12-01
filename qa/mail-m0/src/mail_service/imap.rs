use io_imap::{
    client::{ImapClient, ImapClientStd, ImapStream},
    rfc3501::search::ImapMessageSearchOptions,
    types::{core::Vec1, mailbox::Mailbox, search::SearchKey},
};
use std::{
    any::Any,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    thread,
    time::Duration,
};

#[cfg(windows)]
mod live_support;

struct Socket(TcpStream);
impl Read for Socket {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        self.0.read(b)
    }
}
impl Write for Socket {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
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
const ORIGINAL: &[u8] = b"From: sender@example.invalid\r\nReply-To: replies@example.invalid\r\nMessage-ID: <original@example.invalid>\r\nReferences: <parent@example.invalid>\r\nSubject: Fixture\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=fixture\r\n\r\n--fixture\r\nContent-Type: text/plain\r\n\r\nOriginal\r\n--fixture\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=tiny.bin\r\n\r\nfile\r\n--fixture--\r\n";
const REPLY: &[u8] = b"To: replies@example.invalid\r\nSubject: Re: Fixture\r\nIn-Reply-To: <original@example.invalid>\r\nReferences: <parent@example.invalid> <original@example.invalid>\r\n\r\nTest reply";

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

#[cfg(windows)]
mod live {
    use super::{client_id, live_support::*};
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
        io::{self, IsTerminal, Read, Write},
        net::{TcpStream, ToSocketAddrs},
        path::PathBuf,
        time::Duration,
    };
    use zeroize::Zeroizing;
    const WAIT: Duration = Duration::from_secs(15);

    struct TlsSocket {
        stream: TlsStream<TcpStream>,
        policy: PathBuf,
    }
    impl Read for TlsSocket {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            self.stream.read(bytes)
        }
    }
    impl Write for TlsSocket {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            admit(&self.policy).map_err(io::Error::other)?;
            self.stream.write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            self.stream.flush()
        }
    }
    impl ImapStream for TlsSocket {
        fn as_any_mut(&mut self) -> &mut dyn Any {
            self
        }
        fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
            self.stream.get_ref().set_read_timeout(timeout)
        }
    }

    fn connect(host: &str, policy: PathBuf) -> Outcome<ImapClientStd> {
        admit(&policy)?;
        for addr in (host, 993).to_socket_addrs().map_err(|_| "dns_failed")? {
            admit(&policy)?;
            let Ok(sock) = TcpStream::connect_timeout(&addr, WAIT) else {
                continue;
            };
            sock.set_read_timeout(Some(WAIT))
                .map_err(|_| "socket_timeout")?;
            sock.set_write_timeout(Some(WAIT))
                .map_err(|_| "socket_timeout")?;
            admit(&policy)?;
            let stream = TlsConnector::builder()
                .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
                .build()
                .map_err(|_| "tls_unavailable")?
                .connect(host, sock)
                .map_err(|_| "tls_verification_or_handshake_failed")?;
            let mut client = ImapClientStd::new(TlsSocket { stream, policy });
            // Default high-level greeting can emit CAPABILITY; this probe must not.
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
        Ok(client
            .search(criteria, ImapMessageSearchOptions { uid: true })
            .map_err(|_| "uid_search_failed")?
            .data)
    }

    fn run() -> Outcome<()> {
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
        let subject = prompt("Exact subject of your one unread test message:")?;
        if subject.is_empty() || subject.len() > 180 || subject.chars().any(char::is_control) {
            return Err("invalid_subject");
        }
        let digest = parse_digest(&prompt("Paste SHA-256 of the local reference attachment:")?)?;
        let policy = dirs::home_dir()
            .ok_or("profile_missing")?
            .join(".agenteam/config.json");
        admit(&policy)?;
        let target = format!("AgenTeam-Mail-M0-{}", p.tag);
        let entry = Entry::new_with_target(&target, "AgenTeam-Mail-M0", p.tag)
            .map_err(|_| "keychain_unavailable")?;
        let account = entry
            .get_attributes()
            .map_err(|_| "keychain_entry_missing")?
            .remove("username")
            .ok_or("keychain_username_missing")?;
        check_address(&account)?;
        let mut client = connect(p.host, policy)?;
        if send_id {
            client.id(client_id()).map_err(|_| "id_rejected")?;
        }
        {
            let secret = Zeroizing::new(
                entry
                    .get_password()
                    .map_err(|_| "keychain_secret_unavailable")?,
            );
            client
                .login(&account, &secret, Default::default())
                .map_err(|_| "login_failed_or_rejected")?;
        }
        client
            .examine(Mailbox::Inbox, Default::default())
            .map_err(|_| "examine_failed")?;
        let ids = search_unread(&mut client, &subject)?;
        let [uid] = ids.as_slice() else {
            return Err("expected_one_matching_unread_message");
        };
        println!("uid_search=pass");
        let mut source = LimitedBody::default();
        client
            .fetch_body_stream(*uid, true, &mut source)
            .map_err(|_| "peek_failed_or_message_too_large")?;
        let raw = MessageParser::default()
            .parse(&source.0)
            .ok_or("mime_parse_failed")?;
        if raw.subject() != Some(&subject) {
            return Err("exact_subject_mismatch");
        }
        if !search_unread(&mut client, &subject)?.contains(uid) {
            return Err("unread_after_peek_failed");
        }
        println!("peek_unread=pass");
        if raw.attachment_count() != 1 {
            return Err("expected_exactly_one_attachment");
        }
        let attachment = raw.attachments().next().ok_or("missing_attachment")?;
        if Sha256::digest(attachment.contents()).as_slice() != digest.as_slice() {
            return Err("attachment_sha256_mismatch");
        }
        println!("attachment_sha256=match");
        let bytes = draft(&raw, &account, &subject)?;
        println!(
            "Provider {}. One reply draft will be appended to {}. No submission.",
            p.tag, p.drafts
        );
        if prompt("Verify this is the web client's Drafts folder. Type APPEND to confirm:")?
            != "APPEND"
        {
            return Err("draft_cancelled");
        }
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
        println!("draft_append=acknowledged; confirm thread and Sent in web client");
        client
            .logout()
            .map_err(|_| "logout_failed_draft_already_acknowledged")?;
        Ok(())
    }

    #[test]
    #[ignore = "requires account holder, Windows Credential Manager, and live provider"]
    fn owner_acceptance() {
        if let Err(category) = run() {
            panic!("M0 acceptance: {category}")
        }
    }
}
