//! Opt-in isolation for coding tasks in a trusted local Git repository.
//! No startup hooks. The caller selects a sibling directory by a single name.
//! Only release explicitly owned trees; never discard the branch or auto-reap orphans.

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
    time::SystemTime,
};

#[derive(Debug, Serialize)]
pub enum Error {
    NotRepository,
    InvalidInput,
    TaskBusy,
    BranchBusy,
    PathBusy,
    UnknownLease,
    OwnershipChanged,
    Dirty,
    Git(String),
    Storage(String),
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Self::Storage(e.to_string())
    }
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Lease {
    pub task_id: String,
    pub lease_id: String,
    pub repo_root: PathBuf,
    pub worktree_path: PathBuf,
    pub branch: String,
    pub created_at: SystemTime,
}

#[derive(Debug, Default)]
pub struct Reconciliation {
    pub stale: Vec<Lease>,
    /// Includes manually managed trees. Advisory only, never permission to remove.
    pub unleased: Vec<PathBuf>,
}

struct Tree {
    path: PathBuf,
    branch: Option<String>,
    locked: bool,
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let mut cmd = crate::process_cmd::new("git");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_NAMESPACE",
    ] {
        cmd.env_remove(key);
    }
    let output = cmd
        .current_dir(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()?;
    if !output.status.success() {
        return Err(Error::Git(
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    String::from_utf8(output.stdout).map_err(|_| Error::InvalidInput)
}

fn path_str(path: &Path) -> Result<&str> {
    path.to_str().ok_or(Error::InvalidInput)
}

fn valid_name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with(['-', '.', '/'])
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
}

fn valid_leaf(s: &str) -> bool {
    if !valid_name(s) || s.contains('/') || s.ends_with('.') {
        return false;
    }
    let stem = s.split('.').next().unwrap_or_default().to_ascii_uppercase();
    !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

// Never follow a directory link, even when nested inside an ignored build directory.
#[cfg(windows)]
fn disconnect_links(root: &Path) -> Result<()> {
    for entry in fs::read_dir(root)? {
        let path = entry?.path();
        let meta = fs::symlink_metadata(&path)?;
        if linked(&meta) {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x10 != 0 {
                fs::remove_dir(path)?;
            }
            // Git unlinks file symlinks itself.
        } else if meta.is_dir() {
            disconnect_links(&path)?;
        }
    }
    Ok(())
}

struct Registry {
    root: PathBuf,
    file: PathBuf,
    leases: Vec<Lease>,
    _lock: File,
}

impl Registry {
    fn open(repo: &Path) -> Result<Self> {
        if !repo.is_dir() {
            return Err(Error::NotRepository);
        }
        let top = git(repo, &["rev-parse", "--show-toplevel"]).map_err(|e| match e {
            Error::Git(_) => Error::NotRepository,
            other => other,
        })?;
        let root = PathBuf::from(top.trim_end_matches(['\r', '\n']));
        if !root.is_absolute() || root.canonicalize()? != repo.canonicalize()? {
            return Err(Error::NotRepository);
        }
        let common = git(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?;
        let dir = PathBuf::from(common.trim_end_matches(['\r', '\n']));
        if dir != root.join(".git") {
            return Err(Error::NotRepository);
        }
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("agenteam-worktrees.lock"))?;
        fs4::FileExt::lock_exclusive(&lock)?;
        let file = dir.join("agenteam-worktrees.json");
        let leases = match fs::read(&file) {
            Ok(data) => serde_json::from_slice(&data).map_err(|e| Error::Storage(e.to_string()))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            root,
            file,
            leases,
            _lock: lock,
        })
    }

    fn save(&self) -> Result<()> {
        let temp = tempfile::NamedTempFile::new_in(self.file.parent().ok_or(Error::InvalidInput)?)?;
        serde_json::to_writer(temp.as_file(), &self.leases)
            .map_err(|e| Error::Storage(e.to_string()))?;
        temp.as_file().sync_all()?;
        temp.persist(&self.file)
            .map_err(|e| Error::Storage(e.to_string()))?;
        Ok(())
    }

    fn trees(&self) -> Result<Vec<Tree>> {
        let raw = git(&self.root, &["worktree", "list", "--porcelain", "-z"])?;
        let mut trees = Vec::new();
        for record in raw.split("\0\0").filter(|r| !r.is_empty()) {
            let mut parts = record.split('\0');
            let path = parts
                .next()
                .and_then(|s| s.strip_prefix("worktree "))
                .ok_or(Error::OwnershipChanged)?;
            let branch = parts
                .find_map(|s| s.strip_prefix("branch refs/heads/"))
                .map(str::to_owned);
            trees.push(Tree {
                locked: record
                    .split('\0')
                    .any(|s| s == "locked" || s.starts_with("locked ")),
                path: path.into(),
                branch,
            });
        }
        if trees.is_empty() {
            return Err(Error::OwnershipChanged);
        }
        Ok(trees)
    }

    fn marker(&self, path: &Path) -> Result<PathBuf> {
        let id = git(path, &["rev-parse", "--absolute-git-dir"])?;
        let admin = Path::new(id.trim_end_matches(['\r', '\n']));
        if admin.parent() != self.file.parent().map(|p| p.join("worktrees")).as_deref()
            || linked(&fs::symlink_metadata(admin)?)
            || Path::new(fs::read_to_string(admin.join("gitdir"))?.trim_end_matches(['\r', '\n']))
                != path.join(".git")
        {
            return Err(Error::OwnershipChanged);
        }
        Ok(admin.join("agenteam-lease"))
    }

    fn owns(&self, lease: &Lease, trees: &[Tree]) -> Result<bool> {
        let path = &lease.worktree_path;
        if lease.repo_root != self.root
            || path.parent() != self.root.parent()
            || !path
                .file_name()
                .and_then(|v| v.to_str())
                .is_some_and(valid_leaf)
            || !trees
                .iter()
                .skip(1)
                .any(|t| t.path == *path && t.branch.as_ref() == Some(&lease.branch))
        {
            return Ok(false);
        }
        let meta = match fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        if linked(&meta) || !meta.is_dir() || !path.join(".git").is_file() {
            return Ok(false);
        }
        let marker = match self.marker(path) {
            Ok(marker) => marker,
            Err(Error::OwnershipChanged | Error::Git(_)) => return Ok(false),
            Err(e) => return Err(e),
        };
        match fs::read_to_string(marker) {
            Ok(id) => Ok(id == lease.lease_id),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }
}

/// Use a fresh branch and a single safe sibling name (not a caller-provided path).
pub fn prepare(
    repo: &Path,
    task_id: &str,
    directory: &str,
    branch: &str,
    baseline: &str,
) -> Result<Lease> {
    if task_id.trim().is_empty()
        || !valid_leaf(directory)
        || !valid_name(branch)
        || !valid_name(baseline)
        || branch == "HEAD"
    {
        return Err(Error::InvalidInput);
    }
    let mut registry = Registry::open(repo)?;
    let root = &registry.root;
    for name in [branch, baseline] {
        if name == "HEAD" {
            continue;
        }
        git(root, &["check-ref-format", "--branch", name]).map_err(|_| Error::InvalidInput)?;
    }
    let path = root.parent().ok_or(Error::InvalidInput)?.join(directory);
    let trees = registry.trees()?;
    if registry.leases.iter().any(|l| l.task_id == task_id) {
        return Err(Error::TaskBusy);
    }
    if registry
        .leases
        .iter()
        .any(|l| l.branch.eq_ignore_ascii_case(branch))
        || trees.iter().any(|t| {
            t.branch
                .as_deref()
                .is_some_and(|b| b.eq_ignore_ascii_case(branch))
        })
        || !git(root, &["branch", "--list", "--format=%(refname)", branch])?.is_empty()
    {
        return Err(Error::BranchBusy);
    }
    if registry.leases.iter().any(|l| l.worktree_path == path)
        || trees.iter().any(|t| t.path == path)
        || path.try_exists()?
        || path.is_symlink()
    {
        return Err(Error::PathBusy);
    }
    let commit = git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{baseline}^{{commit}}"),
        ],
    )?;
    let target = path_str(&path)?;
    git(
        root,
        &["worktree", "add", "-b", branch, "--", target, commit.trim()],
    )?;
    let lease = Lease {
        lease_id: uuid::Uuid::new_v4().to_string(),
        task_id: task_id.into(),
        repo_root: root.clone(),
        worktree_path: path,
        branch: branch.into(),
        created_at: SystemTime::now(),
    };
    let marker = registry.marker(&lease.worktree_path)?;
    use std::io::Write;
    File::create_new(marker)?.write_all(lease.lease_id.as_bytes())?;
    registry.leases.push(lease.clone());
    // A failed persist leaves a discoverable unmanaged tree, never force-delete user data.
    registry.save()?;
    Ok(lease)
}

pub fn list(repo: &Path) -> Result<Vec<Lease>> {
    Ok(Registry::open(repo)?.leases)
}

pub fn reconcile(repo: &Path) -> Result<Reconciliation> {
    let registry = Registry::open(repo)?;
    let trees = registry.trees()?;
    let mut result = Reconciliation::default();
    let mut owned = std::collections::HashSet::new();
    for lease in &registry.leases {
        if !registry.owns(lease, &trees)? {
            result.stale.push(lease.clone());
        } else {
            owned.insert(&lease.worktree_path);
        }
    }
    for tree in trees.into_iter().skip(1) {
        if tree.path.is_dir() && !owned.contains(&tree.path) {
            result.unleased.push(tree.path);
        }
    }
    Ok(result)
}

/// The exact lease is required so delayed cleanup cannot remove a newer checkout.
pub fn release(repo: &Path, lease: &Lease, force: bool) -> Result<()> {
    let mut registry = Registry::open(repo)?;
    let index = registry
        .leases
        .iter()
        .position(|l| l == lease)
        .ok_or(Error::UnknownLease)?;
    let trees = registry.trees()?;
    if trees
        .iter()
        .any(|t| t.path == lease.worktree_path && t.locked)
    {
        return Err(Error::PathBusy);
    }
    if !registry.owns(lease, &trees)? {
        return Err(Error::OwnershipChanged);
    }
    let path = &lease.worktree_path;
    if !force
        && !git(
            path,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
            ],
        )?
        .is_empty()
    {
        return Err(Error::Dirty);
    }
    #[cfg(windows)]
    disconnect_links(path)?;
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", path_str(path)?]);
    git(&registry.root, &args)?;
    registry.leases.remove(index);
    registry.save()?;
    git(&registry.root, &["worktree", "prune"])?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn repo() -> Result<TempDir> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("repo");
        fs::create_dir(&root)?;
        git(&root, &["init", "-b", "main"])?;
        git(&root, &["config", "user.name", "Task test"])?;
        git(&root, &["config", "user.email", "task@example.invalid"])?;
        git(&root, &["config", "commit.gpgsign", "false"])?;
        fs::write(root.join(".gitignore"), "node_modules\n")?;
        git(&root, &["add", ".gitignore"])?;
        git(&root, &["commit", "-m", "base"])?;
        git(&root, &["update-ref", "refs/remotes/origin/main", "HEAD"])?;
        Ok(tmp)
    }

    #[test]
    fn round_trip() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let lease = prepare(&root, "one", "tree", "task/one", "origin/main")?;
        assert_eq!(list(&root)?, vec![lease.clone()]);
        assert_eq!(
            git(&lease.worktree_path, &["rev-parse", "HEAD"])?,
            git(&root, &["rev-parse", "origin/main"])?
        );
        assert!(reconcile(&root)?.stale.is_empty());
        release(&root, &lease, false)?;
        assert!(!lease.worktree_path.exists());
        assert!(list(&root)?.is_empty());
        assert_eq!(Registry::open(&root)?.trees()?.len(), 1);
        assert!(matches!(
            release(&root, &lease, true),
            Err(Error::UnknownLease)
        ));
        Ok(())
    }

    #[test]
    fn concurrent_branch_conflict() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let (first, second) = std::thread::scope(|scope| {
            let other = scope.spawn(|| prepare(&root, "one", "tree", "topic", "HEAD"));
            let second = prepare(&root, "two", "other", "topic", "HEAD");
            (other.join(), second)
        });
        assert!(matches!(
            (first, second),
            (Ok(Ok(_)), Err(Error::BranchBusy)) | (Ok(Err(Error::BranchBusy)), Ok(_))
        ));
        assert_eq!(list(&root)?.len(), 1);
        Ok(())
    }

    #[test]
    fn conflicts_and_unmanaged_trees() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        prepare(&root, "one", "tree", "topic", "HEAD")?;
        assert!(matches!(
            prepare(&root, "two", "tree", "other", "HEAD"),
            Err(Error::PathBusy)
        ));
        assert!(matches!(
            prepare(&root, "one", "elsewhere", "other", "HEAD"),
            Err(Error::TaskBusy)
        ));
        let manual = tmp.path().join("manual");
        git(
            &root,
            &["worktree", "add", "-b", "human", path_str(&manual)?, "HEAD"],
        )?;
        assert!(matches!(
            prepare(&root, "two", "manual", "other", "HEAD"),
            Err(Error::PathBusy)
        ));
        assert!(matches!(
            prepare(&root, "two", "other", "human", "HEAD"),
            Err(Error::BranchBusy)
        ));
        assert_eq!(reconcile(&root)?.unleased.len(), 1);
        Ok(())
    }

    #[test]
    fn invalid_requests_do_not_create_trees() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        assert!(matches!(
            prepare(tmp.path(), "a", "tree", "topic", "HEAD"),
            Err(Error::NotRepository)
        ));
        for name in [
            "--force", "../x", "x;echo", "x\\y", "-b", "@{-1}", "foo..bar", "x:stream", "",
        ] {
            assert!(matches!(
                prepare(&root, "a", name, "topic", "HEAD"),
                Err(Error::InvalidInput)
            ));
            assert!(matches!(
                prepare(&root, "a", "tree", name, "HEAD"),
                Err(Error::InvalidInput)
            ));
            assert!(matches!(
                prepare(&root, "a", "tree", "topic", name),
                Err(Error::InvalidInput)
            ));
        }
        for name in ["bad.lock", "topic//test", "HEAD"] {
            assert!(matches!(
                prepare(&root, "a", "tree", name, "HEAD"),
                Err(Error::InvalidInput)
            ));
        }
        assert!(list(&root)?.is_empty());
        Ok(())
    }

    #[test]
    fn dirty_requires_force() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let lease = prepare(&root, "one", "tree", "topic", "HEAD")?;
        let path = &lease.worktree_path;
        fs::write(path.join("untracked"), "important")?;
        assert!(matches!(release(&root, &lease, false), Err(Error::Dirty)));
        fs::remove_file(path.join("untracked"))?;
        fs::write(path.join(".gitignore"), "modified")?;
        assert!(matches!(release(&root, &lease, false), Err(Error::Dirty)));
        assert_eq!(list(&root)?.len(), 1);
        release(&root, &lease, true)?;
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn missing_and_replaced_checkout_never_reaped() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let lease = prepare(&root, "one", "tree", "topic", "HEAD")?;
        git(
            &root,
            &["worktree", "remove", path_str(&lease.worktree_path)?],
        )?;
        assert_eq!(reconcile(&root)?.stale, vec![lease.clone()]);
        assert!(matches!(
            prepare(&root, "two", "tree", "other", "HEAD"),
            Err(Error::PathBusy)
        ));
        git(
            &root,
            &["worktree", "add", path_str(&lease.worktree_path)?, "topic"],
        )?;
        assert!(matches!(
            release(&root, &lease, true),
            Err(Error::OwnershipChanged)
        ));
        assert!(lease.worktree_path.is_dir());
        assert_eq!(reconcile(&root)?.unleased.len(), 1);
        Ok(())
    }

    #[test]
    fn shared_dependencies_survive_release() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let lease = prepare(&root, "one", "tree", "topic", "HEAD")?;
        let shared = root.join("node_modules");
        fs::create_dir(&shared)?;
        fs::write(shared.join("sentinel"), "safe")?;
        let link = lease.worktree_path.join("node_modules");
        #[cfg(windows)]
        {
            let status = crate::process_cmd::new("cmd.exe")
                .current_dir(&lease.worktree_path)
                .args([
                    "/d",
                    "/c",
                    "mklink",
                    "/J",
                    "node_modules",
                    r"..\repo\node_modules",
                ])
                .output()?;
            assert!(status.status.success());
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&shared, &link)?;
        assert!(linked(&fs::symlink_metadata(&link)?));
        git(
            &root,
            &["worktree", "lock", path_str(&lease.worktree_path)?],
        )?;
        assert!(matches!(release(&root, &lease, true), Err(Error::PathBusy)));
        assert!(link.join("sentinel").is_file());
        git(
            &root,
            &["worktree", "unlock", path_str(&lease.worktree_path)?],
        )?;
        release(&root, &lease, false)?;
        assert_eq!(fs::read_to_string(shared.join("sentinel"))?, "safe");
        Ok(())
    }
}
