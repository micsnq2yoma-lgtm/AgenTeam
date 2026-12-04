//! Tests for the Gmail OAuth flow. No test touches Google: the token endpoint is
//! either a fake or a loopback HTTP server, and the "browser" is a thread that
//! calls the redirect URL.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use super::account::MailAccountStore;
use super::egress::FakeEgress;
use super::error::{MailErrorCode, MailResult};
use super::oauth::{
    authorization_url, begin_authorization, begin_reauthorization, challenge_for,
    HttpTokenEndpoint, LoopbackReceiver, OAuthClient, OAuthClientStore, OAuthTokens, Pkce,
    TokenEndpoint, TokenGrant,
};
use super::provider::{AuthKind, Provider};
use super::vault::{MailSecret, MemoryVault};

const NOW_MS: u64 = 1_764_806_400_000;

fn now() -> u64 {
    NOW_MS
}

fn client() -> OAuthClient {
    OAuthClient {
        client_id: "123-abc.apps.googleusercontent.com".into(),
        client_secret: zeroize::Zeroizing::new("GOCSPX-client-secret".into()),
    }
}

// ------------------------------------------------------------------- pure

#[test]
fn the_pkce_challenge_matches_the_rfc_7636_reference_vector() {
    assert_eq!(
        challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
    let a = Pkce::generate();
    let b = Pkce::generate();
    assert_eq!(a.verifier.len(), 64);
    assert!(a
        .verifier
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
    assert_eq!(a.challenge, challenge_for(&a.verifier));
    assert_ne!(a.verifier, b.verifier, "verifiers must be random");
}

#[test]
fn the_authorization_url_carries_pkce_state_offline_access_and_no_secret() {
    let url = authorization_url(
        &client(),
        "http://127.0.0.1:5555",
        "state123",
        "challenge456",
        "me@gmail.example",
    );
    let parsed = url::Url::parse(&url).unwrap();
    assert_eq!(parsed.host_str(), Some("accounts.google.com"));
    let get = |name: &str| {
        parsed
            .query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    assert_eq!(get("response_type").as_deref(), Some("code"));
    assert_eq!(get("scope").as_deref(), Some("https://mail.google.com/"));
    assert_eq!(get("code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(get("code_challenge").as_deref(), Some("challenge456"));
    assert_eq!(get("state").as_deref(), Some("state123"));
    assert_eq!(get("access_type").as_deref(), Some("offline"));
    assert_eq!(get("prompt").as_deref(), Some("consent"));
    assert_eq!(
        get("redirect_uri").as_deref(),
        Some("http://127.0.0.1:5555")
    );
    assert_eq!(get("login_hint").as_deref(), Some("me@gmail.example"));
    assert!(
        !url.contains("GOCSPX"),
        "the client secret must never be in the URL"
    );
    assert!(!format!("{:?}", client()).contains("GOCSPX"));
}

// -------------------------------------------------------- loopback receiver

/// What the browser (or anything else on this machine) does to the listener.
fn http_get(port: u16, target: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response
}

fn port_of(receiver: &LoopbackReceiver) -> u16 {
    receiver
        .redirect_uri()
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

#[test]
fn the_receiver_returns_the_code_for_the_right_state_and_never_echoes_it() {
    let receiver = LoopbackReceiver::bind().unwrap();
    let port = port_of(&receiver);
    let browser = thread::spawn(move || http_get(port, "/?code=THE-CODE&state=good-state"));
    let code = receiver
        .wait_for_code("good-state", Duration::from_secs(5))
        .unwrap();
    assert_eq!(code, "THE-CODE");
    let page = browser.join().unwrap();
    assert!(page.starts_with("HTTP/1.1 200"));
    assert!(
        !page.contains("THE-CODE") && !page.contains("good-state"),
        "the page echoed a parameter"
    );
    assert!(page.to_lowercase().contains("cache-control: no-store"));
}

#[test]
fn strays_a_wrong_state_and_other_paths_cannot_end_or_hijack_the_wait() {
    let receiver = LoopbackReceiver::bind().unwrap();
    let port = port_of(&receiver);
    let probes = thread::spawn(move || {
        let favicon = http_get(port, "/favicon.ico");
        let wrong_state = http_get(port, "/?code=ATTACKER&state=other");
        let no_state = http_get(port, "/?code=ATTACKER");
        let forged_denial = http_get(port, "/?error=access_denied&state=other");
        let real = http_get(port, "/?code=REAL&state=s1");
        (favicon, wrong_state, no_state, forged_denial, real)
    });
    let code = receiver
        .wait_for_code("s1", Duration::from_secs(10))
        .unwrap();
    assert_eq!(
        code, "REAL",
        "a request with the wrong state must be ignored"
    );
    let (favicon, wrong_state, no_state, forged_denial, real) = probes.join().unwrap();
    assert!(favicon.starts_with("HTTP/1.1 404"));
    assert!(wrong_state.starts_with("HTTP/1.1 400"));
    assert!(no_state.starts_with("HTTP/1.1 400"));
    assert!(forged_denial.starts_with("HTTP/1.1 400"));
    assert!(real.starts_with("HTTP/1.1 200"));
}

#[test]
fn a_denied_consent_and_a_missing_redirect_are_reported_by_code() {
    let receiver = LoopbackReceiver::bind().unwrap();
    let port = port_of(&receiver);
    let browser = thread::spawn(move || http_get(port, "/?error=access_denied&state=s1"));
    let error = receiver
        .wait_for_code("s1", Duration::from_secs(5))
        .unwrap_err();
    assert_eq!(error.code, MailErrorCode::AuthFailed);
    browser.join().unwrap();

    let receiver = LoopbackReceiver::bind().unwrap();
    let started = std::time::Instant::now();
    let error = receiver
        .wait_for_code("s1", Duration::from_millis(300))
        .unwrap_err();
    assert_eq!(error.code, MailErrorCode::Timeout);
    assert!(started.elapsed() < Duration::from_secs(3));
}

// ----------------------------------------------------- HTTP token endpoint

/// A one-request-at-a-time HTTP server that records each request body.
struct TokenServer {
    url: String,
    bodies: Arc<Mutex<Vec<String>>>,
}

fn token_server(responses: Vec<(u16, &'static str)>) -> TokenServer {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!(
        "http://127.0.0.1:{}/token",
        listener.local_addr().unwrap().port()
    );
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let seen = bodies.clone();
    thread::spawn(move || {
        for (status, body) in responses {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 2048];
            let mut header_end = None;
            let mut content_length = 0usize;
            loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(i) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(i + 4);
                        let head = String::from_utf8_lossy(&request[..i]).to_lowercase();
                        content_length = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse().ok())
                            .unwrap_or(0);
                    }
                }
                if let Some(end) = header_end {
                    if request.len() >= end + content_length {
                        break;
                    }
                }
            }
            let end = header_end.unwrap_or(request.len());
            seen.lock()
                .unwrap()
                .push(String::from_utf8_lossy(&request[end..]).into_owned());
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    TokenServer { url, bodies }
}

fn form_field(body: &str, name: &str) -> Option<String> {
    url::form_urlencoded::parse(body.as_bytes())
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

#[test]
fn the_code_exchange_posts_the_pkce_verifier_and_parses_the_grant() {
    let server = token_server(vec![(
        200,
        r#"{"access_token":"ya29.access","expires_in":3599,"refresh_token":"1//refresh","token_type":"Bearer"}"#,
    )]);
    let endpoint = HttpTokenEndpoint::for_test(server.url.clone());
    let grant = endpoint
        .exchange_code(
            &client(),
            "AUTH-CODE",
            "the-verifier",
            "http://127.0.0.1:9",
            NOW_MS,
        )
        .unwrap();
    assert_eq!(grant.access_token, "ya29.access");
    assert_eq!(grant.refresh_token.as_deref(), Some("1//refresh"));
    assert_eq!(grant.expires_at_ms, NOW_MS + 3599 * 1000);
    let body = server.bodies.lock().unwrap()[0].clone();
    assert_eq!(
        form_field(&body, "grant_type").as_deref(),
        Some("authorization_code")
    );
    assert_eq!(form_field(&body, "code").as_deref(), Some("AUTH-CODE"));
    assert_eq!(
        form_field(&body, "code_verifier").as_deref(),
        Some("the-verifier")
    );
    assert_eq!(
        form_field(&body, "redirect_uri").as_deref(),
        Some("http://127.0.0.1:9")
    );
    assert_eq!(
        form_field(&body, "client_id").as_deref(),
        Some("123-abc.apps.googleusercontent.com")
    );
    assert_eq!(
        form_field(&body, "client_secret").as_deref(),
        Some("GOCSPX-client-secret")
    );
    assert!(
        !format!("{grant:?}").contains("ya29"),
        "a grant must not print its tokens"
    );
}

#[test]
fn a_refresh_posts_the_refresh_token_and_may_omit_a_new_one() {
    let server = token_server(vec![(
        200,
        r#"{"access_token":"ya29.new","expires_in":3600}"#,
    )]);
    let grant = HttpTokenEndpoint::for_test(server.url.clone())
        .refresh(&client(), "1//refresh", NOW_MS)
        .unwrap();
    assert_eq!(grant.refresh_token, None);
    let body = server.bodies.lock().unwrap()[0].clone();
    assert_eq!(
        form_field(&body, "grant_type").as_deref(),
        Some("refresh_token")
    );
    assert_eq!(
        form_field(&body, "refresh_token").as_deref(),
        Some("1//refresh")
    );
}

#[test]
fn token_endpoint_failures_become_codes_and_never_carry_the_response_body() {
    let server = token_server(vec![
        (
            400,
            r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked. SECRET-DETAIL"}"#,
        ),
        (401, r#"{"error":"invalid_client"}"#),
        (429, r#"{"error":"rate"}"#),
        (503, "<html>down SECRET-DETAIL</html>"),
        (200, r#"{"unexpected":true}"#),
    ]);
    let endpoint = HttpTokenEndpoint::for_test(server.url.clone());
    let codes: Vec<_> = (0..5)
        .map(|_| endpoint.refresh(&client(), "r", NOW_MS).unwrap_err())
        .collect();
    assert_eq!(codes[0].code, MailErrorCode::CredentialInvalid);
    assert_eq!(codes[1].code, MailErrorCode::CredentialInvalid);
    assert_eq!(codes[2].code, MailErrorCode::RateLimited);
    assert_eq!(codes[3].code, MailErrorCode::NetworkUnreachable);
    assert_eq!(codes[4].code, MailErrorCode::ProtocolError);
    for error in &codes {
        assert!(!error.to_string().contains("SECRET-DETAIL"), "{error}");
    }
}

// ---------------------------------------------------------------- upkeep

#[derive(Default)]
struct FakeEndpoint {
    refreshes: AtomicUsize,
    omit_refresh_token: bool,
    fail_with: Option<MailErrorCode>,
}

impl TokenEndpoint for FakeEndpoint {
    fn exchange_code(
        &self,
        _: &OAuthClient,
        code: &str,
        _: &str,
        _: &str,
        now: u64,
    ) -> MailResult<TokenGrant> {
        Ok(TokenGrant {
            access_token: format!("access-for-{code}"),
            refresh_token: Some("refresh-from-exchange".into()),
            expires_at_ms: now + 3_600_000,
        })
    }

    fn refresh(&self, _: &OAuthClient, _: &str, now: u64) -> MailResult<TokenGrant> {
        let n = self.refreshes.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(code) = self.fail_with {
            return Err(super::error::MailError::new(code, "refresh failed"));
        }
        // Make the refresh slow enough for concurrent callers to pile up.
        thread::sleep(Duration::from_millis(50));
        Ok(TokenGrant {
            access_token: format!("access-{n}"),
            refresh_token: (!self.omit_refresh_token).then(|| "rotated-refresh".to_string()),
            expires_at_ms: now + 3_600_000,
        })
    }
}

struct World {
    _dir: tempfile::TempDir,
    store: Arc<MailAccountStore>,
    clients: Arc<OAuthClientStore>,
    vault: Arc<MemoryVault>,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let vault = Arc::new(MemoryVault::default());
    let config = dir.path().join("config.json");
    let store = Arc::new(MailAccountStore::new(config.clone(), vault.clone()));
    let clients = Arc::new(OAuthClientStore::new(config, vault.clone()));
    clients
        .set(
            Provider::Gmail,
            "123-abc.apps.googleusercontent.com",
            "GOCSPX-client-secret",
        )
        .unwrap();
    World {
        _dir: dir,
        store,
        clients,
        vault,
    }
}

fn add_gmail(w: &World, access: Option<(&str, u64)>) -> super::account::MailAccount {
    w.store
        .add(
            "gmail",
            Provider::Gmail,
            "me@gmail.example",
            AuthKind::OAuth,
            &MailSecret::OAuth {
                refresh_token: "stored-refresh".into(),
                access_token: access.map(|(t, _)| t.to_string()),
                access_expires_at_ms: access.map(|(_, at)| at),
            },
        )
        .unwrap()
}

fn tokens(w: &World, endpoint: Arc<FakeEndpoint>) -> OAuthTokens {
    OAuthTokens::new(w.clients.clone(), endpoint, w.store.clone()).with_clock(now)
}

fn access_of(secret: &MailSecret) -> Option<String> {
    match secret {
        MailSecret::OAuth { access_token, .. } => access_token.clone(),
        _ => None,
    }
}

#[test]
fn a_valid_access_token_is_reused_without_calling_google() {
    let w = world();
    let account = add_gmail(&w, Some(("still-good", NOW_MS + 30 * 60 * 1000)));
    let endpoint = Arc::new(FakeEndpoint::default());
    let secret = tokens(&w, endpoint.clone()).fresh_secret(&account).unwrap();
    assert_eq!(access_of(&secret).as_deref(), Some("still-good"));
    assert_eq!(endpoint.refreshes.load(Ordering::SeqCst), 0);
}

#[test]
fn an_expired_or_nearly_expired_token_is_refreshed_and_persisted() {
    let w = world();
    for (label, access) in [
        ("missing", None),
        ("expired", Some(("old", NOW_MS - 1))),
        (
            "inside the 5-minute margin",
            Some(("old", NOW_MS + 2 * 60 * 1000)),
        ),
    ] {
        let account = add_gmail(&w, access);
        let endpoint = Arc::new(FakeEndpoint::default());
        let secret = tokens(&w, endpoint.clone()).fresh_secret(&account).unwrap();
        assert_eq!(endpoint.refreshes.load(Ordering::SeqCst), 1, "{label}");
        assert_eq!(access_of(&secret).as_deref(), Some("access-1"), "{label}");
        // Persisted: the next read from the keychain sees the new tokens.
        let stored = w.store.secret(&account).unwrap();
        assert_eq!(access_of(&stored).as_deref(), Some("access-1"), "{label}");
        w.store.remove("gmail").unwrap();
    }
}

#[test]
fn a_refresh_that_returns_no_new_refresh_token_keeps_the_stored_one() {
    let w = world();
    let account = add_gmail(&w, None);
    let endpoint = Arc::new(FakeEndpoint {
        omit_refresh_token: true,
        ..Default::default()
    });
    tokens(&w, endpoint).fresh_secret(&account).unwrap();
    assert!(matches!(
        w.store.secret(&account).unwrap(),
        MailSecret::OAuth { ref refresh_token, .. } if refresh_token == "stored-refresh"
    ));
    let endpoint = Arc::new(FakeEndpoint::default());
    w.vault.entries.lock().unwrap().remove(&account.id);
    w.store
        .update_secret(
            &account,
            &MailSecret::OAuth {
                refresh_token: "stored-refresh".into(),
                access_token: None,
                access_expires_at_ms: None,
            },
        )
        .unwrap();
    tokens(&w, endpoint).fresh_secret(&account).unwrap();
    assert!(matches!(
        w.store.secret(&account).unwrap(),
        MailSecret::OAuth { ref refresh_token, .. } if refresh_token == "rotated-refresh"
    ));
}

#[test]
fn concurrent_operations_spend_the_refresh_token_once() {
    let w = world();
    let account = add_gmail(&w, None);
    let endpoint = Arc::new(FakeEndpoint::default());
    let upkeep = Arc::new(tokens(&w, endpoint.clone()));
    let handles: Vec<_> = (0..6)
        .map(|_| {
            let (upkeep, account) = (upkeep.clone(), account.clone());
            thread::spawn(move || upkeep.fresh_secret(&account).unwrap())
        })
        .collect();
    for handle in handles {
        assert_eq!(
            access_of(&handle.join().unwrap()).as_deref(),
            Some("access-1")
        );
    }
    assert_eq!(endpoint.refreshes.load(Ordering::SeqCst), 1);
}

#[test]
fn a_revoked_authorization_is_credential_invalid_and_leaves_the_stored_secret_alone() {
    let w = world();
    let account = add_gmail(&w, Some(("old", NOW_MS - 1)));
    let endpoint = Arc::new(FakeEndpoint {
        fail_with: Some(MailErrorCode::CredentialInvalid),
        ..Default::default()
    });
    let error = tokens(&w, endpoint).fresh_secret(&account).unwrap_err();
    assert_eq!(error.code, MailErrorCode::CredentialInvalid);
    assert_eq!(
        access_of(&w.store.secret(&account).unwrap()).as_deref(),
        Some("old")
    );
    // Settings learns it must offer "re-authorize"; nothing else changes.
    assert!(w.store.find("gmail").unwrap().reauthorization_required);
}

#[test]
fn a_new_oauth_account_records_when_it_was_authorized() {
    let w = world();
    let account = add_gmail(&w, None);
    assert!(account.authorized_at_ms.is_some());
    assert!(!account.reauthorization_required);
}

#[test]
fn reauthorizing_replaces_only_the_credential_and_clears_the_flag() {
    let w = world();
    let account = add_gmail(&w, Some(("old", NOW_MS - 1)));
    w.store.record_authorization(&account.id, None).unwrap();
    assert!(w.store.find("gmail").unwrap().reauthorization_required);

    let pending =
        begin_reauthorization(&w.store, &w.clients, &FakeEgress::open(), "gmail").unwrap();
    let url = pending.authorization_url();
    assert!(url.contains("login_hint=me%40gmail.example"));
    let browser = complete_in_browser(&url, "CODE-2", None);
    let renewed = pending
        .complete(&FakeEndpoint::default(), &w.store, Duration::from_secs(10))
        .unwrap();
    browser.join().unwrap();

    assert_eq!(renewed.id, account.id, "same account, not a new one");
    assert!(!renewed.reauthorization_required);
    assert_eq!(w.store.list().unwrap().len(), 1);
    assert_eq!(
        access_of(&w.store.secret(&renewed).unwrap()).as_deref(),
        Some("access-for-CODE-2")
    );
}

#[test]
fn only_oauth_accounts_can_be_reauthorized() {
    let w = world();
    w.store
        .add(
            "qq",
            Provider::Qq,
            "me@qq.example",
            AuthKind::Password,
            &MailSecret::Password {
                value: "code".into(),
            },
        )
        .unwrap();
    let error = begin_reauthorization(&w.store, &w.clients, &FakeEgress::open(), "qq")
        .err()
        .unwrap();
    assert_eq!(error.code, MailErrorCode::InvalidAccount);
}

#[test]
fn without_a_configured_client_a_refresh_is_credential_invalid() {
    let w = world();
    let account = add_gmail(&w, None);
    w.clients.remove(Provider::Gmail).unwrap();
    let endpoint = Arc::new(FakeEndpoint::default());
    let error = tokens(&w, endpoint.clone())
        .fresh_secret(&account)
        .unwrap_err();
    assert_eq!(error.code, MailErrorCode::CredentialInvalid);
    assert_eq!(endpoint.refreshes.load(Ordering::SeqCst), 0);
}

// ------------------------------------------------------- client store

#[test]
fn the_client_secret_lives_in_the_keychain_and_the_id_in_config_json() {
    let w = world();
    let raw = std::fs::read_to_string(w._dir.path().join("config.json")).unwrap();
    assert!(raw.contains("mailOAuthClients") && raw.contains("123-abc.apps.googleusercontent.com"));
    assert!(
        !raw.contains("GOCSPX"),
        "the client secret leaked into config.json"
    );
    let loaded = w.clients.get(Provider::Gmail).unwrap().unwrap();
    assert_eq!(loaded.client_secret.as_str(), "GOCSPX-client-secret");
    for bad in [("", "s"), ("id with space", "s"), ("id", ""), ("id", " ")] {
        assert_eq!(
            w.clients
                .set(Provider::Gmail, bad.0, bad.1)
                .unwrap_err()
                .code,
            MailErrorCode::InvalidAccount,
            "{bad:?}"
        );
    }
    assert_eq!(
        w.clients
            .set(Provider::Qq, "id", "secret")
            .unwrap_err()
            .code,
        MailErrorCode::InvalidAccount,
        "OAuth is Gmail-only"
    );
    w.clients.remove(Provider::Gmail).unwrap();
    assert!(w.clients.get(Provider::Gmail).unwrap().is_none());
    assert!(!w
        .vault
        .entries
        .lock()
        .unwrap()
        .contains_key("oauth-client:gmail"));
}

// ---------------------------------------------------- the whole sign-in

/// The browser: open the authorization URL the way Google would redirect.
fn complete_in_browser(
    url: &str,
    code: &'static str,
    state_override: Option<&'static str>,
) -> thread::JoinHandle<()> {
    let parsed = url::Url::parse(url).unwrap();
    let get = |name: &str| {
        parsed
            .query_pairs()
            .find(|(k, _)| k == name)
            .unwrap()
            .1
            .into_owned()
    };
    let redirect = url::Url::parse(&get("redirect_uri")).unwrap();
    let port = redirect.port().unwrap();
    let state = state_override
        .map(str::to_string)
        .unwrap_or_else(|| get("state"));
    thread::spawn(move || {
        let _ = http_get(port, &format!("/?code={code}&state={state}"));
    })
}

#[test]
fn signing_in_creates_an_oauth_account_with_tokens_only_in_the_keychain() {
    let w = world();
    let egress = FakeEgress::open();
    let pending = begin_authorization(
        &w.store,
        &w.clients,
        &egress,
        "gmail-work",
        "me@gmail.example",
    )
    .unwrap();
    let url = pending.authorization_url();
    assert_eq!(egress.session_checks.load(Ordering::SeqCst), 1);
    let browser = complete_in_browser(&url, "CODE-1", None);
    let account = pending
        .complete(&FakeEndpoint::default(), &w.store, Duration::from_secs(10))
        .unwrap();
    browser.join().unwrap();
    assert_eq!(
        (account.provider, account.auth),
        (Provider::Gmail, AuthKind::OAuth)
    );
    assert_eq!(account.address, "me@gmail.example");
    let secret = w.store.secret(&account).unwrap();
    assert!(matches!(
        &secret,
        MailSecret::OAuth { refresh_token, access_token: Some(a), .. }
            if refresh_token == "refresh-from-exchange" && a == "access-for-CODE-1"
    ));
    let raw = std::fs::read_to_string(w._dir.path().join("config.json")).unwrap();
    for leaked in [
        "refresh-from-exchange",
        "access-for-CODE-1",
        "GOCSPX",
        "CODE-1",
    ] {
        assert!(!raw.contains(leaked), "{leaked} leaked into config.json");
    }
}

#[test]
fn a_forged_redirect_cannot_complete_the_sign_in_and_a_denial_creates_nothing() {
    let w = world();
    let egress = FakeEgress::open();
    let pending =
        begin_authorization(&w.store, &w.clients, &egress, "gmail", "me@gmail.example").unwrap();
    let url = pending.authorization_url();
    // Only a redirect carrying a state we did not issue arrives: the wait times out.
    let forged = complete_in_browser(&url, "ATTACKER", Some("forged-state"));
    let error = pending
        .complete(
            &FakeEndpoint::default(),
            &w.store,
            Duration::from_millis(600),
        )
        .unwrap_err();
    forged.join().unwrap();
    assert_eq!(error.code, MailErrorCode::Timeout);
    assert!(w.store.list().unwrap().is_empty());
}

#[test]
fn sign_in_refuses_before_listening_when_egress_is_refused_or_setup_is_missing() {
    let w = world();
    let egress = FakeEgress::open();
    egress.allow_session.store(false, Ordering::SeqCst);
    let error = begin_authorization(&w.store, &w.clients, &egress, "gmail", "me@gmail.example")
        .err()
        .unwrap();
    assert_eq!(error.code, MailErrorCode::EgressBlocked);

    let egress = FakeEgress::open();
    w.clients.remove(Provider::Gmail).unwrap();
    assert_eq!(
        begin_authorization(&w.store, &w.clients, &egress, "gmail", "me@gmail.example")
            .err()
            .unwrap()
            .code,
        MailErrorCode::InvalidAccount
    );
    assert_eq!(
        egress.session_checks.load(Ordering::SeqCst),
        0,
        "nothing was admitted without a client"
    );

    let w = world();
    add_gmail(&w, None);
    assert_eq!(
        begin_authorization(
            &w.store,
            &w.clients,
            &FakeEgress::open(),
            "GMAIL",
            "x@gmail.example"
        )
        .err()
        .unwrap()
        .code,
        MailErrorCode::AccountExists
    );
    for (name, address) in [("bad name", "me@gmail.example"), ("ok", "not-an-address")] {
        assert_eq!(
            begin_authorization(&w.store, &w.clients, &FakeEgress::open(), name, address)
                .err()
                .unwrap()
                .code,
            MailErrorCode::InvalidAccount
        );
    }
}

#[test]
fn a_grant_without_a_refresh_token_is_refused_and_creates_no_account() {
    struct NoRefresh;
    impl TokenEndpoint for NoRefresh {
        fn exchange_code(
            &self,
            _: &OAuthClient,
            _: &str,
            _: &str,
            _: &str,
            now: u64,
        ) -> MailResult<TokenGrant> {
            Ok(TokenGrant {
                access_token: "a".into(),
                refresh_token: None,
                expires_at_ms: now + 1,
            })
        }
        fn refresh(&self, _: &OAuthClient, _: &str, _: u64) -> MailResult<TokenGrant> {
            unreachable!()
        }
    }
    let w = world();
    let pending = begin_authorization(
        &w.store,
        &w.clients,
        &FakeEgress::open(),
        "gmail",
        "me@gmail.example",
    )
    .unwrap();
    let browser = complete_in_browser(&pending.authorization_url(), "C", None);
    let error = pending
        .complete(&NoRefresh, &w.store, Duration::from_secs(10))
        .unwrap_err();
    browser.join().unwrap();
    assert_eq!(error.code, MailErrorCode::CredentialInvalid);
    assert!(w.store.list().unwrap().is_empty());
    assert!(w
        .vault
        .entries
        .lock()
        .unwrap()
        .keys()
        .all(|k| k.starts_with("oauth-client:")));
}

#[test]
fn cancelling_ends_a_waiting_sign_in_and_creates_nothing() {
    let w = world();
    let pending = begin_authorization(
        &w.store,
        &w.clients,
        &FakeEgress::open(),
        "gmail",
        "me@gmail.example",
    )
    .unwrap();
    let cancel = pending.canceller();
    let canceller = thread::spawn(move || {
        thread::sleep(Duration::from_millis(100));
        cancel.store(true, Ordering::SeqCst);
    });
    let error = pending
        .complete(&FakeEndpoint::default(), &w.store, Duration::from_secs(30))
        .unwrap_err();
    canceller.join().unwrap();
    assert_eq!(error.code, MailErrorCode::Cancelled);
    assert!(w.store.list().unwrap().is_empty());
}
