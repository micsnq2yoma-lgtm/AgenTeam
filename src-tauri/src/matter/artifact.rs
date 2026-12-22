use super::*;
use sha2::{Digest, Sha256};
use std::{fs, io::Read};

const TEXT_LIMIT: usize = 64 * 1024;
fn fingerprint(path: &Path, capture: bool) -> Result<(String, u64, Option<String>), String> {
    if !path.is_file() {
        return Err("Missing artifact".into());
    }
    let mut file = fs::File::open(path).map_err(err)?;
    let meta = file.metadata().map_err(err)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err("Missing artifact".into());
    }
    let mut hash = Sha256::new();
    let mut bytes = Vec::new();
    let mut size = 0u64;
    let mut buf = vec![0; 65536];
    loop {
        let n = file.read(&mut buf).map_err(err)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
        size += n as u64;
        if capture && size <= TEXT_LIMIT as u64 {
            bytes.extend_from_slice(&buf[..n]);
        }
    }
    if size != meta.len()
        || meta.modified().ok() != fs::metadata(path).map_err(err)?.modified().ok()
    {
        return Err("Artifact changed during read".into());
    }
    let text = String::from_utf8(bytes)
        .ok()
        .filter(|s| !s.is_empty() && size <= TEXT_LIMIT as u64 && !s.contains('\0'));
    Ok((format!("{:x}", hash.finalize()), size, text))
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn snapshot(root: &Path, sha: &str) -> Result<PathBuf, String> {
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid digest".into());
    }
    Ok(root.join("matters").join("text").join(sha))
}
impl MatterDeliverable {
    pub(super) fn capture(&mut self, root: &Path, producer: &str) -> Result<(), String> {
        let (sha, bytes, text) = fingerprint(
            Path::new(&self.input.path_or_url),
            self.input.kind == Kind::LocalFile,
        )?;
        if let Some(t) = &text {
            let file = snapshot(root, &sha)?;
            fs::create_dir_all(file.parent().unwrap()).map_err(err)?;
            if !file.exists() {
                crate::task::write_atomic_text(&file, t)?;
            }
            if digest(&fs::read(file).map_err(err)?) != sha {
                return Err("Corrupt artifact snapshot".into());
            }
        }
        self.verified_size_bytes = Some(bytes);
        self.sha256 = Some(sha.clone());
        self.versions.push(json!({"version":self.input.version,"sha256":sha,"bytes":bytes,"hasText":text.is_some(),"pathOrUrl":self.input.path_or_url,"registeredAt":now(),"producerSessionId":producer}));
        self.stale = false;
        self.pending_review = None;
        for review in &mut self.reviews {
            review["stale"] = json!(true);
        }
        Ok(())
    }
    fn text(&self, root: &Path, version: u64) -> Result<String, String> {
        let v = self
            .versions
            .iter()
            .find(|v| v["version"] == version && v["hasText"] == true)
            .ok_or("Snapshot unavailable")?;
        let sha = required(v, "sha256")?;
        let text = fs::read_to_string(snapshot(root, sha)?).map_err(err)?;
        if digest(text.as_bytes()) != sha {
            return Err("Corrupt text snapshot".into());
        }
        Ok(text)
    }
    pub(super) fn current(&self) -> bool {
        if !matches!(self.input.kind, Kind::LocalFile | Kind::Image) {
            return true;
        }
        !self.stale
            && self.sha256.as_ref().is_some_and(|sha| {
                fingerprint(Path::new(&self.input.path_or_url), false)
                    .is_ok_and(|(hash, _, _)| hash == *sha)
            })
    }
    fn matches_anchor(&self, a: &Value) -> bool {
        a["deliverableId"] == self.input.id
            && a["version"] == self.input.version
            && self.sha256.is_some()
            && a["sha256"].as_str() == self.sha256.as_deref()
    }
    pub(super) fn passed(&self) -> bool {
        self.pending_review.is_none()
            && self.reviews.last().is_some_and(|r| {
                self.matches_anchor(r) && r["verdict"] == "PASS" && r["stale"] == false
            })
    }
}

