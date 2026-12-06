//! Native HTTP `CONNECT` and SOCKS5 proxy tunneling for the mail connector.
//!
//! Design inspired by `GuqierMcl/MailX` (`core/src/net/proxy.rs`, Apache-2.0).
//! Every DNS lookup, socket connect, and handshake step is gated by the
//! caller's [`Admission`] egress check and bounded by `timeout`. Proxy
//! credentials are never logged or surfaced in error details.

use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use percent_encoding::percent_decode_str;
use url::Url;

use super::error::{MailError, MailErrorCode, MailResult};
use super::transport::Admission;

const MAX_HTTP_HEADER_BYTES: usize = 8 * 1024;
const MAX_SOCKS5_DOMAIN_LEN: usize = 255;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MailProxyScheme {
    Http,
    Socks5,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailProxyConfig {
    pub scheme: MailProxyScheme,
    pub host: String,
    pub port: u16,
    pub username: Option<String>,
    pub password: Option<String>,
}

impl MailProxyConfig {
    /// Parse a proxy URL (`http://`, `https://`, `socks5://`, `socks5h://`).
    pub fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("proxy URL is empty".to_string());
        }
        if trimmed.chars().any(char::is_control) {
            return Err("proxy URL contains control characters".to_string());
        }

        let parsed = Url::parse(trimmed).map_err(|e| format!("invalid proxy URL: {e}"))?;
        let (scheme, default_port) = match parsed.scheme().to_ascii_lowercase().as_str() {
            "http" => (MailProxyScheme::Http, 80),
            "https" => (MailProxyScheme::Http, 443),
            "socks5" | "socks5h" => (MailProxyScheme::Socks5, 1080),
            other => return Err(format!("unsupported proxy scheme '{other}'")),
        };

        let host = parsed
            .host_str()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .ok_or_else(|| "proxy URL is missing host".to_string())?
            .to_string();
        let port = parsed.port().unwrap_or(default_port);
        if port == 0 {
            return Err("proxy port must be non-zero".to_string());
        }

        let username = if parsed.username().is_empty() {
            None
        } else {
            Some(
                percent_decode_str(parsed.username())
                    .decode_utf8_lossy()
                    .into_owned(),
            )
        };
        let password = parsed.password().map(|p| {
            percent_decode_str(p)
                .decode_utf8_lossy()
                .into_owned()
        });

        Ok(Self {
            scheme,
            host,
            port,
            username,
            password,
        })
    }
}

/// Check whether `target_host` matches a comma-separated `NO_PROXY` list.
pub fn host_matches_no_proxy(target_host: &str, no_proxy: &str) -> bool {
    let host = target_host.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    for raw_entry in no_proxy.split(',') {
        let entry = raw_entry.trim().to_ascii_lowercase();
        if entry.is_empty() {
            continue;
        }
        if entry == "*" {
            return true;
        }
        // Strip optional `:port` suffix when not an IPv6 literal.
        let rule_host = match entry.rsplit_once(':') {
            Some((h, port)) if !h.contains(':') && port.chars().all(|c| c.is_ascii_digit()) => h,
            _ => entry.as_str(),
        };
        let normalized = rule_host.trim_start_matches('.').trim_end_matches('.');
        if normalized.is_empty() {
            continue;
        }
        if host == normalized || host.ends_with(&format!(".{normalized}")) {
            return true;
        }
    }
    false
}

