//! Strict version, target and scope validation for the ISS-023 update channel.
//!
//! Contract: specs/tech_docs/iss023-desktop-beta-channel.md §0, §1.2, §4.1-4.2.

/// Parse a strict three-part numeric SemVer (`X.Y.Z`).
///
/// Rejects prerelease/build suffixes, missing or extra segments, whitespace,
/// non-ASCII digits and leading zeroes (`01.2.3`, `0.08.15`). A single optional
/// leading `v` is only accepted by [`parse_release_tag`], never by metadata or
/// interface fields.
pub fn parse_strict_version(raw: &str) -> Option<[u64; 3]> {
    if raw.is_empty() || !raw.is_ascii() {
        return None;
    }
    let mut parts = raw.split('.');
    let major = parse_strict_segment(parts.next()?)?;
    let minor = parse_strict_segment(parts.next()?)?;
    let patch = parse_strict_segment(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some([major, minor, patch])
}

fn parse_strict_segment(segment: &str) -> Option<u64> {
    if segment.is_empty() {
        return None;
    }
    if !segment.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if segment.len() > 1 && segment.starts_with('0') {
        return None;
    }
    segment.parse::<u64>().ok()
}

/// Parse a release tag (`vX.Y.Z`) or an already strict version (`X.Y.Z`).
pub fn parse_release_tag(raw: &str) -> Option<[u64; 3]> {
    let candidate = raw.strip_prefix('v').unwrap_or(raw);
    parse_strict_version(candidate)
}

pub fn is_strict_version(raw: &str) -> bool {
    parse_strict_version(raw).is_some()
}

/// True only when both sides are strict three-part versions and `remote` is
/// strictly greater than `current`. Never reports downgrades or invalid input
/// as an update.
pub fn is_strict_newer(remote: &str, current: &str) -> bool {
    let (Some(remote), Some(current)) = (parse_strict_version(remote), parse_strict_version(current))
    else {
        return false;
    };
    remote > current
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence
            // than non-numeric identifiers.
            (Self::Numeric(_), Self::AlphaNumeric(_)) => std::cmp::Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => std::cmp::Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    core: [u64; 3],
    prerelease: Vec<PrereleaseIdent>,
}

impl Ord for ParsedSemver {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let core_cmp = self.core.cmp(&other.core);
        if core_cmp != std::cmp::Ordering::Equal {
            return core_cmp;
        }
        // SemVer 2.0.0 §11.3: a normal version has higher precedence than a pre-release version.
        match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
            (true, true) => std::cmp::Ordering::Equal,
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            (false, false) => self.prerelease.cmp(&other.prerelease),
        }
    }
}

impl PartialOrd for ParsedSemver {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    if raw.is_empty() || !raw.is_ascii() || raw.len() > 128 {
        return None;
    }
    let (without_build, build) = match raw.split_once('+') {
        Some((base, build)) => (base, Some(build)),
        None => (raw, None),
    };
    if let Some(build) = build {
        if build.is_empty()
            || build.split('.').any(|part| {
                part.is_empty()
                    || !part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return None;
        }
    }
    let (core_str, prerelease_str) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };
    let core = parse_strict_version(core_str)?;
    let mut prerelease = Vec::new();
    if let Some(pre) = prerelease_str {
        if pre.is_empty() {
            return None;
        }
        for part in pre.split('.') {
            if part.is_empty()
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            if part.bytes().all(|b| b.is_ascii_digit()) {
                let value = parse_strict_segment(part)?;
                prerelease.push(PrereleaseIdent::Numeric(value));
            } else {
                prerelease.push(PrereleaseIdent::AlphaNumeric(part.to_string()));
            }
        }
    }
    Some(ParsedSemver { core, prerelease })
}

/// Validates a persisted or user-supplied skipped version string (supports
/// strict 3-part SemVer as well as SemVer 2.0.0 prerelease/build forms).
pub fn is_valid_skipped_version(raw: &str) -> bool {
    parse_semver(raw).is_some()
}

