//! IMAP transport: the only module that touches `io_imap`.
//!
//! `io_imap::client::ImapClientStd` can STORE, COPY, MOVE, DELETE and EXPUNGE.
//! The rest of the product never sees that client: it sees [`ImapSession`],
//! which has exactly three verbs - read-only search (with message summaries),
//! fetch one whole message, find the drafts folder (read-only `LIST`), append
//! one draft. This module must never call any other IMAP verb; `surface_tests` enforces that on the source and on the
//! wire, and the dependency boundary test keeps `io_imap` out of every other
//! file.
//!
//! Reads use `EXAMINE` and `BODY.PEEK`, so no read changes a message's flags.
//! Every socket read and write (including the TLS handshake) first asks the
//! [`Admission`] gate; once the gate refuses, the session stays refused.

use std::any::Any;
use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use io_imap::client::{ImapClient, ImapClientStd, ImapStream};
use io_imap::rfc3501::append::ImapMessageAppendOptions;
use io_imap::rfc3501::fetch::ImapMessageFetchOptions;
use io_imap::rfc3501::greeting::ImapGreetingGet;
use io_imap::rfc3501::search::ImapMessageSearchOptions;
use io_imap::types::core::{AString, Vec1};
use io_imap::types::datetime::NaiveDate;
use io_imap::types::fetch::{
    MacroOrMessageDataItemNames, MessageDataItem, MessageDataItemName, Section,
};
use io_imap::types::flag::{Flag, FlagFetch, FlagNameAttribute};
use io_imap::types::mailbox::{ListMailbox, Mailbox};
use io_imap::types::search::SearchKey;
use io_imap::types::sequence::SequenceSet;
use mail_parser::MessageParser;
use serde::Serialize;

use super::error::{MailError, MailErrorCode, MailResult};

const IO_TIMEOUT: Duration = Duration::from_secs(15);
/// Largest number of summaries one search may return.
pub const MAX_SEARCH_LIMIT: usize = 200;
/// When the server cannot filter (163), this many newest messages are scanned.
const LOCAL_FILTER_WINDOW: usize = 200;
const MAX_FIELD_CHARS: usize = 300;
const HEADER_FIELDS: [&str; 5] = ["SUBJECT", "FROM", "DATE", "MESSAGE-ID", "REPLY-TO"];

/// One message as a search result. Subject and sender are untrusted text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSummary {
    pub uid: u32,
    pub subject: String,
    pub from: String,
    pub date_ms: Option<i64>,
    pub message_id: Option<String>,
    pub unread: bool,
}

/// One search over one mailbox. `uid_validity` identifies the numbering the
/// UIDs belong to: a server that rebuilds a mailbox changes it, and a UID from
/// the old numbering may then name a different message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchPage {
    pub uid_validity: Option<u32>,
    pub messages: Vec<MessageSummary>,
}

/// One whole raw message and the numbering it was fetched under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedMessage {
    pub uid_validity: Option<u32>,
    pub raw: Vec<u8>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchQuery {
    pub unseen_only: bool,
    pub since_ms: Option<i64>,
    /// Every term must appear in the subject or the sender (case-insensitive).
    pub terms: Vec<String>,
}

/// What the rest of the product may ask of a mail server.
pub trait ImapSession {
    /// Newest-first summaries from `mailbox`, at most `limit`.
    fn search(
        &mut self,
        mailbox: &str,
        query: &SearchQuery,
        limit: usize,
    ) -> MailResult<SearchPage>;
    /// The whole raw message, or `TooLarge` when it exceeds `max_bytes`. When
    /// `expected_uid_validity` is given and the mailbox has been renumbered
    /// since, the UID no longer names the same message: `MessageNotFound`.
    fn fetch_message(
        &mut self,
        mailbox: &str,
        uid: u32,
        expected_uid_validity: Option<u32>,
        max_bytes: usize,
    ) -> MailResult<FetchedMessage>;
    /// The drafts folder: the mailbox the server marks `\Drafts` (RFC 6154),
    /// else `fallback` when the server lists it. Never creates a mailbox.
    fn drafts_mailbox(&mut self, fallback: &str) -> MailResult<String>;
    /// Append `message` to `mailbox` flagged as a draft. Never retried here.
    fn append_draft(&mut self, mailbox: &str, message: &[u8]) -> MailResult<()>;
}

