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
pub enum WorktreeOwner {
    #[serde(rename = "task_id")]
    Task(String),
    #[serde(rename = "dispatch_job_id")]
    DispatchJob(String),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Lease {
    #[serde(flatten)]
    pub owner_id: WorktreeOwner,
    pub lease_id: String,
    pub repo_root: PathBuf,
    pub worktree_path: PathBuf,
    pub branch: String,
    pub created_at: SystemTime,
}

#[derive(Debug, Default, Serialize)]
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

/// Opt in per task, never inferred from the workspace or its hosting provider.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Isolation {
    pub repo_root: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_prefix: Option<String>,
}

impl Isolation {
    pub fn validate(&self) -> Result<()> {
        let prefix = self.branch_prefix.as_deref().unwrap_or("task");
        let base = self.base_ref.as_deref().unwrap_or("HEAD");
        if !self.repo_root.is_absolute()
            || self
                .repo_root
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            || !valid_name(prefix)
            || prefix.len() > 64
            || !valid_name(base)
        {
            return Err(Error::InvalidInput);
        }
        Ok(())
    }

    /// The first dispatch creates a branch. Later ticks reuse that exact checkout.
    /// A fresh generation gets a new suffix because release preserves branches.
    pub fn checkout(&self, task_id: &str) -> Result<Lease> {
        self.validate()?;
        {
            let registry = Registry::open(&self.repo_root)?;
            if let Some(current) = registry
                .leases
                .iter()
                .find(|l| matches!(&l.owner_id,WorktreeOwner::Task(id) if id==task_id))
            {
                if !registry.owns(current, &registry.trees()?)? {
                    return Err(Error::OwnershipChanged);
                }
                return Ok(current.clone());
            }
        }
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let directory = format!("agenteam-{suffix}");
        let branch = format!(
            "{}/{suffix}",
            self.branch_prefix.as_deref().unwrap_or("task")
        );
        prepare(
            &self.repo_root,
            task_id,
            &directory,
            &branch,
            self.base_ref.as_deref().unwrap_or("HEAD"),
        )
    }

    pub fn finish(&self, task_id: &str) -> Result<()> {
        self.validate()?;
        if let Some(lease) = list(&self.repo_root)?
            .into_iter()
            .find(|l| l.task_id == task_id)
        {
            release(&self.repo_root, &lease, false)?;
        }
        Ok(())
    }
}

