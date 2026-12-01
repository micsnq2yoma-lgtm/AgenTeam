"use strict";
const form = document.querySelector("#probe");
const controls = document.querySelector("#controls");
const provider = document.querySelector("#provider");
const mode = document.querySelector("#mode");
const subject = document.querySelector("#subject");
const digest = document.querySelector("#digest");
const append = document.querySelector("#append");
const run = document.querySelector("#run");
const summary = document.querySelector("#summary");
const manual = document.querySelector("#manual");
const recheck = document.querySelector("#recheck");
const egress = document.querySelector("#egress");
let admitted = false;
const draftFolders = { gmail: "[Gmail]/Drafts", "163": "草稿箱", qq: "Drafts" };

// Only predefined diagnostic categories cross onto the page, even if the
// invocation is rejected with a platform exception or an unexpected payload.
const categories = new Set([
  "append_unconfirmed_check_web_before_retry", "attachment_sha256_mismatch",
  "dns_failed", "draft_mailbox_invalid", "egress_blocked", "egress_restriction_locked",
  "exact_subject_mismatch", "examine_failed", "expected_exactly_one_attachment",
  "no_matching_unread_message", "multiple_matching_unread_messages", "id_rejected", "imap_greeting",
  "invalid_comparison_mode", "invalid_local_sha256", "invalid_search", "invalid_subject",
  "keychain_entry_missing", "keychain_secret_unavailable", "keychain_unavailable",
  "keychain_username_missing", "login_failed_or_rejected", "logout_failed",
  "logout_failed_draft_already_acknowledged", "mime_parse_failed", "missing_attachment",
  "missing_parent_message_id", "missing_reply_address", "multiple_reply_addresses",
  "network_unreachable", "peek_failed_or_message_too_large", "profile_missing",
  "socket_timeout", "tls_unavailable", "tls_verification_or_handshake_failed",
  "uid_search_failed", "unread_after_peek_failed", "unsupported_subject", "compose_failed",
  "message_too_large", "unsupported_address", "unsupported_provider", "unsupported_thread_headers",
  "already_running", "qa_worker_failed",
]);

function category(value) {
  return categories.has(value) ? value : "unclassified_error";
}

function resetConsent() {
  append.checked = false;
  run.textContent = "运行只读检查";
}

function showProvider() {
  mode.value = "without";
  document.querySelector("#comparison").hidden = provider.value !== "163";
  document.querySelector("#credential").textContent = "AgenTeam-Mail-M0-" + provider.value;
  document.querySelector("#drafts").textContent = draftFolders[provider.value];
  subject.value = "";
  digest.value = "";
  summary.textContent = "";
  manual.hidden = true;
  resetConsent();
}

async function checkAdmission() {
  controls.disabled = true;
  recheck.disabled = true;
  admitted = false;
  resetConsent();
  egress.textContent = "正在核对本机出口许可…";
  let timer;
  try {
    const decision = await Promise.race([
      window.__TAURI_INTERNALS__.invoke("cmd_mail_m0_qa_admission"),
      new Promise((_, reject) => { timer = setTimeout(() => reject("host_timeout"), 15000); }),
    ]);
    if (typeof decision !== "boolean") throw Error();
    admitted = decision;
    egress.textContent = decision ? "本机出口已获许可，可以开始验收。" : "本机出口未获许可。请在应用中核对网络状态后重试。";
  } catch {
    egress.textContent = "未取得宿主的出口结论。请重新核对；若持续失败，请检查本地 IPC 连接。";
  } finally {
    clearTimeout(timer);
    controls.disabled = !admitted;
    recheck.disabled = false;
  }
}

showProvider();
void checkAdmission();
recheck.addEventListener("click", checkAdmission);
provider.addEventListener("change", showProvider);
for (const field of [subject, digest, mode]) {
  field.addEventListener("input", () => {
    resetConsent();
    summary.textContent = "";
    manual.hidden = true;
  });
}
append.addEventListener("change", () => {
  run.textContent = append.checked ? "运行检查并保存一封草稿" : "运行只读检查";
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!admitted || controls.disabled || !form.reportValidity()) return;
  const request = {
    provider: provider.value,
    sendId: provider.value === "163" && mode.value === "with",
    subject: subject.value,
    expectedSha256: digest.value,
    appendConsent: append.checked,
  };
  const service = provider.options[provider.selectedIndex].text;
  const comparison = provider.value === "163" ? (request.sendId ? "（带 ID）" : "（无 ID）") : "";
  controls.disabled = true;
  recheck.disabled = true;
  resetConsent();
  summary.textContent = "正在检查 " + service + comparison + "…";
  manual.hidden = true;
  try {
    const result = await window.__TAURI_INTERNALS__.invoke("cmd_run_mail_m0_qa", { request });
    const lines = [
      service + comparison,
      "找到指定未读邮件：" + (result.searchPassed === true ? "通过" : "未确认"),
      "附件 SHA-256：" + (result.attachmentSha256Match === true ? "一致" :
        result.errorCategory === "attachment_sha256_mismatch" ? "不一致" : "未确认"),
      "PEEK 后未读：" + (result.unreadAfterPeek === true ? "通过" : "未确认"),
      "草稿写入：" + (!request.appendConsent ? "未请求" :
        result.draftAcknowledged === true ? "服务器已确认" : "未确认"),
    ];
    if (result.errorCategory === "egress_blocked") {
      admitted = false;
      egress.textContent = "出口许可已失效，请重新核对。";
    }
    if (result.errorCategory) lines.push("错误类别：" + category(result.errorCategory));
    if (request.appendConsent && result.draftAcknowledged !== true) {
      lines.push("重试前请先在网页版核对草稿箱。");
    }
    summary.textContent = lines.join("\n");
  } catch (error) {
    admitted = false;
    egress.textContent = "请先重新核对本机出口许可。";
    summary.textContent = service + comparison + "\n验收未完成。错误类别：" + category(error)
      + (request.appendConsent ? "。重试前请先核对草稿箱。" : "。");
  } finally {
    controls.disabled = !admitted;
    recheck.disabled = false;
    manual.hidden = false;
  }
});
