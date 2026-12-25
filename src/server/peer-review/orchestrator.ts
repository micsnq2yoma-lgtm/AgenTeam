import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type {
  CancelPeerReviewRunResponse,
  CreatePeerReviewRunRequest,
  PeerReviewPolicyConfig,
  PeerReviewRun,
  PeerReviewSeatSpec,
  SubmitPeerReviewDecisionRequest,
} from '../../shared/types/peer-review';
import type { RuntimeType } from '../../shared/types/runtime';
import {
  assertPeerReviewReadOnlyDelivery,
  createPeerReviewAutoDenyHandler,
  type PeerReviewAutoDenyResult,
  type PeerReviewLockedLaunchConfig,
} from './guardrails';
import {
  buildRound1Prompt,
  buildRound2AnonymousPrompt,
  buildSynthesisPrompt,
  buildSynthesisRepairPrompt,
  extractSeatBallots,
  extractSynthesisJson,
} from './prompts-and-parser';
import type { PeerReviewRustClient } from './rust-client';
import {
  auditPeerReviewToolTrajectory,
  type PeerReviewToolCallRecord,
} from './tool-audit';

export const DEFAULT_PEER_REVIEW_POLICY: Readonly<PeerReviewPolicyConfig> = Object.freeze({
  inactivityTimeoutMs: 180_000,
  round1HardTimeoutMs: 1_800_000, // 30 min
  round2HardTimeoutMs: 1_800_000, // 30 min
  synthesisHardTimeoutMs: 900_000, // 15 min
  waitingUserActionPolicy: 'auto_deny_continue',
});

export function resolveEffectivePeerReviewPolicy(
  policy?: Partial<PeerReviewPolicyConfig>,
): PeerReviewPolicyConfig {
  return {
    ...DEFAULT_PEER_REVIEW_POLICY,
    ...(policy ?? {}),
  };
}

export const SYNTHESIS_REPAIR_TIMEOUT_MS = 15_000;

export interface SeatTurnCallbacks {
  onDispatched: (runSessionId: string) => Promise<void> | void;
  onActivity: () => void;
  onWaitingUserAction: () => PeerReviewAutoDenyResult;
}

export interface SeatTurnExecutionResult {
  status: 'succeeded' | 'failed' | 'cancelled';
  rawContent?: string;
  errorCode?: string;
  errorMessage?: string;
  /** True only when the failure happened BEFORE the request was dispatched to the model/runtime. */
  failedBeforeDispatch?: boolean;
  /** True when the target Sidecar's turn-end hook has already submitted this attempt to Rust `/sink`. */
  alreadySunk?: boolean;
  toolCalls?: PeerReviewToolCallRecord[];
  runSessionId?: string;
}

export interface SeatTurnRunnerInput {
  runId: string;
  fence: number;
  target: 'r1' | 'r2' | 'synthesis';
  seat: PeerReviewSeatSpec;
  attempt: number;
  prompt: string;
  lockedConfig: PeerReviewLockedLaunchConfig;
  signal: AbortSignal;
  /** Optional ballot nonce persisted onto `peerReviewRunContext` for direct Sidecar `/sink`. */
  ballotNonce?: string;
  /** Optional caller workspace path persisted onto `peerReviewRunContext` for `--add-dir` binding. */
  callerWorkspacePath?: string;
  /** Pre-allocated sibling seat session IDs for cross-seat tool trajectory auditing. */
  otherSeatSessionIds?: string[];
  /** Optional home directory override for deterministic cross-seat / sensitive-path auditing. */
  homeDir?: string;
  /** Pre-allocated session ID for this seat attempt so sibling seats know it before dispatch. */
  preallocatedRunSessionId?: string;
  /** When true (synthesis / repair), Sidecar writes a staging file instead of posting `/sink` directly. */
  captureOnly?: boolean;
  /** Optional existing runSessionId for single-shot synthesis JSON repair. */
  reuseRunSessionId?: string;
  callbacks: SeatTurnCallbacks;
}

export interface PeerReviewLifecycleHooks {
  /** Invoked whenever `cardPayload` is created or updated (e.g. entering `wait_for_user` or after decision). */
  onCardUpdated?: (
    run: PeerReviewRun,
    opts?: { rearmPendingReminder?: boolean },
  ) => Promise<void> | void;
  /** Invoked once when a run completes synthesis and enters `wait_for_user`. */
  onWaitForUser?: (run: PeerReviewRun) => Promise<void> | void;
}

export type SeatTurnRunner = (input: SeatTurnRunnerInput) => Promise<SeatTurnExecutionResult>;
export type SessionAborter = (runSessionId: string) => Promise<void> | void;

export interface StartPeerReviewRunInput {
  request: CreatePeerReviewRunRequest;
  contextPacket: string;
  advisoryTeamWorkspacePath: string;
  callerWorkspacePath?: string;
  synthesizerSeat: PeerReviewSeatSpec;
  homeDir?: string;
}

