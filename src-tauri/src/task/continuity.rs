use super::*;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadKey {
    platform: String,
    container_id: String,
    thread_id: String,
}

fn field(value: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > 1024 || value.chars().any(char::is_control) {
        return Err("invalid Task continuity field".into());
    }
    Ok(value.to_string())
}
impl ThreadKey {
    pub fn new(platform: &str, container_id: &str, thread_id: &str) -> Result<Self, String> {
        let platform = field(platform)?.to_ascii_lowercase();
        if !platform
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("invalid platform".into());
        }
        Ok(Self {
            platform,
            container_id: field(container_id)?,
            thread_id: field(thread_id)?,
        })
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThreadRole {
    Owner,
    Observer,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Subscription {
    Active,
    Dormant,
    Revoked,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    #[serde(flatten)]
    key: ThreadKey,
    role: ThreadRole,
    status: Subscription,
    bound_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceKind {
    Deployment,
    Verification,
    PrMerged,
    HumanApproval,
    Custom,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Verification {
    Pending,
    Satisfied,
    Waived,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    id: String,
    label: String,
    kind: EvidenceKind,
    required: bool,
    status: Verification,
    #[serde(skip_serializing_if = "Option::is_none")]
    proof: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified_by: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Continuity {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    external_threads: Vec<Binding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) external_follow_up: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    prior_evidence: Vec<Vec<Evidence>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    completion_evidence: Vec<Evidence>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) missing_evidence: Vec<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    dormant_on_complete: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    dormant: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) revoked: bool,
}

// Supplied by the trusted channel adapter after a fresh access check. Never a wire DTO.
pub(crate) struct ThreadActor {
    pub key: ThreadKey,
    pub human: bool,
    pub authorized: bool,
    pub actor_id: String,
}

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ContinuityAction {
    Bind {
        platform: String,
        container_id: String,
        thread_id: String,
        role: ThreadRole,
    },
    Revoke,
    Add {
        id: String,
        label: String,
        kind: EvidenceKind,
        required: bool,
    },
    Satisfy {
        id: String,
        proof: String,
    },
    Waive {
        id: String,
        proof: String,
    },
    DormantOnComplete {
        enabled: bool,
    },
}

// Internal capability only. No request struct deserializes a wake or an audit principal.
pub(super) enum TransitionIntent {
    Normal,
    ExternalThreadWake { actor: ThreadActor, note: String },
}

pub(crate) enum EvidencePrincipal {
    Api,
    Agent(String),
}

impl Continuity {
    pub(crate) fn thread_state(&self, key: &ThreadKey) -> Option<(ThreadRole, Subscription)> {
        self.external_threads
            .iter()
            .find(|binding| &binding.key == key)
            .map(|binding| (binding.role, binding.status))
    }

    pub(crate) fn require_ordinary_access(&self, from: TaskStatus) -> Result<(), String> {
        if self.revoked {
            return Err("Task permanently revoked".into());
        }
        if self.dormant
            || (self.tracked() && matches!(from, TaskStatus::Done | TaskStatus::Archived))
        {
            return Err("dormant Task requires authorized external-thread wake".into());
        }
        Ok(())
    }

    pub(crate) fn tracked(&self) -> bool {
        self.dormant_on_complete || !self.external_threads.is_empty()
    }
    fn set_state(&mut self, status: Subscription, now: i64) {
        self.dormant = status == Subscription::Dormant;
        for binding in &mut self.external_threads {
            if binding.status != Subscription::Revoked && binding.status != status {
                binding.status = status;
                binding.updated_at = now;
            }
        }
    }
    pub(super) fn revoke(&mut self, now: i64) {
        self.revoked = true;
        self.missing_evidence.clear();
        self.set_state(Subscription::Revoked, now);
    }
    fn pending(&self) -> Vec<String> {
        self.completion_evidence
            .iter()
            .filter(|e| e.required && e.status == Verification::Pending)
            .map(|e| e.id.clone())
            .collect()
    }
    pub(super) fn finish(&mut self, to: TaskStatus, now: i64) -> TaskStatus {
        if matches!(
            to,
            TaskStatus::Done | TaskStatus::Stopped | TaskStatus::Blocked
        ) {
            self.external_follow_up = None;
        }
        if to == TaskStatus::Done {
            self.missing_evidence = self.pending();
            if !self.missing_evidence.is_empty() {
                return TaskStatus::Blocked;
            }
            if self.tracked() && !self.revoked {
                self.set_state(Subscription::Dormant, now)
            }
        }
        to
    }
    pub(super) fn transition(
        &mut self,
        from: TaskStatus,
        to: TaskStatus,
        now: i64,
        intent: TransitionIntent,
    ) -> Result<TaskStatus, String> {
        let follow_up = match intent {
            TransitionIntent::Normal => {
                if matches!(to, TaskStatus::Todo | TaskStatus::Running) {
                    self.require_ordinary_access(from)?;
                }
                None
            }
            TransitionIntent::ExternalThreadWake { actor, note } => {
                if from != TaskStatus::Done || to != TaskStatus::Todo || !self.can_wake(&actor) {
                    return Err("external wake denied".into());
                }
                Some(note)
            }
        };
        if to == TaskStatus::Todo {
            self.external_follow_up = follow_up;
            if self.dormant && !self.completion_evidence.is_empty() {
                self.prior_evidence.push(self.completion_evidence.clone());
                for item in &mut self.completion_evidence {
                    item.status = Verification::Pending;
                    item.verified_at = None;
                    item.verified_by = None;
                    item.proof = None;
                }
            }
            self.missing_evidence.clear();
            self.set_state(Subscription::Active, now);
        }
        if to == TaskStatus::Stopped && self.tracked() {
            self.revoke(now)
        }
        Ok(self.finish(to, now))
    }
    pub(super) fn add(
        &mut self,
        id: &str,
        label: &str,
        kind: EvidenceKind,
        required: bool,
    ) -> Result<(), String> {
        let id = field(id)?;
        if self.completion_evidence.iter().any(|e| e.id == id) {
            return Err("duplicate evidence id".into());
        }
        self.completion_evidence.push(Evidence {
            id,
            label: field(label)?,
            kind,
            required,
            status: Verification::Pending,
            proof: None,
            verified_at: None,
            verified_by: None,
        });
        Ok(())
    }
    pub(super) fn confirm(
        &mut self,
        id: &str,
        proof: &str,
        waive: bool,
        principal: EvidencePrincipal,
    ) -> Result<(), String> {
        let e = self
            .completion_evidence
            .iter_mut()
            .find(|e| e.id == id && e.status == Verification::Pending)
            .ok_or("unknown or already confirmed evidence")?;
        let verified_by = match principal {
            EvidencePrincipal::Api => "api".to_owned(),
            EvidencePrincipal::Agent(session) => format!("agent:{}", field(&session)?),
        };
        e.proof = Some(field(proof)?);
        e.verified_at = Some(now_ms());
        e.verified_by = Some(verified_by);
        e.status = if waive {
            Verification::Waived
        } else {
            Verification::Satisfied
        };
        Ok(())
    }
    pub(super) fn can_wake(&self, actor: &ThreadActor) -> bool {
        self.dormant
            && !self.revoked
            && actor.human
            && actor.authorized
            && field(&actor.actor_id).is_ok()
            && self.external_threads.iter().any(|b| {
                b.key == actor.key
                    && b.role == ThreadRole::Owner
                    && b.status == Subscription::Dormant
            })
    }
}

impl TaskStore {
    pub(crate) async fn find_tasks_by_external_thread(
        &self,
        platform: &str,
        container_id: &str,
        thread_id: &str,
    ) -> Result<Vec<Task>, String> {
        let key = ThreadKey::new(platform, container_id, thread_id)?;
        Ok(self
            .inner
            .read()
            .await
            .values()
            .filter(|t| {
                !t.deleted
                    && !t.continuity.revoked
                    && t.status != TaskStatus::Archived
                    && t.continuity
                        .external_threads
                        .iter()
                        .any(|b| b.key == key && b.status != Subscription::Revoked)
            })
            .cloned()
            .collect())
    }

    pub(crate) async fn bind_external_thread(
        &self,
        id: &str,
        key: ThreadKey,
        role: ThreadRole,
    ) -> Result<Task, String> {
        self.edit_continuity(id, move |c| {
            if c.external_threads.iter().any(|b| b.key == key) {
                return Err("thread already bound".into());
            }
            let now = now_ms();
            c.external_threads.push(Binding {
                key,
                role,
                status: Subscription::Active,
                bound_at: now,
                updated_at: now,
            });
            Ok(())
        })
        .await
    }

    pub(crate) async fn unbind_or_revoke_external_thread(&self, id: &str) -> Result<Task, String> {
        let control = crate::task_scheduler::acquire_task_control(id).await;
        let task = self.get(id).await.ok_or("unknown Task")?;
        if !task.continuity.tracked() || is_managed_task(&task) {
            return Err("not a thread-enabled Task".into());
        }
        self.update_status_with_task_control_held(
            TaskUpdateStatusInput {
                id: id.into(),
                status: TaskStatus::Stopped,
                actor: TransitionActor::Agent,
                source: Some(TransitionSource::Cli),
                message: Some("External subscriptions revoked".into()),
            },
            &control,
        )
        .await
        .map(|v| v.0)
    }

    async fn edit_continuity(
        &self,
        id: &str,
        edit: impl FnOnce(&mut Continuity) -> Result<(), String>,
    ) -> Result<Task, String> {
        let _control = crate::task_scheduler::acquire_task_control(id).await;
        self.ensure_writable()?;
        let mut inner = self.inner.write().await;
        let mut task = inner.get(id).cloned().ok_or("unknown Task")?;
        if task.deleted
            || is_managed_task(&task)
            || task.continuity.revoked
            || matches!(
                task.status,
                TaskStatus::Archived | TaskStatus::Done | TaskStatus::Stopped
            )
            || task.dispatch_origin == TaskDispatchOrigin::AttachedSession
        {
            return Err("Task does not accept continuity changes".into());
        }
        let waiting = !task.continuity.missing_evidence.is_empty();
        edit(&mut task.continuity)?;
        let now = now_ms();
        task.updated_at = now;
        let from = task.status;
        let mut event = None;
        if waiting
            && from == TaskStatus::Blocked
            && task.continuity.finish(TaskStatus::Done, now) == TaskStatus::Done
        {
            let transition = StatusTransition {
                from: Some(from),
                to: TaskStatus::Done,
                at: now,
                actor: TransitionActor::Agent,
                source: Some(TransitionSource::Cli),
                message: Some("Completion evidence confirmed".into()),
            };
            task.status = TaskStatus::Done;
            task.status_history.push(transition.clone());
            event = notification::record_event(&mut task, Some(&transition), None);
        }
        let mut next = inner.clone();
        next.insert(id.to_string(), task.clone());
        Self::persist_locked(&self.jsonl_path, &next)?;
        *inner = next;
        drop(inner);
        notification_worker::after_commit(&task, event.as_ref());
        emit_task_event(
            "task:status-changed",
            serde_json::json!({"taskId":id,"from":from.as_str(),"to":task.status.as_str(),"at":now,"actor":"agent","source":"cli"}),
        );
        Ok(task)
    }

    pub(crate) async fn change_continuity(
        &self,
        id: &str,
        action: ContinuityAction,
        principal: EvidencePrincipal,
    ) -> Result<Task, String> {
        use ContinuityAction::*;
        match action {
            Bind {
                platform,
                container_id,
                thread_id,
                role,
            } => {
                self.bind_external_thread(
                    id,
                    ThreadKey::new(&platform, &container_id, &thread_id)?,
                    role,
                )
                .await
            }
            Revoke => self.unbind_or_revoke_external_thread(id).await,
            Add {
                id: key,
                label,
                kind,
                required,
            } => {
                self.edit_continuity(id, |c| c.add(&key, &label, kind, required))
                    .await
            }
            Satisfy { id: key, proof } => {
                self.edit_continuity(id, |c| c.confirm(&key, &proof, false, principal))
                    .await
            }
            Waive { id: key, proof } => {
                self.edit_continuity(id, |c| c.confirm(&key, &proof, true, principal))
                    .await
            }
            DormantOnComplete { enabled } => {
                self.edit_continuity(id, |c| {
                    c.dormant_on_complete = enabled;
                    Ok(())
                })
                .await
            }
        }
    }

    pub(crate) async fn wake_dormant_task_from_external_thread(
        &self,
        id: &str,
        actor: ThreadActor,
        note: &str,
    ) -> Result<Task, String> {
        let control = crate::task_scheduler::acquire_task_control(id).await;
        self.prepare_external_wake(id, actor, note, &control)
            .await?;
        crate::task_application::TaskApplication::new(self, None)
            .run_with_control_and_origin(
                id,
                &control,
                TransitionActor::User,
                Some(TransitionSource::Rerun),
            )
            .await
            .map(|result| result.task)
            .map_err(|e| e.to_string())
    }

    pub(super) async fn prepare_external_wake(
        &self,
        id: &str,
        actor: ThreadActor,
        note: &str,
        control: &crate::task_scheduler::TaskControlGuard,
    ) -> Result<Task, String> {
        let task = self.get(id).await.ok_or("unknown Task")?;
        if task.status != TaskStatus::Done
            || !task.continuity.can_wake(&actor)
            || is_managed_task(&task)
            || crate::task_scheduler::get_task_scheduler()
                .execution_projection(id)
                .await
                .is_some()
        {
            return Err("external wake denied".into());
        }
        // Follow-ups may contain coalesced turns or long Telegram fragments.
        // Keep key validation strict and the status ledger single-line.
        let note = note.trim();
        if note.is_empty()
            || note.len() > 64 * 1024
            || note
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
        {
            return Err("invalid Task follow-up".into());
        }
        let preview: String = note
            .chars()
            .take(160)
            .map(|c| if c.is_whitespace() { ' ' } else { c })
            .collect();
        let message = format!(
            "External wake {} {} {} by {}: {}",
            actor.key.platform,
            actor.key.container_id,
            actor.key.thread_id,
            field(&actor.actor_id)?,
            preview
        );
        self.commit_status(
            TaskUpdateStatusInput {
                id: id.into(),
                status: TaskStatus::Todo,
                actor: TransitionActor::User,
                source: Some(TransitionSource::Rerun),
                message: Some(message),
            },
            control,
            TransitionIntent::ExternalThreadWake {
                actor,
                note: note.to_owned(),
            },
            &crate::task_scheduler::TaskStopOptions::default(),
        )
        .await
        .map(|v| v.0)
    }
}
