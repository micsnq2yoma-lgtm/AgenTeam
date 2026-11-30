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

#[test]
fn loopback_command_contract() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let server = thread::spawn(move || {
        let (mut sock, _) = listener.accept().unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut reader = BufReader::new(sock.try_clone().unwrap());
        sock.write_all(b"* OK [CAPABILITY IMAP4rev1 ID] ready\r\n")
            .unwrap();
        for expected in [
            "ID",
            "LOGIN",
            "EXAMINE",
            "UID SEARCH",
            "UID FETCH",
            "APPEND",
            "LOGOUT",
        ] {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let (tag, cmd) = line.trim_end().split_once(' ').unwrap();
            match expected {
                "ID" => assert!(cmd.starts_with("ID ")),
                "LOGIN" => assert!(cmd.starts_with("LOGIN ")),
                "EXAMINE" => assert_eq!(cmd, "EXAMINE INBOX"),
                "UID SEARCH" => {
                    assert_eq!(cmd, "UID SEARCH ALL");
                    sock.write_all(b"* SEARCH 1\r\n").unwrap();
                }
                "UID FETCH" => {
                    assert!(cmd.starts_with("UID FETCH 1 "));
                    assert!(matches!(
                        cmd.split_once("FETCH 1 ").unwrap().1,
                        "BODY.PEEK[]" | "(BODY.PEEK[])" | "(UID BODY.PEEK[])" | "(BODY.PEEK[] UID)"
                    ));
                    sock.write_all(b"* 1 FETCH (UID 1 BODY[] {3}\r\nabc)\r\n")
                        .unwrap();
                }
                "APPEND" => {
                    assert_eq!(cmd, "APPEND Drafts (\\Draft) {5}");
                    sock.write_all(b"+ ready\r\n").unwrap();
                    let mut data = [0; 7];
                    reader.read_exact(&mut data).unwrap();
                    assert_eq!(&data, b"draft\r\n");
                }
                "LOGOUT" => {
                    assert_eq!(cmd, "LOGOUT");
                    sock.write_all(b"* BYE done\r\n").unwrap();
                }
                _ => unreachable!(),
            }
            write!(sock, "{tag} OK [CAPABILITY IMAP4rev1 ID] done\r\n").unwrap();
        }
    });
    let sock = TcpStream::connect(addr).unwrap();
    sock.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut client = ImapClientStd::new(Socket(sock));
    client.greeting().unwrap();
    client.id(Default::default()).unwrap();
    client
        .login("fixture", "fixture", Default::default())
        .unwrap();
    client.examine(Mailbox::Inbox, Default::default()).unwrap();
    let ids = client
        .search(
            Vec1::from(SearchKey::All),
            ImapMessageSearchOptions { uid: true },
        )
        .unwrap()
        .data;
    let mut body = Vec::new();
    client.fetch_body_stream(ids[0], true, &mut body).unwrap();
    assert_eq!(body, b"abc");
    client
        .append(
            Mailbox::try_from("Drafts").unwrap(),
            b"draft",
            io_imap::rfc3501::append::ImapMessageAppendOptions {
                flags: vec![io_imap::types::flag::Flag::Draft],
                ..Default::default()
            },
        )
        .unwrap();
    client.logout().unwrap();
    server.join().unwrap();
}