export interface DecisionDispatchHandler {
  dispatchDecisionToMainSession: (params: {
    run: PeerReviewRun;
    outboxId: string;
    action: SubmitPeerReviewDecisionRequest['action'];
    selections: Record<string, string>;
    customNote?: string;
  }) => Promise<{ dispatchMessageId?: string }>;
  appendToBoundActiveMatter?: (params: {
    run: PeerReviewRun;
    selections: Record<string, string>;
    customNote?: string;
  }) => Promise<void>;
}

const NON_RETRYABLE_ERROR_CODES = new Set([
  'safety_filter',
  'quota_exhausted',
  'transport_outcome_unknown',
  'inactivity_timeout',
  'hard_timeout',
  'cancelled',
]);

function normalizeRuntimeType(runtime: string): RuntimeType {
  if (runtime === 'claude-code' || runtime === 'antigravity' || runtime === 'codex') {
    return runtime;
  }
  return 'builtin';
}

function classifyFailureErrorCode(err: unknown): { code: string; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (lower.includes('safety') || lower.includes('content_filter') || lower.includes('blocked by safety')) {
    return { code: 'safety_filter', message };
  }
  if (lower.includes('quota') || lower.includes('rate_limit') || lower.includes('429') || lower.includes('insufficient_quota')) {
    return { code: 'quota_exhausted', message };
  }
  return { code: 'runtime_error', message };
}

/**
 * Node-side orchestrator for ISS-041 multi-model peer review.
 * Rust `PeerReviewStore` is the single-writer authority; this orchestrator
 * executes read-only run-scoped turns, captures stdout, audits tool trajectories,
 * enforces D1-A / D3-A / D4-A guardrails, and reports every outcome via `/sink`.
 */
export class PeerReviewOrchestrator {
  private readonly activeAbortControllers = new Map<string, Set<AbortController>>();
  private readonly draftContents = new Map<string, Map<string, string>>();

  constructor(
    private readonly rustClient: PeerReviewRustClient,
    private readonly seatRunner: SeatTurnRunner,
    private readonly abortSession?: SessionAborter,
    private readonly lifecycleHooks?: PeerReviewLifecycleHooks,
  ) {}

  private registerAbortController(runId: string, controller: AbortController): () => void {
    let set = this.activeAbortControllers.get(runId);
    if (!set) {
      set = new Set();
      this.activeAbortControllers.set(runId, set);
    }
    set.add(controller);
    return () => {
      set?.delete(controller);
      if (set && set.size === 0) {
        this.activeAbortControllers.delete(runId);
      }
    };
  }

  private rememberDraft(runId: string, key: string, content: string): void {
    let map = this.draftContents.get(runId);
    if (!map) {
      map = new Map();
      this.draftContents.set(runId, map);
    }
    map.set(key, content);
  }

  private getDraft(runId: string, key: string): string | undefined {
    return this.draftContents.get(runId)?.get(key);
  }

  /**
   * Idempotently creates or retrieves a run, then drives R1 -> (R2) -> Synthesis -> WaitForUser.
   * If Rust reports `created: false`, returns the existing run immediately without re-dispatching.
   */
  async startAndExecuteRun(input: StartPeerReviewRunInput): Promise<PeerReviewRun> {
    const mergedPolicy: PeerReviewPolicyConfig = {
      inactivityTimeoutMs:
        input.request.policy?.inactivityTimeoutMs ??
        DEFAULT_PEER_REVIEW_POLICY.inactivityTimeoutMs,
      round1HardTimeoutMs:
        input.request.policy?.round1HardTimeoutMs ??
        DEFAULT_PEER_REVIEW_POLICY.round1HardTimeoutMs,
      round2HardTimeoutMs:
        input.request.policy?.round2HardTimeoutMs ??
        DEFAULT_PEER_REVIEW_POLICY.round2HardTimeoutMs,
      synthesisHardTimeoutMs:
        input.request.policy?.synthesisHardTimeoutMs ??
        DEFAULT_PEER_REVIEW_POLICY.synthesisHardTimeoutMs,
      waitingUserActionPolicy: 'auto_deny_continue',
    };

    const createdRes = await this.rustClient.createOrGetRun({
      ...input.request,
      policy: mergedPolicy,
    });
    if (!createdRes.created) {
      return createdRes.run;
    }

    return this.executeCreatedRun(createdRes.run, input);
  }