/// Only forget a missing checkout. An existing path with an unreadable marker
/// or changed owner must be inspected manually. Never delete files or refs here.
pub fn prune_stale(repo: &Path, lease: &Lease) -> Result<()> {
    let mut registry = Registry::open(repo)?;
    let index = registry
        .leases
        .iter()
        .position(|l| l == lease)
        .ok_or(Error::UnknownLease)?;
    if lease.repo_root != registry.root
        || uuid::Uuid::parse_str(&lease.lease_id).is_err()
        || lease.worktree_path.parent() != registry.root.parent()
    {
        return Err(Error::OwnershipChanged);
    }
    match fs::symlink_metadata(&lease.worktree_path) {
        Ok(_) => return Err(Error::TaskBusy),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    if registry
        .trees()?
        .iter()
        .any(|tree| tree.path == lease.worktree_path && tree.locked)
    {
        return Err(Error::PathBusy);
    }
    registry.leases.remove(index);
    registry.save()?;
    git(&registry.root, &["worktree", "prune"])?;
    Ok(())
}

/// Use a fresh branch and a single safe sibling name (not a caller-provided path).
pub fn prepare(
    repo: &Path,
    task_id: &str,
    directory: &str,
    branch: &str,
    baseline: &str,
) -> Result<Lease> {
    prepare_owned(
        repo,
        WorktreeOwner::Task(task_id.into()),
        directory,
        branch,
        baseline,
    )
}

pub fn prepare_dispatch(repo: &Path, id: &str) -> Result<Lease> {
    let suffix = uuid::Uuid::new_v4().simple();
    prepare_owned(
        repo,
        WorktreeOwner::DispatchJob(id.into()),
        &format!("agenteam-{suffix}"),
        &format!("dispatch/{suffix}"),
        "HEAD",
    )
}

fn prepare_owned(
    repo: &Path,
    owner_id: WorktreeOwner,
    directory: &str,
    branch: &str,
    baseline: &str,
) -> Result<Lease> {
    let (WorktreeOwner::Task(id) | WorktreeOwner::DispatchJob(id)) = &owner_id;
    if id.trim().is_empty()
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
    if registry.leases.iter().any(|l| l.owner_id == owner_id) {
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
        owner_id,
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

// The task management API must never offer a dispatch checkout for force removal.
#[derive(Debug, Serialize)]
#[serde(transparent)]
pub struct TaskLease {
    #[serde(skip)]
    pub task_id: String,
    lease: Lease,
}
impl std::ops::Deref for TaskLease {
    type Target = Lease;
    fn deref(&self) -> &Lease {
        &self.lease
    }
}
impl PartialEq<Lease> for TaskLease {
    fn eq(&self, other: &Lease) -> bool {
        self.lease == *other
    }
}
pub fn list(repo: &Path) -> Result<Vec<TaskLease>> {
    Ok(Registry::open(repo)?
        .leases
        .into_iter()
        .filter_map(|lease| {
            let WorktreeOwner::Task(id) = &lease.owner_id else {
                return None;
            };
            Some(TaskLease {
                task_id: id.clone(),
                lease,
            })
        })
        .collect())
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
pub(crate) fn verify_dispatch(lease: &Lease, id: &str) -> Result<()> {
    let registry = Registry::open(&lease.repo_root)?;
    if !matches!(&lease.owner_id,WorktreeOwner::DispatchJob(key) if key==id)
        || !registry.leases.contains(lease)
        || !registry.owns(lease, &registry.trees()?)?
    {
        return Err(Error::OwnershipChanged);
    }
    Ok(())
}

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
    if matches!(lease.owner_id, WorktreeOwner::DispatchJob(_)) && force {
        return Err(Error::InvalidInput);
    }
    if !force {
        // The main checkout is the integration target. Never count the leased branch itself.
        if !git(
            path,
            &[
                "rev-list",
                "--max-count=1",
                "HEAD",
                "--not",
                git(&registry.root, &["rev-parse", "HEAD"])?.trim(),
            ],
        )?
        .is_empty()
        {
            return Err(Error::Dirty);
        }
        let status = git(
            path,
            &[
                "status",
                "--porcelain=v1",
                "--ignored",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
            ],
        )?;
        for entry in status.split_terminator('\0') {
            let Some(file) = entry.strip_prefix("!! ") else {
                return Err(Error::Dirty);
            };
            let leaf = file
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase();
            if leaf.starts_with(".env")
                || leaf.ends_with(".pem")
                || leaf.ends_with(".key")
                || !file
                    .split('/')
                    .any(|part| matches!(part, "target" | "node_modules" | ".cache" | "dist"))
            {
                return Err(Error::Dirty);
            }
        }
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
pub(crate) mod tests {
    use super::*;
    use tempfile::TempDir;

    pub(crate) fn repo() -> Result<TempDir> {
        let tmp = tempfile::tempdir()?;
        assert!(tmp.path().starts_with(std::env::temp_dir()));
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
    fn isolated_tasks_use_separate_checkouts_and_resume_only_their_lease() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let spec = Isolation {
            repo_root: root.clone(),
            base_ref: Some("origin/main".into()),
            branch_prefix: Some("feature".into()),
        };
        let (a, b) = std::thread::scope(|scope| {
            let first = scope.spawn(|| spec.checkout("one"));
            let second = spec.checkout("two");
            (first.join().unwrap(), second)
        });
        let (a, b) = (a?, b?);
        assert_ne!(a.worktree_path, b.worktree_path);
        assert!(a.branch.starts_with("feature/"));
        assert_eq!(spec.checkout("one")?, a);
        fs::write(a.worktree_path.join("draft"), "keep")?;
        assert!(!b.worktree_path.join("draft").exists() && !root.join("draft").exists());
        assert!(matches!(prune_stale(&root, &a), Err(Error::TaskBusy)));
        assert!(matches!(spec.finish("one"), Err(Error::Dirty)));
        assert_eq!(fs::read_to_string(a.worktree_path.join("draft"))?, "keep");
        spec.finish("two")?;
        assert!(!b.worktree_path.exists());
        Ok(())
    }

    #[test]
    fn missing_only_prune_never_deletes_replacements() -> Result<()> {
        let tmp = repo()?;
        let root = tmp.path().join("repo");
        let lease = prepare(&root, "one", "tree", "topic", "HEAD")?;
        let marker = Registry::open(&root)?.marker(&lease.worktree_path)?;
        fs::write(marker, uuid::Uuid::new_v4().to_string())?;
        assert!(matches!(
            release(&root, &lease, true),
            Err(Error::OwnershipChanged)
        ));
        assert!(prune_stale(&root, &lease).is_err());
        assert!(lease.worktree_path.is_dir());
        git(
            &root,
            &["worktree", "remove", path_str(&lease.worktree_path)?],
        )?;
        let orphan = prepare(&root, "gone", "orphan", "missing", "HEAD")?;
        fs::remove_dir_all(&orphan.worktree_path)?;
        prune_stale(&root, &orphan)?;
        assert!(!Registry::open(&root)?
            .trees()?
            .iter()
            .any(|t| t.path == orphan.worktree_path));
        git(&root, &["rev-parse", "--verify", "refs/heads/missing"])?;
        let mut forged = lease.clone();
        forged.lease_id = uuid::Uuid::new_v4().to_string();
        assert!(prune_stale(&root, &forged).is_err());
        prune_stale(&root, &lease)?;
        assert!(list(&root)?.is_empty());
        Ok(())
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
        git(&root, &["show-ref", "--verify", "refs/heads/task/one"])?;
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
        assert_eq!(fs::read_to_string(path.join("untracked"))?, "important");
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
        let nested = lease.worktree_path.join("src");
        fs::create_dir(&nested)?;
        let link = nested.join("node_modules");
        #[cfg(windows)]
        {
            let status = crate::process_cmd::new("cmd.exe")
                .current_dir(&nested)
                .args([
                    "/d",
                    "/c",
                    "mklink",
                    "/J",
                    "node_modules",
                    r"..\..\repo\node_modules",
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
#[test]
fn dispatch_ignored() -> Result<()> {
    let tmp = tests::repo()?;
    let repo = tmp.path().join("repo");
    let l = prepare_dispatch(&repo, "job")?;
    fs::write(l.worktree_path.join(".env"), "secret")?;
    fs::write(repo.join(".git/info/exclude"), ".env\n")?;
    assert!(matches!(release(&repo, &l, false), Err(Error::Dirty)));
    assert!(l.worktree_path.join(".env").exists());
    Ok(())
}

#[test]
fn dispatch_unique_commit() -> Result<()> {
    let tmp = tests::repo()?;
    let root = tmp.path().join("repo");
    let l = prepare_dispatch(&root, "job")?;
    assert!(list(&root)?.is_empty());
    verify_dispatch(&l, "job")?;
    git(&l.worktree_path, &["commit", "--allow-empty", "-m", "new"])?;
    assert!(matches!(release(&root, &l, false), Err(Error::Dirty)));
    assert!(l.worktree_path.is_dir());
    Ok(())
}
