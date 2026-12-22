use super::*;
use crate::knowledge::store::memory::controlled::{Audience, Principal};
use crate::session_activity::TurnOriginKind;

fn caller_audience(caller: &SessionProcessSource) -> StoreResult<Audience> {
    audience(caller.active_turn_origin, caller.is_desktop_turn_attended())
}

fn audience(origin: Option<TurnOriginKind>, desktop: bool) -> StoreResult<Audience> {
    match origin {
        Some(TurnOriginKind::Desktop) if desktop => Ok(Audience::Desktop),
        Some(TurnOriginKind::ImPrivate) => Ok(Audience::Private),
        Some(TurnOriginKind::Automation) => Ok(Audience::Curator),
        _ => Err(KbAccessDenied),
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn dispatch(
    verb: String,
    request: Value,
    store: Arc<KnowledgeStore>,
    sidecar_id: String,
    generation: u64,
    caller: SessionProcessSource,
    data_dir: PathBuf,
    scope: Scope,
) -> StoreResult<Value> {
    let mode = caller_audience(&caller)?;
    let agent = crate::im::config_store::project_agent_for_workspace(&caller.workspace_path)
        .map_err(|_| KbAccessDenied)?
        .ok_or(KbAccessDenied)?;
    let actor = Principal {
        project: crate::im::project_id_for_agent(&agent),
        agent,
        session: caller.product_session_id.clone(),
        generation,
        audience: mode,
    };
    if mode == Audience::Curator {
        if !matches!(verb.as_str(), "search" | "timeline" | "read" | "propose")
            || scope.0.len() != 1
        {
            return Err(KbAccessDenied);
        }
        let kb = scope.0[0].clone();
        let authority = WriteAuthority::new(sidecar_id, generation, caller, data_dir, &kb).await;
        return blocking(move || {
            let library = store.get(&kb)?;
            if library.curator_agent_id.as_ref() != Some(&actor.agent) {
                return Err(KbAccessDenied);
            }
            let _guard = authority.pin_access(&library, true)?;
            store.controlled(&actor, &verb, request)
        })
        .await;
    }
    blocking(move || {
        let _session = crate::utils::file_lock::acquire_file_lock_blocking(
            &data_dir.join("sessions.lock"),
            crate::utils::file_lock::FileLockOptions {
                timeout: std::time::Duration::ZERO,
                ..Default::default()
            },
        )
        .map_err(|_| KbStoreUnavailable)?;
        if crate::session_metadata::is_group_chat_session(&data_dir, &actor.session)? {
            return Err(KbAccessDenied);
        }
        crate::session_metadata::knowledge_base_ids_for_session(&data_dir, &actor.session)?;
        let manager = get_sidecar_state()
            .ok_or(KbStoreUnavailable)?
            .try_lock()
            .map_err(|_| KbStoreUnavailable)?;
        let current = manager
            .resolve_session_process_source(&sidecar_id, generation)
            .ok_or(KbAccessDenied)?;
        if current.product_session_id != actor.session
            || current.workspace_path != caller.workspace_path
            || caller_audience(&current)? != mode
        {
            return Err(KbAccessDenied);
        }
        store.controlled(&actor, &verb, request)
    })
    .await
}

#[test]
fn no_group_or_unknown_memory_audience() {
    for origin in [
        None,
        Some(TurnOriginKind::ImGroup),
        Some(TurnOriginKind::Unknown),
        Some(TurnOriginKind::SessionInbox),
    ] {
        assert!(audience(origin, true).is_err());
    }
    assert!(audience(Some(TurnOriginKind::Desktop), false).is_err());
}

#[test]
fn desktop_completion_keeps_memory_access() {
    let mut caller = SessionProcessSource {
        product_session_id: "s-1".into(),
        workspace_path: PathBuf::from("/ws"),
        interactive: true,
        attended_desktop: false,
        background_desktop_completion: true,
        active_turn_origin: Some(TurnOriginKind::Desktop),
        active_delegation: None,
        is_builtin_runtime: true,
        active_task_id: None,
        active_turn_id: None,
    };
    assert!(matches!(caller_audience(&caller), Ok(Audience::Desktop)));
    caller.background_desktop_completion = false;
    assert!(caller_audience(&caller).is_err());
    caller.active_turn_origin = Some(TurnOriginKind::ImGroup);
    caller.background_desktop_completion = true;
    assert!(caller_audience(&caller).is_err());
}
