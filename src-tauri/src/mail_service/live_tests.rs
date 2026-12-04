//! Real-mailbox verification of the product module (Windows, run by hand).
//!
//! Ignored by default and gated on `MAIL_LIVE=1`. It reads the dedicated M0
//! test credentials (`AgenTeam-Mail-M0-<provider>` in the Windows Credential
//! Manager - the entries the account holder created for acceptance), connects
//! through the real `MailService` + `ImapSessions` + `HostEgress`, and prints
//! only counts, flags and error codes. It never prints a credential, a subject
//! other than the known test subject, or any message content.
//!
//! Writes: at most one draft, only when `MAIL_LIVE_DRAFT=163` and only as a
//! reply to the known test message on that account.

use std::sync::Arc;

use sha2::{Digest, Sha256};

use super::account::MailAccountStore;
use super::egress::HostEgress;
use super::error::MailErrorCode;
use super::provider::{AuthKind, Provider};
use super::service::{DraftRequest, ImapSessions, MailService, SearchRequest};
use super::service_tests::DirectorySink;
use super::vault::{MailSecret, MemoryVault};

const TEST_SUBJECT: &str = "invoice-reimbursement-skill";
const TEST_ATTACHMENT_SHA256: &str =
    "be2fd18278b5de003514cb85f95915dfc79a683daaf589d47ffdfb4461681f7d";

fn m0_credential(tag: &str) -> Option<(String, String)> {
    let entry = keyring::Entry::new_with_target(
        &format!("AgenTeam-Mail-M0-{tag}"),
        "AgenTeam-Mail-M0",
        tag,
    )
    .ok()?;
    let user = entry.get_attributes().ok()?.remove("username")?;
    let password = entry.get_password().ok()?;
    Some((user, password))
}

fn service_for(
    provider: Provider,
    name: &str,
    user: &str,
    password: String,
) -> (tempfile::TempDir, MailService) {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(MailAccountStore::new(
        dir.path().join("config.json"),
        Arc::new(MemoryVault::default()),
    ));
    store
        .add(
            name,
            provider,
            user,
            AuthKind::Password,
            &MailSecret::Password { value: password },
        )
        .unwrap();
    let egress = Arc::new(HostEgress);
    let sessions = Arc::new(ImapSessions::new(egress.clone()));
    (dir, MailService::new(store, sessions, egress))
}

fn since_days(days: i64) -> Option<i64> {
    Some(chrono::Utc::now().timestamp_millis() - days * 86_400_000)
}

