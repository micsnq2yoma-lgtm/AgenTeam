//! Session-owned Goal state and lifecycle.
//!
//! A Goal is an extension of one AgenTeam Session. It is not a scheduled
//! Task, a CronTask projection, or a Task Center record. The module owns the
//! durable concurrency protocol used by desktop, IM, and Agent Channel turns.

pub mod commands;
pub(crate) mod dependencies;
mod execution;
mod init;
mod manager;
mod scheduler;
pub(crate) use scheduler::signal_change;
mod store;
mod types;

pub use init::initialize_session_goal_manager;
pub(crate) use manager::GoalTerminalSidecarAuthority;
pub use manager::{get_session_goal_manager, SessionGoalManager};
pub use types::{
    GoalContinuationRequest, GoalDeliveryOutboxItem, GoalEndConditions, GoalMutationError,
    GoalMutationErrorCode, GoalStatus, GoalTerminalActor, GoalTerminalOutcome, GoalTurnAuthority,
    GoalTurnFinalization, GoalTurnFinalizationRequest, GoalTurnKind, SessionGoal,
    SessionGoalConfig, SessionGoalView,
};