/// Per-provider behaviour the transport must follow.
#[derive(Debug, Clone, Copy)]
pub struct TransportOptions {
    /// False for providers whose server-side search is unreliable (163): the
    /// date and text filters then run locally over the newest messages.
    pub server_side_filters: bool,
}

// ---------------------------------------------------------------- admission

/// Egress admission for one session. `check_owner` is asked before every
/// socket operation; a refusal latches so a later policy change cannot revive
/// a session authenticated under an earlier decision.
pub struct Admission {
    check_owner: Box<dyn Fn() -> bool + Send + Sync>,
    cancelled: AtomicBool,
}

impl Admission {
    pub fn new(check_owner: impl Fn() -> bool + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            check_owner: Box::new(check_owner),
            cancelled: AtomicBool::new(false),
        })
    }

    pub fn check(&self) -> Result<(), ()> {
        if !self.cancelled.load(Ordering::Acquire) && (self.check_owner)() {
            return Ok(());
        }
        self.cancelled.store(true, Ordering::Release);
        Err(())
    }

    pub fn refused(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

pub(super) struct GatedStream<S> {
    pub(super) stream: S,
    pub(super) gate: Arc<Admission>,
}

fn blocked() -> io::Error {
    io::Error::other("egress_blocked")
}

impl<S: Read> Read for GatedStream<S> {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.gate.check().map_err(|_| blocked())?;
        self.stream.read(bytes)
    }
}

impl<S: Write> Write for GatedStream<S> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.gate.check().map_err(|_| blocked())?;
        self.stream.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.gate.check().map_err(|_| blocked())?;
        self.stream.flush()
    }
}

impl ImapStream for GatedStream<native_tls::TlsStream<GatedStream<TcpStream>>> {
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.stream.get_ref().stream.set_read_timeout(timeout)
    }
}

#[cfg(test)]
impl ImapStream for GatedStream<TcpStream> {
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
    fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.stream.set_read_timeout(timeout)
    }
}

// ----------------------------------------------------------------- transport

pub struct ImapTransport {
    client: ImapClientStd,
    gate: Arc<Admission>,
    options: TransportOptions,
}

/// A body sink that refuses to grow past its limit.
struct LimitedBody {
    data: Vec<u8>,
    limit: usize,
}

