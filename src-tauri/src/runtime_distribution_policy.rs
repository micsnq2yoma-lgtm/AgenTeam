use std::{collections::HashSet, sync::OnceLock};

use serde::Deserialize;

const POLICY_JSON: &str =
    include_str!("../../src/shared/integrated-runtimes/distribution-policy.json");

// Integrated DSH was retired; a policy naming it fails closed.
const INTEGRATED_RUNTIME_IDS: &[&str] = &["claude-agent-sdk"];
const EXTERNAL_RUNTIME_IDS: &[&str] = &["claude-code", "codex", "antigravity"];

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RuntimeDistributionPolicy {
    schema_version: u8,
    allowed_integrated_runtimes: Vec<String>,
    allowed_external_runtimes: Vec<String>,
    default_integrated_runtime: String,
    selector_availability: String,
}

impl RuntimeDistributionPolicy {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        let policy: Self = serde_json::from_str(value)
            .map_err(|error| format!("invalid Runtime distribution policy JSON: {error}"))?;
        policy.validate()?;
        Ok(policy)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err("Runtime distribution policy schemaVersion must be 1".to_string());
        }
        if self.allowed_integrated_runtimes.is_empty()
            || has_duplicates(&self.allowed_integrated_runtimes)
            || self
                .allowed_integrated_runtimes
                .iter()
                .any(|id| !INTEGRATED_RUNTIME_IDS.contains(&id.as_str()))
        {
            return Err("Runtime distribution policy has invalid Integrated Runtimes".to_string());
        }
        if has_duplicates(&self.allowed_external_runtimes)
            || self
                .allowed_external_runtimes
                .iter()
                .any(|id| !EXTERNAL_RUNTIME_IDS.contains(&id.as_str()))
        {
            return Err("Runtime distribution policy has invalid External Runtimes".to_string());
        }
        if !self
            .allowed_integrated_runtimes
            .contains(&self.default_integrated_runtime)
        {
            return Err("Default Integrated Runtime must be allowed".to_string());
        }
        if !matches!(
            self.selector_availability.as_str(),
            "always" | "hidden"
        ) {
            return Err("Runtime distribution policy has invalid selectorAvailability".to_string());
        }
        Ok(())
    }

    pub(crate) fn selector_available(&self) -> bool {
        self.selector_availability == "always"
    }

    pub(crate) fn default_runtime(&self) -> &'static str {
        self.default_runtime_for_override(None)
    }

    pub(crate) fn default_runtime_for_override(
        &self,
        configured_default: Option<&str>,
    ) -> &'static str {
        if let Some(configured) = configured_default {
            // `defaultIntegratedRuntime` is the historical config name for the
            // Settings "Default Agent Environment". It may now carry an
            // External Runtime; honor it only when this distribution allows it.
            if configured == "builtin" && self.allows_integrated("claude-agent-sdk") {
                return "builtin";
            }
            if self.allows_integrated(configured) {
                return match configured {
                    "claude-agent-sdk" => "builtin",
                    // Validation makes this unreachable. Keep the match
                    // exhaustive at the legacy Runtime projection boundary
                    // rather than inventing a default for a future Integrated
                    // Runtime.
                    other => panic!("unsupported default Integrated Runtime {other}"),
                };
            }
            if self.allows_external(configured) {
                return match configured {
                    "claude-code" => "claude-code",
                    "codex" => "codex",
                    "antigravity" => "antigravity",
                    // Validation makes this unreachable; keeps the function
                    // total without allocating a String.
                    other => panic!("unsupported default External Runtime {other}"),
                };
            }
        }
        match self.default_integrated_runtime.as_str() {
            "claude-agent-sdk" => "builtin",
            // Validation makes this unreachable.
            other => panic!("unsupported default Integrated Runtime {other}"),
        }
    }

    pub(crate) fn allows_runtime(&self, runtime: &str, runtime_source: Option<&str>) -> bool {
        match (runtime, runtime_source) {
            ("builtin", _) => self.allows_integrated("claude-agent-sdk"),
            // The current policy schema has no independent managed-runtime
            // allowlist. Managed Codex belongs to the general product profile
            // carried by the Claude-SDK-capable distribution.
            ("codex", Some("managed-provider")) => self.allows_integrated("claude-agent-sdk"),
            (runtime @ ("claude-code" | "codex" | "antigravity"), _) => self.allows_external(runtime),
            _ => false,
        }
    }

    pub(crate) fn allows_integrated(&self, id: &str) -> bool {
        self.allowed_integrated_runtimes
            .iter()
            .any(|allowed| allowed == id)
    }

    pub(crate) fn allows_external(&self, id: &str) -> bool {
        self.allowed_external_runtimes
            .iter()
            .any(|allowed| allowed == id)
    }
}

