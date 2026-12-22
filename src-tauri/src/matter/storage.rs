use super::*;
use crate::durable_journal::{recover_and_read, DurableRecordJournal};
use crate::task::write_atomic_text;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

const LIMIT: usize = 4 * 1024 * 1024;
const ID: &str = "matters";

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    pub sequence: u64,
    pub records: BTreeMap<String, MatterRecord>,
    pub archived: BTreeSet<String>,
    #[serde(default)]
    pub suppressed_goals: BTreeSet<(String, String)>,
    pub suppressed_sources: BTreeSet<(String, String)>,
    pub retirements: BTreeMap<String, BTreeMap<String, u64>>,
}

#[derive(Serialize, Deserialize)]
struct Event {
    sequence: u64,
    changes: Vec<Change>,
}

#[derive(Serialize, Deserialize)]
pub(super) enum Change {
    Save(Box<MatterRecord>),
    Suppress(String, String, String),
    Archive(String),
    Retired(String),
}

impl Snapshot {
    fn apply(&mut self, event: Event) {
        self.sequence = event.sequence;
        for change in event.changes {
            match change {
                Change::Save(row) => {
                    if row.status == Status::Delivered && !row.watcher_generations.is_empty() {
                        self.retirements
                            .insert(row.id.clone(), row.watcher_generations.clone());
                    }
                    self.records.insert(row.id.clone(), *row);
                }
                Change::Suppress(id, session, turn) => {
                    if let Some(row) = self.records.remove(&id) {
                        if let Some(goal) = row.source_anchor.goal_id {
                            self.suppressed_goals.insert((session.clone(), goal));
                        }
                    }
                    self.suppressed_sources.insert((session, turn));
                }
                Change::Archive(id) => {
                    if let Some(row) = self.records.remove(&id) {
                        if !row.watcher_generations.is_empty() {
                            self.retirements.insert(id.clone(), row.watcher_generations);
                        }
                    }
                    self.archived.insert(id);
                }
                Change::Retired(id) => {
                    self.retirements.remove(&id);
                }
            }
        }
    }
}

pub(super) struct State {
    dir: PathBuf,
    pub snapshot: Snapshot,
    journal: Option<DurableRecordJournal<Event>>,
}

impl State {
    pub fn open(root: &Path) -> Result<Self, String> {
        let dir = root.join(ID);
        fs::create_dir_all(dir.join("archive")).map_err(err)?;
        let path = dir.join("snapshot.json");
        let mut snapshot = match fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<Snapshot>(&bytes).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Snapshot::default(),
            Err(e) => return Err(err(e)),
        };
        let wal = dir.join("wal.jsonl");
        for entry in recover_and_read::<Event>(&wal, ID, 1, LIMIT)? {
            if entry.event.sequence <= snapshot.sequence {
                continue;
            }
            if entry.event.sequence != snapshot.sequence + 1 {
                return Err("Matter journal gap".into());
            }
            snapshot.apply(entry.event);
        }
        let journal = DurableRecordJournal::open(wal, ID, 1, LIMIT)?;
        Ok(Self {
            dir,
            snapshot,
            journal: Some(journal),
        })
    }

    pub fn get(&self, id: &str) -> Result<MatterRecord, String> {
        if let Some(row) = self.snapshot.records.get(id) {
            return Ok(row.clone());
        }
        if !self.snapshot.archived.contains(id) || uuid::Uuid::parse_str(id).is_err() {
            return Err("Matter not found".into());
        }
        let bytes = fs::read(self.dir.join("archive").join(format!("{id}.json"))).map_err(err)?;
        let row: MatterRecord = serde_json::from_slice(&bytes).map_err(err)?;
        if row.id != id || row.status != Status::Archived {
            return Err("Archive mismatch".into());
        }
        Ok(row)
    }

    pub fn save(&mut self, row: &MatterRecord) -> Result<(), String> {
        if row.status == Status::Archived {
            // Publish immutable content before making the cold index visible.
            let path = self.dir.join("archive").join(format!("{}.json", row.id));
            write_atomic_text(&path, &serde_json::to_string(row).map_err(err)?)?;
            self.commit(vec![Change::Archive(row.id.clone())])
        } else {
            self.commit(vec![Change::Save(Box::new(row.clone()))])
        }
    }

    pub fn commit(&mut self, changes: Vec<Change>) -> Result<(), String> {
        let event = Event {
            sequence: self.snapshot.sequence + 1,
            changes,
        };
        if serde_json::to_vec(&event).map_err(err)?.len() > LIMIT - 1024 {
            return Err("Matter change too large".into());
        }
        // A failed append can leave an ambiguous tail. Fence this writer until
        // recovery rather than appending more events behind it.
        let mut writer = self.journal.take().ok_or("Matter journal needs recovery")?;
        let entry = writer.append(now(), 0, event)?;
        self.journal = Some(writer);
        self.snapshot.apply(entry.event);
        // The journal is the commit point. A failed checkpoint never turns a
        // successful claim into a client retry or truncates uncheckpointed data.
        if let Err(error) = self.checkpoint(entry.seq) {
            crate::ulog_warn!("[matter] checkpoint deferred: {}", error);
        }
        Ok(())
    }

    fn checkpoint(&mut self, seq: u64) -> Result<(), String> {
        write_atomic_text(
            &self.dir.join("snapshot.json"),
            &serde_json::to_string(&self.snapshot).map_err(err)?,
        )?;
        if seq >= 128 {
            let wal = self.dir.join("wal.jsonl");
            self.journal = None;
            let result = write_atomic_text(&wal, "");
            self.journal = Some(DurableRecordJournal::open(wal, ID, 1, LIMIT)?);
            result?;
        }
        Ok(())
    }
}