  /**
   * Drives a newly created `pending` run through R1 -> (R2) -> Synthesis -> WaitForUser.
   */
  async executeCreatedRun(
    initialRun: PeerReviewRun,
    input: StartPeerReviewRunInput,
  ): Promise<PeerReviewRun> {
    let run = await this.rustClient.advanceRun(initialRun.runId, {
      fence: initialRun.fence,
      targetPhase: 'round1_running',
    });

    // --- Round 1: Parallel Independent Review ---
    run = await this.executeRound1(run, input);
    if (run.phase === 'cancelled' || run.phase === 'failed') {
      return run;
    }

    const r1SucceededSeats = run.seats.filter((s) => s.r1.status === 'succeeded');
    // Guard: < 2 valid seats must NEVER enter pseudo-R2
    if (r1SucceededSeats.length < 2) {
      run = await this.rustClient.advanceRun(run.runId, {
        fence: run.fence,
        targetPhase: 'wait_for_user',
      });
      if (run.cardPayload) {
        await this.lifecycleHooks?.onCardUpdated?.(run);
      }
      await this.lifecycleHooks?.onWaitForUser?.(run);
      return run;
    }

    // --- Round 2: Shuffled Anonymous Cross-Critique (when two_round) ---
    if (run.roundMode === 'two_round') {
      run = await this.rustClient.advanceRun(run.runId, {
        fence: run.fence,
        targetPhase: 'round2_running',
      });
      run = await this.executeRound2(run, input);
      if (run.phase === 'cancelled' || run.phase === 'failed') {
        return run;
      }
    }

    // --- Single Clean Synthesis ---
    run = await this.rustClient.advanceRun(run.runId, {
      fence: run.fence,
      targetPhase: 'synthesizing',
    });
    run = await this.executeSynthesis(run, input);
    return run;
  }

  private async executeRound1(
    run: PeerReviewRun,
    input: StartPeerReviewRunInput,
  ): Promise<PeerReviewRun> {
    const fence = run.fence;
    const preallocatedIds = new Map<string, string>();
    for (const seat of run.seats) {
      preallocatedIds.set(seat.spec.seatId, seat.r1.runSessionId || randomUUID());
    }
    const otherIdsFor = (seatId: string): string[] =>
      run.seats
        .filter((s) => s.spec.seatId !== seatId)
        .map((s) => preallocatedIds.get(s.spec.seatId) ?? s.r1.runSessionId)
        .filter((id): id is string => Boolean(id));

    await Promise.all(
      run.seats.map(async (seat) => {
        const prompt = buildRound1Prompt({
          contextPacket: input.contextPacket,
          ballotNonce: seat.ballotNonce,
          seatDisplayName: seat.spec.displayName,
        });
        await this.executeSeatWithGuardrails({
          run,
          fence,
          target: 'r1',
          seatSpec: seat.spec,
          attempt: seat.r1.attempt,
          ballotNonce: seat.ballotNonce,
          prompt,
          hardTimeoutMs: run.policy.round1HardTimeoutMs,
          inactivityTimeoutMs: run.policy.inactivityTimeoutMs,
          advisoryTeamWorkspacePath: input.advisoryTeamWorkspacePath,
          callerWorkspacePath: input.callerWorkspacePath,
          homeDir: input.homeDir,
          preallocatedRunSessionId: preallocatedIds.get(seat.spec.seatId),
          getOtherSeatSessionIds: () => otherIdsFor(seat.spec.seatId),
        });
      }),
    );

    return this.rustClient.getRun(run.runId);
  }

  private async executeRound2(
    run: PeerReviewRun,
    input: StartPeerReviewRunInput,
  ): Promise<PeerReviewRun> {
    const fence = run.fence;
    const eligible = run.seats.filter((s) => s.r1.status === 'succeeded');
    const preallocatedIds = new Map<string, string>();
    for (const seat of eligible) {
      preallocatedIds.set(seat.spec.seatId, seat.r2?.runSessionId || randomUUID());
    }

    await Promise.all(
      eligible.map(async (seat) => {
        const ownDraft = this.readSeatDraft(run, seat.spec.seatId, 'r1');
        const peerDrafts = eligible
          .filter((other) => other.spec.seatId !== seat.spec.seatId)
          .map((other) => this.readSeatDraft(run, other.spec.seatId, 'r1'));

        const { prompt } = buildRound2AnonymousPrompt({
          contextPacket: input.contextPacket,
          ballotNonce: seat.ballotNonce,
          ownDraft,
          peerDrafts,
        });

        await this.executeSeatWithGuardrails({
          run,
          fence,
          target: 'r2',
          seatSpec: seat.spec,
          attempt: seat.r2?.attempt ?? 1,
          ballotNonce: seat.ballotNonce,
          prompt,
          hardTimeoutMs: run.policy.round2HardTimeoutMs,
          inactivityTimeoutMs: run.policy.inactivityTimeoutMs,
          advisoryTeamWorkspacePath: input.advisoryTeamWorkspacePath,
          callerWorkspacePath: input.callerWorkspacePath,
          homeDir: input.homeDir,
          preallocatedRunSessionId: preallocatedIds.get(seat.spec.seatId),
          getOtherSeatSessionIds: () =>
            eligible
              .filter((other) => other.spec.seatId !== seat.spec.seatId)
              .flatMap((other) => [
                preallocatedIds.get(other.spec.seatId),
                other.r2?.runSessionId,
                other.r1.runSessionId,
              ])
              .filter((id): id is string => Boolean(id)),
        });
      }),
    );

    return this.rustClient.getRun(run.runId);
  }

