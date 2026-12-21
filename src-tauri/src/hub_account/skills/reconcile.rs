//! Only Hub receipts authorize changes to the global install tree. Move
//! revoked folders out of discovery instead of deleting potentially edited files.
use super::{InstalledRecord, RecordFile, WireCatalogEntry};
use crate::hub_account::types::HubTeamView;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

fn member(teams: &[HubTeamView], id: Option<&str>, slug: Option<&str>) -> bool {
    (id.is_some() || slug.is_some())
        && teams.iter().any(|t| {
            id.is_none_or(|v| v == t.id) && slug.is_none_or(|v| v == t.slug)
        })
}

pub(super) fn allowed(entry: &WireCatalogEntry, teams: &[HubTeamView]) -> bool {
    if entry.visibility.as_deref() == Some("public") {
        return true;
    }
    match &entry.team {
        Some(t) => member(teams, t.id.as_deref(), t.slug.as_deref()),
        None => entry.visibility.as_deref() != Some("team"),
    }
}

impl InstalledRecord {
    pub(super) fn bind(&mut self, entry: &WireCatalogEntry) {
        self.visibility = entry.visibility.clone();
        self.team_id = entry.team.as_ref().and_then(|t| t.id.clone());
        self.team_slug = entry.team.as_ref().and_then(|t| t.slug.clone());
    }
}

fn legacy_metadata(path: &Path, receipt: &mut InstalledRecord) {
    if receipt.visibility.as_deref() == Some("public") || receipt.team_id.is_some() || receipt.team_slug.is_some() {
        return;
    }
    let md = path.join("SKILL.md");
    if !md.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= 2_097_152) {
        return;
    }
    let Ok(text) = fs::read_to_string(md) else { return };
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        return;
    }
    for line in lines.take_while(|line| line.trim() != "---") {
        let Some((key, value)) = line.split_once(':') else { continue };
        let value = value.trim().trim_matches(['\'', '"']);
        match key {
            "visibility" if receipt.visibility.is_none() => receipt.visibility = Some(value.to_ascii_lowercase()),
            "team_slug" | "teamSlug" | "orgSlug" | "org_slug" => receipt.team_slug = Some(value.into()),
            _ => {}
        }
    }
}

pub(super) fn prune(
    root: &Path,
    record: &mut RecordFile,
    teams: &[HubTeamView],
    catalog: Option<&[WireCatalogEntry]>,
    signed_in: bool,
) {
    let skills = root.join("skills");
    let hub = root.join("hub");
    if [&skills, &hub].iter().any(|p| p.symlink_metadata().is_ok_and(|m| !m.is_dir())) {
        return;
    }
    let mut ids = BTreeSet::new();
    record.installed.retain(|name, receipt| {
        if name.is_empty() || name.starts_with('.') || name.ends_with('.')
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        {
            return true;
        }
        let path = skills.join(name);
        if path.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
            return true;
        }
        let current = catalog.and_then(|entries| entries.iter().find(|e| e.name == *name));
        if let Some(entry) = current {
            if entry.current.sha256 == receipt.sha256
                && (entry.visibility.is_some() || entry.team.is_some())
            {
                receipt.bind(entry);
            }
        }
        legacy_metadata(&path, receipt);
        let public = receipt.visibility.as_deref() == Some("public");
        let known = receipt.team_id.is_some() || receipt.team_slug.is_some();
        if public || (known && member(teams, receipt.team_id.as_deref(), receipt.team_slug.as_deref())
            && (catalog.is_none() || current.is_some()))
            || (!known && signed_in && (catalog.is_none() || current.is_some()))
        {
            return true;
        }
        let dest = hub.join(format!(".revoked-{}-{name}", uuid::Uuid::new_v4()));
        if let Err(error) = fs::rename(&path, dest) {
            if error.kind() != std::io::ErrorKind::NotFound {
                crate::ulog_warn!("[hub-skills] quarantine failed: {}", error);
                return true;
            }
        }
        ids.insert(format!("skill:{name}"));
        false
    });
    let config = root.join("config.json");
    if ids.is_empty() || !config.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return;
    }
    if let Err(error) = crate::config_io::with_config_lock(&config, false, |cfg| {
        if let Some(agents) = cfg.get_mut("agents").and_then(|v| v.as_array_mut()) {
            for agent in agents {
                for pointer in ["/pluginOverrides/enabled", "/pluginOverrides/disabled"] {
                    if let Some(values) = agent.pointer_mut(pointer).and_then(|v| v.as_array_mut()) {
                        values.retain(|v| !v.as_str().is_some_and(|id| ids.contains(id)));
                    }
                }
            }
        }
        Ok(())
    }) {
        crate::ulog_warn!("[hub-skills] override cleanup failed: {}", error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cold_start_removes_orphans_and_logout_revokes_remaining_grants() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir(root.join("hub")).unwrap();
        for name in ["a", "b", "legacy", "public", "community"] {
            fs::create_dir_all(root.join("skills").join(name)).unwrap();
        }
        fs::write(root.join("config.json"), r#"{"agents":[{"pluginOverrides":{"enabled":["skill:a","skill:b","skill:community"]}}]}"#).unwrap();
        let mut record: RecordFile = serde_json::from_value(serde_json::json!({
            "schemaVersion": 1, "installed": {
                "a": {"version":"1","sha256":"a","teamSlug":"a"},
                "b": {"version":"1","sha256":"b","teamSlug":"b"},
                "public": {"version":"1","sha256":"p","visibility":"public"},
                "legacy": {"version":"1","sha256":"l"}
            }
        })).unwrap();
        let b = HubTeamView {
            id: "id-b".into(), slug: "b".into(), name: "B".into(),
            role: "member".into(), joined_at: String::new(),
            icon_mode: None, icon_preset: None, icon_sha256: None, icon_content_type: None,
        };
        prune(root, &mut record, std::slice::from_ref(&b), None, true);
        assert!(!root.join("skills/a").exists());
        assert!(root.join("skills/b").exists());
        let config = fs::read_to_string(root.join("config.json")).unwrap();
        assert!(!config.contains("skill:a"));
        assert!(config.contains("skill:b"));
        let catalog: Vec<WireCatalogEntry> = serde_json::from_value(serde_json::json!([{
            "name":"b","policy":"optional","description":"B","visibility":"team",
            "team":{"id":"id-b","slug":"b"},
            "current":{"version":"1","sha256":"b","size":1,"key_id":"test","signature":"test"}
        }])).unwrap();
        prune(root, &mut record, &[b], Some(&catalog), true);
        assert!(!root.join("skills/legacy").exists());
        assert!(root.join("skills/b").exists());
        prune(root, &mut record, &[], None, false);
        assert!(!root.join("skills/b").exists());
        assert!(!root.join("skills/legacy").exists());
        assert!(root.join("skills/community").exists());
        assert!(root.join("skills/public").exists());
        assert_eq!(record.installed.len(), 1);
    }
}
