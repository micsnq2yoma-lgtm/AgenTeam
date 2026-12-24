# ISS-038 Wave 1A Windows engine

The library is the trusted adapter boundary. The executable retains the local
diagnostic protocol below. Its stdin cannot issue grants. The V2 wire module compares a bounded
112-byte receipt against a staged step on the trusted side. This is not a
standalone authorization mechanism. There is no authenticated staging
handshake or external-window command in the executable yet. Do not enable
the pilot until the host owns legacy launches, establishes the trusted
channel and supplies independent observations. No installer integration.

* Initialize PMv2 on the worker and COM MTA for UIA. Keep a Control per host
  generation and attach listen to a dedicated stop reader. Stop on takeover,
  foreground loss or lease termination. A revoked control cannot be reset.
* Issue a non-serializable Grant only inside the trusted host adapter after
  validating one approval. It binds the exact action and monotonic deadline.
  Never derive grants, observation callbacks or delivery callbacks from model
  input. The adapter owns lifetime IDs, layout epochs, foreground monitoring,
  interaction root, sensitivity classification and snapshot membership.
* Engine::native rechecks HWND/PID, UIA identity, root, bounds, DPI, password
  and visibility. Only explicitly pre-positioned foreground targets qualify
  in foreground mode. No focus calls, keyboard fallback or scroll-to-resolve.
  Native Invoke/Scroll/whole-selection ValuePattern success is dispatched.
  Reject partial ranges. Provider side effects require host monitoring.
* Engine::execute is the low-level trusted adapter seam. Only report a true
  Postcondition after independent verification. Store the exclusive journal
  in a host-private directory. Supply a random persistent 32-byte CNG HMAC
  key. Retain journal and key together. 2048 IDs, no eviction. Fail closed
  on partial lines or invalid MAC. Protect against deletion/rollback in host.
* Snapshot::walk consumes a read-only preorder provider, emitting structural
  metadata only. Pass new IDs for new snapshots. Conservative truncation at
  budget. Limit 2048 nodes, depth 32, 500 ms, 128 nodes per page. Timed-out
  workers may remain blocked in a provider until host job teardown.
* Engine::capture accepts two one-shot frame attestations from a trusted
  single-window adapter. Require full-window sensitivity clearance before
  each sample. No desktop source, continuous stream or pixel transport here.
  Source timestamps must share the monotonic clock. A page has a 750 ms
  deadline, at most 256 opaque anchors, at least two overlapping anchors
  and progress. Use independent authorized Scroll actions between pages.
  After restart query the last scroll receipt first. Never replay an
  uncertain scroll. Resume from the last verified page with its anchors,
  previous receipt ID, new collection and action IDs. Limit 128 pages.
  A replay returns only the receipt. Keep opaque page artifacts in the host.
* The host job watchdog must terminate stalled COM calls. No claim of
  end-to-end capture, native edit or cross-process stop acceptance yet.

Run audit.ps1 to print the locked dependency tree, check offline metadata
against dependencies.txt and measure release. Rust 1.92.0 x64 MSVC measured
243712 bytes for the diagnostic EXE only. LTO excludes unused library paths.
No new packages. Windows CNG supplies HMAC-SHA256. No installer payload.

## Diagnostic executable


Separate x64 MSVC experiment, publish disabled. No Tauri resources, installer
changes, registration, privileged helper, background service or fallback.
Only an invisible, non-activating EDIT created by the current medium-integrity
process on Default is eligible. External HWNDs, arbitrary text, capture,
clicks, scrolling and focus changes are outside the protocol.

Run cargo test --locked from this directory. Build with cargo build --release
--locked. Send one JSON object per line (512 bytes including newline).

    {"action_id":1,"op":"check","rect":{"x":32,"y":32,"w":160,"h":40}}

On {"prepare":1} echo exactly the same typed request within 250 ms. A missing
or changed acknowledgement ends the run. The fixed rectangle is in signed
PMv2 virtual desktop physical pixels. Verified means only that the EDIT passed
the UIA sensitivity and owner checks and its native bounds matched.
Unknown includes a failed bounds read. Dispatched is internal while pending.
Malformed input returns not_executed with reserved ID 0 and ends the run.
Cache scope is one process, 64 IDs, 128 request frames. Same ID and payload
queries the cached receipt. Changed payload is denied.

This is a diagnostic handshake, never an authorization source for desktop
control. Do not expose to models. Before expanding beyond the local fixture,
require authenticated host transport, signed component verification, prebound
job, exclusive lease, cancellation and layout generations, durable receipts,
network containment and independent stop handling. No signing or distribution
is performed here.

## Source boundary

Only src/dpi.rs (including its test) is copied from trycua/cua
be9186dced1c6c61cc287adf025a77daef66e62b,
libs/cua-driver/rust/crates/platform-windows/src/dpi.rs, MIT, see LICENSE-CUA.md.
Neither core edge in platform-windows/Cargo.toml is imported. Both SDK and
contract are excluded whole, preserving upstream derives untouched. No
perception sources, generators, fonts, overlay, setup, live capture, input
fallbacks or telemetry. All direct dependency defaults disabled.

Inspect resolved licenses with cargo tree --locked --target
x86_64-pc-windows-msvc -e normal,build --format "{p} {l}". Include the
applicable notices before any redistribution, including Unicode data terms.
