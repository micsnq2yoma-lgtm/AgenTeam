//! Provider presets for the first mail accounts (Gmail, NetEase 163, QQ).
//!
//! Servers are fixed here, never taken from a request, so an account can only
//! ever connect to its provider's IMAP host. Mailbox names are canonical
//! Unicode: io-imap encodes modified UTF-7 at the wire boundary, so a
//! pre-encoded name would be escaped a second time (M0 finding).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    Gmail,
    Netease163,
    Qq,
}

/// How an account proves who it is to the IMAP server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthKind {
    /// App password (Gmail) or client authorization code (163, QQ).
    Password,
    /// OAuth 2.0 access token via XOAUTH2 (Gmail only).
    OAuth,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProviderSpec {
    pub host: &'static str,
    pub port: u16,
    /// Drafts folder as a canonical Unicode mailbox name.
    pub drafts_mailbox: &'static str,
    /// 163 refuses to open the inbox unless the client announced itself with
    /// the IMAP `ID` command (RFC 2971) before LOGIN.
    pub requires_id_before_login: bool,
    /// 163 answers every SUBJECT search with an empty result, even for ASCII
    /// subjects; searches then use unread candidates and compare locally.
    pub subject_search_unreliable: bool,
    pub supports_oauth: bool,
}

impl Provider {
    #[cfg(test)]
    pub const ALL: [Provider; 3] = [Provider::Gmail, Provider::Netease163, Provider::Qq];

    pub fn spec(self) -> ProviderSpec {
        match self {
            Provider::Gmail => ProviderSpec {
                host: "imap.gmail.com",
                port: 993,
                drafts_mailbox: "[Gmail]/Drafts",
                requires_id_before_login: false,
                subject_search_unreliable: false,
                supports_oauth: true,
            },
            Provider::Netease163 => ProviderSpec {
                host: "imap.163.com",
                port: 993,
                drafts_mailbox: "草稿箱",
                requires_id_before_login: true,
                subject_search_unreliable: true,
                supports_oauth: false,
            },
            Provider::Qq => ProviderSpec {
                host: "imap.qq.com",
                port: 993,
                drafts_mailbox: "Drafts",
                requires_id_before_login: false,
                subject_search_unreliable: false,
                supports_oauth: false,
            },
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Provider::Gmail => "gmail",
            Provider::Netease163 => "netease163",
            Provider::Qq => "qq",
        }
    }

    pub fn allows(self, auth: AuthKind) -> bool {
        match auth {
            AuthKind::Password => true,
            AuthKind::OAuth => self.spec().supports_oauth,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_pin_the_hosts_and_the_provider_quirks_found_in_m0() {
        let gmail = Provider::Gmail.spec();
        assert_eq!((gmail.host, gmail.port), ("imap.gmail.com", 993));
        let netease = Provider::Netease163.spec();
        assert_eq!(netease.host, "imap.163.com");
        assert!(netease.requires_id_before_login && netease.subject_search_unreliable);
        // Pre-encoded names would be escaped twice by io-imap.
        assert_eq!(netease.drafts_mailbox, "草稿箱");
        assert!(!netease.drafts_mailbox.contains('&'));
        assert_eq!(Provider::Qq.spec().drafts_mailbox, "Drafts");
        for provider in Provider::ALL {
            assert_eq!(provider.spec().port, 993, "implicit TLS only");
        }
    }

    #[test]
    fn oauth_is_gmail_only() {
        assert!(Provider::Gmail.allows(AuthKind::OAuth));
        assert!(!Provider::Netease163.allows(AuthKind::OAuth));
        assert!(!Provider::Qq.allows(AuthKind::OAuth));
        assert!(Provider::Qq.allows(AuthKind::Password));
    }
}
