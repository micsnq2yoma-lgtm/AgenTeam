const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const html = readFileSync(join(__dirname, "index.html"), "utf8");
const script = readFileSync(join(__dirname, "owner.js"), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function ownerPage(t, invoke) {
  const dom = new JSDOM(html, {
    url: "https://agenteam-mail-qa.localhost/index.html",
    runScripts: "outside-only",
  });
  t.after(() => dom.window.close());
  dom.window.__TAURI_INTERNALS__ = { invoke };
  dom.window.eval(script);
  return dom.window.document;
}

test("startup and denied-host retry only request local admission", async (t) => {
  const calls = [];
  let decision = false;
  const document = ownerPage(t, async (cmd) => {
    calls.push(cmd);
    return decision;
  });
  await flush();
  assert.equal(document.querySelector("#controls").disabled, true);
  assert.match(document.querySelector("#egress").textContent, /未获许可/);
  decision = true;
  document.querySelector("#recheck").click();
  await flush();
  assert.equal(document.querySelector("#controls").disabled, false);
  assert.match(document.querySelector("#egress").textContent, /已获许可/);
  assert.deepEqual(calls, ["cmd_mail_m0_qa_admission", "cmd_mail_m0_qa_admission"]);
});

test("host IPC failure keeps the form disabled without echoing the exception", async (t) => {
  const document = ownerPage(t, async () => { throw new Error("sensitive fixture"); });
  await flush();
  assert.match(document.querySelector("#egress").textContent, /IPC/);
  assert.doesNotMatch(document.body.textContent, /sensitive fixture/);
  assert.equal(document.querySelector("#controls").disabled, true);
  assert.equal(document.querySelector("#recheck").disabled, false);
});

test("read-only default, 163 mode, one-shot draft consent and sanitized partial results", async (t) => {
  const calls = [];
  let fail = false;
  const document = ownerPage(t, async (cmd, args) => {
    if (cmd === "cmd_mail_m0_qa_admission") return true;
    assert.equal(cmd, "cmd_run_mail_m0_qa");
    calls.push(args.request);
    if (fail) throw new Error("sensitive fixture");
    return { searchPassed: true, unreadAfterPeek: true, attachmentSha256Match: false,
      draftAcknowledged: false, errorCategory: "attachment_sha256_mismatch" };
  });
  const get = (id) => document.querySelector("#" + id);
  const trigger = (node, type) => node.dispatchEvent(new document.defaultView.Event(type, { cancelable: true, bubbles: true }));
  await flush();
  get("provider").value = "163";
  trigger(get("provider"), "change");
  assert.equal(get("comparison").hidden, false);
  get("subject").value = "Synthetic acceptance message";
  get("digest").value = "a".repeat(64);
  trigger(get("probe"), "submit");
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, "163");
  assert.equal(calls[0].appendConsent, false);
  assert.equal(calls[0].sendId, false);
  assert.match(get("summary").textContent, /SHA-256：不一致/);
  assert.match(get("summary").textContent, /草稿写入：未请求/);
  get("mode").value = "with";
  trigger(get("mode"), "input");
  get("append").checked = true;
  trigger(get("append"), "change");
  fail = true;
  trigger(get("probe"), "submit");
  await flush();
  assert.equal(calls[1].sendId, true);
  assert.equal(calls[1].appendConsent, true);
  assert.equal(get("append").checked, false);
  assert.equal(get("controls").disabled, true);
  assert.match(get("summary").textContent, /unclassified_error/);
  assert.doesNotMatch(get("summary").textContent, /sensitive fixture|Synthetic acceptance message/);
});