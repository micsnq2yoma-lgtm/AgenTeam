//! One-time move of the pre-rename `myagents_files/` folder to `agenteam_files/`.
//!
//! Every workspace AgenTeam knows about is swept once per launch, off the main
//! thread. The move is idempotent: a workspace without the old folder costs one
//! `symlink_metadata` call. When both folders exist their trees are merged; an
//! entry whose name already exists on the new side stays in the old folder so
//! nothing is overwritten, and the old folder is removed only once empty.
//!
//! Messages and handoffs written before the move still name
//! `myagents_files/...`; [`moved_workspace_files_relative`] lets read-side path
//! resolution find those files at their new location.

use std::fs;
use std::path::{Component, Path};

use super::{LEGACY_WORKSPACE_FILES_DIR, WORKSPACE_FILES_DIR};

#[derive(Debug, PartialEq, Eq)]
pub enum MoveOutcome {
    /// No old folder (or it is a link, which we never follow or move).
    Nothing,
    /// The old folder was renamed in one step.
    Renamed,
    /// Both folders existed; `left_behind` entries could not move because the
    /// name was already taken on the new side.
    Merged { left_behind: usize },
}

pub fn move_legacy_files_dir(workspace: &Path) -> std::io::Result<MoveOutcome> {
    let legacy = workspace.join(LEGACY_WORKSPACE_FILES_DIR);
    let Ok(meta) = fs::symlink_metadata(&legacy) else {
        return Ok(MoveOutcome::Nothing);
    };
    if !meta.is_dir() {
        return Ok(MoveOutcome::Nothing);
    }
    let current = workspace.join(WORKSPACE_FILES_DIR);
    match fs::symlink_metadata(&current) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::rename(&legacy, &current)?;
            Ok(MoveOutcome::Renamed)
        }
        Err(error) => Err(error),
        Ok(meta) if !meta.is_dir() => Ok(MoveOutcome::Merged { left_behind: 1 }),
        Ok(_) => {
            let left_behind = merge_into(&legacy, &current)?;
            if left_behind == 0 {
                let _ = fs::remove_dir(&legacy);
            }
            Ok(MoveOutcome::Merged { left_behind })
        }
    }
}

/// Move every entry of `from` into `to`, recursing into directories that exist
/// on both sides. Returns how many entries stayed in `from`.
fn merge_into(from: &Path, to: &Path) -> std::io::Result<usize> {
    let mut left_behind = 0;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let source = entry.path();
        let target = to.join(entry.file_name());
        let source_meta = fs::symlink_metadata(&source)?;
        match fs::symlink_metadata(&target) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::rename(&source, &target)?;
            }
            Err(error) => return Err(error),
            Ok(target_meta) if source_meta.is_dir() && target_meta.is_dir() => {
                let nested = merge_into(&source, &target)?;
                if nested == 0 {
                    let _ = fs::remove_dir(&source);
                } else {
                    left_behind += nested;
                }
            }
            Ok(_) => left_behind += 1,
        }
    }
    Ok(left_behind)
}

/// For a workspace-relative path under the old folder, the same path under the
/// new folder. Read commands try it only after the original is missing.
pub fn moved_workspace_files_relative(relative: &str) -> Option<String> {
    let mut components = Path::new(relative).components();
    let first = loop {
        match components.next()? {
            Component::CurDir => continue,
            Component::Normal(part) => break part,
            _ => return None,
        }
    };
    if first != LEGACY_WORKSPACE_FILES_DIR {
        return None;
    }
    // Rebuild component by component so the result uses one separator style
    // (Windows `join` would otherwise mix `\\` with the caller's `/`).
    let mut moved = std::path::PathBuf::from(WORKSPACE_FILES_DIR);
    for component in components {
        moved.push(component);
    }
    Some(moved.to_string_lossy().into_owned())
}

