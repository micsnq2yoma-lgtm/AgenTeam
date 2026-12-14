import { getSessionEngine as getEngineForQuota } from './selector';
import {
  setSubscriptionQuotaCredentialRefresher,
  setSubscriptionQuotaReader,
} from '../subscription-quota-refresh';

setSubscriptionQuotaReader(() => getEngineForQuota().readSubscriptionQuota());
setSubscriptionQuotaCredentialRefresher(() => {
  const engine = getEngineForQuota();
  return engine.refreshSubscriptionQuotaCredentials
    ? engine.refreshSubscriptionQuotaCredentials()
    : Promise.resolve(false);
});

export {
  getAskUserQuestionResponseEngine,
  getPermissionResponseEngine,
  getPlanApprovalResponseEngine,
  getSessionEngine,
  getSessionEngineKind,
  getSessionRuntimeType,
  prewarmExternalRuntimeAtSelector,
  restoreInitialExternalSessionAtSelector,
  retryLastExternalUserMessageAtSelector,
  stopActiveTurn,
  stopOwnedTurn,
  stopOwnedTurnByQueueId,
  updateExternalRuntimeConfigAtSelector,
  updateSessionActiveTargetAtSelector,
} from './selector';
export {
  DEFAULT_CONTEXT_PACK_MAX_TOKENS,
  DEFAULT_RECENT_FULL_TURNS,
  DeltaHandoffProjector,
  estimateTokens,
  invalidateNativeCursorsAfterRewind,
  mergeNativeThreadCursor,
  projectTranscriptFromSessionMessages,
  type ActiveTaskState,
  type ContextProjectionInput,
  type ContextProjectionResult,
  type DeltaHandoffProjectorOptions,
  type TranscriptAttachmentRef,
  type TranscriptToolSummary,
  type TranscriptTurnRecord,
} from './context-bridge';
export {
  InteractiveRequestRegistry,
  type InteractiveDispatchResult,
  type InteractiveKind,
  type PendingInteractiveRequest,
  type PendingInteractiveSummary,
  type PermissionDecision,
  type PlanReviewDecision,
} from './interactive-registry';
export {
  DEFAULT_WARM_STANDBY_TTL_MS,
  TurnExecutorRouter,
  type PoolEntrySnapshot,
  type RouterMetadataSyncPayload,
  type RunTurnInput,
  type RunTurnOutput,
  type TurnExecutor,
  type TurnExecutorFactory,
  type TurnExecutorRequest,
  type TurnExecutorResult,
  type TurnExecutorRouterOptions,
} from './turn-executor-router';
export { goalOrchestrator } from './goal-orchestrator';
export { withScheduledTurnDispatchLock } from './scheduled-turn-lock';
export {
  beginTaskSessionBirth,
  runTaskSessionBirthAdmission,
} from './task-session-birth';
export type {
  DesktopAdmissionResult,
  DesktopMessageRequest,
  ImAdmissionResult,
  ImCancelResult,
  ImMessageRequest,
  InboxMessageRequest,
  InjectedTurnRequest,
  InjectedTurnResult,
  SessionEngine,
  SessionEngineKind,
} from './types';

export { inspectRuntime } from './runtime-inspection';
export { startSessionActivityReporting } from './activity-reporter';

export { queryRuntimeModels } from '../runtimes/external-session';
