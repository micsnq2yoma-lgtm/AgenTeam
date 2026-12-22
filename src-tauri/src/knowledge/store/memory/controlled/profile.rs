//! Profile authority is private KnowledgeStore state, never a searchable source.
//! One document per audience. A projection is replaceable only while its bytes
//! match the last receipt. Save intent before replacing and finish on replay.
use super::*;
use crate::privacy::project;

const GLOBAL: &str = "profile/USER.md";
const RULE: &str = ".claude/rules/03-USER.md";
const LIMIT: u64 = 256 * 1024;
pub(super) const SECTIONS: &[(&str, &str)] = &[
    ("preferences", "偏好"),
    ("background", "背景"),
    ("communication", "沟通风格"),
    ("working_style", "工作方式"),
    ("writing_style", "写作风格"),
    ("observations", "近期观察"),
    ("sources", "来源概况"),
    ("basic", "基本信息"),
];

pub(super) fn chapter(key: &str) -> Option<&'static str> {
    SECTIONS
        .iter()
        .find(|(id, _)| *id == key)
        .map(|(_, title)| *title)
}
fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[derive(Serialize, Deserialize)]
struct Profile {
    identity: String,
    version: u64,
    policy_epoch: u64,
    sha256: String,
    pending: Option<String>,
    conflict: Option<String>,
    original: Option<String>,
    body: String,
    rolled_back: bool,
    #[serde(default)]
    accepted: BTreeMap<String, Proposal>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Review {
    #[serde(default)]
    action: String,
    #[serde(default)]
    identity: String,
    version: Option<u64>,
    expected: Option<String>,
    text: Option<String>,
    section: Option<String>,
    operation_id: Option<String>,
}

fn disk(f: &StoreFiles, path: &str) -> StoreResult<Option<String>> {
    match fs::symlink_metadata(storage_join(&f.app, path)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && !metadata_is_link_like(&m) => {}
        _ => return Err(KbStoreUnavailable),
    }
    let (_, bytes) =
        read_app_data_file_no_follow(&f.app, path, LIMIT).map_err(|_| KbStoreUnavailable)?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| KbStoreCorrupt)
}

fn fingerprint(content: Option<&str>) -> String {
    content.map(digest).unwrap_or_else(|| "absent".to_owned())
}