/// Resolve the effective proxy for connecting to `target_host`.
///
/// Priority:
/// 1. AgenTeam application proxy settings (general scope).
/// 2. Standard environment variables (`HTTPS_PROXY`, `ALL_PROXY`, `HTTP_PROXY`
///    and lowercase variants), respecting `NO_PROXY` / `no_proxy`.
pub fn resolve_mail_proxy_for_host(target_host: &str) -> Option<MailProxyConfig> {
    let env_no_proxy = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    if !env_no_proxy.is_empty() && host_matches_no_proxy(target_host, &env_no_proxy) {
        return None;
    }

    if let Some(settings) = crate::proxy_config::read_proxy_settings_for_general_requests() {
        let inherited_no_proxy = crate::proxy_config::inherited_no_proxy_with_localhost();
        if !inherited_no_proxy.is_empty() && host_matches_no_proxy(target_host, &inherited_no_proxy)
        {
            return None;
        }
        if let Ok(url) = crate::proxy_config::get_proxy_url(&settings) {
            if let Ok(config) = MailProxyConfig::parse(&url) {
                return Some(config);
            }
        }
    }

    for var in [
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        if let Ok(val) = std::env::var(var) {
            if let Ok(config) = MailProxyConfig::parse(&val) {
                return Some(config);
            }
        }
    }

    None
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

fn proxy_error(detail: &'static str) -> MailError {
    MailError::new(MailErrorCode::NetworkUnreachable, detail)
}

fn connect_raw_tcp(
    host: &str,
    port: u16,
    timeout: Duration,
    gate: &Arc<Admission>,
) -> MailResult<TcpStream> {
    gate.check().map_err(|_| blocked_error())?;
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|_| unreachable_error())?;
    for addr in addrs {
        gate.check().map_err(|_| blocked_error())?;
        let Ok(socket) = TcpStream::connect_timeout(&addr, timeout) else {
            continue;
        };
        socket
            .set_read_timeout(Some(timeout))
            .and_then(|_| socket.set_write_timeout(Some(timeout)))
            .map_err(|_| unreachable_error())?;
        gate.check().map_err(|_| blocked_error())?;
        return Ok(socket);
    }
    Err(unreachable_error())
}

/// Establish a TCP connection to `target_host:target_port`, optionally tunneled
/// through an HTTP `CONNECT` or SOCKS5 proxy.
pub fn connect_tcp_with_proxy(
    target_host: &str,
    target_port: u16,
    proxy: Option<&MailProxyConfig>,
    timeout: Duration,
    gate: &Arc<Admission>,
) -> MailResult<TcpStream> {
    gate.check().map_err(|_| blocked_error())?;
    let Some(proxy) = proxy else {
        return connect_raw_tcp(target_host, target_port, timeout, gate);
    };

    if target_host.is_empty()
        || target_host.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(MailError::new(
            MailErrorCode::InvalidRequest,
            "invalid mail target host",
        ));
    }

    let mut stream = connect_raw_tcp(&proxy.host, proxy.port, timeout, gate)?;
    match proxy.scheme {
        MailProxyScheme::Http => {
            http_connect_handshake(&mut stream, target_host, target_port, proxy, gate)?;
        }
        MailProxyScheme::Socks5 => {
            socks5_handshake(&mut stream, target_host, target_port, proxy, gate)?;
        }
    }
    Ok(stream)
}

fn http_connect_handshake(
    stream: &mut TcpStream,
    target_host: &str,
    target_port: u16,
    proxy: &MailProxyConfig,
    gate: &Arc<Admission>,
) -> MailResult<()> {
    gate.check().map_err(|_| blocked_error())?;
    let authority = if target_host.contains(':') {
        format!("[{target_host}]:{target_port}")
    } else {
        format!("{target_host}:{target_port}")
    };

    let mut request = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: Keep-Alive\r\n"
    );
    if let Some(username) = proxy.username.as_deref() {
        let password = proxy.password.as_deref().unwrap_or("");
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
        request.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
    }
    request.push_str("\r\n");

    stream
        .write_all(request.as_bytes())
        .and_then(|_| stream.flush())
        .map_err(|_| proxy_error("failed to send HTTP CONNECT request to proxy"))?;

    let mut response = Vec::with_capacity(256);
    let mut byte = [0u8; 1];
    while !response.ends_with(b"\r\n\r\n") {
        gate.check().map_err(|_| blocked_error())?;
        if response.len() >= MAX_HTTP_HEADER_BYTES {
            return Err(proxy_error("proxy HTTP CONNECT response header too large"));
        }
        match stream.read(&mut byte) {
            Ok(0) => return Err(proxy_error("proxy closed connection during HTTP CONNECT")),
            Ok(_) => response.push(byte[0]),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(proxy_error("failed to read HTTP CONNECT response from proxy")),
        }
    }

    let header_str = std::str::from_utf8(&response)
        .map_err(|_| proxy_error("proxy returned non-UTF-8 HTTP CONNECT response"))?;
    let status_line = header_str
        .lines()
        .next()
        .ok_or_else(|| proxy_error("proxy returned empty HTTP CONNECT response"))?;
    let mut parts = status_line.split_whitespace();
    let version = parts.next().unwrap_or("");
    let code = parts.next().unwrap_or("");
    if !version.starts_with("HTTP/") || code != "200" {
        return Err(proxy_error("proxy rejected HTTP CONNECT tunnel"));
    }
    Ok(())
}

