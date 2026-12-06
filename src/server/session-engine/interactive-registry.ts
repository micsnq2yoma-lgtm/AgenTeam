import type { ExecutorKind } from '../../shared/executionTarget';

export type InteractiveKind = 'permission' | 'ask_user' | 'plan_review';

export type PermissionDecision = 'deny' | 'allow_once' | 'always_allow';

export interface PlanReviewDecision {
  approved: boolean;
  feedback?: string;
}

export interface PendingInteractiveRequest {
  requestId: string;
  kind: InteractiveKind;
  executorId: string;
  executorKind: ExecutorKind;
  createdAt?: number;
  respondPermission?: (decision: PermissionDecision) => Promise<boolean> | boolean;
  respondPermissionOption?: (optionId: string) => Promise<boolean> | boolean;
  /**
   * Optional executor-specific handler invoked when the session permission mode
   * is elevated to `full_access`. If omitted for a `permission` request, the
   * registry falls back to `respondPermission('allow_once')`.
   */
  allowForFullAccess?: () => Promise<boolean> | boolean;
  respondAskUserQuestion?: (answers: Record<string, string>) => Promise<boolean> | boolean;
  respondPlanReview?: (decision: PlanReviewDecision) => Promise<boolean> | boolean;
  cancel?: (reason: string) => Promise<void> | void;
}

export interface PendingInteractiveSummary {
  requestId: string;
  kind: InteractiveKind;
  executorId: string;
  executorKind: ExecutorKind;
  createdAt: number;
}

export interface InteractiveDispatchResult {
  handled: boolean;
  executorId?: string;
  executorKind?: ExecutorKind;
  error?: string;
}

/**
 * Unified registry for interactive requests (`permission`, `ask_user`, `plan_review`)
 * across all TurnExecutors sharing a single Session.
 *
 * Routes responses strictly by `requestId` to the originating executor so concurrent
 * or warm-standby executors never steal or drop each other's pending prompts.
 */
export class InteractiveRequestRegistry {
  private readonly pending = new Map<string, PendingInteractiveRequest & { createdAt: number }>();

  register(entry: PendingInteractiveRequest): () => void {
    const normalized = {
      ...entry,
      createdAt: entry.createdAt ?? Date.now(),
    };
    this.pending.set(entry.requestId, normalized);
    return () => {
      const current = this.pending.get(entry.requestId);
      if (current === normalized) {
        this.pending.delete(entry.requestId);
      }
    };
  }

  unregister(requestId: string): boolean {
    return this.pending.delete(requestId);
  }

