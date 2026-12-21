use super::*;
use crate::session_activity::{SessionActivity, SessionActivityRegistry};
use SessionActivity::*;
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Label {
    NeedsYou,
    Error,
    Working,
    WaitingAgents,
    WaitingExternal,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Capsule {
    status: Label,
    matter_id: Option<String>,
    count: usize,
}

#[derive(Default)]
struct Facts {
    user: Option<String>,
    agents: Option<String>,
    external: Option<String>,
    requests: BTreeSet<(String, String)>,
}

impl Facts {
    fn add(&mut self, row: &Value, at: i64) {
        let Some(id) = row["id"].as_str() else { return };
        let deferred = row["snoozedUntilMs"].as_i64().is_some_and(|until| at < until);
        for wait in row["waitingOn"].as_array().into_iter().flatten() {
            let target = match wait["kind"].as_str() {
                Some("user") if !deferred => &mut self.user,
                Some("agent") => {
                    let Some(key) = wait["ref"].as_str() else { continue };
                    self.requests.insert((
                        wait["targetSessionId"].as_str().unwrap_or_default().to_owned(),
                        key.to_owned(),
                    ));
                    &mut self.agents
                }
                Some("time" | "external") => &mut self.external,
                _ => continue,
            };
            target.get_or_insert_with(|| id.to_owned());
        }
    }

    fn resolve(&self, activity: Option<SessionActivity>) -> Option<Capsule> {
        let (status, matter_id, count) = match activity {
            Some(WaitingForUser) => (Label::NeedsYou, None, 0),
            _ if self.user.is_some() => (Label::NeedsYou, self.user.clone(), 0),
            Some(Error) => (Label::Error, None, 0),
            Some(Running) => (Label::Working, None, 0),
            _ if self.agents.is_some() => (Label::WaitingAgents, self.agents.clone(), self.requests.len()),
            _ => (Label::WaitingExternal, Some(self.external.clone()?), 0),
        };
        Some(Capsule { status, matter_id, count })
    }
}

#[tauri::command]
pub(crate) async fn cmd_employee_capsules(
    registry: tauri::State<'_, std::sync::Arc<SessionActivityRegistry>>,
) -> Result<BTreeMap<String, Capsule>, String> {
    let store = store()?;
    // Copy only live owner facts under the matter lock. Never call another store here.
    let mut records = store.lock()?.snapshot.records.values()
        .filter(|r| r.visible(None) && r.confidence_tier == Confidence::Confirmed
            && matches!(r.status, Status::NeedsMe | Status::InProgress))
        .cloned().collect::<Vec<_>>();
    records.sort_by(|a, b| {
        b.updated_at_ms.cmp(&a.updated_at_ms).then_with(|| a.id.cmp(&b.id))
    });
    let mut rows = serde_json::to_value(records).map_err(err)?;
    let owners = waits::project_with_owners(&mut rows, &store.root).await;
    let activity = registry.snapshot();
    let mut facts = BTreeMap::<String, Facts>::new();
    let at = now();
    for row in rows.as_array().into_iter().flatten() {
        let owner = (required(row, "teamId")?.to_owned(), required(row, "ownerEmployeeId")?.to_owned());
        if let Some(session) = owners.get(&owner) {
            facts.entry(session.clone()).or_default().add(row, at);
        }
    }
    for session in activity.keys() {
        facts.entry(session.clone()).or_default();
    }
    Ok(facts.into_iter().filter_map(|(id, fact)| {
        let capsule = fact.resolve(activity.get(&id).copied())?;
        Some((id, capsule))
    }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_wait_priority_and_snooze_boundary() {
        let mut row = json!({"id":"m","waitingOn":[{"kind":"time"}]});
        let mut facts = Facts::default();
        facts.add(&row, 10);
        assert_eq!(facts.resolve(None).unwrap().status, Label::WaitingExternal);
        row["waitingOn"] = json!([{"kind":"agent","ref":"a"},{"kind":"agent","ref":"b"}]);
        facts.add(&row, 10);
        facts.add(&row, 10);
        let agents = facts.resolve(None).unwrap();
        assert_eq!(agents.status, Label::WaitingAgents);
        assert_eq!(agents.count, 2);
        assert_eq!(facts.resolve(Some(Running)).unwrap().status, Label::Working);
        row["waitingOn"] = json!([{"kind":"user"}]);
        row["snoozedUntilMs"] = json!(11);
        facts.add(&row, 10);
        assert_eq!(facts.resolve(Some(Error)).unwrap().status, Label::Error);
        assert_eq!(facts.resolve(Some(WaitingForUser)).unwrap().matter_id, None);
        facts.add(&row, 11);
        assert_eq!(facts.resolve(Some(Error)).unwrap().status, Label::NeedsYou);
        let mut cleared = Facts::default();
        assert!(cleared.resolve(Some(Completed)).is_none());
        row["snoozedUntilMs"] = Value::Null;
        cleared.add(&row, 10);
        assert_eq!(cleared.resolve(Some(Running)).unwrap().matter_id.as_deref(), Some("m"));
    }
}