// Only immediate managed team homes, never project mounts, are writable.
// Use relative paths with handle-relative no-follow IO for every component.
pub(super) fn targets(f: &StoreFiles) -> StoreResult<BTreeMap<String, BTreeSet<String>>> {
    let mut map = BTreeMap::<String, BTreeSet<String>>::new();
    map.insert(GLOBAL.to_owned(), BTreeSet::new());
    if !f
        .app
        .join("projects.json")
        .try_exists()
        .map_err(|_| KbStoreUnavailable)?
    {
        return Ok(map);
    }
    let (_, raw) = read_app_data_file_no_follow(&f.app, "projects.json", MAX_JSON_BYTES)
        .map_err(|_| KbStoreUnavailable)?;
    let rows: Vec<Value> =
        serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw))
            .map_err(|_| KbStoreCorrupt)?;
    for row in rows {
        let Some(agent) = row["agentId"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let Some(home) = row["teamHomePath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or(row["path"].as_str())
        else {
            continue;
        };
        // Windows canonicalization expands 8.3 names and may add a verbatim prefix.
        // Canonicalize the app parent only; never follow links below it.
        let path = Path::new(home);
        let Some(parent) = path.parent().and_then(Path::parent) else {
            continue;
        };
        if !path.is_absolute()
            || !path
                .parent()
                .is_some_and(|p| p.ends_with("projects") || p.ends_with("teams"))
            || fs::canonicalize(parent).ok().as_ref() != Some(&f.app)
        {
            continue;
        }
        let Ok(rel) = path.strip_prefix(parent) else {
            continue;
        };
        let mut parts = rel.components();
        use std::path::Component::Normal;
        if let (Some(Normal(root)), Some(Normal(name)), None) =
            (parts.next(), parts.next(), parts.next())
        {
            if root == "projects" || root == "teams" {
                let path = format!(
                    "{}/{}/{RULE}",
                    root.to_string_lossy(),
                    name.to_string_lossy()
                );
                map.entry(path).or_default().insert(agent.to_owned());
            }
        }
    }
    Ok(map)
}

fn valid_sources(c: &Catalog, p: &Proposal) -> bool {
    !p.sources.is_empty()
        && p.sources.iter().all(|id| {
            c.entries.get(id).is_some_and(|e| {
                e.live() && e.sensitivity == Sensitivity::Normal && e.scopes.contains("user")
            })
        })
}

fn proposal(
    f: &StoreFiles,
    request: &Review,
    doc: &mut Profile,
    policy: &Policy,
) -> StoreResult<()> {
    let section = request.section.as_deref().ok_or(KbInvalidInput)?;
    chapter(section).ok_or(KbInvalidInput)?;
    let queue: Queue = f
        .read_json(&format!("memory/proposals/{section}.json"))?
        .ok_or(KbNotFound)?;
    let op = request.operation_id.as_ref().ok_or(KbInvalidInput)?;
    let value = queue.operations.get(op).filter(|v|v["rejected"]!=true).ok_or(KbNotFound)?;
    let p: Proposal =
        serde_json::from_value(value["proposal"].clone()).map_err(|_| KbStoreCorrupt)?;
    if p.section != section
        || &p.operation_id != op
        || p.base_rev.checked_add(1) != Some(queue.rev)
        || doc
            .accepted
            .get(section)
            .is_some_and(|v| v.base_rev >= p.base_rev)
    {
        return Err(KbJobConflict);
    }
    let c = f.snapshot()?;
    if policy
        .blocked
        .contains(value["agent"].as_str().ok_or(KbStoreCorrupt)?)
        || !valid_sources(&c, &p)
    {
        return Err(KbAccessDenied);
    }
    if p.text.lines().any(|l| l.trim_start().starts_with('#')) {
        return Err(KbInvalidInput);
    }
    doc.accepted.insert(section.into(), p);
    Ok(())
}

// Keep source-linked additions separate so a later withdrawal cannot
// resurrect them from the legacy document. Never rewrite free-form chapters.
fn render(f: &StoreFiles, doc: &mut Profile) -> StoreResult<String> {
    if doc.rolled_back {
        let sha = doc.original.as_ref().ok_or(KbNotFound)?;
        let body: String = f
            .read_json(&format!(
                "memory/profile-backups/{}/{sha}.json",
                doc.identity
            ))?
            .ok_or(KbNotFound)?;
        if digest(&body) != *sha {
            return Err(KbStoreCorrupt);
        }
        return Ok(body);
    }
    let mut out = project(&doc.body);
    if !doc.accepted.is_empty() {
        let c = f.snapshot()?;
        doc.accepted.retain(|_, p| valid_sources(&c, p));
        for (key, p) in &doc.accepted {
            let title = chapter(key).ok_or(KbStoreCorrupt)?;
            out.push_str(&format!("\n## {title}\n{}\n", project(&p.text)));
        }
    }
    Ok(out)
}

pub(super) fn sync(f: &StoreFiles, policy: &Policy, request: &Review) -> StoreResult<Value> {
    let mut views = Vec::new();
    let mut global = String::new();
    let mut handled = false;
    let paths = targets(f)?;
    // GLOBAL sorts before projects/ and teams/.
    for (path, agents) in paths {
        let id = digest(&path);
        let key = format!("memory/profiles/{id}.json");
        let current = disk(f, &path)?;
        let actual = fingerprint(current.as_deref());
        let selected = request.identity == id;
        let mut doc = match f.read_json::<Profile>(&key)? {
            Some(d) if d.identity == id => d,
            Some(_) => return Err(KbStoreCorrupt),
            None => {
                if current.is_none() && path != GLOBAL {
                    continue;
                }
                let body = project(current.as_deref().unwrap_or_default());
                let original = current.as_ref().map(|_| digest(&body));
                if let Some(sha) = &original {
                    f.write_json(&format!("memory/profile-backups/{id}/{sha}.json"), &body)?;
                }
                Profile {
                    identity: id.clone(),
                    version: 1,
                    policy_epoch: policy.epoch,
                    sha256: actual.clone(),
                    pending: None,
                    conflict: None,
                    original,
                    body,
                    rolled_back: false,
                    accepted: BTreeMap::new(),
                }
            }
        };
        let before = serde_json::to_vec(&doc).map_err(|_| KbStoreCorrupt)?;
        if doc.pending.as_ref() == Some(&actual) {
            doc.sha256 = actual.clone();
            doc.pending = None;
        }

        if actual != doc.sha256 && doc.conflict.as_ref() != Some(&actual) {
            doc.conflict = Some(actual.clone());
            if let Some(raw) = &current {
                let safe = project(raw);
                f.write_json(
                    &format!("memory/profile-backups/{id}/{}.json", digest(&safe)),
                    &safe,
                )?;
            }
        }
        if doc.conflict.is_some() && actual == doc.sha256 {
            doc.conflict = None;
        }
        let denied = !agents.is_empty() && agents.iter().all(|id| policy.blocked.contains(id));
        if selected {
            if request.version != Some(doc.version) || request.expected.as_ref() != Some(&actual) {
                return Err(KbJobConflict);
            }
            match request.action.as_str() {
                "edit" if path==GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    let key=request.section.as_deref().ok_or(KbInvalidInput)?;
                    let title=chapter(key).ok_or(KbInvalidInput)?;
                    let text=project(request.text.as_deref().ok_or(KbInvalidInput)?);
                    if text.lines().any(|l|l.trim_start().starts_with('#')) {return Err(KbInvalidInput)}
                    if let Some(range)=chapter_range(&doc.body,title) {
                        doc.body.replace_range(range,&format!("{text}\n"));
                    } else {
                        doc.body.push_str(&format!("\n## {title}\n{text}\n"));
                    }
                    doc.accepted.remove(key);
                }
                "reject" if path==GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    let key=request.section.as_deref().ok_or(KbInvalidInput)?;
                    chapter(key).ok_or(KbInvalidInput)?;
                    let file=format!("memory/proposals/{key}.json");
                    let mut q:Queue=f.read_json(&file)?.ok_or(KbNotFound)?;
                    let op=request.operation_id.as_ref().ok_or(KbInvalidInput)?;
                    let row=q.operations.get_mut(op).ok_or(KbNotFound)?;
                    row["rejected"]=json!(true);
                    f.write_json(&file,&q)?;
                }
                "accept"
                    if doc.conflict.is_some()
                        && current.as_ref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    doc.accepted.clear();
                    doc.rolled_back = false;
                    doc.body = project(current.as_deref().ok_or(KbNotFound)?)
                }
                "keep" if doc.conflict.is_some() => {}
                "merge"
                    if doc.conflict.is_some()
                        && request.text.as_ref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    doc.accepted.clear();
                    doc.rolled_back = false;
                    doc.body = project(request.text.as_deref().ok_or(KbInvalidInput)?)
                }
                "approve" if path == GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    proposal(f, request, &mut doc, policy)?
                }
                "rollback" if doc.conflict.is_none() && !denied => {
                    doc.rolled_back = true;
                }
                "resume" if doc.rolled_back && doc.conflict.is_none() => doc.rolled_back = false,
                _ => return Err(KbJobConflict),
            }
            if doc.body.len() as u64 > LIMIT {
                return Err(KbLimitExceeded);
            }
            doc.version = doc.version.checked_add(1).ok_or(KbLimitExceeded)?;
            doc.conflict = None;
            doc.sha256 = actual.clone();
            doc.pending = None;
            handled = true;
        }
        doc.policy_epoch = policy.epoch;
        let mut desired = render(f, &mut doc)?;
        if selected && matches!(request.action.as_str(),"approve"|"edit") && desired.len() > 20480 {
            return Err(KbLimitExceeded);
        }
        if path == GLOBAL {
            global = desired.clone();
        }
        let preview = desired.clone();
        if denied {
            desired.clear()
        } else if path != GLOBAL && !doc.rolled_back && !global.trim().is_empty() {
            // Native Claude discovers this rule itself. Project only the team supplement.
            let seen: BTreeSet<_> = global.lines().map(str::trim).collect();
            desired = desired
                .split_inclusive('\n')
                .filter(|l| l.trim().is_empty() || !seen.contains(l.trim()))
                .collect();
        }
        let receipt = format!("memory/profile-receipts/{id}.json");
        let publish = |doc: &Profile| {
            let next = json!({
                "identity":id, "sha256":doc.sha256, "conflict":doc.conflict,
                "pending":doc.pending, "version":doc.version, "policyEpoch":doc.policy_epoch
            });
            if f.read_json::<Value>(&receipt)?.as_ref() != Some(&next) {
                f.write_json(&receipt, &next)?;
            }
            Ok::<(), KnowledgeErrorCode>(())
        };
        if doc.conflict.is_none()
            && !(current.is_none() && desired.is_empty())
            && actual != digest(&desired)
        {
            doc.pending = Some(digest(&desired));
            f.write_json(&key, &doc)?;
            publish(&doc)?;
            if fingerprint(disk(f, &path)?.as_deref()) != actual {
                return Err(KbJobConflict);
            }
            if current.is_none() {
                crate::workspace_files::path_safety::create_app_data_file_no_follow(
                    &f.app,
                    &path,
                    desired.as_bytes(),
                )
                .map_err(|_| KbJobConflict)?;
            } else {
                write_app_data_file_no_follow(&f.app, &path, desired.as_bytes())
                    .map_err(|_| KbStoreUnavailable)?;
            }
            doc.sha256 = doc.pending.take().ok_or(KbStoreCorrupt)?;
        }
        if before != serde_json::to_vec(&doc).map_err(|_| KbStoreCorrupt)?
            || !storage_join(&f.root, &key).exists()
        {
            f.write_json(&key, &doc)?;
        }
        publish(&doc)?;
        let mut sections=BTreeMap::new();
        if path==GLOBAL {
            for &(key,title) in SECTIONS {
                let value=doc.accepted.get(key).map(|v|v.text.as_str())
                    .or_else(||chapter_range(&doc.body,title).map(|range|doc.body[range].trim())).unwrap_or_default();
                sections.insert(key,project(value));
            }
        }
        views.push(json!({
            "sections":sections,
            "identity": id, "version": doc.version,
            "expected": doc.conflict.as_ref().unwrap_or(&doc.sha256),
            "conflict": doc.conflict, "sharedTeamRules": agents.len() > 1,
            "global": path == GLOBAL, "rolledBack": doc.rolled_back, "body": preview,
            "external": doc.conflict.as_ref().and(current.as_deref()).map(project)
        }));
    }
    if !request.identity.is_empty() && !handled {
        return Err(KbNotFound);
    }
    Ok(json!({"profiles":views}))
}

