//! First-party download origin for signed runtime components.
//!
//! Required context: specs/handoff/upstream_cdn_migration.md §4.1.
//! The host and roots are compiled in on purpose: making them configurable would
//! open the component trust boundary. Each component keeps its own strict URL
//! validation (HTTPS, exact host, no userinfo/port, path prefix, no encoding).

/// Exact host serving Managed Codex runtimes and CLIProxy components.
pub(crate) const DOWNLOAD_HOST: &str = "download.agenteamhub.com";

/// Managed Codex runtime sets: `<root>/<runtime-set>/<platform>/manifest-v1.json`.
pub(crate) const CODEX_RUNTIME_SETS_BASE_URL: &str =
    "https://download.agenteamhub.com/components/codex/runtime-sets";
/// Every Managed Codex manifest and artifact URL must stay under this path.
pub(crate) const CODEX_PATH_PREFIX: &str = "/components/codex/";

/// CLIProxy signed manifest; artifacts live next to it.
pub(crate) const CLIPROXY_MANIFEST_URL: &str =
    "https://download.agenteamhub.com/components/cliproxy/manifest-v1.json";
/// Every CLIProxy artifact URL must stay under this path.
pub(crate) const CLIPROXY_PATH_PREFIX: &str = "/components/cliproxy/";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roots_are_https_on_the_single_download_host() {
        for root in [CODEX_RUNTIME_SETS_BASE_URL, CLIPROXY_MANIFEST_URL] {
            let url = url::Url::parse(root).unwrap();
            assert_eq!(url.scheme(), "https");
            assert_eq!(url.host_str(), Some(DOWNLOAD_HOST));
            assert!(url.port().is_none() && url.username().is_empty());
        }
        assert!(!CODEX_RUNTIME_SETS_BASE_URL.ends_with('/'));
        assert!(url::Url::parse(CODEX_RUNTIME_SETS_BASE_URL)
            .unwrap()
            .path()
            .starts_with(CODEX_PATH_PREFIX));
        assert!(url::Url::parse(CLIPROXY_MANIFEST_URL)
            .unwrap()
            .path()
            .starts_with(CLIPROXY_PATH_PREFIX));
    }
}