impl Write for LimitedBody {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.limit - self.data.len() {
            return Err(io::Error::other("message_too_large"));
        }
        self.data.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl ImapTransport {
    /// Open a TLS session to `host:port`, announce AgenTeam when the provider
    /// needs it, and authenticate. The gate is consulted before name resolution
    /// and before every socket operation.
    pub fn connect(
        host: &str,
        port: u16,
        login: &str,
        credential: Credential<'_>,
        announce_id: bool,
        options: TransportOptions,
        gate: Arc<Admission>,
    ) -> MailResult<Self> {
        let mut client = tls_client(host, port, &gate)?;
        authenticate(&mut client, login, credential, announce_id, &gate)?;
        Ok(Self {
            client,
            gate,
            options,
        })
    }

    /// Authenticate an already connected client (loopback tests).
    #[cfg(test)]
    pub(super) fn authenticate_for_test(
        client: &mut ImapClientStd,
        login: &str,
        credential: Credential<'_>,
        gate: &Arc<Admission>,
    ) -> MailResult<()> {
        authenticate(client, login, credential, false, gate)
    }

    /// Build a session over an already authenticated stream (loopback tests).
    #[cfg(test)]
    pub(super) fn over(
        client: ImapClientStd,
        gate: Arc<Admission>,
        options: TransportOptions,
    ) -> Self {
        Self {
            client,
            gate,
            options,
        }
    }

    #[cfg(test)]
    pub fn logout(mut self) {
        let _ = self.client.logout();
    }

    fn map_error(&self, error: &dyn std::fmt::Display) -> MailError {
        if self.gate.refused() {
            return blocked_error();
        }
        let text = error.to_string().to_ascii_lowercase();
        if text.contains("message_too_large") {
            MailError::new(
                MailErrorCode::TooLarge,
                "the message exceeds the size limit",
            )
        } else if text.contains("timed out")
            || text.contains("timeout")
            || text.contains("would block")
        {
            MailError::new(
                MailErrorCode::Timeout,
                "the mail server took too long to answer",
            )
        } else {
            MailError::new(
                MailErrorCode::ProtocolError,
                "the mail server answered unexpectedly",
            )
        }
    }

    /// Open `mailbox` read-only and return its UIDVALIDITY.
    fn examine(&mut self, mailbox: &str) -> MailResult<Option<u32>> {
        let mailbox = mailbox_name(mailbox)?;
        self.gate.check().map_err(|_| blocked_error())?;
        self.client
            .examine(mailbox, Default::default())
            .map(|output| output.data.uid_validity.map(NonZeroU32::get))
            .map_err(|error| self.map_error(&error))
    }

    fn summaries(&mut self, uids: &[NonZeroU32]) -> MailResult<Vec<MessageSummary>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let fields: Vec<AString<'static>> = HEADER_FIELDS
            .iter()
            .map(|name| AString::try_from(*name).map_err(|_| protocol_error()))
            .collect::<MailResult<_>>()?;
        let section =
            Section::HeaderFields(None, Vec1::try_from(fields).map_err(|_| protocol_error())?);
        let items = vec![
            MessageDataItemName::Uid,
            MessageDataItemName::Flags,
            MessageDataItemName::BodyExt {
                section: Some(section),
                partial: None,
                peek: true,
            },
        ];
        let sequence = SequenceSet::try_from(uids).map_err(|_| protocol_error())?;
        self.gate.check().map_err(|_| blocked_error())?;
        let fetched = self
            .client
            .fetch(
                sequence,
                MacroOrMessageDataItemNames::MessageDataItemNames(items),
                ImapMessageFetchOptions {
                    uid: true,
                    ..Default::default()
                },
            )
            .map_err(|error| self.map_error(&error))?;
        let mut out = Vec::new();
        // The map is keyed by the message *sequence number*, which differs from
        // the UID on any real mailbox; the UID is carried inside each entry.
        for (_sequence_number, entries) in fetched.data {
            let mut uid: Option<NonZeroU32> = None;
            let mut unread = true;
            let mut header: &[u8] = &[];
            for entry in entries.as_ref() {
                match entry {
                    MessageDataItem::Uid(value) => uid = Some(*value),
                    MessageDataItem::Flags(flags) => {
                        unread = !flags
                            .iter()
                            .any(|flag| matches!(flag, FlagFetch::Flag(Flag::Seen)));
                    }
                    MessageDataItem::BodyExt { data, .. } => {
                        header = data.0.as_ref().map(|v| v.as_ref()).unwrap_or(&[]);
                    }
                    _ => {}
                }
            }
            let Some(uid) = uid else {
                continue;
            };
            out.push(summary_from_header(uid.get(), header, unread));
        }
        // Newest first: higher UIDs arrived later.
        out.sort_by(|a, b| b.uid.cmp(&a.uid));
        Ok(out)
    }
}

