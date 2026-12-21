use std::fs;

use serde::Deserialize;

use crate::utils::bom::strip_bom;

/// Stable lexical workspace identity shared by Rust domains.
///
/// This intentionally does not canonicalize because historical tasks and
/// sessions may reference workspaces that are not currently mounted.
pub(crate) fn normalize_workspace_path_identity(path: &str) -> String {
    let windows_style = (path.len() >= 2 && path.as_bytes()[1] == b':')
        || path.starts_with("\\\\")
        || path.starts_with("//");
    let mut normalized = if windows_style {
        path.replace('\\', "/")
    } else {
        path.to_string()
    };
    // Only Win32 extended drive and UNC paths have ordinary filesystem aliases.
    if let Some(rest) = normalized.strip_prefix("//?/") {
        let bytes = rest.as_bytes();
        normalized = if rest.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("UNC/")) {
            let mut parts = rest[4..].split('/');
            if parts.next().is_none_or(str::is_empty) || parts.next().is_none_or(str::is_empty) {
                return String::new();
            }
            format!("//{}", &rest[4..])
        } else if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":/" {
            rest.to_owned()
        } else {
            return String::new();
        };
    }
    if let Some(unc) = normalized.strip_prefix("//") {
        let mut parts = unc.split('/');
        if matches!(parts.next(), Some("." | "?"))
            || parts.next().is_some_and(|share| share.eq_ignore_ascii_case("pipe"))
        {
            return String::new();
        }
    }
    if normalized.is_empty() {
        return normalized;
    }

    let bytes = normalized.as_bytes();
    let min_len = if bytes.len() >= 3 && bytes[1] == b':' && bytes[2] == b'/' {
        3
    } else if normalized.starts_with("//") {
        2
    } else if normalized.starts_with('/') {
        1
    } else {
        0
    };
    while normalized.len() > min_len && normalized.ends_with('/') {
        normalized.pop();
    }

    if (normalized.len() >= 2 && normalized.as_bytes()[1] == b':') || normalized.starts_with("//") {
        normalized.make_ascii_lowercase();
    }
    normalized
}