  get(requestId: string): PendingInteractiveSummary | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    return {
      requestId: entry.requestId,
      kind: entry.kind,
      executorId: entry.executorId,
      executorKind: entry.executorKind,
      createdAt: entry.createdAt,
    };
  }

  has(requestId: string, kind?: InteractiveKind): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    return kind ? entry.kind === kind : true;
  }

  listPending(kind?: InteractiveKind): PendingInteractiveSummary[] {
    const out: PendingInteractiveSummary[] = [];
    for (const entry of this.pending.values()) {
      if (kind && entry.kind !== kind) continue;
      out.push({
        requestId: entry.requestId,
        kind: entry.kind,
        executorId: entry.executorId,
        executorKind: entry.executorKind,
        createdAt: entry.createdAt,
      });
    }
    return out;
  }

  get size(): number {
    return this.pending.size;
  }

  async respondPermission(
    requestId: string,
    decision: PermissionDecision,
  ): Promise<InteractiveDispatchResult> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind !== 'permission') {
      return { handled: false, error: `No pending permission request for ${requestId}` };
    }
    if (!entry.respondPermission) {
      return {
        handled: false,
        executorId: entry.executorId,
        executorKind: entry.executorKind,
        error: `Permission request ${requestId} does not support decision responses`,
      };
    }
    const accepted = await entry.respondPermission(decision);
    if (accepted) {
      this.pending.delete(requestId);
    }
    return {
      handled: accepted,
      executorId: entry.executorId,
      executorKind: entry.executorKind,
      ...(accepted ? {} : { error: `Executor rejected permission response for ${requestId}` }),
    };
  }

  async respondPermissionOption(
    requestId: string,
    optionId: string,
  ): Promise<InteractiveDispatchResult> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind !== 'permission') {
      return { handled: false, error: `No pending permission request for ${requestId}` };
    }
    if (!entry.respondPermissionOption) {
      return {
        handled: false,
        executorId: entry.executorId,
        executorKind: entry.executorKind,
        error: `Permission request ${requestId} does not support option responses`,
      };
    }
    const accepted = await entry.respondPermissionOption(optionId);
    if (accepted) {
      this.pending.delete(requestId);
    }
    return {
      handled: accepted,
      executorId: entry.executorId,
      executorKind: entry.executorKind,
      ...(accepted ? {} : { error: `Executor rejected permission option for ${requestId}` }),
    };
  }

  async respondAskUserQuestion(
    requestId: string,
    answers: Record<string, string>,
  ): Promise<InteractiveDispatchResult> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind !== 'ask_user') {
      return { handled: false, error: `No pending ask_user request for ${requestId}` };
    }
    if (!entry.respondAskUserQuestion) {
      return {
        handled: false,
        executorId: entry.executorId,
        executorKind: entry.executorKind,
        error: `ask_user request ${requestId} has no response handler`,
      };
    }
    const accepted = await entry.respondAskUserQuestion(answers);
    if (accepted) {
      this.pending.delete(requestId);
    }
    return {
      handled: accepted,
      executorId: entry.executorId,
      executorKind: entry.executorKind,
      ...(accepted ? {} : { error: `Executor rejected ask_user response for ${requestId}` }),
    };
  }

  async respondPlanReview(
    requestId: string,
    decision: PlanReviewDecision,
  ): Promise<InteractiveDispatchResult> {
    const entry = this.pending.get(requestId);
    if (!entry || entry.kind !== 'plan_review') {
      return { handled: false, error: `No pending plan_review request for ${requestId}` };
    }
    if (!entry.respondPlanReview) {
      return {
        handled: false,
        executorId: entry.executorId,
        executorKind: entry.executorKind,
        error: `plan_review request ${requestId} has no response handler`,
      };
    }
    const accepted = await entry.respondPlanReview(decision);
    if (accepted) {
      this.pending.delete(requestId);
    }
    return {
      handled: accepted,
      executorId: entry.executorId,
      executorKind: entry.executorKind,
      ...(accepted ? {} : { error: `Executor rejected plan_review response for ${requestId}` }),
    };
  }

  /**
   * Release all currently pending `permission` prompts when the session elevates
   * to `full_access`. Never touches `ask_user` or `plan_review` requests.
   */
  async releasePendingForFullAccess(): Promise<string[]> {
    const released: string[] = [];
    const snapshot = Array.from(this.pending.values()).filter(
      (entry) => entry.kind === 'permission',
    );
    for (const entry of snapshot) {
      let accepted = false;
      try {
        if (entry.allowForFullAccess) {
          accepted = await entry.allowForFullAccess();
        } else if (entry.respondPermission) {
          accepted = await entry.respondPermission('allow_once');
        }
      } catch {
        accepted = false;
      }
      if (accepted) {
        this.pending.delete(entry.requestId);
        released.push(entry.requestId);
      }
    }
    return released;
  }

  async cancelAll(
    reason: string,
    filter?: { executorId?: string; executorKind?: ExecutorKind },
  ): Promise<string[]> {
    const cancelled: string[] = [];
    const snapshot = Array.from(this.pending.values()).filter((entry) => {
      if (filter?.executorId && entry.executorId !== filter.executorId) return false;
      if (filter?.executorKind && entry.executorKind !== filter.executorKind) return false;
      return true;
    });
    for (const entry of snapshot) {
      this.pending.delete(entry.requestId);
      cancelled.push(entry.requestId);
      try {
        await entry.cancel?.(reason);
      } catch {
        // Best-effort cleanup during executor disposal or session shutdown.
      }
    }
    return cancelled;
  }
}