impl ImapSession for ImapTransport {
    fn search(
        &mut self,
        mailbox: &str,
        query: &SearchQuery,
        limit: usize,
    ) -> MailResult<SearchPage> {
        let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
        let uid_validity = self.examine(mailbox)?;

        let server_side = self.options.server_side_filters;
        let mut criteria: Vec<SearchKey<'static>> = Vec::new();
        if query.unseen_only {
            criteria.push(SearchKey::Unseen);
        }
        if server_side {
            if let Some(since) = query.since_ms.and_then(naive_date) {
                criteria.push(SearchKey::Since(since));
            }
            for term in &query.terms {
                let term = AString::try_from(term.clone()).map_err(|_| invalid_term())?;
                criteria.push(SearchKey::Text(term));
            }
        }
        if criteria.is_empty() {
            criteria.push(SearchKey::All);
        }
        self.gate.check().map_err(|_| blocked_error())?;
        let mut uids = self
            .client
            .search(
                Vec1::try_from(criteria).map_err(|_| protocol_error())?,
                ImapMessageSearchOptions { uid: true },
            )
            .map_err(|error| self.map_error(&error))?
            .data;
        uids.sort_unstable_by(|a, b| b.cmp(a));
        let window = if server_side {
            limit
        } else {
            LOCAL_FILTER_WINDOW.max(limit)
        };
        uids.truncate(window);

        let mut summaries = self.summaries(&uids)?;
        if !server_side {
            summaries.retain(|summary| matches_locally(summary, query));
        }
        summaries.truncate(limit);
        Ok(SearchPage {
            uid_validity,
            messages: summaries,
        })
    }

    fn fetch_message(
        &mut self,
        mailbox: &str,
        uid: u32,
        expected_uid_validity: Option<u32>,
        max_bytes: usize,
    ) -> MailResult<FetchedMessage> {
        let uid = NonZeroU32::new(uid).ok_or(MailError::new(
            MailErrorCode::InvalidRequest,
            "uid must be positive",
        ))?;
        let uid_validity = self.examine(mailbox)?;
        if expected_uid_validity.is_some() && expected_uid_validity != uid_validity {
            return Err(renumbered_error());
        }
        self.gate.check().map_err(|_| blocked_error())?;
        let mut sink = LimitedBody {
            data: Vec::new(),
            limit: max_bytes,
        };
        self.client
            .fetch_body_stream(uid, true, &mut sink)
            .map_err(|error| self.map_error(&error))?;
        if sink.data.is_empty() {
            return Err(MailError::new(
                MailErrorCode::MessageNotFound,
                "no message with that id",
            ));
        }
        Ok(FetchedMessage {
            uid_validity,
            raw: sink.data,
        })
    }

    fn drafts_mailbox(&mut self, fallback: &str) -> MailResult<String> {
        let reference = Mailbox::try_from("").map_err(|_| protocol_error())?;
        let pattern = ListMailbox::try_from("*").map_err(|_| protocol_error())?;
        self.gate.check().map_err(|_| blocked_error())?;
        let listing = self
            .client
            .list(reference, pattern)
            .map_err(|error| self.map_error(&error))?
            .data;
        let names: Vec<(String, bool)> = listing
            .iter()
            .filter_map(|(mailbox, _, attributes)| {
                let name = mailbox_text(mailbox)?;
                let drafts = attributes.iter().any(is_drafts_attribute);
                Some((name, drafts))
            })
            .collect();
        choose_drafts_mailbox(&names, fallback)
    }

    fn append_draft(&mut self, mailbox: &str, message: &[u8]) -> MailResult<()> {
        let mailbox = mailbox_name(mailbox)?;
        self.gate.check().map_err(|_| blocked_error())?;
        self.client
            .append(
                mailbox,
                message,
                ImapMessageAppendOptions {
                    flags: vec![Flag::Draft],
                    ..Default::default()
                },
            )
            .map(|_| ())
            .map_err(|error| self.map_error(&error))
    }
}