#[test]
#[ignore = "needs the account holder's M0 credentials, the network and real providers"]
fn live_providers_through_the_product_module() {
    if std::env::var("MAIL_LIVE").as_deref() != Ok("1") {
        eprintln!("set MAIL_LIVE=1 to run");
        return;
    }
    let allow_draft = std::env::var("MAIL_LIVE_DRAFT").ok();
    let mut failures = Vec::new();

    for (provider, tag, name) in [
        (Provider::Netease163, "163", "n163"),
        (Provider::Gmail, "gmail", "gmail"),
        (Provider::Qq, "qq", "qq"),
    ] {
        let Some((user, password)) = m0_credential(tag) else {
            println!("[{tag}] SKIP: no M0 credential entry on this machine");
            continue;
        };
        let (dir, service) = service_for(provider, name, &user, password);

        // 1. Recent mail across the default window.
        let results = service
            .search(&SearchRequest {
                account: Some(name.into()),
                since_ms: since_days(60),
                limit: Some(50),
                ..Default::default()
            })
            .unwrap();
        let result = &results[0];
        match &result.error {
            Some(error) => {
                println!("[{tag}] search: ERROR code={}", error.code);
                failures.push(format!("{tag}: search failed with {}", error.code));
                continue;
            }
            None => println!(
                "[{tag}] search: ok, {} message(s), {} unread",
                result.messages.len(),
                result.messages.iter().filter(|m| m.unread).count()
            ),
        }

        // 2. Read the newest message; report structure only, never content.
        if let Some(newest) = result.messages.first() {
            match service.read(name, None, newest.uid, result.uid_validity) {
                Ok(view) => println!(
                    "[{tag}] read newest: ok, text_chars={}, attachments={}, truncated={}",
                    view.text.chars().count(),
                    view.attachments.len(),
                    view.truncated
                ),
                Err(error) => {
                    println!("[{tag}] read newest: ERROR code={}", error.code);
                    failures.push(format!("{tag}: read failed with {}", error.code));
                }
            }
        }

        // 3. A bad credential must be a clear code, not a hang (checked once on
        //    the provider that needs the most care).
        if tag == "163" {
            let (_bad_dir, bad) = service_for(provider, "bad", &user, "wrong-credential-9".into());
            let started = std::time::Instant::now();
            let bad_result = bad
                .search(&SearchRequest {
                    account: Some("bad".into()),
                    limit: Some(1),
                    ..Default::default()
                })
                .unwrap();
            let code = bad_result[0].error.as_ref().map(|e| e.code);
            println!(
                "[163] wrong credential: code={:?} after {:?}",
                code,
                started.elapsed()
            );
            if code != Some(MailErrorCode::AuthFailed) {
                failures.push(format!("163: a wrong credential produced {code:?}"));
            }
            if started.elapsed() > std::time::Duration::from_secs(40) {
                failures.push("163: a wrong credential took too long".into());
            }
        }

        // 4. The known 163 test message: exact subject, attachment, flags, draft.
        if tag == "163" {
            let found = service
                .search(&SearchRequest {
                    account: Some(name.into()),
                    terms: vec![TEST_SUBJECT.into()],
                    since_ms: since_days(365),
                    limit: Some(20),
                    ..Default::default()
                })
                .unwrap();
            let hits: Vec<_> = found[0]
                .messages
                .iter()
                .filter(|m| m.subject == TEST_SUBJECT)
                .collect();
            println!("[163] known test message: {} exact match(es)", hits.len());
            let Some(hit) = hits.first() else {
                failures.push("163: the known test message was not found".into());
                continue;
            };
            let unread_before = hit.unread;
            let uid_validity = found[0].uid_validity;
            let view = service.read(name, None, hit.uid, uid_validity).unwrap();
            println!(
                "[163] known test message: attachments={}, exact_subject={}",
                view.attachments.len(),
                view.subject == TEST_SUBJECT
            );
            let saved = service
                .save_attachment(
                    name,
                    None,
                    hit.uid,
                    uid_validity,
                    0,
                    &DirectorySink(dir.path().to_path_buf()),
                )
                .unwrap();
            let on_disk = std::fs::read(&saved.path).unwrap();
            let sha = format!("{:x}", Sha256::digest(&on_disk));
            println!(
                "[163] attachment: size={}, sha256_matches_expected={}, inside_root={}",
                saved.size,
                sha == TEST_ATTACHMENT_SHA256,
                saved.path.starts_with(dir.path())
            );
            if sha != TEST_ATTACHMENT_SHA256 {
                failures.push("163: attachment SHA-256 differs from the reference".into());
            }
            // Reading must not mark the message as read.
            let after = service
                .search(&SearchRequest {
                    account: Some(name.into()),
                    terms: vec![TEST_SUBJECT.into()],
                    since_ms: since_days(365),
                    limit: Some(20),
                    ..Default::default()
                })
                .unwrap();
            let unread_after = after[0]
                .messages
                .iter()
                .find(|m| m.uid == hit.uid)
                .map(|m| m.unread);
            println!("[163] unread flag before={unread_before} after={unread_after:?}");
            if unread_after != Some(unread_before) {
                failures.push("163: reading changed the message's unread state".into());
            }

            if allow_draft.as_deref() == Some("163") {
                let drafts = |service: &MailService| {
                    service
                        .search(&SearchRequest {
                            account: Some(name.into()),
                            mailbox: Some("草稿箱".into()),
                            since_ms: since_days(365),
                            limit: Some(100),
                            ..Default::default()
                        })
                        .unwrap()
                };
                let before = drafts(&service);
                assert!(before[0].error.is_none(), "{:?}", before[0].error);
                let count_before = before[0].messages.len();
                let receipt = service
                    .draft_reply(&DraftRequest {
                        account: name.into(),
                        mailbox: None,
                        uid: hit.uid,
                        uid_validity,
                        body: "AgenTeam M1 product-module verification draft. Not sent.".into(),
                        cc: vec![],
                    })
                    .unwrap();
                println!(
                    "[163] draft: ok, mailbox_is_unicode_name={}, subject_starts_with_re={}",
                    receipt.drafts_mailbox == "草稿箱",
                    receipt.subject.starts_with("Re:")
                );
                let after = drafts(&service);
                let count_after = after[0].messages.len();
                println!("[163] drafts folder: before={count_before} after={count_after}");
                if count_after != count_before + 1 {
                    failures.push(format!(
                        "163: expected exactly one new draft, saw {count_before} -> {count_after}"
                    ));
                }
            } else {
                println!("[163] draft: skipped (set MAIL_LIVE_DRAFT=163 to write one)");
            }
        }
    }

    assert!(
        failures.is_empty(),
        "live verification failed: {failures:?}"
    );
}