  private readSeatDraft(run: PeerReviewRun, seatId: string, round: 'r1' | 'r2'): string {
    const cached = this.getDraft(run.runId, `${round}:${seatId}`);
    if (cached) return cached;
    const seat = run.seats.find((s) => s.spec.seatId === seatId);
    const draftPath = round === 'r2' ? seat?.r2?.draftPath : seat?.r1.draftPath;
    if (draftPath && existsSync(draftPath)) {
      try {
        return readFileSync(draftPath, 'utf8');
      } catch {
        return '';
      }
    }
    return '';
  }

  private async executeSynthesis(
    run: PeerReviewRun,
    input: StartPeerReviewRunInput,
  ): Promise<PeerReviewRun> {
    const fence = run.fence;
    const seatDrafts = run.seats
      .filter((s) => s.r2?.status === 'succeeded' || s.r1.status === 'succeeded')
      .map((s) => {
        const round: 'r1' | 'r2' = s.r2?.status === 'succeeded' ? 'r2' : 'r1';
        const content = this.getDraft(run.runId, `${round}:${s.spec.seatId}`) ?? '';
        return {
          seatId: s.spec.seatId,
          displayName: s.spec.displayName,
          round,
          content,
        };
      });

    const prompt = buildSynthesisPrompt({
      contextPacket: input.contextPacket,
      assemblyNonce: run.assemblyNonce,
      seatDrafts,
    });

    let lockedConfig: PeerReviewLockedLaunchConfig;
    try {
      lockedConfig = assertPeerReviewReadOnlyDelivery({
        employeeId: input.synthesizerSeat.employeeId,
        runtime: normalizeRuntimeType(input.synthesizerSeat.runtime),
        advisoryTeamWorkspacePath: input.advisoryTeamWorkspacePath,
        callerWorkspacePath: input.callerWorkspacePath,
        homeDir: input.homeDir,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.rustClient.ingestSink(run.runId, {
        target: 'synthesis',
        attempt: run.synthesis.attempt,
        fence,
        terminalStatus: 'failed',
        errorCode: 'PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED',
        errorMessage: msg,
      });
      return this.rustClient.getRun(run.runId);
    }

    const synthResult = await this.runWithTimeouts({
      runId: run.runId,
      fence,
      target: 'synthesis',
      seat: input.synthesizerSeat,
      attempt: run.synthesis.attempt,
      prompt,
      lockedConfig,
      inactivityTimeoutMs: run.policy.inactivityTimeoutMs,
      hardTimeoutMs: run.policy.synthesisHardTimeoutMs,
      callerWorkspacePath: input.callerWorkspacePath,
      homeDir: input.homeDir,
      captureOnly: true,
    });

    const audit = auditPeerReviewToolTrajectory(synthResult.toolCalls ?? [], {
      ownSessionId: synthResult.runSessionId,
      homeDir: input.homeDir,
    });

    if (synthResult.status !== 'succeeded' || !synthResult.rawContent) {
      await this.rustClient.ingestSink(run.runId, {
        target: 'synthesis',
        attempt: run.synthesis.attempt,
        fence,
        terminalStatus: synthResult.status === 'cancelled' ? 'cancelled' : 'failed',
        errorCode: synthResult.errorCode ?? 'synthesis_failed',
        errorMessage: synthResult.errorMessage ?? 'Synthesis turn failed',
        blindSuspect: audit.blindSuspect,
        toolAuditHits: audit.toolAuditHits,
      });
      return this.rustClient.getRun(run.runId);
    }

    const rawMarkdown = synthResult.rawContent;
    let parsed = extractSynthesisJson(rawMarkdown, run.assemblyNonce);

    // At most ONE lightweight JSON format repair turn (<= 15s) on malformed/missing JSON
    if (!parsed.ok) {
      const repairRes = await this.runWithTimeouts({
        runId: run.runId,
        fence,
        target: 'synthesis',
        seat: input.synthesizerSeat,
        attempt: run.synthesis.attempt,
        prompt: buildSynthesisRepairPrompt(run.assemblyNonce),
        lockedConfig,
        inactivityTimeoutMs: SYNTHESIS_REPAIR_TIMEOUT_MS,
        hardTimeoutMs: SYNTHESIS_REPAIR_TIMEOUT_MS,
        callerWorkspacePath: input.callerWorkspacePath,
        homeDir: input.homeDir,
        captureOnly: true,
        reuseRunSessionId: synthResult.runSessionId,
        skipDispatchedStateUpdate: true,
      });
      const repairAudit = auditPeerReviewToolTrajectory(repairRes.toolCalls ?? [], {
        ownSessionId: synthResult.runSessionId,
        homeDir: input.homeDir,
      });
      if (repairAudit.blindSuspect) {
        audit.blindSuspect = true;
      }
      if (repairAudit.toolAuditHits.length > 0) {
        audit.toolAuditHits = Array.from(
          new Set([...audit.toolAuditHits, ...repairAudit.toolAuditHits]),
        );
      }
      if (repairRes.status === 'succeeded' && repairRes.rawContent) {
        parsed = extractSynthesisJson(repairRes.rawContent, run.assemblyNonce);
      }
    }

    if (parsed.ok) {
      await this.rustClient.ingestSink(run.runId, {
        target: 'synthesis',
        attempt: run.synthesis.attempt,
        fence,
        terminalStatus: 'succeeded',
        rawContent: rawMarkdown,
        cardPayload: parsed.data,
        markdownReport: parsed.summaryMarkdown ?? rawMarkdown,
        markdownFallback: false,
        blindSuspect: audit.blindSuspect,
        toolAuditHits: audit.toolAuditHits,
      });
    } else {
      // Zero-loss fallback: keep full Markdown report & let Rust host compute deterministic tally
      await this.rustClient.ingestSink(run.runId, {
        target: 'synthesis',
        attempt: run.synthesis.attempt,
        fence,
        terminalStatus: 'succeeded',
        rawContent: rawMarkdown,
        markdownReport: rawMarkdown,
        markdownFallback: true,
        blindSuspect: audit.blindSuspect,
        toolAuditHits: audit.toolAuditHits,
      });
    }

    const finalRun = await this.rustClient.getRun(run.runId);
    if (finalRun.cardPayload) {
      await this.lifecycleHooks?.onCardUpdated?.(finalRun);
    }
    if (finalRun.phase === 'wait_for_user') {
      await this.lifecycleHooks?.onWaitForUser?.(finalRun);
    }
    return finalRun;
  }

  private async executeSeatWithGuardrails(params: {
    run: PeerReviewRun;
    fence: number;
    target: 'r1' | 'r2';
    seatSpec: PeerReviewSeatSpec;
    attempt: number;
    ballotNonce: string;
    prompt: string;
    hardTimeoutMs: number;
    inactivityTimeoutMs: number;
    advisoryTeamWorkspacePath: string;
    callerWorkspacePath?: string;
    homeDir?: string;
    preallocatedRunSessionId?: string;
    getOtherSeatSessionIds: () => string[];
  }): Promise<void> {
    let lockedConfig: PeerReviewLockedLaunchConfig;
    try {
      lockedConfig = assertPeerReviewReadOnlyDelivery({
        employeeId: params.seatSpec.employeeId,
        runtime: normalizeRuntimeType(params.seatSpec.runtime),
        advisoryTeamWorkspacePath: params.advisoryTeamWorkspacePath,
        callerWorkspacePath: params.callerWorkspacePath,
        homeDir: params.homeDir,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.rustClient.ingestSink(params.run.runId, {
        target: params.target,
        seatId: params.seatSpec.seatId,
        attempt: params.attempt,
        fence: params.fence,
        terminalStatus: 'failed',
        errorCode: 'PEER_REVIEW_READONLY_GUARDRAIL_REQUIRED',
        errorMessage: msg,
      });
      return;
    }

    let result = await this.runWithTimeouts({
      runId: params.run.runId,
      fence: params.fence,
      target: params.target,
      seat: params.seatSpec,
      attempt: params.attempt,
      prompt: params.prompt,
      lockedConfig,
      inactivityTimeoutMs: params.inactivityTimeoutMs,
      hardTimeoutMs: params.hardTimeoutMs,
      ballotNonce: params.ballotNonce,
      callerWorkspacePath: params.callerWorkspacePath,
      otherSeatSessionIds: params.getOtherSeatSessionIds(),
      homeDir: params.homeDir,
      preallocatedRunSessionId: params.preallocatedRunSessionId,
      captureOnly: false,
    });

    // D3-A: Only retry once when failure occurred strictly BEFORE dispatch (connection/setup failure).
    // Once dispatched/running/pending, or on safety_filter / quota_exhausted, NEVER auto-retry.
    if (
      result.status === 'failed' &&
      result.failedBeforeDispatch === true &&
      !NON_RETRYABLE_ERROR_CODES.has(result.errorCode ?? '')
    ) {
      result = await this.runWithTimeouts({
        runId: params.run.runId,
        fence: params.fence,
        target: params.target,
        seat: params.seatSpec,
        attempt: params.attempt,
        prompt: params.prompt,
        lockedConfig,
        inactivityTimeoutMs: params.inactivityTimeoutMs,
        hardTimeoutMs: params.hardTimeoutMs,
        ballotNonce: params.ballotNonce,
        callerWorkspacePath: params.callerWorkspacePath,
        otherSeatSessionIds: params.getOtherSeatSessionIds(),
        homeDir: params.homeDir,
        preallocatedRunSessionId: params.preallocatedRunSessionId,
        captureOnly: false,
      });
    }

    if (result.status === 'succeeded' && typeof result.rawContent === 'string') {
      this.rememberDraft(
        params.run.runId,
        `${params.target}:${params.seatSpec.seatId}`,
        result.rawContent,
      );
    }

    // If the target Sidecar's turn-end hook already submitted this attempt to
    // Rust `/sink`, do not double-submit.
    if (result.alreadySunk) {
      return;
    }

    const audit = auditPeerReviewToolTrajectory(result.toolCalls ?? [], {
      ownSessionId: result.runSessionId,
      otherSeatSessionIds: params.getOtherSeatSessionIds(),
      homeDir: params.homeDir,
    });

    if (result.status === 'succeeded' && typeof result.rawContent === 'string') {
      const ballots = extractSeatBallots(
        result.rawContent,
        params.ballotNonce,
        params.seatSpec.seatId,
      );
      await this.rustClient.ingestSink(params.run.runId, {
        target: params.target,
        seatId: params.seatSpec.seatId,
        attempt: params.attempt,
        fence: params.fence,
        terminalStatus: 'succeeded',
        rawContent: result.rawContent,
        ballots,
        blindSuspect: audit.blindSuspect,
        toolAuditHits: audit.toolAuditHits,
      });
      return;
    }

    await this.rustClient.ingestSink(params.run.runId, {
      target: params.target,
      seatId: params.seatSpec.seatId,
      attempt: params.attempt,
      fence: params.fence,
      terminalStatus: result.status === 'cancelled' ? 'cancelled' : 'failed',
      errorCode: result.errorCode ?? 'seat_failed',
      errorMessage: result.errorMessage ?? 'Peer review seat failed',
      blindSuspect: audit.blindSuspect,
      toolAuditHits: audit.toolAuditHits,
    });
  }

  private async runWithTimeouts(params: {
    runId: string;
    fence: number;
    target: 'r1' | 'r2' | 'synthesis';
    seat: PeerReviewSeatSpec;
    attempt: number;
    prompt: string;
    lockedConfig: PeerReviewLockedLaunchConfig;
    inactivityTimeoutMs: number;
    hardTimeoutMs: number;
    ballotNonce?: string;
    callerWorkspacePath?: string;
    otherSeatSessionIds?: string[];
    homeDir?: string;
    preallocatedRunSessionId?: string;
    captureOnly?: boolean;
    reuseRunSessionId?: string;
    skipDispatchedStateUpdate?: boolean;
  }): Promise<SeatTurnExecutionResult> {
    const controller = new AbortController();
    const unregister = this.registerAbortController(params.runId, controller);
    let dispatched = false;
    let progressVersion = 0;
    let timeoutReason: 'inactivity_timeout' | 'hard_timeout' | null = null;
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

    const resetInactivityTimer = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        timeoutReason = 'inactivity_timeout';
        controller.abort();
      }, params.inactivityTimeoutMs);
    };

    const hardTimer = setTimeout(() => {
      timeoutReason = 'hard_timeout';
      controller.abort();
    }, params.hardTimeoutMs);

    resetInactivityTimer();
    const autoDeny = createPeerReviewAutoDenyHandler();

    try {
      const result = await this.seatRunner({
        runId: params.runId,
        fence: params.fence,
        target: params.target,
        seat: params.seat,
        attempt: params.attempt,
        prompt: params.prompt,
        lockedConfig: params.lockedConfig,
        signal: controller.signal,
        ballotNonce: params.ballotNonce,
        callerWorkspacePath: params.callerWorkspacePath,
        otherSeatSessionIds: params.otherSeatSessionIds,
        homeDir: params.homeDir,
        preallocatedRunSessionId: params.preallocatedRunSessionId,
        captureOnly: params.captureOnly,
        reuseRunSessionId: params.reuseRunSessionId,
        callbacks: {
          onDispatched: async (runSessionId) => {
            dispatched = true;
            resetInactivityTimer();
            if (!params.skipDispatchedStateUpdate) {
              await this.rustClient.updateSeatState(params.runId, {
                target: params.target,
                seatId: params.target === 'synthesis' ? undefined : params.seat.seatId,
                attempt: params.attempt,
                fence: params.fence,
                status: 'dispatched',
                runSessionId,
              });
            }
          },
          onActivity: () => {
            progressVersion += 1;
            resetInactivityTimer();
            if (!params.skipDispatchedStateUpdate) {
              void this.rustClient
                .updateSeatState(params.runId, {
                  target: params.target,
                  seatId: params.target === 'synthesis' ? undefined : params.seat.seatId,
                  attempt: params.attempt,
                  fence: params.fence,
                  status: 'running',
                  progressVersion,
                })
                .catch(() => undefined);
            }
          },
          onWaitingUserAction: () => {
            resetInactivityTimer();
            return autoDeny();
          },
        },
      });

      if (timeoutReason) {
        return {
          status: 'failed',
          errorCode: timeoutReason,
          errorMessage: `Peer review ${params.target} exceeded ${timeoutReason}`,
          failedBeforeDispatch: false,
          toolCalls: result.toolCalls,
          runSessionId: result.runSessionId,
        };
      }
      return {
        ...result,
        failedBeforeDispatch: result.failedBeforeDispatch ?? !dispatched,
      };
    } catch (err) {
      if (timeoutReason) {
        return {
          status: 'failed',
          errorCode: timeoutReason,
          errorMessage: `Peer review ${params.target} aborted due to ${timeoutReason}`,
          failedBeforeDispatch: false,
        };
      }
      if (controller.signal.aborted) {
        return {
          status: 'cancelled',
          errorCode: 'cancelled',
          errorMessage: 'Peer review turn cancelled',
          failedBeforeDispatch: false,
        };
      }
      const classified = classifyFailureErrorCode(err);
      return {
        status: 'failed',
        errorCode: classified.code,
        errorMessage: classified.message,
        failedBeforeDispatch: !dispatched,
      };
    } finally {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      clearTimeout(hardTimer);
      unregister();
    }
  }

  /**
   * Cancels a run via Rust (incrementing `fence`), aborts all local in-flight
   * controllers, and cascades session-level abort to every `inFlightRunSessionId`.
   */
  async cancelRun(runId: string, reason?: string): Promise<CancelPeerReviewRunResponse> {
    const controllers = this.activeAbortControllers.get(runId);
    if (controllers) {
      for (const ctrl of controllers) {
        ctrl.abort();
      }
    }
    const res = await this.rustClient.cancelRun(runId, reason);
    if (this.abortSession) {
      await Promise.all(
        res.inFlightRunSessionIds.map(async (sid) => {
          try {
            await this.abortSession!(sid);
          } catch {
            /* best-effort abort */
          }
        }),
      );
    }
    return res;
  }

  /**
   * Explicit user resume after restart (`WaitForUser`): either continue to
   * synthesis with already-ready seats, or explicitly retry a specific seat.
   */
  async resumeRun(params: {
    runId: string;
    mode: 'continue_synthesis' | 'retry_seat';
    retrySeatId?: string;
    retryTarget?: 'r1' | 'r2' | 'synthesis';
    contextPacket: string;
    advisoryTeamWorkspacePath: string;
    callerWorkspacePath?: string;
    synthesizerSeat: PeerReviewSeatSpec;
    homeDir?: string;
  }): Promise<PeerReviewRun> {
    let run = await this.rustClient.getRun(params.runId);
    if (params.mode === 'continue_synthesis') {
      run = await this.rustClient.advanceRun(run.runId, {
        fence: run.fence,
        targetPhase: 'synthesizing',
      });
      return this.executeSynthesis(run, {
        request: {
          callerSessionId: run.callerSessionId,
          idempotencyKey: run.idempotencyKey,
          roundMode: run.roundMode,
          seats: run.seats.map((s) => s.spec),
        },
        contextPacket: params.contextPacket,
        advisoryTeamWorkspacePath: params.advisoryTeamWorkspacePath,
        callerWorkspacePath: params.callerWorkspacePath,
        synthesizerSeat: params.synthesizerSeat,
        homeDir: params.homeDir,
      });
    }

    const target = params.retryTarget ?? 'r1';
    if (target === 'synthesis') {
      run = await this.rustClient.advanceRun(run.runId, {
        fence: run.fence,
        targetPhase: 'synthesizing',
        retryTarget: 'synthesis',
      });
      return this.executeSynthesis(run, {
        request: {
          callerSessionId: run.callerSessionId,
          idempotencyKey: run.idempotencyKey,
          roundMode: run.roundMode,
          seats: run.seats.map((s) => s.spec),
        },
        contextPacket: params.contextPacket,
        advisoryTeamWorkspacePath: params.advisoryTeamWorkspacePath,
        callerWorkspacePath: params.callerWorkspacePath,
        synthesizerSeat: params.synthesizerSeat,
        homeDir: params.homeDir,
      });
    }

    const seat = run.seats.find((s) => s.spec.seatId === params.retrySeatId);
    if (!seat) {
      throw new Error(`Seat "${params.retrySeatId ?? ''}" not found in run ${run.runId}`);
    }
    const targetPhase = target === 'r2' ? 'round2_running' : 'round1_running';
    run = await this.rustClient.advanceRun(run.runId, {
      fence: run.fence,
      targetPhase,
      retrySeatId: seat.spec.seatId,
      retryTarget: target,
    });
    const refreshedSeat = run.seats.find((s) => s.spec.seatId === seat.spec.seatId)!;
    const siblingIds = run.seats
      .filter((s) => s.spec.seatId !== refreshedSeat.spec.seatId)
      .flatMap((s) => [s.r2?.runSessionId, s.r1.runSessionId])
      .filter((id): id is string => Boolean(id));

    if (target === 'r1') {
      await this.executeSeatWithGuardrails({
        run,
        fence: run.fence,
        target: 'r1',
        seatSpec: refreshedSeat.spec,
        attempt: refreshedSeat.r1.attempt,
        ballotNonce: refreshedSeat.ballotNonce,
        prompt: buildRound1Prompt({
          contextPacket: params.contextPacket,
          ballotNonce: refreshedSeat.ballotNonce,
          seatDisplayName: refreshedSeat.spec.displayName,
        }),
        hardTimeoutMs: run.policy.round1HardTimeoutMs,
        inactivityTimeoutMs: run.policy.inactivityTimeoutMs,
        advisoryTeamWorkspacePath: params.advisoryTeamWorkspacePath,
        callerWorkspacePath: params.callerWorkspacePath,
        homeDir: params.homeDir,
        getOtherSeatSessionIds: () => siblingIds,
      });
    } else if (target === 'r2') {
      const ownDraft = this.readSeatDraft(run, refreshedSeat.spec.seatId, 'r1');
      const peerDrafts = run.seats
        .filter((s) => s.spec.seatId !== refreshedSeat.spec.seatId && s.r1.status === 'succeeded')
        .map((s) => this.readSeatDraft(run, s.spec.seatId, 'r1'));
      const { prompt } = buildRound2AnonymousPrompt({
        contextPacket: params.contextPacket,
        ballotNonce: refreshedSeat.ballotNonce,
        ownDraft,
        peerDrafts,
      });
      await this.executeSeatWithGuardrails({
        run,
        fence: run.fence,
        target: 'r2',
        seatSpec: refreshedSeat.spec,
        attempt: refreshedSeat.r2?.attempt ?? 1,
        ballotNonce: refreshedSeat.ballotNonce,
        prompt,
        hardTimeoutMs: run.policy.round2HardTimeoutMs,
        inactivityTimeoutMs: run.policy.inactivityTimeoutMs,
        advisoryTeamWorkspacePath: params.advisoryTeamWorkspacePath,
        callerWorkspacePath: params.callerWorkspacePath,
        homeDir: params.homeDir,
        getOtherSeatSessionIds: () => siblingIds,
      });
    }
    const finalRun = await this.rustClient.getRun(run.runId);
    if (finalRun.cardPayload) {
      await this.lifecycleHooks?.onCardUpdated?.(finalRun);
    }
    if (finalRun.phase === 'wait_for_user') {
      await this.lifecycleHooks?.onWaitForUser?.(finalRun);
    }
    return finalRun;
  }

  /**
   * Submits a user decision via Rust CAS `/decide`, delivers/revokes/amends
   * through the Outbox handler, optionally logs to a bound active Matter
   * (never auto-creating a Confirmed Matter), and acks `/outbox-ack`.
   */
  async submitDecisionAndDispatch(
    req: SubmitPeerReviewDecisionRequest,
    dispatcher: DecisionDispatchHandler,
  ): Promise<PeerReviewRun> {
    const decidedRun = await this.rustClient.submitDecision(req.runId, req);
    const pendingOutbox = decidedRun.outbox.find(
      (entry) => entry.submissionId === req.submissionId && entry.status === 'pending',
    );
    if (!pendingOutbox) {
      return decidedRun;
    }

    const delivered = await dispatcher.dispatchDecisionToMainSession({
      run: decidedRun,
      outboxId: pendingOutbox.outboxId,
      action: req.action,
      selections: req.selections,
      customNote: req.customNote,
    });

    if (req.action !== 'revoke_before_consumption' && dispatcher.appendToBoundActiveMatter) {
      await dispatcher.appendToBoundActiveMatter({
        run: decidedRun,
        selections: req.selections,
        customNote: req.customNote,
      });
    }

    const ackedRun = await this.rustClient.ackOutbox(decidedRun.runId, {
      outboxId: pendingOutbox.outboxId,
      dispatchMessageId: delivered.dispatchMessageId,
      markConsumed: false,
    });
    if (ackedRun.cardPayload) {
      await this.lifecycleHooks?.onCardUpdated?.(ackedRun, { rearmPendingReminder: false });
    }
    return ackedRun;
  }
}
