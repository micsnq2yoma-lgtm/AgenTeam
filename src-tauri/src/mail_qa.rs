//! Windows debug harness for the account holder's M0 acceptance run.

use crate::{egress_restriction as restriction, mail_qa_window as page};
use mail_m0_probe::{AcceptanceInput, AcceptanceReport};
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime};
use tauri::WebviewWindow;

// Do not queue a second APPEND behind the first one. A later intentional run
// needs a new request after the owner has checked the web mailbox.
static REQUEST_SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QaRequest {
    provider: String,
    send_id: bool,
    subject: String,
    expected_sha256: String,
    append_consent: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QaResult {
    search_passed: bool,
    unread_after_peek: bool,
    attachment_sha256_match: bool,
    draft_acknowledged: bool,
    error_category: Option<&'static str>,
}

impl From<AcceptanceReport> for QaResult {
    fn from(report: AcceptanceReport) -> Self {
        Self {
            search_passed: report.search_passed,
            unread_after_peek: report.unread_after_peek,
            attachment_sha256_match: report.attachment_sha256_match,
            draft_acknowledged: report.draft_acknowledged,
            error_category: report.error_category,
        }
    }
}

fn failed(category: &'static str) -> QaResult {
    AcceptanceReport {
        error_category: Some(category),
        ..Default::default()
    }
    .into()
}

fn trusted_window(window: &WebviewWindow) -> bool {
    window.label() == page::LABEL && window.url().is_ok_and(|url| page::is_page(&url))
}

#[derive(PartialEq, Eq)]
struct Admission {
    policy_epoch: u64,
    lock_epoch: u64,
    policy_revision: SystemTime,
}

impl Admission {
    fn from_status(
        status: &restriction::EgressRestrictionStatus,
        revision: Option<SystemTime>,
    ) -> Option<Self> {
        if !status.enabled || status.state != restriction::CheckState::Matched {
            return None;
        }
        Some(Self {
            policy_epoch: status.policy_epoch,
            lock_epoch: status.lock_epoch,
            policy_revision: revision?,
        })
    }

    // Only called by the blocking probe worker. Each transport callback
    // obtains current evidence; no affirmative grant is supplied by the UI.
    fn current(window: &WebviewWindow) -> Option<Self> {
        if !trusted_window(window) {
            return None;
        }
        tauri::async_runtime::block_on(restriction::fresh_exit_ip(Duration::from_secs(3))).ok()?;
        crate::proxy_config::ensure_model_egress_admitted().ok()?;
        let status = restriction::cmd_get_egress_restriction();
        Self::from_status(&status, restriction::qa_policy_revision(&status))
    }
}

#[tauri::command]
async fn cmd_mail_m0_qa_admission(window: WebviewWindow) -> Result<bool, ()> {
    Ok(
        tauri::async_runtime::spawn_blocking(move || Admission::current(&window).is_some())
            .await
            .unwrap_or(false),
    )
}

#[tauri::command]
async fn cmd_run_mail_m0_qa(window: WebviewWindow, request: QaRequest) -> Result<QaResult, ()> {
    // Acquire synchronously on receipt, before submitting any work. Otherwise
    // a saturated worker pool could serialize two simultaneous requests.
    let permit = match REQUEST_SLOT.try_acquire() {
        Ok(permit) => permit,
        Err(_) => return Ok(failed("already_running")),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let Some(initial) = Admission::current(&window) else {
            return failed("egress_blocked");
        };
        let input = AcceptanceInput {
            provider: request.provider,
            send_id: request.send_id,
            subject: request.subject,
            expected_sha256: request.expected_sha256,
            append_consent: request.append_consent,
        };
        mail_m0_probe::run_desktop_acceptance(input, move || {
            Admission::current(&window).as_ref() == Some(&initial)
        })
        .into()
    })
    .await;
    Ok(result.unwrap_or_else(|_| failed("qa_worker_failed")))
}

// A separate QA process can coexist with the desktop. The kernel keeps one QA
// owner per logon session, even during a simultaneous second launch or a crash.
fn unique_qa_instance(name: &str) -> Option<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    // SAFETY: wide is NUL-terminated and a successful call returns an owned handle.
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
    if handle.is_null() {
        return None;
    }
    let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    let owned = unsafe { OwnedHandle::from_raw_handle(handle) };
    (!existed).then_some(owned)
}

pub fn run() {
    let Some(_instance) = unique_qa_instance(r"Local\AgenTeam.Mail.M0.QA") else {
        eprintln!("qa_instance_unavailable");
        return;
    };
    // The normal app installs a persistent panic hook and logs. This isolated
    // builder keeps payloads and library diagnostics out of panic/log output.
    std::panic::set_hook(Box::new(|_| eprintln!("qa_worker_failed")));
    log::set_max_level(log::LevelFilter::Off);
    let mut context = crate::app_context();
    context.config_mut().identifier.push_str(".mail-m0-qa");
    context.config_mut().app.security.asset_protocol.enable = false;
    let app = page::register(tauri::Builder::default())
        .invoke_handler(tauri::generate_handler![
            cmd_mail_m0_qa_admission,
            cmd_run_mail_m0_qa
        ])
        .setup(|app| {
            page::open(app.handle()).map_err(std::io::Error::other)?;
            restriction::start_probe_monitor();
            Ok(())
        })
        .build(context);
    match app {
        Ok(app) => app.run(|_, _| {}),
        Err(_) => eprintln!("qa_window_unavailable"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use restriction::{CheckState, EgressRestrictionStatus};

    fn matched() -> EgressRestrictionStatus {
        EgressRestrictionStatus {
            enabled: true,
            expected_ip: "8.8.8.8".into(),
            observed_ip: Some("8.8.8.8".into()),
            state: CheckState::Matched,
            policy_epoch: 2,
            lock_epoch: 1,
        }
    }

    #[test]
    fn expired_denied_and_replaced_admissions_cannot_continue_a_session() {
        let time = SystemTime::UNIX_EPOCH;
        let initial = Admission::from_status(&matched(), Some(time)).unwrap();
        assert!(Admission::from_status(&matched(), None).is_none());
        for state in [
            CheckState::Disabled,
            CheckState::Unavailable,
            CheckState::Mismatch,
            CheckState::Checking,
        ] {
            let mut status = matched();
            status.state = state;
            assert!(Admission::from_status(&status, Some(time)).is_none());
        }
        let mut disabled = matched();
        disabled.enabled = false;
        assert!(Admission::from_status(&disabled, Some(time)).is_none());
        let mut status = matched();
        status.policy_epoch += 1;
        assert!(Admission::from_status(&status, Some(time)).as_ref() != Some(&initial));
        status = matched();
        status.lock_epoch += 1;
        assert!(Admission::from_status(&status, Some(time)).as_ref() != Some(&initial));
        assert!(
            Admission::from_status(&matched(), Some(time + Duration::from_secs(1))).as_ref()
                != Some(&initial)
        );
    }

    #[test]
    fn concurrent_requests_and_duplicate_processes_do_not_queue_a_second_run() {
        let slot = REQUEST_SLOT.try_acquire().unwrap();
        assert!(REQUEST_SLOT.try_acquire().is_err());
        drop(slot);
        assert!(REQUEST_SLOT.try_acquire().is_ok());
        let name = format!(r"Local\AgenTeam.Mail.M0.Test.{}", std::process::id());
        let handle = unique_qa_instance(&name).unwrap();
        assert!(unique_qa_instance(&name).is_none());
        drop(handle);
        assert!(unique_qa_instance(&name).is_some());
    }
}
