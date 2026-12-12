//! Centralized HTTP client utilities for local Sidecar communication.
//!
//! **All** HTTP requests to local Sidecars (127.0.0.1) MUST use these builders
//! instead of raw `reqwest::Client::builder()`. This guarantees `.no_proxy()`
//! is always set, preventing system proxies (Clash/V2Ray) from intercepting
//! localhost requests and returning 502 Bad Gateway.
//!
//! ## Usage
//!
//! ```rust
//! use app_lib::local_http;
//! use std::time::Duration;
//!
//! // Simple client with custom timeout
//! let client = local_http::builder()
//!     .timeout(Duration::from_secs(30))
//!     .build()
//!     .expect("Failed to create HTTP client");
//!
//! // Pre-configured clients for common use cases
//! let client = local_http::json_client(Duration::from_secs(60));
//! let client = local_http::sse_client();
//! ```

use std::sync::OnceLock;
use std::time::Duration;

/// Production idle timeout for localhost SSE streams. The sidecar heartbeats
/// every 15 s, so 60 s gives 4× margin before a stream is considered dead.
pub const SSE_READ_TIMEOUT_SECS: u64 = 60;

/// Base builder for all local Sidecar HTTP clients.
///
/// Returns a `reqwest::ClientBuilder` pre-configured with `.no_proxy()`.
/// Callers can chain additional options (timeout, tcp_nodelay, etc.) before `.build()`.
///
/// This is the **only** approved way to create HTTP clients for localhost communication.
/// Using raw `reqwest::Client::builder()` or `reqwest::Client::new()` for localhost
/// is forbidden — it will silently break when the user has a system proxy configured.
pub fn builder() -> reqwest::ClientBuilder {
    // This module is the single legitimate caller of `Client::builder()`.
    #[allow(clippy::disallowed_methods)]
    reqwest::Client::builder().no_proxy()
}

/// Create a JSON-oriented HTTP client for local Sidecar API calls.
///
/// Pre-configured with:
/// - `.no_proxy()` — bypass system proxy for localhost
/// - Custom timeout — caller specifies based on expected response time
pub fn json_client(timeout: Duration) -> reqwest::Client {
    builder()
        .timeout(timeout)
        .build()
        .expect("[local_http] Failed to create JSON client")
}

/// Create an SSE streaming client for local Sidecar event streams.
///
/// Pre-configured with:
/// - `.no_proxy()` — bypass system proxy for localhost
/// - `.read_timeout(300s)` — idle timeout (no bytes for 300s → drop connection)
/// - `.tcp_nodelay(true)` — disable Nagle's algorithm for low-latency events
/// - `.http1_only()` — force HTTP/1.1 for SSE compatibility
///
/// No overall timeout — streams stay open until the AI turn completes.
/// read_timeout is 300s (not 60s) because on fresh Sidecar startup, the SDK's
/// query() can block the Bun event loop for minutes during session resume +
/// MCP server initialization, preventing heartbeat SSE comments from being sent.
/// The Bun-side heartbeat is 15s, so 300s provides comfortable margin.
pub fn sse_client() -> reqwest::Client {
    builder()
        .read_timeout(Duration::from_secs(300))
        .tcp_nodelay(true)
        .http1_only()
        .build()
        .expect("[local_http] Failed to create SSE client")
}

/// Base builder for **blocking** local Sidecar HTTP clients.
///
/// Same guarantee as [`builder()`] but for synchronous contexts
/// (e.g., `spawn_blocking` or Tauri command handlers).
pub fn blocking_builder() -> reqwest::blocking::ClientBuilder {
    // This module is the single legitimate caller of `Client::builder()`.
    #[allow(clippy::disallowed_methods)]
    reqwest::blocking::Client::builder().no_proxy()
}

/// Process-wide async client for localhost Sidecar calls.
///
/// Reusing one client keeps the connection pool and TLS state alive across
/// requests. It intentionally carries **no overall timeout**; callers set a
/// per-request `.timeout(...)` so each call keeps its own budget without
/// paying for a fresh client (and a fresh connection pool) every time.
///
/// Returns `None` if the client could not be built. The failure is cached for
/// the process lifetime — TLS initialisation failure is not transient.
pub fn shared_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT.get_or_init(|| builder().build().ok()).as_ref()
}

/// Process-wide SSE client for localhost event streams.
///
/// Tuned for the production idle timeout used by `sse_proxy`
/// (`SSE_READ_TIMEOUT_SECS`). Reusing one instance keeps the connection pool
/// alive across reconnects; a caller that needs a different idle window (tests)
/// must build a dedicated client, because `reqwest` has no per-request
/// `read_timeout`.
pub fn shared_sse_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            builder()
                .read_timeout(Duration::from_secs(SSE_READ_TIMEOUT_SECS))
                .tcp_nodelay(true)
                .http1_only()
                .pool_idle_timeout(Duration::from_secs(5))
                .pool_max_idle_per_host(2)
                .build()
                .ok()
        })
        .as_ref()
}

/// Process-wide loopback proxy client for Sidecar HTTP forwarding.
///
/// Mirrors the SSE-compat transport tuning (`no_proxy`, `tcp_nodelay`,
/// `http1_only`) while reusing one keep-alive connection pool across requests.
/// Intentionally carries no client-wide timeout; callers attach a per-request
/// `.timeout(...)` matching `proxy_timeout_for(url_path)`.
pub fn shared_loopback_proxy_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            builder()
                .tcp_nodelay(true)
                .http1_only()
                .pool_idle_timeout(Duration::from_secs(30))
                .pool_max_idle_per_host(8)
                .build()
                .ok()
        })
        .as_ref()
}

/// Process-wide blocking client for localhost Sidecar probes.
///
/// `reqwest::blocking::Client` owns a private Tokio runtime, so constructing
/// one per poll cycle creates and tears down that runtime each time. Reuse the
/// shared instance and pass a per-request `.timeout(...)` instead.
pub fn shared_blocking_client() -> Option<&'static reqwest::blocking::Client> {
    static CLIENT: OnceLock<Option<reqwest::blocking::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| blocking_builder().build().ok())
        .as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_clients_are_reused_without_rebuilding_pools() {
        let first = shared_client().expect("shared async client");
        let second = shared_client().expect("shared async client");
        assert!(std::ptr::eq(first, second));

        let first = shared_sse_client().expect("shared SSE client");
        let second = shared_sse_client().expect("shared SSE client");
        assert!(std::ptr::eq(first, second));

        let first = shared_loopback_proxy_client().expect("shared loopback proxy client");
        let second = shared_loopback_proxy_client().expect("shared loopback proxy client");
        assert!(std::ptr::eq(first, second));

        let first = shared_blocking_client().expect("shared blocking client");
        let second = shared_blocking_client().expect("shared blocking client");
        assert!(std::ptr::eq(first, second));
    }

    #[test]
    fn shared_client_accepts_per_request_timeouts() {
        // Per-call budgets replace the per-client timeout the shared client
        // intentionally omits. Building the request validates the builder
        // path without touching the network.
        let request = shared_client()
            .expect("shared async client")
            .get("http://127.0.0.1:9/health")
            .timeout(Duration::from_millis(50))
            .build();
        assert!(request.is_ok());

        let proxy_request = shared_loopback_proxy_client()
            .expect("shared loopback proxy client")
            .post("http://127.0.0.1:9/chat/send")
            .timeout(Duration::from_secs(60))
            .build();
        assert!(proxy_request.is_ok());
    }
}
