# ISS-038 Windows diagnostic prototype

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
