//! Plaud service regions. Endpoints are code constants; no request can supply
//! another host, so a connector credential can only ever be sent to the
//! region it was issued by.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaudRegion {
    /// International service, `mcp.plaud.ai`.
    Ai,
    /// China mainland service, `mcp.plaud.cn`.
    Cn,
}

impl PlaudRegion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ai => "ai",
            Self::Cn => "cn",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "ai" => Some(Self::Ai),
            "cn" => Some(Self::Cn),
            _ => None,
        }
    }

    /// The MCP resource. Also the OAuth `resource` indicator (RFC 8707).
    pub fn mcp_url(self) -> &'static str {
        match self {
            Self::Ai => "https://mcp.plaud.ai/mcp",
            Self::Cn => "https://mcp.plaud.cn/mcp",
        }
    }

    /// The only authorization-server issuer accepted for this region.
    pub fn issuer(self) -> &'static str {
        match self {
            Self::Ai => "https://mcp.plaud.ai/",
            Self::Cn => "https://mcp.plaud.cn/",
        }
    }

    pub fn origin(self) -> &'static str {
        match self {
            Self::Ai => "https://mcp.plaud.ai",
            Self::Cn => "https://mcp.plaud.cn",
        }
    }
}

/// Text-only read scopes. `file-audio`, `files-write` and `share-write` are
/// never requested: the connector imports summaries and transcripts only.
pub const READ_SCOPES: &[&str] = &["files-all", "file-sources", "file-notes"];

/// Proxy routing key for Plaud traffic (same rules as other providers).
pub const PROXY_PROVIDER_ID: &str = "plaud-connector";