/// Startup sweep over every configured Agent workspace.
pub fn move_legacy_files_dirs_in_known_workspaces() {
    let mut seen = std::collections::HashSet::new();
    for agent in crate::im::config_store::read_agent_configs_from_disk() {
        let path = agent.resolved_workspace_path.trim().to_string();
        if path.is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        match move_legacy_files_dir(Path::new(&path)) {
            Ok(MoveOutcome::Nothing) => {}
            Ok(outcome) => crate::ulog_info!(
                "[workspace-files] moved {} to {} in {}: {:?}",
                LEGACY_WORKSPACE_FILES_DIR,
                WORKSPACE_FILES_DIR,
                path,
                outcome
            ),
            Err(error) => crate::ulog_warn!(
                "[workspace-files] could not move {} in {}: {}",
                LEGACY_WORKSPACE_FILES_DIR,
                path,
                error
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renames_the_old_folder_when_the_new_one_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("myagents_files/generated_images")).unwrap();
        fs::write(
            dir.path().join("myagents_files/generated_images/a.png"),
            b"a",
        )
        .unwrap();

        assert_eq!(
            move_legacy_files_dir(dir.path()).unwrap(),
            MoveOutcome::Renamed
        );
        assert!(!dir.path().join("myagents_files").exists());
        assert_eq!(
            fs::read(dir.path().join("agenteam_files/generated_images/a.png")).unwrap(),
            b"a"
        );
        assert_eq!(
            move_legacy_files_dir(dir.path()).unwrap(),
            MoveOutcome::Nothing
        );
    }

    #[test]
    fn merges_without_overwriting_and_keeps_conflicts_in_the_old_folder() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("myagents_files");
        let new = dir.path().join("agenteam_files");
        fs::create_dir_all(old.join("temp")).unwrap();
        fs::create_dir_all(new.join("temp")).unwrap();
        fs::write(old.join("temp/only-old.txt"), b"old").unwrap();
        fs::write(old.join("temp/both.txt"), b"old").unwrap();
        fs::write(new.join("temp/both.txt"), b"new").unwrap();
        fs::write(old.join("top.txt"), b"top").unwrap();

        assert_eq!(
            move_legacy_files_dir(dir.path()).unwrap(),
            MoveOutcome::Merged { left_behind: 1 }
        );
        assert_eq!(fs::read(new.join("temp/only-old.txt")).unwrap(), b"old");
        assert_eq!(fs::read(new.join("temp/both.txt")).unwrap(), b"new");
        assert_eq!(fs::read(new.join("top.txt")).unwrap(), b"top");
        assert_eq!(fs::read(old.join("temp/both.txt")).unwrap(), b"old");
        assert!(!old.join("top.txt").exists());
    }

    #[test]
    fn removes_the_old_folder_after_a_clean_merge() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("myagents_files/temp")).unwrap();
        fs::create_dir_all(dir.path().join("agenteam_files")).unwrap();
        fs::write(dir.path().join("myagents_files/temp/x.txt"), b"x").unwrap();

        assert_eq!(
            move_legacy_files_dir(dir.path()).unwrap(),
            MoveOutcome::Merged { left_behind: 0 }
        );
        assert!(!dir.path().join("myagents_files").exists());
        assert!(dir.path().join("agenteam_files/temp/x.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn never_moves_a_linked_old_folder() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("myagents_files")).unwrap();
        assert_eq!(
            move_legacy_files_dir(dir.path()).unwrap(),
            MoveOutcome::Nothing
        );
        assert!(!dir.path().join("agenteam_files").exists());
    }

    #[test]
    fn maps_old_relative_paths_to_the_new_folder() {
        let moved =
            |relative: &str| moved_workspace_files_relative(relative).map(std::path::PathBuf::from);
        let expected = Path::new("agenteam_files")
            .join("generated_images")
            .join("a.png");
        assert_eq!(
            moved("myagents_files/generated_images/a.png"),
            Some(expected.clone())
        );
        assert_eq!(
            moved_workspace_files_relative("myagents_files/generated_images/a.png").as_deref(),
            Some(expected.to_string_lossy().as_ref()),
            "one separator style"
        );
        assert_eq!(
            moved("./myagents_files/x"),
            Some(Path::new("agenteam_files").join("x"))
        );
        assert_eq!(
            moved_workspace_files_relative("docs/myagents_files/x"),
            None
        );
        assert_eq!(moved_workspace_files_relative("agenteam_files/x"), None);
    }
}