/// SemVer 2.0.0 precedence comparison supporting both strict 3-part Stable
/// versions and Beta prerelease versions (build metadata ignored per §10).
pub fn compare_semver(left: &str, right: &str) -> Option<std::cmp::Ordering> {
    let left = parse_semver(left)?;
    let right = parse_semver(right)?;
    Some(left.cmp(&right))
}

/// True when both sides are valid SemVer strings (including optional
/// prerelease suffixes) and `candidate` has strictly higher precedence than
/// `reference`.
#[cfg(test)]
pub fn is_semver_newer(candidate: &str, reference: &str) -> bool {
    compare_semver(candidate, reference) == Some(std::cmp::Ordering::Greater)
}

pub fn is_valid_target(target: &str) -> bool {
    matches!(target, "windows-x86_64" | "darwin-aarch64")
}

pub fn is_valid_org_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub fn is_valid_user_id(user_id: &str) -> bool {
    !user_id.is_empty()
        && user_id.len() <= 64
        && user_id.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'
        })
}

/// Scope regex: `^(stable|beta-[a-z0-9-]{1,64}-[A-Za-z0-9_-]{1,64})$`.
pub fn is_valid_scope(scope: &str) -> bool {
    if scope == "stable" {
        return true;
    }
    let Some(rest) = scope.strip_prefix("beta-") else {
        return false;
    };
    // user_id cannot contain '-'? It may: `[A-Za-z0-9_-]{1,64}`. Split on the
    // final '-' that separates the org slug from the user id while keeping the
    // org slug's own hyphens intact. Try each split point and accept only if
    // both halves satisfy their regex and recombine to the exact input.
    for (index, byte) in rest.bytes().enumerate() {
        if byte != b'-' {
            continue;
        }
        let (org, user_with_dash) = rest.split_at(index);
        let user = &user_with_dash[1..];
        if is_valid_org_slug(org) && is_valid_user_id(user) {
            return true;
        }
    }
    false
}

pub fn beta_scope(org_slug: &str, user_id: &str) -> Option<String> {
    if !is_valid_org_slug(org_slug) || !is_valid_user_id(user_id) {
        return None;
    }
    Some(format!("beta-{org_slug}-{user_id}"))
}