// Bounded LCS for short documents. Large replacements retain every line.
fn diff(a: &str, b: &str) -> String {
    let left: Vec<_> = a.split('\n').collect();
    let right: Vec<_> = b.split('\n').collect();
    let (n, m) = (left.len(), right.len());
    let mut table = vec![];
    if n.saturating_mul(m) <= 1_000_000 {
        table = vec![0u32; (n + 1) * (m + 1)];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                let k = i * (m + 1) + j;
                table[k] = if left[i] == right[j] {
                    table[k + m + 2] + 1
                } else {
                    table[k + 1].max(table[k + m + 1])
                };
            }
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut lines = Vec::new();
    while i < n || j < m {
        let k = i * (m + 1) + j;
        if i < n && j < m && left[i] == right[j] {
            lines.push(format!(" {}", left[i]));
            i += 1;
            j += 1;
        } else if i < n && (j == m || table.is_empty() || table[k + m + 1] >= table[k + 1]) {
            lines.push(format!("-{}", left[i]));
            i += 1;
        } else {
            lines.push(format!("+{}", right[j]));
            j += 1;
        }
    }
    lines.join("\n")
}

fn target(root: &Path, team: &str, id: &str) -> Result<String, String> {
    let employees = crate::employee_store::read_employees_snapshot_in_dir(root);
    let emp = employees
        .iter()
        .find(|e| e.team_agent_id == team && e.id == id)
        .ok_or("Unknown team member")?;
    let session = &emp.active_session_id;
    if !crate::session_transcript::is_valid_session_id(session)
        || employees
            .iter()
            .filter(|e| e.active_session_id == *session)
            .count()
            != 1
        || crate::management_api::matter::non_group(root, session) != Some(true)
    {
        return Err("Invalid target".into());
    }
    Ok(session.clone())
}

fn receipt(root: &Path, request: &Value) -> Result<Value, String> {
    let session = required(request, "reviewerSessionId")?;
    let path = root.join("sessions-v2").join(format!("{session}.jsonl"));
    let messages: Vec<Value> = if path.exists() {
        crate::session_transcript::read_file(&path, session)
            .map_err(err)?
            .projection
            .messages
            .values()
            .map(|v| (**v).clone())
            .collect()
    } else {
        fs::read_to_string(root.join("sessions").join(format!("{session}.jsonl")))
            .map_err(err)?
            .lines()
            .filter_map(|s| serde_json::from_str(s).ok())
            .collect()
    };
    let mut found = None;
    for msg in messages {
        if msg["role"] != "assistant"
            || msg["messageKind"] == "diagnostic"
            || msg["transcriptState"]
                .as_str()
                .is_some_and(|s| s != "complete")
        {
            continue;
        }
        let text = evidence::content(&msg);
        let Ok(answer) = serde_json::from_str::<Value>(text.trim()) else {
            continue;
        };
        if answer["requestId"] != request["requestId"] {
            continue;
        }
        if found.is_some()
            || !matches!(answer["verdict"].as_str(), Some("PASS" | "BLOCK"))
            || ["version", "sha256", "deliverableId"]
                .iter()
                .any(|k| answer[*k] != request[*k])
        {
            return Err("Invalid review receipt".into());
        }
        let summary = required(&answer, "summary")?;
        if summary.len() > 4096 {
            return Err("Summary too long".into());
        }
        let model = msg["model"]
            .as_str()
            .or(msg["usage"]["model"].as_str())
            .or(msg["metadata"]["model"].as_str())
            .or(msg["modelId"].as_str())
            .or_else(|| {
                let usage = msg["usage"]["modelUsage"].as_object()?;
                (usage.len() == 1)
                    .then(|| usage.keys().next().map(String::as_str))
                    .flatten()
            })
            .filter(|m| !m.trim().is_empty())
            .ok_or("Missing reviewer model")?;
        let mut review = request.clone();
        review["reviewerModel"] = json!(model);
        // Shared product sessions have neither an isolated filesystem nor an attested read-only context.
        review["isolationMode"] = json!("independent_review");
        review["verdict"] = answer["verdict"].clone();
        review["summary"] = json!(summary);
        review["recordedAt"] = json!(now());
        review["stale"] = json!(false);
        found = Some(review);
    }
    found.ok_or("Review pending".into())
}

