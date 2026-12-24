use super::*;

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Job {
    pub id: String,
    pub prompt: String,
    pub depends_on: Vec<String>,
    pub role: String,
    pub employee: Option<String>,
    pub continuity: Option<String>,
    pub quality: u8,
    pub review: bool,
    pub author_family: Option<String>,
    pub write: bool,
    pub heavy: bool,
    pub browser: bool,
    pub peak_bytes: u64,
    pub turns: u32,
}
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
pub(super) enum State {
    Waiting,
    Running,
    Done,
    Failed,
    Cancelled,
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Item {
    pub team: String,
    pub root: String,
    pub job: Job,
    pub state: State,
    pub assignment: Option<Assignment>,
    pub created: i64,
    #[serde(default)]
    pub settled: Option<i64>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Queue {
    #[serde(default)]
    pub legacy: Option<BTreeSet<String>>,
    #[serde(default)]
    pub teams: BTreeMap<String, Team>,
    #[serde(default)]
    pub pinned: BTreeSet<String>,
    #[serde(default)]
    pub retained: BTreeSet<String>,
    #[serde(default)]
    pub trees: BTreeMap<String, crate::task_worktree::Lease>,
    #[serde(default)]
    pub refunded: BTreeSet<String>,
    #[serde(default)]
    pub budgets: BTreeMap<String, Budget>,
    #[serde(default)]
    pub borrowed: BTreeMap<String, Borrow>,
    pub paused: bool,
    pub items: Vec<Item>,
    pub policy: Policy,
    pub health: BTreeMap<String, Health>,
    pub low: BTreeSet<PathBuf>,
    pub offline_until: i64,
}
impl Queue {
    pub fn load(path: &Path) -> Result<Self, String> {
        match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn save(&self, path: &Path) -> Result<(), String> {
        crate::task::write_atomic_text(
            path,
            &serde_json::to_string(self).map_err(|e| e.to_string())?,
        )
    }
    pub fn add(&mut self, team: &str, root: &str, jobs: Vec<Job>) -> Result<(), String> {
        if !(1..=8).contains(&jobs.len()) {
            return Err("Wave must contain 1–8 jobs".into());
        }
        let mut known: BTreeSet<_> = self
            .items
            .iter()
            .filter(|i| i.team == team && i.root == root)
            .map(|i| i.job.id.clone())
            .collect();
        let mut pending = jobs.clone();
        while !pending.is_empty() {
            let pos = pending
                .iter()
                .position(|j| j.depends_on.iter().all(|d| known.contains(d)))
                .ok_or("Missing or cyclic dependency")?;
            let j = pending.remove(pos);
            if j.id.trim().is_empty() || j.prompt.trim().is_empty() || !known.insert(j.id) {
                return Err("Empty or duplicate job".into());
            }
        }
        self.items.extend(jobs.into_iter().map(|job| Item {
            team: team.into(),
            root: root.into(),
            job,
            state: State::Waiting,
            assignment: None,
            created: now(),
            settled: None,
        }));
        Ok(())
    }
    pub fn runnable(&self, n: usize) -> bool {
        let i = &self.items[n];
        !self.paused
            && self.enabled(&i.team)
            && i.state == State::Waiting
            && i.job.depends_on.iter().all(|id| {
                self.items.iter().any(|d| {
                    d.team == i.team
                        && d.root == i.root
                        && d.job.id == *id
                        && d.state == State::Done
                })
            })
    }
}
