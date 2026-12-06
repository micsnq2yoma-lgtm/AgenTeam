import { getSessionEngine as getEngineForQuota } from './selector';
import { setSubscriptionQuotaReader } from '../subscription-quota-refresh';

setSubscriptionQuotaReader(() => getEngineForQuota().readSubscriptionQuota());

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
} from './selector';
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
