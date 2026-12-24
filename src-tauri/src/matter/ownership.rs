//! Only authenticated dispatches and delivered replies feed this index.
use super::*;
use regex::Regex;
use std::sync::LazyLock;

const MAX_KEYS: usize = 512;
const MAX_TURNS: usize = 1024;
const MAX_SUGGESTIONS: usize = 8;

pub(super) fn is_short_confirmation(text: &str) -> bool {
    let trimmed = text.trim().trim_matches(|c: char| {
        c.is_whitespace() || "，。；、！？,.!?;:()（）【】[]\"'「」".contains(c)
    });
    let count = trimmed.chars().filter(|c| !c.is_whitespace()).count();
    count > 0 && count < 6
}

fn remember(list: &mut Vec<String>, value: &str, limit: usize) {
    if value.is_empty() || value.len() > 512 {
        return;
    }
    list.retain(|v| v != value);
    list.push(value.to_owned());
    list.drain(..list.len().saturating_sub(limit));
}

impl HostTrace {
    pub(super) fn register(&mut self, keys: &[String], turn: &str) {
        remember(&mut self.source_turn_ids, turn, MAX_TURNS);
        for k in keys {
            // Once a number has a repository, never downgrade it to a wildcard.
            if k.starts_with("pr:#")
                && self
                    .merge_keys
                    .iter()
                    .any(|old| old != k && equivalent(old, k))
            {
                continue;
            }
            if k.starts_with("pr:") && !k.starts_with("pr:#") {
                self.merge_keys
                    .retain(|old| !old.starts_with("pr:#") || !equivalent(old, k));
            }
            remember(&mut self.merge_keys, k, MAX_KEYS);
        }
    }
}

pub(crate) fn extract(text: &str) -> Vec<String> {
    static PR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:https://github\.com/([\w.-]+/[\w.-]+)/pull/|(?:^|[^a-z0-9_])pr\s*#\s*)([1-9][0-9]{0,9})(?:\b|[^a-z0-9_])").unwrap()
    });
    let mut keys = Vec::new();
    for cap in PR.captures_iter(text) {
        let repo = cap
            .get(1)
            .map_or(String::new(), |m| m.as_str().to_ascii_lowercase());
        remember(&mut keys, &format!("pr:{repo}#{}", &cap[2]), MAX_KEYS);
    }
    for token in text.split(|c: char| {
        c.is_whitespace() || "，。；、（）【】：“”<>()[]{}'\",;|".contains(c) || c == '\u{60}'
    }) {
        artifact(token, &mut keys);
    }
    keys
}

fn artifact(token: &str, keys: &mut Vec<String>) {
    let clean = token
        .split(['#', '?'])
        .next()
        .unwrap_or("")
        .trim_end_matches(['.', ':']);
    let path = clean
        .strip_prefix("file://")
        .unwrap_or(clean)
        .replace('\\', "/")
        .replace("%20", " ");
    let drive = path.trim_start_matches('/');
    let windows =
        drive.as_bytes().get(1..3) == Some(b":/") && drive.as_bytes()[0].is_ascii_alphabetic();
    let path = if windows { drive.to_lowercase() } else { path };
    let path = path.trim_end_matches('/');
    if !(windows || path.starts_with('/') || path.starts_with("workspace/"))
        || path.starts_with("//")
    {
        return;
    }
    let parts: Vec<_> = path.split('/').collect();
    let Some(name) = parts.last() else { return };
    if parts.iter().any(|s| {
        matches!(
            s.to_ascii_lowercase().as_str(),
            "." | ".." | "node_modules" | "target" | ".git" | ".claude" | "dist" | "build"
        )
    }) || matches!(
        name.to_ascii_lowercase().as_str(),
        "workspace"
            | "claude.md"
            | "skill.md"
            | "04-memory.md"
            | "agents.md"
            | "readme.md"
            | "package.json"
            | "package-lock.json"
            | "cargo.toml"
            | "cargo.lock"
            | "tsconfig.json"
    ) || name.starts_with('.')
    {
        return;
    }
    if parts.len() >= 3 && parts[parts.len() - 3..parts.len() - 1] == [".agenteam", "projects"] {
        return;
    }
    let workspace = parts.iter().rposition(|p| *p == "workspace");
    let mut specific = false;
    if let Some(i) = workspace {
        let Some(task) = parts.get(i + 1) else { return };
        specific = !task.contains('.')
            && (task.ends_with("-wt")
                || task.ends_with("-worktree")
                || task.split_once('-').is_some_and(|(date, slug)| {
                    date.len() >= 4 && date.bytes().all(|b| b.is_ascii_digit()) && !slug.is_empty()
                }));
        if specific {
            remember(keys, &format!("artifact:workspace/{task}"), MAX_KEYS);
        }
    }
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if specific
        || name.ends_with("-wt")
        || name.ends_with("-worktree")
        || matches!(
            ext.as_str(),
            "md" | "pdf"
                | "html"
                | "docx"
                | "xlsx"
                | "pptx"
                | "png"
                | "jpg"
                | "svg"
                | "csv"
                | "zip"
                | "txt"
        )
    {
        let normalized = workspace.map_or_else(|| path.to_owned(), |i| parts[i..].join("/"));
        remember(keys, &format!("artifact:{normalized}"), MAX_KEYS);
    }
}