/// Reject device namespaces before attempting I/O. On Windows, expand existing
/// absolute paths (including 8.3 aliases) without changing historical storage keys.
pub(crate) fn workspace_path_identity_for_access(path: &str) -> String {
    // Keep POSIX paths lexical even when reading historical projects on Windows.
    #[cfg(windows)]
    if path.starts_with('/') && !path.starts_with("//") && !path.starts_with("/\\") {
        return normalize_workspace_path_identity(path);
    }
    #[cfg(windows)]
    let native = path.replace('/', "\\");
    #[cfg(windows)]
    let path = native.as_str();
    let lexical = normalize_workspace_path_identity(path);
    #[cfg(windows)]
    if !lexical.is_empty() && std::path::Path::new(&lexical).is_absolute() {
        // Preserve the original case and extended path semantics during I/O.
        if let Ok(real) = fs::canonicalize(path) {
            return real
                .to_str()
                .map(normalize_workspace_path_identity)
                .unwrap_or_default();
        }
    }
    lexical
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectWorkingDirectorySlim {
    #[serde(default)]
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectSoulPathSlim {
    #[serde(default)]
    path: String,
    #[serde(default)]
    team_home_path: Option<String>,
    #[serde(default)]
    working_directories: Vec<ProjectWorkingDirectorySlim>,
}

/// Resolver mapping any workspace path (team home, legacy project path, or
/// mounted external working directory) to the team's authoritative Soul Home
/// (`teamHomePath || project.path`).
///
/// Guarantees that memory, rules, and soul files (`TEAM.md`/`CLAUDE.md`,
/// `SOUL.md`, `MEMORY.md`, `memory/`) are NEVER written into mounted external
/// Git repositories.
pub(crate) fn resolve_soul_home_dir_from_projects_json(
    workspace_path: &str,
    projects_json: &str,
) -> String {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let needle = workspace_path_identity_for_access(trimmed);
    if needle.is_empty() {
        return String::new();
    }
    let Ok(projects) = serde_json::from_str::<Vec<ProjectSoulPathSlim>>(strip_bom(projects_json))
    else {
        return trimmed.to_string();
    };

    for project in projects {
        let project_path = project.path.trim();
        let team_home = project
            .team_home_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let matches_project = !project_path.is_empty()
            && workspace_path_identity_for_access(project_path) == needle;
        let matches_team_home =
            team_home.is_some_and(|home| workspace_path_identity_for_access(home) == needle);
        let matches_mounted_workdir = project.working_directories.iter().any(|wd| {
            let wd_path = wd.path.trim();
            !wd_path.is_empty() && workspace_path_identity_for_access(wd_path) == needle
        });

        if matches_project || matches_team_home || matches_mounted_workdir {
            if let Some(home) = team_home {
                return home.to_string();
            }
            if !project_path.is_empty() {
                return project_path.to_string();
            }
        }
    }

    trimmed.to_string()
}

/// Resolve the authoritative Team Soul Home directory for `workspace_path` by
/// consulting `~/.agenteam/projects.json`. Falls back to `workspace_path` when
/// no matching project entry exists.
pub(crate) fn resolve_soul_home_dir(workspace_path: &str) -> String {
    let trimmed = workspace_path.trim();
    if workspace_path_identity_for_access(trimmed).is_empty() {
        return String::new();
    }
    let Some(data_dir) = crate::app_dirs::agenteam_data_dir() else {
        return trimmed.to_string();
    };
    let projects_path = data_dir.join("projects.json");
    let Ok(raw) = fs::read_to_string(projects_path) else {
        return trimmed.to_string();
    };
    resolve_soul_home_dir_from_projects_json(trimmed, &raw)
}

/// Canonical `workspaceId` shared by `memory_auto_update` and `memory_evolution`
/// managed tasks so both subsystems attribute work to the same Team/Agent ID
/// instead of splitting between `agentId` and `projectId`.
pub(crate) fn resolve_canonical_memory_workspace_id(agent_id: &str, workspace_id: &str) -> String {
    let agent = agent_id.trim();
    if !agent.is_empty() {
        return agent.to_string();
    }
    workspace_id.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_path_canonical_identity() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("中文");
        std::fs::create_dir(&dir).unwrap();
        let real = std::fs::canonicalize(&dir).unwrap();
        let key = workspace_path_identity_for_access;
        assert_eq!(key("/home/alice/legacy/"), "/home/alice/legacy");
        assert_eq!(key("/"), "/");
        #[cfg(windows)]
        {
            let long = real.to_str().unwrap();
            let plain = normalize_workspace_path_identity(long);
            // TEMP can itself contain an 8.3 component on Windows CI.
            assert_eq!(key(&dir.to_string_lossy()), plain);
            assert_eq!(key(long), plain);
            assert_eq!(key(&plain), plain);
            assert_eq!(key(&long.replace('\\', "/")), plain);
        }
        assert_eq!(key(&real.to_string_lossy()), key(&format!("{}/", real.display())));
        assert_eq!(key(r"\\?\C:\中文\X\"), "c:/中文/x");
        assert_eq!(key("//?/C:/中文"), "c:/中文");
        assert_eq!(normalize_workspace_path_identity(r"\\?\UNC\Server\Share\目录"), "//server/share/目录");
        for device in [r"\\.\pipe\x", "//?/GLOBALROOT/x", "//?/UNC/server/pipe/x"] {
            assert!(key(device).is_empty());
        }
    }

    #[test]
    fn soul_home_dir_prefers_team_home_path_and_falls_back_to_project_path() {
        let projects = r#"[
            {
                "id": "p1",
                "path": "C:\\Users\\alice\\.agenteam\\projects\\AgenTeam",
                "teamHomePath": "C:\\Users\\alice\\.agenteam\\teams\\agenteam",
                "workingDirectories": [
                    { "id": "repo-main", "path": "C:\\Users\\alice\\Desktop\\AgenTeam", "primary": true }
                ]
            },
            {
                "id": "p2",
                "path": "/home/alice/.agenteam/projects/legacy"
            }
        ]"#;

        // Project path resolves to explicit teamHomePath
        assert_eq!(
            resolve_soul_home_dir_from_projects_json(
                "c:\\users\\alice\\.agenteam\\projects\\agenteam\\",
                projects,
            ),
            "C:\\Users\\alice\\.agenteam\\teams\\agenteam"
        );

        // Mounted external code repository path is redirected back to soulHomeDir (zero Git pollution)
        assert_eq!(
            resolve_soul_home_dir_from_projects_json(
                "C:/Users/alice/Desktop/AgenTeam/",
                projects,
            ),
            "C:\\Users\\alice\\.agenteam\\teams\\agenteam"
        );

        // Legacy project without teamHomePath falls back to project.path in place
        assert_eq!(
            resolve_soul_home_dir_from_projects_json(
                "/home/alice/.agenteam/projects/legacy/",
                projects,
            ),
            "/home/alice/.agenteam/projects/legacy"
        );

        // Unregistered path is preserved unchanged
        assert_eq!(
            resolve_soul_home_dir_from_projects_json("/tmp/unregistered", projects),
            "/tmp/unregistered"
        );
    }

    #[test]
    fn soul_home_dir_redirects_external_workdir_to_project_path_when_team_home_omitted() {
        let projects = r#"[
            {
                "id": "p1",
                "path": "/Users/bob/.agenteam/projects/AgenTeam",
                "workingDirectories": [
                    { "id": "main", "path": "/Users/bob/code/AgenTeam", "primary": true }
                ]
            }
        ]"#;

        assert_eq!(
            resolve_soul_home_dir_from_projects_json("/Users/bob/code/AgenTeam", projects),
            "/Users/bob/.agenteam/projects/AgenTeam"
        );
    }

    #[test]
    fn canonical_memory_workspace_id_prefers_agent_id_with_workspace_id_fallback() {
        assert_eq!(
            resolve_canonical_memory_workspace_id("agent-123", "project-456"),
            "agent-123"
        );
        assert_eq!(
            resolve_canonical_memory_workspace_id("  ", "project-456"),
            "project-456"
        );
    }
}