/// `^rel_[a-z0-9]{16,48}$`
pub fn is_valid_release_id(release_id: &str) -> bool {
    let Some(rest) = release_id.strip_prefix("rel_") else {
        return false;
    };
    (16..=48).contains(&rest.len())
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

/// `^[0-9a-f]{64}$`
pub fn is_valid_sha256(sha256: &str) -> bool {
    sha256.len() == 64
        && sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Deterministic v2 stable release id: `rel_stable` + `sha256[..24]` (no underscore).
pub fn stable_release_id(sha256: &str) -> Option<String> {
    if !is_valid_sha256(sha256) {
        return None;
    }
    let id = format!("rel_stable{}", &sha256[..24]);
    is_valid_release_id(&id).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_strict_three_part_versions() {
        assert_eq!(parse_strict_version("0.8.14"), Some([0, 8, 14]));
        assert_eq!(parse_strict_version("10.20.30"), Some([10, 20, 30]));
        assert_eq!(parse_strict_version("0.0.0"), Some([0, 0, 0]));
        for invalid in [
            "v0.8.14",
            "0.8.15-beta.1",
            "0.8.15-rc1",
            "0.8.15+build.7",
            "0.08.15",
            "01.2.3",
            "0.8",
            "0.8.14.1",
            " 0.8.14",
            "0.8.14 ",
            "",
            "0..1",
            "1.2.x",
            "99999999999999999999999999.0.0",
        ] {
            assert_eq!(parse_strict_version(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn release_tag_accepts_single_optional_v_prefix() {
        assert_eq!(parse_release_tag("v0.8.15"), Some([0, 8, 15]));
        assert_eq!(parse_release_tag("0.8.15"), Some([0, 8, 15]));
        assert_eq!(parse_release_tag("vv0.8.15"), None);
        assert_eq!(parse_release_tag("v0.8.15-beta.1"), None);
    }

    #[test]
    fn updates_never_downgrade_or_accept_invalid_versions() {
        assert!(is_strict_newer("0.8.15", "0.8.14"));
        assert!(is_strict_newer("1.0.0", "0.99.99"));
        assert!(!is_strict_newer("0.8.14", "0.8.14"));
        assert!(!is_strict_newer("0.8.14", "0.8.15"));
        assert!(!is_strict_newer("0.8.15-beta.1", "0.8.14"));
        assert!(!is_strict_newer("0.8.15", "not-a-version"));
        assert!(!is_strict_newer("v0.8.15", "0.8.14"));
    }

    #[test]
    fn validates_targets_scopes_and_release_ids() {
        assert!(is_valid_target("windows-x86_64"));
        assert!(is_valid_target("darwin-aarch64"));
        assert!(!is_valid_target("linux-x86_64"));
        assert!(!is_valid_target("../windows-x86_64"));

        assert!(is_valid_scope("stable"));
        assert!(is_valid_scope("beta-agenteam-dev-user_123"));
        assert!(is_valid_scope("beta-agenteam-dev-a-b-c"));
        assert!(!is_valid_scope("beta-agenteam-"));
        assert!(!is_valid_scope("beta--"));
        assert!(!is_valid_scope("beta-agenteam-dev-../evil"));
        assert!(!is_valid_scope("beta-../-user"));
        assert!(!is_valid_scope("beta-AGENTEAM-dev-user"));
        assert!(!is_valid_scope("stable/../beta"));
        assert_eq!(
            beta_scope("agenteam-dev", "user_123").as_deref(),
            Some("beta-agenteam-dev-user_123")
        );
        assert_eq!(beta_scope("../x", "user"), None);

        assert!(is_valid_release_id("rel_01j9z3k4m5n6p7q8r9s0t1u2v3"));
        assert!(!is_valid_release_id("rel_short"));
        assert!(!is_valid_release_id("rel_UPPERCASE0123456789"));
        assert!(!is_valid_release_id("rel_01j9z3k4m5n6p7q8../evil"));

        let sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert!(is_valid_sha256(sha));
        assert!(!is_valid_sha256("ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789"));
        assert_eq!(
            stable_release_id(sha).as_deref(),
            Some("rel_stable0123456789abcdef01234567")
        );
    }

    #[test]
    fn semver_comparison_supports_stable_and_beta_prerelease_precedence() {
        use std::cmp::Ordering;

        assert!(is_valid_skipped_version("0.8.20"));
        assert!(is_valid_skipped_version("0.8.20-beta.1"));
        assert!(is_valid_skipped_version("0.8.20-beta.2+build.9"));
        assert!(!is_valid_skipped_version(""));
        assert!(!is_valid_skipped_version("v0.8.20"));
        assert!(!is_valid_skipped_version("0.8.20-"));
        assert!(!is_valid_skipped_version("0.8.20-01"));
        assert!(!is_valid_skipped_version("0.8.20+"));
        assert!(!is_valid_skipped_version("not-semver"));

        assert_eq!(compare_semver("0.8.21", "0.8.20"), Some(Ordering::Greater));
        assert_eq!(compare_semver("0.8.20", "0.8.20"), Some(Ordering::Equal));
        assert_eq!(compare_semver("0.8.19", "0.8.20"), Some(Ordering::Less));

        // Prerelease ordering: beta.1 < beta.2 < beta.10 < rc.1 < stable release.
        assert!(is_semver_newer("0.8.20-beta.2", "0.8.20-beta.1"));
        assert!(is_semver_newer("0.8.20-beta.10", "0.8.20-beta.2"));
        assert!(is_semver_newer("0.8.20-rc.1", "0.8.20-beta.10"));
        assert!(is_semver_newer("0.8.20", "0.8.20-rc.1"));
        assert!(!is_semver_newer("0.8.20-beta.1", "0.8.20"));
        // Build metadata does not affect precedence.
        assert_eq!(
            compare_semver("0.8.20-beta.1+abc", "0.8.20-beta.1+def"),
            Some(Ordering::Equal)
        );
        // Invalid inputs never compare.
        assert_eq!(compare_semver("v0.8.20", "0.8.19"), None);
        assert!(!is_semver_newer("v0.8.20", "0.8.19"));
    }
}
