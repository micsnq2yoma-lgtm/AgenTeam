use super::*;

const BUNDLES: [&str; 2] = [
    include_str!("../../sensors/record/agenteam-plugin.json"),
    include_str!("../../sensors/plaud/agenteam-plugin.json"),
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    id: String,
    version: String,
    facets: Vec<String>,
    permissions: Vec<String>,
    sensor: Sensor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sensor {
    runtime: String,
    feeds: Vec<Feed>,
    reads_memory: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Feed {
    pub id: String,
    kind: String,
    pub default_admission: String,
    pub max_bytes: usize,
    pub max_items: usize,
}

// Installation identity comes from the executable, never the JSON or a path.
fn register(installs: &[(usize, &str)]) -> StoreResult<Vec<Feed>> {
    let mut feeds = Vec::new();
    for &(slot, bytes) in installs {
        if BUNDLES.get(slot).copied() != Some(bytes) {
            return Err(KbInvalidInput);
        }
        let mut m: Manifest = serde_json::from_str(bytes).map_err(|_| KbInvalidInput)?;
        let f = m.sensor.feeds.pop().ok_or(KbInvalidInput)?;
        if !m.sensor.feeds.is_empty()
            || m.version != "1.0.0"
            || m.facets != ["sensor"]
            || m.sensor.runtime != "builtin"
            || m.sensor.reads_memory
            || m.id != format!("agenteam.{}", f.id)
            || m.permissions != [format!("{}.read", f.id)]
            || (f.id.as_str(), f.kind.as_str())
                != [(RECORD_FEED, "record"), ("plaud", "meeting")][slot]
            || !matches!(f.default_admission.as_str(), "auto" | "inbox")
            || !(1..=MAX_PROJECTED_CONTENT_BYTES).contains(&f.max_bytes)
            || !(1..=10000).contains(&f.max_items)
            || feeds.iter().any(|old: &Feed| old.id == f.id)
        {
            return Err(KbInvalidInput);
        }
        feeds.push(f);
    }
    Ok(feeds)
}

pub(super) fn registry() -> StoreResult<Vec<Feed>> {
    register(&[(0, BUNDLES[0]), (1, BUNDLES[1])])
}

pub(crate) struct MemoryIngestGateway {
    feeds: Vec<KnowledgeFeed>,
    connection: Option<u64>,
}

pub(super) struct Checked<'a>(&'a MemoryIngestGateway, String, Option<String>);

impl Checked<'_> {
    pub(super) fn note_scope(&self) -> Option<&str> {
        self.2.as_deref()
    }

    pub(super) fn stamp(&self) -> &str {
        &self.1
    }

    pub(super) fn authorize(
        &self,
        files: &StoreFiles,
        feed: &str,
        owner: &str,
    ) -> StoreResult<Option<Feed>> {
        if self.note_scope().is_some() {
            return Ok(Some(Feed {
                id: "note".into(),
                kind: "agent_note".into(),
                default_admission: "auto".into(),
                max_bytes: 16384,
                max_items: 10000,
            }));
        }
        let current: Vec<KnowledgeFeed> = files.read_json(FEEDS)?.unwrap_or_default();
        let active = self.0.feeds.iter().any(|f| {
            f.id == feed
                && f.enabled
                && current
                    .iter()
                    .find(|s| s.id == feed)
                    .map_or(f.generation == 0, |s| s == f)
        });
        if !active {
            return Ok(None);
        }
        if feed != RECORD_FEED {
            let state = files.connector_state()?;
            let Some(link) = state
                .items
                .values()
                .find(|i| i.record_id.as_deref() == Some(owner))
            else {
                return Err(KbStoreCorrupt);
            };
            if link.dismissed
                || link.account_id != state.account_id
                || state.connected_at_ms.is_none()
                || state.connected_at_ms != self.0.connection
                || state.reauthorization_required
            {
                return Ok(None);
            }
        }
        registry()?
            .into_iter()
            .find(|f| f.id == feed)
            .map(Some)
            .ok_or(KbInvalidInput)
    }
}

impl MemoryIngestGateway {
    pub(crate) fn note(
        store: &KnowledgeStore,
        scope: String,
        text: &str,
    ) -> StoreResult<KnowledgeSource> {
        if !scope.starts_with("project:") || !memory::valid_scope(&scope) || text.len() > 16384 {
            return Err(KbInvalidInput);
        }
        let gateway = Self {
            feeds: Vec::new(),
            connection: None,
        };
        let owner = SourceOwner {
            kind: "agent_note".into(),
            id: Uuid::new_v4().to_string(),
            revision: 1,
        };
        let title: String = text
            .trim()
            .lines()
            .next()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect();
        store
            .persist_projection(
                Checked(&gateway, "note1".into(), Some(scope)),
                None,
                owner,
                &title,
                text,
                now_ms(),
            )?
            .ok_or(KbInvalidInput)
    }

    pub(crate) fn capture(store: &KnowledgeStore) -> StoreResult<Self> {
        let feeds = store.list_feeds()?;
        let connection = store.locked(|files, _| Ok(files.connector_state()?.connected_at_ms))?;
        Ok(Self { feeds, connection })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn submit(
        &self,
        store: &KnowledgeStore,
        stamp: String,
        existing: Option<&str>,
        owner: SourceOwner,
        title: &str,
        body: &str,
        occurred: i64,
    ) -> StoreResult<Option<KnowledgeSource>> {
        if owner.kind != RECORD_FEED
            || title.len() > 4096
            || body.len() > MAX_PROJECTED_CONTENT_BYTES
            || stamp.len() > 128
        {
            return Err(KbInvalidInput);
        }
        let locale = crate::i18n::current_locale();
        let version = format!(
            "render2-policy1-{}-{stamp}",
            match locale {
                crate::i18n::SupportedLocale::EnUs => "en",
                crate::i18n::SupportedLocale::ZhCn => "zh",
            }
        );
        store.persist_projection(
            Checked(self, version, None),
            existing,
            owner,
            title,
            body,
            occurred,
        )
    }
}

#[test]
fn reject_external_duplicate_forged_or_downgraded_installations() {
    assert_eq!(registry().unwrap().len(), 2);
    for slot in [1, 2] {
        assert!(register(&[(slot, BUNDLES[0])]).is_err());
    }
    assert!(register(&[(0, BUNDLES[0]); 2]).is_err());
    for (old, new) in [
        ("1.0.0", "0.9.0"),
        ("agenteam.", "other."),
        ("record.read", "record.write"),
    ] {
        assert!(register(&[(0, &BUNDLES[0].replace(old, new))]).is_err());
    }
}