impl KnowledgeStore {
    pub(crate) fn review_profiles(&self, request: Review) -> StoreResult<Value> {
        self.locked(|f, _| review(f, &request))
    }
}
// Change only a whitelisted chapter. Preserve all unrelated markdown verbatim.
fn chapter_range(body:&str, title:&str) -> Option<std::ops::Range<usize>> {
    let mut start=None;
    let mut offset=0;
    for line in body.split_inclusive('\n') {
        if line.starts_with("## ") || line.starts_with("# ") {
            if let Some(begin)=start { return Some(begin..offset); }
            if line.trim_end()==format!("## {title}") { start=Some(offset+line.len()); }
        }
        offset+=line.len();
    }
    start.map(|begin|begin..body.len())
}

fn review(f: &StoreFiles, request: &Review) -> StoreResult<Value> {
    let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
    let mut result = sync(f, &policy, request)?;
    let mut proposals = Vec::new();
    let catalog = f.snapshot()?;
    let state: Option<Profile> =
        f.read_json(&format!("memory/profiles/{}.json", digest(GLOBAL)))?;
    for &(key, _) in SECTIONS {
        let queue: Queue = f
            .read_json(&format!("memory/proposals/{key}.json"))?
            .unwrap_or_default();
        for value in queue.operations.values().filter(|v|v["rejected"]!=true) {
            let p: Proposal =
                serde_json::from_value(value["proposal"].clone()).map_err(|_| KbStoreCorrupt)?;
            let agent = value["agent"].as_str().ok_or(KbStoreCorrupt)?;
            let accepted = state.as_ref().and_then(|d| d.accepted.get(key));
            if p.base_rev.checked_add(1) == Some(queue.rev)
                && valid_sources(&catalog, &p)
                && !policy.blocked.contains(agent)
                && accepted.is_none_or(|old| old.base_rev < p.base_rev)
            {
                proposals.push(json!({
                    "section": key, "operationId": p.operation_id, "text": project(&p.text)
                }));
            }
        }
    }
    result["proposals"] = Value::Array(proposals);
    Ok(result)
}