#[derive(Default)]
pub(super) struct Evidence<'a> {
    pub keys: &'a [String],
    pub matched: Option<String>,
    pub suggestions: Vec<String>,
}

fn equivalent(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    // A short reference may resolve a fully qualified PR, but two explicit
    // repositories never match solely on their number.
    (left.starts_with("pr:#") || right.starts_with("pr:#"))
        && left.starts_with("pr:")
        && right.starts_with("pr:")
        && left.rsplit_once('#').map(|(_, n)| n) == right.rsplit_once('#').map(|(_, n)| n)
}

impl Evidence<'_> {
    pub fn resolve(&mut self, state: &State, input: &Create) -> Option<MatterRecord> {
        let short_confirm = self.keys.is_empty() && is_short_confirmation(&input.source_anchor.quote);
        if self.keys.is_empty() && !short_confirm {
            return None;
        }
        let mut hits = Vec::new();
        for row in state.snapshot.records.values() {
            let a = &row.source_anchor;
            if row.team_id != input.team_id
                || row.workspace_id != input.workspace_id
                || a.session_id != input.source_anchor.session_id
                || a.channel_kind != input.source_anchor.channel_kind
                || matches!(row.status, Status::Archived | Status::Delivered)
                || !row.visible(None)
                || state
                    .snapshot
                    .suppressed_sources
                    .contains(&(a.session_id.clone(), a.turn_id.clone()))
                || a.goal_id.as_ref().is_some_and(|g| {
                    state
                        .snapshot
                        .suppressed_goals
                        .contains(&(a.session_id.clone(), g.clone()))
                })
            {
                continue;
            }
            if short_confirm {
                // Short confirmations (e.g. "1A2A", "B2") only bind to a unique
                // active decision in the same scope; never guess by recency.
                if row.blocked() {
                    hits.push(row);
                    if hits.len() == MAX_SUGGESTIONS {
                        break;
                    }
                }
                continue;
            }
            let Some(trace) = &row.host_trace else {
                continue;
            };
            if let Some(k) = self
                .keys
                .iter()
                .find(|k| trace.merge_keys.iter().any(|old| equivalent(old, k)))
            {
                self.matched.get_or_insert_with(|| k.clone());
                hits.push(row);
                if hits.len() == MAX_SUGGESTIONS {
                    break;
                }
            }
        }
        if let [only] = hits.as_slice() {
            if short_confirm {
                self.matched.get_or_insert_with(|| "decision:unique".into());
            }
            return Some((*only).clone());
        }
        hits.sort_by_key(|r| (r.created_at_ms, &r.id));
        self.suggestions = hits.into_iter().map(|r| r.id.clone()).collect();
        None
    }
}