/// What proves the account's identity to the server. Borrowed, so the secret is
/// never copied out of the vault's zeroizing storage by this module.
#[derive(Clone, Copy)]
pub enum Credential<'a> {
    /// App password or client authorization code (IMAP LOGIN).
    Password(&'a str),
    /// OAuth 2.0 access token (SASL XOAUTH2).
    AccessToken(&'a str),
}

/// Announce AgenTeam when the provider needs it, then authenticate. Failures map
/// to codes only; the server's text can echo the login name.
fn authenticate(
    client: &mut ImapClientStd,
    login: &str,
    credential: Credential<'_>,
    announce_id: bool,
    gate: &Arc<Admission>,
) -> MailResult<()> {
    if announce_id {
        client.id(client_id()).map_err(|_| {
            if gate.refused() {
                blocked_error()
            } else {
                unreachable_error()
            }
        })?;
    }
    gate.check().map_err(|_| blocked_error())?;
    match credential {
        Credential::Password(password) => client
            .login(login, password, Default::default())
            .map(|_| ())
            .map_err(|error| login_error(&error.to_string(), gate)),
        Credential::AccessToken(token) => client
            .auth_xoauth2(login, token, Default::default())
            .map(|_| ())
            .map_err(|error| login_error(&error.to_string(), gate)),
    }
}

// ------------------------------------------------------------------- helpers

fn tls_client(host: &str, port: u16, gate: &Arc<Admission>) -> MailResult<ImapClientStd> {
    gate.check().map_err(|_| blocked_error())?;
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|_| unreachable_error())?;
    for addr in addrs {
        gate.check().map_err(|_| blocked_error())?;
        let Ok(socket) = TcpStream::connect_timeout(&addr, IO_TIMEOUT) else {
            continue;
        };
        socket
            .set_read_timeout(Some(IO_TIMEOUT))
            .and_then(|_| socket.set_write_timeout(Some(IO_TIMEOUT)))
            .map_err(|_| unreachable_error())?;
        gate.check().map_err(|_| blocked_error())?;
        // Guard raw TLS frames too: the handshake, buffered flushes and any
        // shutdown traffic follow the same admission decision as IMAP writes.
        let transport = GatedStream {
            stream: socket,
            gate: gate.clone(),
        };
        let tls = native_tls::TlsConnector::builder()
            .min_protocol_version(Some(native_tls::Protocol::Tlsv12))
            .build()
            .map_err(|_| unreachable_error())?
            .connect(host, transport)
            .map_err(|_| {
                if gate.refused() {
                    blocked_error()
                } else {
                    MailError::new(
                        MailErrorCode::NetworkUnreachable,
                        "TLS verification or handshake failed",
                    )
                }
            })?;
        let mut client = ImapClientStd::new(GatedStream {
            stream: tls,
            gate: gate.clone(),
        });
        // The greeting may trigger CAPABILITY when the server did not include
        // capabilities; no extra command is needed.
        client
            .run(ImapGreetingGet::new(Default::default()))
            .map_err(|_| unreachable_error())?;
        return Ok(client);
    }
    Err(unreachable_error())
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

/// Classify a failed LOGIN without forwarding the server's text (it can echo
/// the login name). Providers answer "IMAP not enabled" in different words.
fn login_error(server_text: &str, gate: &Arc<Admission>) -> MailError {
    if gate.refused() {
        return blocked_error();
    }
    let text = server_text.to_ascii_lowercase();
    if text.contains("imap")
        && (text.contains("not enabled") || text.contains("disabled") || text.contains("enable"))
    {
        MailError::new(
            MailErrorCode::ImapDisabled,
            "IMAP access is not enabled for this account",
        )
    } else if text.contains("too many") || text.contains("frequen") || text.contains("rate") {
        MailError::new(
            MailErrorCode::RateLimited,
            "the provider is limiting this account",
        )
    } else if text.contains("timed out") || text.contains("timeout") {
        MailError::new(
            MailErrorCode::Timeout,
            "the mail server took too long to answer",
        )
    } else {
        MailError::new(
            MailErrorCode::AuthFailed,
            "the mail server rejected the credential",
        )
    }
}

fn blocked_error() -> MailError {
    MailError::new(
        MailErrorCode::EgressBlocked,
        "mail traffic was not admitted",
    )
}

fn unreachable_error() -> MailError {
    MailError::new(
        MailErrorCode::NetworkUnreachable,
        "could not reach the mail server",
    )
}

fn protocol_error() -> MailError {
    MailError::new(
        MailErrorCode::ProtocolError,
        "the request could not be encoded",
    )
}

fn invalid_term() -> MailError {
    MailError::new(
        MailErrorCode::InvalidRequest,
        "search text is not supported",
    )
}

fn mailbox_name(name: &str) -> MailResult<Mailbox<'static>> {
    if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
        return Err(MailError::new(
            MailErrorCode::InvalidRequest,
            "invalid mailbox name",
        ));
    }
    Mailbox::try_from(name.to_string())
        .map_err(|_| MailError::new(MailErrorCode::InvalidRequest, "invalid mailbox name"))
}