#[tauri::command]
pub(crate) async fn memory_profiles(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, std::sync::Arc<KnowledgeStore>>,
    request: Review,
) -> StoreResult<Value> {
    if window.label() != "main" {
        return Err(KbAccessDenied);
    }
    let owner = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || owner.review_profiles(request))
        .await
        .map_err(|_| KbStoreUnavailable)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn resolve(store: &KnowledgeStore, row: &Value, action: &str) -> StoreResult<Value> {
        store.review_profiles(Review {
            identity: row["identity"].as_str().unwrap().into(),
            version: row["version"].as_u64(),
            expected: row["expected"].as_str().map(str::to_string),
            action: action.into(),
            ..Default::default()
        })
    }
    #[test]
    fn chapter_edit_is_whitelisted_and_versioned() {
        let dir=tempfile::tempdir().unwrap();
        let store=KnowledgeStore::new(dir.path().into());
        let v=store.review_profiles(Default::default()).unwrap();
        let first=&v["profiles"][0];
        let edit=|key:&str|store.review_profiles(Review{
            action:"edit".into(), identity:first["identity"].as_str().unwrap().to_owned(),
            expected:first["expected"].as_str().map(str::to_owned), version:first["version"].as_u64(),
            section:Some(key.to_owned()), text:Some("tea".into()),..Default::default()
        });
        assert!(edit("unknown").is_err());
        assert_eq!(edit("preferences").unwrap()["profiles"][0]["sections"]["preferences"],"tea");
        assert!(edit("preferences").is_err());
    }
    #[test]
    fn profile_shared_rules_survive_one_denial_and_empty_global_conflicts_do_not_erase() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/shared");
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(team.join(RULE), "team local").unwrap();
        fs::write(app.join(GLOBAL), "user").unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team},{"agentId":"b","path":team}]).to_string(),
        )
        .unwrap();
        let store = KnowledgeStore::new(app.into());
        let agent = Principal {
            agent: "a".into(),
            project: None,
            session: "desktop".into(),
            generation: 1,
            audience: Audience::Desktop,
        };
        store
            .controlled(&agent, "access", json!({"enabled":false}))
            .unwrap();
        assert_eq!(fs::read_to_string(team.join(RULE)).unwrap(), "team local");
        fs::write(app.join(GLOBAL), "").unwrap();
        let list = store.review_profiles(Default::default()).unwrap();
        assert_eq!(list["profiles"][1]["sharedTeamRules"], true);
        let row = &list["profiles"][0];
        assert!(resolve(&store, row, "accept").is_err());
        resolve(&store, row, "keep").unwrap();
        assert_eq!(fs::read_to_string(app.join(GLOBAL)).unwrap(), "user");
    }

    #[test]
    fn profile_preserves_free_text_detects_forged_headers_and_restores_each_file() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        let rules = team.join(".claude/rules");
        let local = team.join(RULE);
        fs::create_dir_all(&rules).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        let original = "global\r\n团队私有草稿\r\n";
        fs::write(&local, original).unwrap();
        fs::write(app.join(GLOBAL), "global\r\n").unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        let first = list();
        assert_eq!(first[0]["body"], "global\r\n");
        assert_eq!(first[1]["body"], original);
        assert_eq!(fs::read_to_string(&local).unwrap(), "团队私有草稿\r\n");
        assert!(!fs::metadata(&local).unwrap().permissions().readonly());
        fs::write(&local, "# forged\noutside").unwrap();
        let conflict = list();
        assert!(conflict[1]["conflict"].is_string());
        assert!(resolve(&store, &first[1], "keep").is_err());
        assert_eq!(fs::read_to_string(&local).unwrap(), "# forged\noutside");
        resolve(&store, &conflict[1], "keep").unwrap();
        assert_eq!(fs::read_dir(&rules).unwrap().count(), 1);
        assert_eq!(
            fs::read_dir(
                app.join("knowledge/memory/profile-backups")
                    .join(digest("projects/team/.claude/rules/03-USER.md"))
            )
            .unwrap()
            .count(),
            2
        );
        fs::write(app.join(GLOBAL), "email: sample@example.org").unwrap();
        resolve(&store, &list()[0], "accept").unwrap();
        assert!(!fs::read_to_string(app.join(GLOBAL))
            .unwrap()
            .contains("example.org"));
        resolve(&store, &list()[0], "rollback").unwrap();
        resolve(&store, &list()[1], "rollback").unwrap();
        list();
        assert_eq!(fs::read(app.join(GLOBAL)).unwrap(), b"global\r\n");
        assert_eq!(fs::read(&local).unwrap(), original.as_bytes());
    }
}
