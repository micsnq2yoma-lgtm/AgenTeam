//! Owner-only inputs, admission and MIME checks for the Windows M0 probe.
use mail_builder::MessageBuilder;
use mail_parser::Message;
use std::io::{self, Write};
#[cfg(test)]
use std::{fs, path::Path};
#[cfg(test)]
use zeroize::Zeroizing;
pub(super) type Outcome<T> = Result<T, &'static str>;
const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub(super) struct Provider {
    pub(super) tag: &'static str,
    pub(super) host: &'static str,
    pub(super) drafts: &'static str,
}

// Canonical Unicode mailbox names. io-imap encodes modified UTF-7 at the wire
// boundary; passing a pre-encoded name would escape its '&' a second time.
// No fallback to arbitrary folders.
pub(super) fn provider(choice: &str) -> Outcome<Provider> {
    let (tag, host, drafts) = match choice {
        "gmail" => ("gmail", "imap.gmail.com", "[Gmail]/Drafts"),
        "163" => ("163", "imap.163.com", "草稿箱"),
        "qq" => ("qq", "imap.qq.com", "Drafts"),
        _ => return Err("unsupported_provider"),
    };
    Ok(Provider { tag, host, drafts })
}

#[cfg(test)]
pub(super) fn prompt(label: &str) -> Outcome<String> {
    println!("{label}");
    let mut input = String::new();
    io::stdin()
        .read_line(&mut input)
        .map_err(|_| "terminal_read")?;
    Ok(input.trim().to_owned())
}

// The standalone probe has no access to the running App's admitted-exit snapshot.
// Refuse active restrictions and unreadable configurations before opening a socket.
#[cfg(test)]
pub(super) fn admit(path: &Path) -> Outcome<()> {
    let bytes = Zeroizing::new(fs::read(path).map_err(|_| "egress_policy_unavailable")?);
    let root: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|_| "egress_policy_unavailable")?;
    admit_root(&root)
}
#[cfg(test)]
fn admit_root(root: &serde_json::Value) -> Outcome<()> {
    match root
        .as_object()
        .ok_or("egress_policy_unavailable")?
        .get("egressRestriction")
    {
        None => Ok(()),
        Some(p) if p.get("enabled").and_then(|v| v.as_bool()) == Some(false) => Ok(()),
        _ => Err("egress_restricted_or_unknown"),
    }
}

#[derive(Default)]
pub(super) struct LimitedBody(pub(super) Vec<u8>);
impl Write for LimitedBody {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.len() > MAX_BYTES - self.0.len() {
            return Err(io::Error::other("message_too_large"));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn check_address(value: &str) -> Outcome<&str> {
    if value.len() <= 254
        && value.split('@').count() == 2
        && value.split('@').all(|part| !part.is_empty())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".@!#$%&'*+-/=?^_{}~".contains(&b))
    {
        Ok(value)
    } else {
        Err("unsupported_address")
    }
}

pub(super) fn draft(source: &Message<'_>, account: &str, subject: &str) -> Outcome<Vec<u8>> {
    if subject.is_empty() || subject.len() > 180 || subject.chars().any(char::is_control) {
        return Err("invalid_subject");
    }
    let addresses = source
        .reply_to()
        .or_else(|| source.from())
        .ok_or("missing_reply_address")?;
    let mut recipients = addresses.iter();
    let to = check_address(
        recipients
            .next()
            .and_then(|a| a.address())
            .ok_or("missing_reply_address")?,
    )?;
    if recipients.next().is_some() {
        return Err("multiple_reply_addresses");
    }
    let id = source.message_id().ok_or("missing_parent_message_id")?;
    let mut refs: Vec<&str> = source
        .references()
        .as_text_list()
        .unwrap_or_default()
        .iter()
        .map(|v| v.as_ref())
        .collect();
    if refs.last().copied() != Some(id) {
        refs.push(id)
    }
    if refs.len() > 50
        || refs.iter().any(|v| {
            v.is_empty()
                || v.len() > 254
                || !v.contains('@')
                || !v
                    .bytes()
                    .all(|b| b.is_ascii_graphic() && !b"<>()\\\"[],:;".contains(&b))
        })
    {
        return Err("unsupported_thread_headers");
    }
    MessageBuilder::new()
        .from(check_address(account)?)
        .to(to)
        .subject(format!("Re: {subject}"))
        .in_reply_to(id)
        .references(refs)
        .text_body("AgenTeam M0 acceptance draft.")
        .write_to_vec()
        .map_err(|_| "compose_failed")
}

pub(super) fn parse_digest(input: &str) -> Outcome<[u8; 32]> {
    let mut digest = [0u8; 32];
    if input.len() != 64 || !input.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid_local_sha256");
    }
    for (idx, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&input[idx * 2..idx * 2 + 2], 16)
            .map_err(|_| "invalid_local_sha256")?;
    }
    Ok(digest)
}
#[test]
fn reject_restricted_or_unknown_policy_before_connection() {
    use serde_json::json;
    for invalid in [
        json!(null),
        json!({"egressRestriction":{}}),
        json!({"egressRestriction":null}),
        json!({"egressRestriction":{"enabled":true}}),
    ] {
        assert!(admit_root(&invalid).is_err());
    }
    assert!(admit_root(&json!({})).is_ok());
    assert!(admit_root(&json!({"egressRestriction":{"enabled":false}})).is_ok());
}

#[test]
fn owner_probe_verifies_decoded_attachment_and_preserves_reply_headers() {
    use mail_parser::MessageParser;
    use sha2::{Digest, Sha256};
    let input = b"From: sender@example.invalid\r\nReply-To: reply@example.invalid\r\nSubject: probe\r\nMessage-ID: <parent@example.invalid>\r\nReferences: <prior@example.invalid>\r\nContent-Type: multipart/mixed; boundary=m\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nTest\r\n--m\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=a.bin\r\nContent-Transfer-Encoding: base64\r\n\r\nYWJj\r\n--m--\r\n";
    let source = MessageParser::default().parse(input).unwrap();
    let bytes = source.attachments().next().unwrap().contents();
    assert_eq!(
        Sha256::digest(bytes).as_slice(),
        parse_digest("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
            .unwrap()
            .as_slice()
    );
    let reply = draft(&source, "owner@example.invalid", "probe").unwrap();
    let parsed = MessageParser::default().parse(&reply).unwrap();
    assert_eq!(
        parsed.to().unwrap().first().unwrap().address(),
        Some("reply@example.invalid")
    );
    assert_eq!(
        parsed.from().unwrap().first().unwrap().address(),
        Some("owner@example.invalid")
    );
    assert_eq!(
        parsed.in_reply_to().as_text(),
        Some("parent@example.invalid")
    );
    assert_eq!(
        parsed.references().as_text_list().unwrap(),
        &["prior@example.invalid", "parent@example.invalid"]
    );
    assert!(draft(
        &source,
        "owner@example.invalid",
        "probe\r\nBcc: other@example.invalid"
    )
    .is_err());
    assert!(check_address("owner@example.invalid\r\n").is_err());
}

#[test]
fn refuses_oversize_mail_without_extending_buffer() {
    let mut data = LimitedBody(vec![0; MAX_BYTES - 2]);
    assert!(data.write_all(&[0; 3]).is_err());
    assert_eq!(data.0.len(), MAX_BYTES - 2);
}
