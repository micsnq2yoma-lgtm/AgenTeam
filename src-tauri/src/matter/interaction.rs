use super::*;
use crate::session_activity::{InteractiveBlock, SessionActivityRegistry};
use std::sync::Arc;
use tauri::Manager;

fn registry() -> Option<Arc<SessionActivityRegistry>> {
    Some(
        crate::logger::get_app_handle()?
            .try_state::<Arc<SessionActivityRegistry>>()?
            .inner()
            .clone(),
    )
}
pub(super) fn snapshot() -> Result<Value, String> {
    serde_json::to_value(registry().ok_or("No session registry")?.interactive()).map_err(err)
}

pub(super) fn bound_kind(d: &DecisionInput) -> Option<String> {
    match d.kind {
        DecisionKind::RuntimeQuestion => Some("ask-user-question".into()),
        DecisionKind::Approval => {
            let mut matches = registry()?.interactive().into_iter().filter(|b| {
                b.session_id == d.source_session_id
                    && b.turn_id == d.source_turn_id
                    && b.generation == d.source_generation
                    && b.request_id == d.request_id
            });
            let first = matches.next()?;
            matches.next().is_none().then_some(first.kind)
        }
        _ => None,
    }
}

// Generic CLI updates also pass through the sidecar. Require explicit possession
// of its live host credential, never supplied by the CLI forwarding path.
pub(super) fn report(store: &MatterStore, caller: &Caller, input: &Value) -> Result<Value, String> {
    let token =
        uuid::Uuid::parse_str(required(input, "hostProof")?).map_err(|_| "Invalid proof")?;
    let app = crate::logger::get_app_handle().ok_or("No host")?;
    let manager = app.state::<crate::sidecar::ManagedSidecarManager>();
    {
        let manager = manager.lock().map_err(|_| "Unavailable")?;
        if manager.session_for_activity_token(&token).as_deref() != Some(&caller.actor_session_id)
            || manager.generation_for(&caller.actor_session_id) != Some(caller.generation)
        {
            return Err("Invalid interaction source".into());
        }
    }
    let request = required(input, "requestId")?;
    let kind = required(input, "kind")?;
    let outcome = required(input, "outcome")?;
    if !matches!(
        kind,
        "permission" | "ask-user-question" | "enter-plan-mode" | "exit-plan-mode"
    ) || !matches!(
        outcome,
        "open" | "answered" | "denied" | "cancelled" | "interrupted"
    ) {
        return Err("Invalid interaction".into());
    }
    let block = InteractiveBlock {
        session_id: caller.actor_session_id.clone(),
        generation: caller.generation,
        turn_id: caller.actor_turn_id.clone(),
        request_id: request.into(),
        kind: kind.into(),
    };
    let registry = registry().ok_or("No session registry")?;
    if outcome != "open" {
        store.reconcile(caller, request, kind, outcome)?;
    }
    registry.set_interactive(block, outcome == "open");
    Ok(json!({"recorded":true}))
}

impl MatterStore {
    pub(super) fn reconcile(
        &self,
        caller: &Caller,
        request: &str,
        kind: &str,
        outcome: &str,
    ) -> Result<(), String> {
        let status = match outcome {
            "answered" => DecisionStatus::Resolved,
            "denied" => DecisionStatus::Dismissed,
            _ => return Ok(()),
        };
        let mut state = self.lock()?;
        // Match and commit under one writer lock. A confirming decision belongs
        // exclusively to its claimed action and the existing receipt protocol.
        let rows = state
            .snapshot
            .records
            .values()
            .filter(|r| {
                r.visible(Some(caller))
                    && r.status == Status::NeedsMe
                    && r.confidence_tier == Confidence::Confirmed
            })
            .cloned()
            .collect::<Vec<_>>();
        for mut row in rows {
            let Some(d) = row.decisions.iter_mut().find(|d| {
                let i = &d.input;
                d.status == DecisionStatus::Pending
                    && i.source_session_id == caller.actor_session_id
                    && i.source_generation == caller.generation
                    && i.source_turn_id == caller.actor_turn_id
                    && i.request_id == request
                    && i.request_kind.as_deref() == Some(kind)
                    && i.expires_at_ms.is_none_or(|t| t > now())
            }) else {
                continue;
            };
            d.status = status;
            d.resolved_at_ms = Some(now());
            row.snoozed_until_ms = None;
            row.bump();
            state.save(&row)?;
        }
        Ok(())
    }
}