fn mailbox_text(mailbox: &Mailbox<'_>) -> Option<String> {
    match mailbox {
        Mailbox::Inbox => Some("INBOX".into()),
        Mailbox::Other(other) => String::from_utf8(other.inner().as_ref().to_vec()).ok(),
    }
}

fn is_drafts_attribute(attribute: &FlagNameAttribute<'_>) -> bool {
    attribute.to_string().eq_ignore_ascii_case("\\Drafts")
}

/// Pick the drafts folder from `(name, marked \Drafts)` rows. A single marked
/// folder wins; otherwise the provider's documented name, but only when the
/// server actually lists it. Two marked folders are ambiguous and refused
/// rather than guessed.
pub(super) fn choose_drafts_mailbox(rows: &[(String, bool)], fallback: &str) -> MailResult<String> {
    let marked: Vec<&String> = rows.iter().filter(|(_, d)| *d).map(|(n, _)| n).collect();
    match marked.as_slice() {
        [only] => return Ok((*only).clone()),
        [] => {}
        _ => {
            return Err(MailError::new(
                MailErrorCode::DraftsMailboxNotFound,
                "the server marks more than one drafts folder",
            ))
        }
    }
    rows.iter()
        .find(|(name, _)| name == fallback)
        .map(|(name, _)| name.clone())
        .ok_or(MailError::new(
            MailErrorCode::DraftsMailboxNotFound,
            "the account has no drafts folder",
        ))
}

fn renumbered_error() -> MailError {
    MailError::new(
        MailErrorCode::MessageNotFound,
        "the mailbox was renumbered since the search; search again",
    )
}

fn naive_date(ms: i64) -> Option<NaiveDate> {
    let date = chrono::DateTime::from_timestamp_millis(ms)?.date_naive();
    NaiveDate::try_from(date).ok()
}

fn clip(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .take(MAX_FIELD_CHARS)
        .collect()
}

fn summary_from_header(uid: u32, header: &[u8], unread: bool) -> MessageSummary {
    let parsed = MessageParser::default().parse(header);
    let (subject, from, date_ms, message_id) = match &parsed {
        Some(message) => (
            clip(message.subject().unwrap_or("")),
            clip(&sender_text(message)),
            message.date().map(|d| d.to_timestamp() * 1000),
            message.message_id().map(clip),
        ),
        None => (String::new(), String::new(), None, None),
    };
    MessageSummary {
        uid,
        subject,
        from,
        date_ms,
        message_id,
        unread,
    }
}

fn sender_text(message: &mail_parser::Message<'_>) -> String {
    message
        .from()
        .and_then(|from| from.first())
        .map(|a| match (a.name(), a.address()) {
            (Some(name), Some(address)) => format!("{name} <{address}>"),
            (None, Some(address)) => address.to_string(),
            (Some(name), None) => name.to_string(),
            (None, None) => String::new(),
        })
        .unwrap_or_default()
}

fn matches_locally(summary: &MessageSummary, query: &SearchQuery) -> bool {
    if let (Some(since), Some(date)) = (query.since_ms, summary.date_ms) {
        // The server filters by calendar day; keep the same day granularity.
        if date / 86_400_000 < since / 86_400_000 {
            return false;
        }
    }
    let haystack = format!("{} {}", summary.subject, summary.from).to_lowercase();
    query
        .terms
        .iter()
        .all(|term| haystack.contains(&term.to_lowercase()))
}