impl MatterRecord {
    pub(super) fn invalidate(&mut self) -> bool {
        let mut changed = false;
        for d in &mut self.deliverables {
            if d.sha256.is_some() && !d.stale && !d.current() {
                if !Path::new(&d.input.path_or_url).is_file()
                    && self.accepted_at_ms.is_none()
                    && d.pending_review.is_none()
                    && d.reviews.is_empty()
                {
                    continue;
                }
                d.stale = true;
                d.pending_review = None;
                for review in &mut d.reviews {
                    review["stale"] = json!(true)
                }
                self.accepted_at_ms = None;
                changed = true;
            }
        }
        changed
    }
    pub(super) fn revision_draft(&self) -> Self {
        let mut row = self.clone();
        row.id = uuid::Uuid::new_v4().to_string();
        row.host_trace=None;
        row.revision_of_matter_id = Some(self.id.clone());
        row.revision = 1;
        row.created_at_ms = now();
        row.updated_at_ms = row.created_at_ms;
        row.status = Status::InProgress;
        row.accepted_at_ms = None;
        row.snoozed_until_ms = None;
        row.decisions.clear();
        row.external_waits.clear();
        row.watcher_generations.clear();
        row.linked_watcher_task_ids.clear();
        row.undo_history.clear();
        for d in &mut row.deliverables {
            d.pending_review = None;
            d.reviews.clear();
            d.comments.clear();
        }
        row.invalidate();
        row
    }
}