fn read_exact_gated(
    stream: &mut TcpStream,
    buf: &mut [u8],
    gate: &Arc<Admission>,
) -> MailResult<()> {
    let mut offset = 0;
    while offset < buf.len() {
        gate.check().map_err(|_| blocked_error())?;
        match stream.read(&mut buf[offset..]) {
            Ok(0) => return Err(proxy_error("proxy closed connection during SOCKS5 handshake")),
            Ok(n) => offset += n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(proxy_error("SOCKS5 handshake read failed")),
        }
    }
    Ok(())
}

fn socks5_handshake(
    stream: &mut TcpStream,
    target_host: &str,
    target_port: u16,
    proxy: &MailProxyConfig,
    gate: &Arc<Admission>,
) -> MailResult<()> {
    gate.check().map_err(|_| blocked_error())?;

    let has_auth = proxy.username.is_some();
    let greeting: Vec<u8> = if has_auth {
        vec![0x05, 0x02, 0x00, 0x02]
    } else {
        vec![0x05, 0x01, 0x00]
    };
    stream
        .write_all(&greeting)
        .and_then(|_| stream.flush())
        .map_err(|_| proxy_error("failed to send SOCKS5 greeting"))?;

    let mut method_resp = [0u8; 2];
    read_exact_gated(stream, &mut method_resp, gate)?;
    if method_resp[0] != 0x05 {
        return Err(proxy_error("invalid SOCKS5 server version"));
    }

    match method_resp[1] {
        0x00 => {}
        0x02 => {
            let user = proxy.username.as_deref().unwrap_or("").as_bytes();
            let pass = proxy.password.as_deref().unwrap_or("").as_bytes();
            if user.len() > 255 || pass.len() > 255 {
                return Err(proxy_error("SOCKS5 proxy credentials exceed 255 bytes"));
            }
            let mut auth_req = Vec::with_capacity(3 + user.len() + pass.len());
            auth_req.push(0x01);
            auth_req.push(user.len() as u8);
            auth_req.extend_from_slice(user);
            auth_req.push(pass.len() as u8);
            auth_req.extend_from_slice(pass);
            gate.check().map_err(|_| blocked_error())?;
            stream
                .write_all(&auth_req)
                .and_then(|_| stream.flush())
                .map_err(|_| proxy_error("failed to send SOCKS5 credentials"))?;

            let mut auth_resp = [0u8; 2];
            read_exact_gated(stream, &mut auth_resp, gate)?;
            if auth_resp[0] != 0x01 || auth_resp[1] != 0x00 {
                return Err(proxy_error("SOCKS5 proxy authentication failed"));
            }
        }
        _ => return Err(proxy_error("SOCKS5 proxy offered no acceptable auth method")),
    }

    let host_bytes = target_host.as_bytes();
    if host_bytes.len() > MAX_SOCKS5_DOMAIN_LEN {
        return Err(proxy_error("target host name exceeds SOCKS5 limit"));
    }
    let mut connect_req = Vec::with_capacity(7 + host_bytes.len());
    connect_req.extend_from_slice(&[0x05, 0x01, 0x00, 0x03, host_bytes.len() as u8]);
    connect_req.extend_from_slice(host_bytes);
    connect_req.extend_from_slice(&target_port.to_be_bytes());
    gate.check().map_err(|_| blocked_error())?;
    stream
        .write_all(&connect_req)
        .and_then(|_| stream.flush())
        .map_err(|_| proxy_error("failed to send SOCKS5 CONNECT request"))?;

    let mut head = [0u8; 4];
    read_exact_gated(stream, &mut head, gate)?;
    if head[0] != 0x05 || head[1] != 0x00 {
        return Err(proxy_error("SOCKS5 proxy rejected CONNECT request"));
    }

    match head[3] {
        0x01 => {
            let mut rest = [0u8; 6]; // 4-byte IPv4 + 2-byte port
            read_exact_gated(stream, &mut rest, gate)?;
        }
        0x03 => {
            let mut len = [0u8; 1];
            read_exact_gated(stream, &mut len, gate)?;
            let mut rest = vec![0u8; usize::from(len[0]) + 2];
            read_exact_gated(stream, &mut rest, gate)?;
        }
        0x04 => {
            let mut rest = [0u8; 18]; // 16-byte IPv6 + 2-byte port
            read_exact_gated(stream, &mut rest, gate)?;
        }
        _ => return Err(proxy_error("SOCKS5 proxy returned unknown address type")),
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn open_gate() -> Arc<Admission> {
        Admission::new(|| true)
    }

    #[test]
    fn parses_http_https_and_socks5_proxy_urls_with_auth() {
        let http = MailProxyConfig::parse("http://127.0.0.1:7890").unwrap();
        assert_eq!(http.scheme, MailProxyScheme::Http);
        assert_eq!(http.host, "127.0.0.1");
        assert_eq!(http.port, 7890);
        assert_eq!(http.username, None);
        assert_eq!(http.password, None);

        let https_default = MailProxyConfig::parse("https://proxy.example.com").unwrap();
        assert_eq!(https_default.scheme, MailProxyScheme::Http);
        assert_eq!(https_default.port, 443);

        let socks = MailProxyConfig::parse("socks5h://alice:p%40ss%3A1@127.0.0.1:10808").unwrap();
        assert_eq!(socks.scheme, MailProxyScheme::Socks5);
        assert_eq!(socks.host, "127.0.0.1");
        assert_eq!(socks.port, 10808);
        assert_eq!(socks.username.as_deref(), Some("alice"));
        assert_eq!(socks.password.as_deref(), Some("p@ss:1"));

        assert!(MailProxyConfig::parse("").is_err());
        assert!(MailProxyConfig::parse("ftp://127.0.0.1:21").is_err());
        assert!(MailProxyConfig::parse("http://").is_err());
    }

    #[test]
    fn matches_no_proxy_rules() {
        assert!(host_matches_no_proxy("imap.qq.com", "localhost,.qq.com"));
        assert!(host_matches_no_proxy("qq.com", ".qq.com"));
        assert!(!host_matches_no_proxy("imap.gmail.com", "localhost,.qq.com"));
        assert!(host_matches_no_proxy("imap.gmail.com", "*"));
    }

    #[test]
    fn http_connect_handshake_succeeds_with_basic_auth_and_tunnels_payload() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            while !buf.ends_with(b"\r\n\r\n") {
                conn.read_exact(&mut b).unwrap();
                buf.push(b[0]);
            }
            let req = String::from_utf8(buf).unwrap();
            assert!(req.starts_with("CONNECT imap.gmail.com:993 HTTP/1.1\r\n"));
            let expected_auth =
                base64::engine::general_purpose::STANDARD.encode("user:secret");
            assert!(req.contains(&format!("Proxy-Authorization: Basic {expected_auth}\r\n")));

            conn.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .unwrap();
            conn.flush().unwrap();

            let mut ping = [0u8; 4];
            conn.read_exact(&mut ping).unwrap();
            assert_eq!(&ping, b"PING");
            conn.write_all(b"PONG").unwrap();
            conn.flush().unwrap();
        });

        let proxy = MailProxyConfig {
            scheme: MailProxyScheme::Http,
            host: "127.0.0.1".to_string(),
            port: addr.port(),
            username: Some("user".to_string()),
            password: Some("secret".to_string()),
        };

        let mut stream = connect_tcp_with_proxy(
            "imap.gmail.com",
            993,
            Some(&proxy),
            Duration::from_secs(5),
            &open_gate(),
        )
        .unwrap();
        stream.write_all(b"PING").unwrap();
        let mut pong = [0u8; 4];
        stream.read_exact(&mut pong).unwrap();
        assert_eq!(&pong, b"PONG");
        server.join().unwrap();
    }

    #[test]
    fn http_connect_handshake_rejects_non_200_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut buf = Vec::new();
            let mut b = [0u8; 1];
            while !buf.ends_with(b"\r\n\r\n") {
                conn.read_exact(&mut b).unwrap();
                buf.push(b[0]);
            }
            conn.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .unwrap();
        });

        let proxy = MailProxyConfig {
            scheme: MailProxyScheme::Http,
            host: "127.0.0.1".to_string(),
            port: addr.port(),
            username: None,
            password: None,
        };

        let err = connect_tcp_with_proxy(
            "imap.163.com",
            993,
            Some(&proxy),
            Duration::from_secs(5),
            &open_gate(),
        )
        .unwrap_err();
        assert_eq!(err.code, MailErrorCode::NetworkUnreachable);
        server.join().unwrap();
    }

    #[test]
    fn socks5_handshake_with_username_password_tunnels_payload() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let mut greet = [0u8; 4];
            conn.read_exact(&mut greet).unwrap();
            assert_eq!(greet, [0x05, 0x02, 0x00, 0x02]);
            conn.write_all(&[0x05, 0x02]).unwrap();

            let mut auth_head = [0u8; 2];
            conn.read_exact(&mut auth_head).unwrap();
            assert_eq!(auth_head[0], 0x01);
            let mut user = vec![0u8; usize::from(auth_head[1])];
            conn.read_exact(&mut user).unwrap();
            assert_eq!(user, b"alice");
            let mut plen = [0u8; 1];
            conn.read_exact(&mut plen).unwrap();
            let mut pass = vec![0u8; usize::from(plen[0])];
            conn.read_exact(&mut pass).unwrap();
            assert_eq!(pass, b"wonderland");
            conn.write_all(&[0x01, 0x00]).unwrap();

            let mut req_head = [0u8; 5];
            conn.read_exact(&mut req_head).unwrap();
            assert_eq!(&req_head[..4], &[0x05, 0x01, 0x00, 0x03]);
            let mut host = vec![0u8; usize::from(req_head[4])];
            conn.read_exact(&mut host).unwrap();
            assert_eq!(host, b"imap.qq.com");
            let mut port = [0u8; 2];
            conn.read_exact(&mut port).unwrap();
            assert_eq!(u16::from_be_bytes(port), 993);

            conn.write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x03, 0xe1])
                .unwrap();
            conn.flush().unwrap();

            let mut msg = [0u8; 2];
            conn.read_exact(&mut msg).unwrap();
            assert_eq!(&msg, b"OK");
        });

        let proxy = MailProxyConfig {
            scheme: MailProxyScheme::Socks5,
            host: "127.0.0.1".to_string(),
            port: addr.port(),
            username: Some("alice".to_string()),
            password: Some("wonderland".to_string()),
        };

        let mut stream = connect_tcp_with_proxy(
            "imap.qq.com",
            993,
            Some(&proxy),
            Duration::from_secs(5),
            &open_gate(),
        )
        .unwrap();
        stream.write_all(b"OK").unwrap();
        server.join().unwrap();
    }

    #[test]
    fn admission_gate_blocks_proxy_connect() {
        let gate = Admission::new(|| false);
        let proxy = MailProxyConfig {
            scheme: MailProxyScheme::Http,
            host: "127.0.0.1".to_string(),
            port: 1,
            username: None,
            password: None,
        };
        let err = connect_tcp_with_proxy(
            "imap.gmail.com",
            993,
            Some(&proxy),
            Duration::from_secs(2),
            &gate,
        )
        .unwrap_err();
        assert_eq!(err.code, MailErrorCode::EgressBlocked);
    }
}