fn has_duplicates(values: &[String]) -> bool {
    let mut unique = HashSet::with_capacity(values.len());
    values.iter().any(|value| !unique.insert(value))
}

static POLICY: OnceLock<RuntimeDistributionPolicy> = OnceLock::new();

pub(crate) fn policy() -> &'static RuntimeDistributionPolicy {
    POLICY.get_or_init(|| {
        RuntimeDistributionPolicy::parse(POLICY_JSON).unwrap_or_else(|error| panic!("{error}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiled_policy_is_valid_and_admits_its_default() {
        let policy = policy();
        assert_eq!(policy.schema_version, 1);
        assert!(policy
            .allowed_integrated_runtimes
            .contains(&policy.default_integrated_runtime));
        assert!(policy.allows_runtime(policy.default_runtime(), Some("integrated")));
    }

    #[test]
    fn sdk_only_distribution_hides_the_selector_and_external_runtimes() {
        let policy = RuntimeDistributionPolicy::parse(
            r#"{
                "schemaVersion": 1,
                "allowedIntegratedRuntimes": ["claude-agent-sdk"],
                "allowedExternalRuntimes": [],
                "defaultIntegratedRuntime": "claude-agent-sdk",
                "selectorAvailability": "hidden"
            }"#,
        )
        .expect("valid SDK-only policy");

        assert_eq!(policy.default_runtime(), "builtin");
        assert!(!policy.selector_available());
        assert!(policy.allows_runtime("builtin", None));
        assert!(!policy.allows_runtime("dsh", Some("integrated")));
        assert!(!policy.allows_runtime("codex", Some("system-cli")));
    }

    #[test]
    fn developer_default_override_must_be_allowed_by_the_distribution() {
        let policy = policy();
        // DSH was retired from the shipped distribution, so it cannot be the default.
        assert_eq!(policy.default_runtime_for_override(Some("dsh")), "builtin");
        assert_eq!(
            policy.default_runtime_for_override(Some("future-runtime")),
            "builtin"
        );
    }

    #[test]
    fn configured_external_default_is_honored_only_when_allowed() {
        let policy = policy();
        // Settings may save an External Runtime as the Default Agent Environment.
        assert_eq!(
            policy.default_runtime_for_override(Some("claude-code")),
            "claude-code"
        );
        assert_eq!(policy.default_runtime_for_override(Some("codex")), "codex");
        assert_eq!(
            policy.default_runtime_for_override(Some("antigravity")),
            "antigravity"
        );
        assert_eq!(
            policy.default_runtime_for_override(Some("claude-agent-sdk")),
            "builtin"
        );

        let sdk_only = RuntimeDistributionPolicy::parse(
            r#"{
                "schemaVersion": 1,
                "allowedIntegratedRuntimes": ["claude-agent-sdk"],
                "allowedExternalRuntimes": [],
                "defaultIntegratedRuntime": "claude-agent-sdk",
                "selectorAvailability": "hidden"
            }"#,
        )
        .expect("valid SDK-only policy");
        assert_eq!(sdk_only.default_runtime_for_override(Some("codex")), "builtin");
    }

    #[test]
    fn invalid_policy_fails_closed() {
        for invalid in [
            r#"{"schemaVersion":1,"allowedIntegratedRuntimes":[],"allowedExternalRuntimes":[],"defaultIntegratedRuntime":"dsh","selectorAvailability":"hidden"}"#,
            r#"{"schemaVersion":1,"allowedIntegratedRuntimes":["dsh"],"allowedExternalRuntimes":[],"defaultIntegratedRuntime":"claude-agent-sdk","selectorAvailability":"hidden"}"#,
            r#"{"schemaVersion":1,"allowedIntegratedRuntimes":["dsh"],"allowedExternalRuntimes":["pi"],"defaultIntegratedRuntime":"dsh","selectorAvailability":"hidden"}"#,
            r#"{"schemaVersion":1,"allowedIntegratedRuntimes":["dsh"],"allowedExternalRuntimes":["gemini"],"defaultIntegratedRuntime":"dsh","selectorAvailability":"hidden"}"#,
            // The retired Integrated DSH is no longer a known Integrated Runtime.
            r#"{"schemaVersion":1,"allowedIntegratedRuntimes":["claude-agent-sdk","dsh"],"allowedExternalRuntimes":[],"defaultIntegratedRuntime":"claude-agent-sdk","selectorAvailability":"always"}"#,
        ] {
            assert!(RuntimeDistributionPolicy::parse(invalid).is_err());
        }
        assert!(!policy().allows_runtime("gemini", Some("system-cli")));
    }
}