impl MatterStore {
    pub(super) fn artifact(
        &self,
        state: &mut State,
        mut row: MatterRecord,
        a: &Value,
        actor: Option<&Caller>,
    ) -> Result<Value, String> {
        let op = required(a, "op")?;
        if actor.is_some() {
            if !matches!(op, "comment" | "resolve" | "diff")
                || actor.is_some_and(|c| c.channel_kind == "im_group")
                || !row
                    .locked_fields
                    .contains(&format!("deliverables.{}", required(a, "deliverableId")?))
            {
                return Err("Matter not found".into());
            }
            evidence::check_anchor(&self.root, &row.source_anchor, true)?;
        }
        if op == "revise" && row.status == Status::Delivered {
            let draft = row.revision_draft();
            state.save(&draft)?;
            return draft.projection(&self.root);
        }
        let sealed = matches!(row.status, Status::Archived | Status::Delivered);
        if sealed && op != "diff" {
            return Err("Sealed matter".into());
        }
        let mut send = None;
        if op == "gate" {
            let enabled = a["enabled"].as_bool().ok_or("Missing enabled")?;
            row.review_gate.enabled = enabled;
            for d in &mut row.deliverables {
                d.pending_review = None;
                for r in &mut d.reviews {
                    r["stale"] = json!(true)
                }
            }
        } else {
            let id = required(a, "deliverableId")?;
            let d = row
                .deliverables
                .iter_mut()
                .find(|d| d.input.id == id)
                .ok_or("Unknown artifact")?;
            if op == "refresh" {
                if !matches!(d.input.kind, Kind::LocalFile | Kind::Image) {
                    return Err("Expected file".into());
                }
                if a["version"] != d.input.version || a["sha256"].as_str() != d.sha256.as_deref() {
                    return Err("Stale version".into());
                }
                let producer = d
                    .versions
                    .last()
                    .and_then(|v| v["producerSessionId"].as_str())
                    .unwrap_or(&row.source_anchor.session_id)
                    .to_owned();
                let mut input = d.input.clone();
                input.version = input.version.checked_add(1).ok_or("Version exhausted")?;
                row.attach(&self.root, input, &producer)?;
            } else {
                if !d.matches_anchor(a) {
                    return Err("Stale version".into());
                }
                if op == "diff" {
                    let read =
                        |key: &str| d.text(&self.root, a[key].as_u64().ok_or("Version required")?);
                    return Ok(json!({"diff":diff(&read("from")?,&read("to")?)}));
                }
                if !d.current() {
                    return Err("Stale artifact".into());
                }
                let author = actor.map_or("desktop", |c| c.actor_session_id.as_str());
                match op {
                    "comment" => {
                        let text = d.text(&self.root, d.input.version.into())?;
                        let body = required(a, "body")?;
                        let excerpt = required(a, "excerpt")?;
                        let mut range = text.replace("\r\n", "\n");
                        if a.get("startLine").is_some() || a.get("endLine").is_some() {
                            let start = a["startLine"].as_u64().ok_or("Missing start")?;
                            let end = a["endLine"].as_u64().ok_or("Missing end")?;
                            if start == 0 || start > end || end > text.lines().count() as u64 {
                                return Err("Invalid range".into());
                            }
                            range = text
                                .lines()
                                .skip(start as usize - 1)
                                .take((end - start + 1) as usize)
                                .collect::<Vec<_>>()
                                .join("\n");
                        }
                        if body.len() > 4096 || excerpt.len() > 4096 || !range.contains(excerpt) {
                            return Err("Invalid excerpt".into());
                        }
                        d.comments.push(json!({"id":uuid::Uuid::new_v4(),"deliverableId":id,"version":d.input.version,"sha256":d.sha256,"excerpt":excerpt,"body":body,"author":author,"createdAt":now(),"status":"open","startLine":a["startLine"],"endLine":a["endLine"]}));
                    }
                    "resolve" => {
                        let cid = required(a, "commentId")?;
                        let c = d
                            .comments
                            .iter_mut()
                            .find(|c| {
                                c["id"] == cid
                                    && c["version"] == a["version"]
                                    && c["sha256"] == a["sha256"]
                                    && c["status"] == "open"
                            })
                            .ok_or("Unknown open comment")?;
                        c["status"] = json!("resolved");
                        c["resolvedAt"] = json!(now());
                        c["resolvedBy"] = json!(author);
                    }
                    "rework" => {
                        let session = target(&self.root, &row.team_id, &row.owner_employee_id)?;
                        let comments: Vec<_> = d
                            .comments
                            .iter()
                            .filter(|c| c["status"] == "open" && c["version"] == a["version"])
                            .collect();
                        if comments.is_empty() {
                            return Err("No open comments".into());
                        }
                        send = Some(
                            json!({"toSessionId":session,"messageId":uuid::Uuid::new_v4(),"payload":{"matterId":row.id,"deliverableId":id,"path":d.input.path_or_url,"version":d.input.version,"sha256":d.sha256,"comments":comments}}),
                        );
                        d.pending_review = None;
                        for r in &mut d.reviews {
                            r["stale"] = json!(true)
                        }
                    }
                    "request" if row.review_gate.enabled => {
                        let employee = required(a, "employeeId")?;
                        let session = target(&self.root, &row.team_id, employee)?;
                        if employee == row.owner_employee_id
                            || session == row.source_anchor.session_id
                            || d.versions
                                .last()
                                .is_none_or(|v| v["producerSessionId"] == session)
                        {
                            return Err("Reviewer must be independent".into());
                        }
                        let request = json!({"requestId":uuid::Uuid::new_v4(),"reviewerSessionId":session,"employeeId":employee,"deliverableId":id,"version":d.input.version,"sha256":d.sha256,"requestedAt":now()});
                        send = Some(
                            json!({"toSessionId":session,"messageId":request["requestId"],"payload":{"path":d.input.path_or_url,"requestId":request["requestId"],"deliverableId":id,"version":d.input.version,"sha256":d.sha256}}),
                        );
                        d.pending_review = Some(request);
                    }
                    "collect" if row.review_gate.enabled => {
                        let request = d.pending_review.as_ref().ok_or("No pending review")?;
                        let employee = required(request, "employeeId")?;
                        if !d.matches_anchor(request)
                            || a["requestId"] != request["requestId"]
                            || target(&self.root, &row.team_id, employee)?
                                != request["reviewerSessionId"]
                            || employee == row.owner_employee_id
                            || now() - request["requestedAt"].as_i64().unwrap_or(0) > 86400000
                        {
                            return Err("Expired review".into());
                        }
                        d.reviews.push(receipt(&self.root, request)?);
                        d.pending_review = None;
                    }
                    _ => return Err("Unsupported artifact action".into()),
                }
            }
        }
        row.accepted_at_ms = None;
        row.bump();
        state.save(&row)?;
        let mut result = row.projection(&self.root)?;
        if let Some(send) = send {
            result["dispatch"] = send
        }
        Ok(result)
    }
}
