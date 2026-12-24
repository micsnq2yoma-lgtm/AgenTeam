import { traceRuntimePhase, nowMs as benchmarkNow } from '../utils/perf-trace';
import {
  ClientApp,
  ndJsonStream,
  RequestError,
  type ClientConnection,
  type CreateElicitationResponse,
  type ElicitationSchema,
  type NewSessionResponse,
  type ResumeSessionResponse,
  type PromptResponse,
  type McpServer,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import {
  antigravityBrainDirectory,
  readAntigravityChildren,
  type AntigravityChildSnapshot,
} from "./antigravity-children";
import { AntigravityChildTrace } from "./antigravity-child-trace";
import { registerExternalCliProcessOrTerminate, reportExternalCliProcess } from "../session-engine/activity-reporter";
import { fingerprintSessionMcp } from "../session-core/mcp-sync-policy";
import { resolveRemoteMcpTransportConfig } from "../session-core/mcp-template-resolution";
import { buildMcpStdioLaunchConfig } from "../utils/mcp-command";
import { isWarmableMcpServer, sharedMcpWarmupCache, warmNpxMcpPackage } from "../utils/mcp-warmup";
import { classifyToolAttachmentPresentation } from "../utils/tool-result-attachments";
import { MANAGED_BROWSER_MCP_ID } from "../../shared/browserTools";
import {
  acquireBrowserCapability,
  adoptBrowserProductSession,
} from "../browser-host/capability-client";
import { onOAuthCredentialChange, resolveAuthHeaders } from "../mcp-oauth";
import { supportsHostAskUserQuestion } from "../host-interaction";
import { classifyMcpFailure } from "../../shared/mcpFailure";
import {
  classifyRuntimeMediaOrPayloadTooLargeError,
  extractRequestErrorDetail,
  InlineMediaBudgetExceededError,
  isInlineMediaBudgetExceededError,
  prepareAntigravityImagesWithinBudget,
} from "./media-budget-guard";
import {
  AntigravityModelBlockedError,
  AntigravityResumeCatalogEmptyError,
} from "./runtime-terminal-guard";
import type { McpEffectiveServerSnapshot } from "../../shared/mcpEffectiveState";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveAgenteamDataPath } from "../utils/data-root";
import type { McpServerDefinition } from "../../shared/config-types";
import {
  createLoopbackHttpMcpGateway,
  type LoopbackHttpMcpGateway,
} from "../mcp-host/loopback-http-gateway";
import { getImBridgeToolServer } from "../tools/im-bridge-tools";
import {
  planModeDenyMessage,
  shouldBlockToolInPlanMode,
} from "../utils/plan-mode-gate";
import {
  ANTIGRAVITY_FULL_ACCESS,
  ANTIGRAVITY_PERMISSION_MODES,
  getDefaultRuntimePermissionMode,
  type RuntimeEnvPolicy,
  type RuntimeModelInfo,
} from "../../shared/types/runtime";
import {
  antigravityFamiliesToRuntimeModels,
  classifyAntigravityModelProbeFailure,
  foldAntigravityModels,
  splitAntigravityModelSlug,
  type AntigravityModelProbeFailure,
} from "../../shared/antigravityModels";
import { getDefaultRuntimeModelCatalogCachePath, createRuntimeModelCatalogCache, runtimeModelCatalogCacheKey, RUNTIME_MODEL_CATALOG_FRESH_MS } from "./runtime-model-catalog-cache";
import type { AskUserQuestionAnswers } from "../../shared/types/askUserQuestion";
import { ensureShellPath } from "../utils/shell";
import { isMalformedMediaError, MALFORMED_MEDIA_MESSAGE } from "../session-core/malformed-media";
import { normalizeImageMimeType } from "../utils/image-mime";
import { maybeSpill, releaseLargeValueRef } from "../utils/large-value-store";
import { spawn, type SubprocessHandle } from "../utils/subprocess";
import { antigravityForm } from "./antigravity-form";
import { readAntigravityFileResult } from "./antigravity-native-result";
import { readAntigravityParentAcknowledgements, readAntigravityParentTailStep } from "./antigravity-parent-ack";
import { antigravityToolResult, antigravityToolWatchdogHint, presentAntigravityTool } from "./antigravity-tool";
import { augmentedProcessEnv, resolveCommand } from "./env-utils";
import {
  StaleRuntimeSessionError,
  type AgentRuntime,
  type ResolvedImagePayload,
  type RuntimeProcess,
  type SessionStartOptions,
  type SubAgentScope,
  type UnifiedEvent,
  type UnifiedEventCallback,
} from "./types";
import {
  makeErrorAttachment,
  makePlaceholderAttachment,
  saveToolAttachment,
  trackInFlightSave,
} from "./tool-attachments";
import { killWithEscalation } from "./utils/kill-with-escalation";

const rpcDeadline = (ms = 30_000) => ({
  cancellationSignal: AbortSignal.timeout(ms),
  stopWaitingOnCancel: true,
});

/**
 * A failed `agy models` probe with a machine-readable failure class.
 *
 * `auth_required` is reserved for an actual authentication signal. Everything
 * else (eligibility/location, proxy, timeout, empty output) is `unavailable`
 * and must stay retryable — never presented to the user as "not signed in".
 */
export class AntigravityModelQueryError extends Error {
  readonly kind: AntigravityModelProbeFailure['kind'];

  constructor(kind: AntigravityModelProbeFailure['kind'], message: string) {
    super(message);
    this.name = "AntigravityModelQueryError";
    this.kind = kind;
  }
}

const ANTIGRAVITY_RETIRED_PLACEHOLDERS = new Set(["model_placeholder_m533"]);
const ANTIGRAVITY_PLACEHOLDER_RE = /^model_placeholder_/i;
const ANTIGRAVITY_PREFERRED_FALLBACK_FAMILY = "gemini-4-neon";

export interface AntigravityStartModelPlan {
  /** Ordered model IDs to attempt; empty when the session's current default is already valid. */
  candidates: string[];
  /** True when the model was auto-selected (empty or retired requested model) and may degrade gracefully on RPC error. */
  isAutoFallback: boolean;
}

/**
 * Build the start-time model application plan for an Antigravity ACP session.
 *
 * Prevents an empty `(default)` model or a retired/stale `MODEL_PLACEHOLDER_*`
 * key from staying active when valid models exist in the live session catalog.
 */
export function resolveAntigravityStartModelPlan(
  requestedModel: string | undefined,
  catalog: {
    defaultModel?: string;
    availableModels?: readonly string[];
    configFamilies?: readonly string[];
    /** True when `requestedModel` was auto-resolved as a fallback rather than explicitly requested. */
    requestedIsFallback?: boolean;
  },
): AntigravityStartModelPlan {
  const families = (catalog.configFamilies ?? []).filter((m) => m.trim().length > 0);
  const available = (catalog.availableModels ?? []).filter((m) => m.trim().length > 0);
  const pool = families.length > 0 ? families : available;
  const knownLower = new Set(
    [...families, ...available].map((id) => splitAntigravityModelSlug(id).familyId.toLowerCase()),
  );
  const exactLower = new Set([...families, ...available].map((id) => id.toLowerCase()));

  const isRetiredOrStalePlaceholder = (id: string | undefined): boolean => {
    const trimmed = id?.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (ANTIGRAVITY_RETIRED_PLACEHOLDERS.has(lower)) return true;
    if (!ANTIGRAVITY_PLACEHOLDER_RE.test(trimmed)) return false;
    if (pool.length === 0) return false;
    const familyLower = splitAntigravityModelSlug(trimmed).familyId.toLowerCase();
    return !exactLower.has(lower) && !knownLower.has(familyLower);
  };

  const buildOrderedFallbackCandidates = (): string[] => {
    if (pool.length === 0) return [];
    const seen = new Set<string>();
    const preferred: string[] = [];
    const nonPlaceholders: string[] = [];
    const placeholders: string[] = [];
    for (const raw of pool) {
      if (ANTIGRAVITY_RETIRED_PLACEHOLDERS.has(raw.toLowerCase())) continue;
      const normalized = splitAntigravityModelSlug(raw).familyId;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (key === ANTIGRAVITY_PREFERRED_FALLBACK_FAMILY) {
        preferred.push(normalized);
      } else if (!ANTIGRAVITY_PLACEHOLDER_RE.test(normalized)) {
        nonPlaceholders.push(normalized);
      } else {
        placeholders.push(normalized);
      }
    }
    return [...preferred, ...nonPlaceholders, ...placeholders];
  };

  const trimmedRequested = requestedModel?.trim();
  const isKnownInPool = (id: string): boolean => {
    if (pool.length === 0) return true;
    const lower = id.toLowerCase();
    const familyLower = splitAntigravityModelSlug(id).familyId.toLowerCase();
    return exactLower.has(lower) || knownLower.has(familyLower);
  };
  if (trimmedRequested && catalog.requestedIsFallback === false) {
    return { candidates: [trimmedRequested], isAutoFallback: false };
  }
  if (trimmedRequested && !isRetiredOrStalePlaceholder(trimmedRequested)) {
    if (catalog.requestedIsFallback) {
      const ordered = buildOrderedFallbackCandidates();
      const requestedNormalized = splitAntigravityModelSlug(trimmedRequested).familyId;
      const requestedKnown = isKnownInPool(trimmedRequested);
      const candidates = [
        ...(requestedKnown ? [requestedNormalized] : []),
        ...ordered.filter((c) => c.toLowerCase() !== requestedNormalized.toLowerCase()),
      ];
      return { candidates, isAutoFallback: true };
    }
    return { candidates: [trimmedRequested], isAutoFallback: false };
  }

  // Requested model was omitted or retired. If the opened session's current
  // default model is itself missing or a retired/stale placeholder, force-switch
  // to a valid model from the live ACP catalog.
  if (!catalog.defaultModel || isRetiredOrStalePlaceholder(catalog.defaultModel)) {
    return { candidates: buildOrderedFallbackCandidates(), isAutoFallback: true };
  }

  return { candidates: [], isAutoFallback: true };
}

/**
 * Convenience helper returning the top model ID selected by
 * `resolveAntigravityStartModelPlan`.
 */
export function resolveAntigravityStartModel(
  requestedModel: string | undefined,
  catalog: {
    defaultModel?: string;
    availableModels?: readonly string[];
    configFamilies?: readonly string[];
  },
): string | undefined {
  return resolveAntigravityStartModelPlan(requestedModel, catalog).candidates[0];
}

async function executable(policy?: RuntimeEnvPolicy) {
  await ensureShellPath();
  const env = augmentedProcessEnv('antigravity', policy);
  return { env, path: resolveCommand("agy", env) };
}

async function queryCli(
  arg: string | string[],
  policy?: RuntimeEnvPolicy,
  signal?: AbortSignal,
) {
  const { path, env } = await executable(policy);
  const abort = AbortSignal.any([
    AbortSignal.timeout(arg === "models" ? 30_000 : 15_000),
    ...(signal ? [signal] : []),
  ]);
  abort.throwIfAborted();
  const args = Array.isArray(arg) ? arg : [arg];
  const help = args.includes("--help");
  const captureStderr = help || arg === "models";
  const child = spawn([path, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: captureStderr ? "pipe" : "ignore",
  });
  const stop = () => child.kill("SIGKILL");
  abort.addEventListener("abort", stop, { once: true });
  try {
    const [code, output, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      captureStderr ? new Response(child.stderr).text() : Promise.resolve(""),
    ]);
    abort.throwIfAborted();
    if (code !== 0) {
      if (arg === "models") {
        const failure = classifyAntigravityModelProbeFailure({
          output,
          stderr,
          exitCode: code,
        });
        if (failure.kind === "auth_required") {
          throw new AntigravityModelQueryError(
            "auth_required",
            "agy 未登录（not authenticated）：请在终端运行 agy 并完成登录，然后重试",
          );
        }
        // Preserve the real reason (e.g. eligibility/location or a proxy
        // refusal) so the UI can offer a retry instead of a Login button.
        throw new AntigravityModelQueryError(
          "unavailable",
          `agy 模型目录获取失败：${failure.detail}`,
        );
      }
      throw new Error("无法执行 agy " + arg);
    }
    return { path, output: (output || (help ? stderr : "")).trim() };
  } finally {
    abort.removeEventListener("abort", stop);
  }
}

/**
 * agy gives a stdio MCP server only a few seconds to answer discovery, and a cold `npx -y <package>`
 * spends that time downloading. Fetch each `npx` server's package ahead of the launch.
 *
 * This runs *detached*: a cold download can take 16+ seconds (90s timeout cap), and waiting for it
 * pushed the first token to ~34s. Previously warmed packages are remembered across app restarts in
 * `~/.agenteam/cache/mcp-warmup.json`, so the common case schedules no work at all. When the package
 * is genuinely cold the session starts immediately and agy's own MCP discovery gets its normal few
 * seconds; a failed or late warmup only costs that first session's MCP tools, never its first token.
 */
function warmNpxMcpServersInBackground(
  definitions: readonly McpServerDefinition[],
  parentEnv: NodeJS.ProcessEnv,
  cwd: string,
): void {
  const npx = definitions.filter(isWarmableMcpServer);
  if (npx.length === 0) return;
  const startedAt = Date.now();
  void (async () => {
    const { getDefaultEnvironment } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const defaultEnv = getDefaultEnvironment();
    await Promise.all(npx.map(async (server) => {
      try {
        const launch = buildMcpStdioLaunchConfig(server, { parentEnv });
        const outcome = await warmNpxMcpPackage(
          { ...launch, env: { ...defaultEnv, ...launch.env } },
          { cwd, cache: sharedMcpWarmupCache() },
        );
        if (outcome.status !== "failed") {
          console.log(`[antigravity] MCP warmup for ${server.id}: ${outcome.status}`);
        } else {
          console.warn(`[antigravity] MCP warmup for ${server.id} failed (${outcome.reason}); starting the session anyway`);
        }
      } catch (error) {
        console.warn(`[antigravity] MCP warmup for ${server.id} skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    console.log(`[perf] trace=antigravity phase=mcp_warmup status=done durationMs=${Date.now() - startedAt} servers=${npx.length}`);
  })().catch((error) => {
    console.warn(`[antigravity] MCP warmup scheduling skipped: ${error instanceof Error ? error.message : String(error)}`);
  });
}

async function mcpServer(
  server: McpServerDefinition,
  http: boolean,
  sse: boolean,
  parentEnv: NodeJS.ProcessEnv,
): Promise<McpServer> {
  const pairs = (fields?: Record<string, string>) =>
    Object.entries(fields ?? {}).map(([name, value]) => ({ name, value }));
  if (
    server.type === "stdio" &&
    server.command &&
    !["__builtin__", "__browser_host__"].includes(server.command)
  ) {
    const launch = buildMcpStdioLaunchConfig(server, { parentEnv });
    return {
      name: server.id,
      command: launch.command,
      args: launch.args,
      env: pairs(launch.env),
    };
  }
  if (
    server.url &&
    ((server.type === "http" && http) || (server.type === "sse" && sse))
  ) {
    const transport = resolveRemoteMcpTransportConfig(server);
    if (
      !Object.keys(transport.headers).some(
        (key) => key.toLowerCase() === "authorization",
      )
    ) {
      Object.assign(transport.headers, await resolveAuthHeaders(server.id));
    }
    return {
      type: server.type,
      name: server.id,
      url: transport.url,
      headers: pairs(transport.headers),
    };
  }
  throw new Error("invalid configuration");
}

/**
 * Compliance redline: official `agy` launch args must NEVER include these flags.
 * Exported so unit tests can assert compliance invariants directly.
 */
export const FORBIDDEN_ANTIGRAVITY_CLI_FLAGS = [
  "--dangerously-skip-permissions",
  "--override_user_agent_name",
  "--cloud_code_endpoint",
  "--use_stubby_auth",
] as const;

import { buildAntigravitySpawnArgs } from "./antigravity-args";
export { buildAntigravitySpawnArgs } from "./antigravity-args";

/**
 * Parse `agy`'s external HTTP MCP tool naming convention `mcp_<serverName>_<toolName>` (PoC-1).
 */
export function parseAntigravityHttpMcpToolName(
  rawToolName: string,
  serverName: string,
): string | null {
  const prefix = `mcp_${serverName}_`;
  if (!rawToolName.startsWith(prefix)) return null;
  const toolName = rawToolName.slice(prefix.length);
  return toolName.length > 0 ? toolName : null;
}

const ANTIGRAVITY_PLAN_MODE_READONLY_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "find_by_name",
  "grep_search",
  "AskUserQuestion",
  "ExitPlanMode",
  "EnterPlanMode",
]);

function isBlockedInAntigravityPlanMode(
  toolName: string,
  toolKind: string | undefined,
): boolean {
  if (toolKind === "edit" || toolKind === "execute" || toolKind === "delete") {
    return true;
  }
  if (ANTIGRAVITY_PLAN_MODE_READONLY_NAMES.has(toolName)) {
    return false;
  }
  return shouldBlockToolInPlanMode(toolName, "plan");
}

function resolveFullAccessGrantOption<T extends { optionId: string; kind: string }>(
  options: readonly T[],
): T | undefined {
  // Only an unambiguous native one-time grant is eligible; never guess across
  // multiple allow_once choices or silently escalate to allow_always.
  const onceOptions = options.filter((option) => option.kind === "allow_once");
  return onceOptions.length === 1 ? onceOptions[0] : undefined;
}

type PermissionDecision = "allow_once" | "deny" | "always_allow";

/**
 * Resolve a coarse-grained permission decision (from IM text/buttons or legacy
 * callers without an explicit native optionId) onto one of Antigravity's offered
 * ACP permission options. Returning undefined falls back to ACP cancellation.
 */
export function resolveAntigravityPermissionOption<
  T extends { optionId: string; kind: string },
>(options: readonly T[], decision: PermissionDecision): T | undefined {
  if (decision === "allow_once") {
    return options.find((option) => option.kind === "allow_once");
  }
  if (decision === "always_allow") {
    const alwaysOptions = options.filter(
      (option) => option.kind === "allow_always",
    );
    if (alwaysOptions.length === 1) return alwaysOptions[0];
    // When no allow_always option is offered or multiple scopes are ambiguous
    // without an explicit optionId, never cancel the whole turn: downgrade to
    // allow_once when available so the user's allow intent runs safely without
    // silently broadening permanent scope, or pick the narrowest (last)
    // allow_always option if no allow_once option exists at all.
    const onceOption = options.find((option) => option.kind === "allow_once");
    if (onceOption) return onceOption;
    return alwaysOptions.length > 0
      ? alwaysOptions[alwaysOptions.length - 1]
      : undefined;
  }
  // Prefer single-use rejection; fall back to reject_always rather than
  // cancelling the whole turn when Antigravity only offers reject_always.
  return (
    options.find((option) => option.kind === "reject_once") ??
    options.find((option) => option.kind === "reject_always")
  );
}
type Pending = {
  cancel(): void;
  decide?(decision: PermissionDecision): void;
  choose?(optionId: string): void;
  answer?(answers: AskUserQuestionAnswers | null): void;
  /** Only an unambiguous native one-time tool grant is eligible. */
  allowForFullAccess?(): void;
};
interface ModelState {
  currentModelId: string;
  availableModels: { modelId: string; name: string }[];
}

class AntigravitySession implements RuntimeProcess {
  readonly connection: ClientConnection;
  sessionId = "";
  image = false;
  models?: ModelState;
  config: SessionConfigOption[] = [];
  // A session/update may precede the response carrying its new sessionId.
  readonly openingConfig = new Map<string, SessionConfigOption[]>();

  bindConfig(options?: SessionConfigOption[] | null) {
    this.config = this.openingConfig.get(this.sessionId) ?? options ?? [];
    this.openingConfig.clear();
  }
  defaultModel?: string;
  selectedModel?: string;
  private readonly defaultThoughtLevels = new Map<string, string>();
  private permissionMode = "";
  private requestedPermissionMode = "";
  private permissionSelection = 0;
  private permissionUpdate: Promise<void> = Promise.resolve();
  readonly catalogEvents = new EventTarget();
  exited = false;
  closing = false;
  initialized = false;
  earlyCommands?: {
    sessionId: string;
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "available_commands_update" }
    >;
  };
  private turnKind: 'prompt' | 'continuation' | null = null;
  private canContinue = false;
  private readonly childLaunches = new Set<string>();
  private readonly childSnapshots = new Map<string, AntigravityChildSnapshot>();
  private readonly childTraces = new Map<string, AntigravityChildTrace>();
  private childPoll?: NodeJS.Timeout;
  private lastReplyText = '';
  private safetyPrefixBuffering = true;
  private pendingSafetyPrefixBuffer = '';
  // A prompt may span several text blocks interleaved with thinking/tools.
  private planPrompt = false;
  private planDenied = false;
  private hasReplyText = false;

  private inPlanMode() {
    return this.enforceReadOnlyGuardrail
      || this.permissionMode === "plan" || this.requestedPermissionMode === "plan"
      || this.selectedOption("mode") === "plan";
  }
  isReadOnlyGuardrailEnforced() {
    return this.enforceReadOnlyGuardrail;
  }
  private parentPlannerStep = -1;
  private readonly settledParentReplies: string[] = [];
  private acknowledgedChildReports = new Set<string>();
  get active() {
    return this.turnKind !== null;
  }
  private dispatched?: { resolve(): void; reject(reason: unknown): void };
  private stream: "text" | "thinking" | null = null;
  private turnId = "";
  private thinkingIndex = 0;
  private readonly tools = new Map<string, { snapshot: ToolCallUpdate; visibleOutput: string }>();
  private readonly pendingReadResults = new Map<string, Extract<UnifiedEvent, { kind: "tool_result" }>>();
  private readonly deniedTools = new Set<string>();
  /** Ids of the MCP servers registered for this session; agy's single-underscore tool names are split against them. */
  mcpServerIds: string[] = [];
  loopbackGateway?: LoopbackHttpMcpGateway;
  private loopbackGatewayClosing = false;
  /**
   * Scenario owning the currently dispatched turn. A warm process can outlive
   * its spawn scenario (Cron Session opened on the desktop, or an interactive
   * Session later driven by Cron), so permission routing must follow the turn,
   * never the stale spawn value.
   */
  private turnScenario?: SessionStartOptions["scenario"];
  readonly pending = new Map<string, Pending>();
  constructor(
    private readonly child: SubprocessHandle,
    readonly emit: UnifiedEventCallback,
    readonly sessionMcpFingerprint: string,
    readonly scenario: SessionStartOptions["scenario"],
    readonly productSessionId: string,
    readonly skipPermissions: boolean,
    private readonly brainDirectory: string,
    readonly enforceReadOnlyGuardrail = false,
  ) {
    const app = new ClientApp();
    app.onNotification("session/update", ({ params }) => {
      if (
        params.update.sessionUpdate === "available_commands_update" &&
        !this.initialized
      ) {
        this.earlyCommands = {
          sessionId: params.sessionId,
          update: params.update,
        };
        return;
      }
      if (!this.initialized && params.update.sessionUpdate === "config_option_update"
        && params.sessionId !== this.sessionId) {
        this.openingConfig.set(params.sessionId, params.update.configOptions);
        return;
      }
      if (params.sessionId !== this.sessionId) return;
      if (params.update.sessionUpdate === "available_commands_update") {
        this.publishCommands(params.update);
      } else if (
        params.update.sessionUpdate === "session_info_update" &&
        params.update.title
      ) {
        this.emit({ kind: "runtime_title", title: params.update.title });
      } else if (params.update.sessionUpdate === "config_option_update") {
        this.config = params.update.configOptions;
        if (this.modelFamilies().length) this.catalogEvents.dispatchEvent(new Event("ready"));
        if (!this.skipPermissions && !this.enforceReadOnlyGuardrail && this.permissionMode === ANTIGRAVITY_FULL_ACCESS
          && this.selectedOption("mode") !== "accept-edits") this.permissionMode = this.selectedOption("mode") ?? "";
      } else this.receiveUpdate(params.update);
    });
    app.onRequest("session/request_permission", ({ params, signal }) => {
      const scenario = this.turnScenario ?? this.scenario;
      if (
        this.closing || signal.aborted || params.sessionId !== this.sessionId ||
        !["desktop", "im", "agent-channel", "cron"].includes(scenario.type) ||
        (!this.active && !this.startContinuation())
      )
        return { outcome: { outcome: "cancelled" } };
      return new Promise<RequestPermissionResponse>((resolve) => {
        const id = randomUUID();
        let inputRefId: string | undefined;
        let settled = false;
        const finish = (response: RequestPermissionResponse) => {
          if (settled) return;
          settled = true;
          this.pending.delete(id);
          signal.removeEventListener("abort", expired);
          if (inputRefId) void releaseLargeValueRef(inputRefId);
          resolve(response);
        };
        const cancel = () => finish({ outcome: { outcome: "cancelled" } });
        const permissionOptions = params.options.map(({ optionId, name, kind }) => ({
          optionId, name, kind,
        }));
        const choose = (optionId: string) => {
          const option = permissionOptions.find((candidate) => candidate.optionId === optionId);
          if (!option) throw new Error("Antigravity 审批选项与当前请求不匹配");
          if (option.kind === "reject_once" || option.kind === "reject_always")
            this.deniedTools.add(params.toolCall.toolCallId);
          finish({ outcome: { outcome: "selected", optionId } });
        };
        const decide = (decision: PermissionDecision) => {
          const selected = resolveAntigravityPermissionOption(
            permissionOptions,
            decision,
          );
          if (selected) choose(selected.optionId);
          else cancel();
        };
        const expired = () => {
          cancel();
          this.emit({
            kind: "interactive_request_resolved",
            requestId: id,
            status: "cancelled",
          });
        };
        const tool = params.toolCall;
        const { toolName, input } = presentAntigravityTool(tool, this.mcpServerIds);
        const rawToolTitle = typeof tool.title === "string" ? tool.title : "";
        const gatewayServerName = this.loopbackGateway?.serverName;
        const gatewayToolName = gatewayServerName
          ? (parseAntigravityHttpMcpToolName(toolName, gatewayServerName)
            ?? parseAntigravityHttpMcpToolName(rawToolTitle.replace(/^Run\s+/i, "").trim(), gatewayServerName))
          : null;
        const effectiveToolName = gatewayToolName ?? toolName;

        // Plan-mode & read-only guardrail dual-insurance hard gate (PoC-3):
        // MUST execute BEFORE any full-access auto-grant so non-readonly tools
        // are always rejected via reject_once / reject_always.
        if (this.inPlanMode()) {
          if (isBlockedInAntigravityPlanMode(effectiveToolName, tool.kind ?? undefined)) {
            this.planDenied = true;
            const rejectOption = resolveAntigravityPermissionOption(permissionOptions, "deny");
            if (rejectOption) {
              choose(rejectOption.optionId);
            } else {
              this.deniedTools.add(tool.toolCallId);
              cancel();
            }
            this.emit({
              kind: "log",
              level: "info",
              message: planModeDenyMessage(effectiveToolName),
            });
            this.emit({ kind: "interactive_request_resolved", requestId: id, status: "applied" });
            return;
          }
        }

        // Read-only guardrail auto-grant: non-readonly tools were already rejected above.
        // Auto-grant read-only tools (including cross-directory Read) via a unique allow_once
        // option — never allow_always — and fail closed when options are ambiguous.
        if (this.enforceReadOnlyGuardrail) {
          const guardrailOption = resolveFullAccessGrantOption(permissionOptions);
          if (guardrailOption) {
            choose(guardrailOption.optionId);
            this.emit({ kind: "interactive_request_resolved", requestId: id, status: "applied" });
          } else {
            this.deniedTools.add(tool.toolCallId);
            cancel();
            this.emit({ kind: "interactive_request_resolved", requestId: id, status: "cancelled" });
          }
          return;
        }

        const fullAccessOption = resolveFullAccessGrantOption(permissionOptions);
        const allowForFullAccess = fullAccessOption ? () => {
          if (this.closing || signal.aborted || this.requestedPermissionMode !== ANTIGRAVITY_FULL_ACCESS || !this.pending.has(id)) return;
          if (this.inPlanMode() && isBlockedInAntigravityPlanMode(effectiveToolName, tool.kind ?? undefined)) return;
          choose(fullAccessOption.optionId);
          this.emit({ kind: "interactive_request_resolved", requestId: id, status: "applied" });
        } : undefined;
        this.pending.set(id, { cancel, decide, choose, allowForFullAccess });
        signal.addEventListener("abort", expired, { once: true });
        if (this.permissionMode === ANTIGRAVITY_FULL_ACCESS && this.requestedPermissionMode === ANTIGRAVITY_FULL_ACCESS && allowForFullAccess) {
          allowForFullAccess();
          return;
        }

        // Unattended Cron/Task turns have no human at the approval boundary.
        // Before this lane, agy's ACP request was answered with `cancelled`,
        // which the CLI reports as "user denied permission" and silently
        // aborts the scheduled work. Grant exactly one non-persistent
        // allow_once option — never allow_always — and leave the plan-mode
        // hard gate above authoritative. Ambiguous option sets fail closed.
        if (scenario.type === "cron") {
          const cronOption = resolveFullAccessGrantOption(permissionOptions);
          if (cronOption) {
            choose(cronOption.optionId);
            this.emit({ kind: "interactive_request_resolved", requestId: id, status: "applied" });
          } else {
            this.deniedTools.add(tool.toolCallId);
            cancel();
          }
          return;
        }
        void maybeSpill(JSON.stringify(input), {
          mimetype: "application/json",
          inlineMaxBytes: 65_536,
          previewBytes: 0,
          sessionId: this.productSessionId,
          ttlMs: Number.MAX_SAFE_INTEGER - Date.now(),
        }).then((payload) => {
          const inputRef = "inline" in payload ? undefined : payload;
          if (!this.pending.has(id)) {
            if (inputRef) void releaseLargeValueRef(inputRef.id);
            return;
          }
          inputRefId = inputRef?.id;
          this.emit({
            kind: "permission_request",
            requestId: id,
            toolUseId: tool.toolCallId,
            toolName,
            input,
            ...(inputRef ? { inputRef } : {}),
            permissionOptions,
            interactionKind: "permission",
            suppressAlwaysAllowRule: !permissionOptions.some(
              (option) => option.kind === "allow_always",
            ),
          });
        }, () => {
          if (!this.pending.has(id)) return;
          cancel();
          this.emit({
            kind: "log",
            level: "error",
            message: "无法加载 Antigravity 审批详情，已取消该审批",
          });
        });
      });
    });
    app.onRequest("elicitation/create", ({ params, signal }) => {
      const scenario = this.turnScenario ?? this.scenario;
      if (
        !(
          scenario.type === "desktop" ||
          supportsHostAskUserQuestion(scenario)
        ) ||
        !("sessionId" in params) ||
        params.sessionId !== this.sessionId ||
        params.mode !== "form" ||
        (!this.active && !this.startContinuation())
      )
        return { action: "cancel" };
      const form = antigravityForm(
        params.requestedSchema as ElicitationSchema,
        params.message,
      );
      if (!form) {
        this.emit({
          kind: "log",
          level: "warn",
          message: "Antigravity 请求了当前问答卡不支持的表单格式",
        });
        return { action: "decline" };
      }
      return new Promise<CreateElicitationResponse>((resolve) => {
        const id = randomUUID();
        const finish = (response: CreateElicitationResponse) => {
          this.pending.delete(id);
          signal.removeEventListener("abort", expired);
          resolve(response);
        };
        const cancel = () => finish({ action: "cancel" });
        const expired = () => {
          cancel();
          this.emit({
            kind: "interactive_request_resolved",
            requestId: id,
            status: "cancelled",
          });
        };
        this.pending.set(id, {
          cancel,
          decide: () => finish({ action: "decline" }),
          answer: (answers) =>
            answers
              ? finish({ action: "accept", content: form.decode(answers) })
              : cancel(),
        });
        signal.addEventListener("abort", expired, { once: true });
        this.emit({
          kind: "permission_request",
          requestId: id,
          toolUseId:
            typeof params.toolCallId === "string" ? params.toolCallId : id,
          toolName: "AskUserQuestion",
          input: { questions: form.questions },
          interactionKind: "ask_user",
          suppressAlwaysAllowRule: true,
        });
      });
    });
    const transport = ndJsonStream(
      new WritableStream({
        write: (chunk) => child.stdin!.write(chunk),
        close: () => child.stdin!.end(),
      }),
      child.stdout!,
    );
    const writer = transport.writable.getWriter();
    this.connection = app.connect({
      readable: transport.readable,
      writable: new WritableStream({
        write: async (frame) => {
          await writer.write(frame);
          if ("method" in frame && frame.method === "session/prompt")
            this.dispatched?.resolve();
        },
        close: () => writer.close(),
        abort: (reason) => writer.abort(reason),
      }),
    });
    void child.exited.then(() => {
      this.exited = true;
      this.catalogEvents.dispatchEvent(new Event("ready"));
      void this.closeLoopbackGateway();
      this.finishBackgroundWork("failed");
      this.connection.close();
      this.cancelPending();
      if (this.initialized)
        this.emit({
          kind: "session_complete",
          subtype: "error",
          result: "Antigravity CLI 已退出",
        });
    });
  }
  publishCommands(
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "available_commands_update" }
    >,
  ) {
    this.emit({
      kind: "runtime_commands",
      commands: update.availableCommands.map((c) => ({
        name: c.name,
        description: c.description,
        ...(c.input?.hint ? { argumentHint: c.input.hint } : {}),
        source: "sdk",
      })),
    });
  }
  closeLoopbackGateway(): Promise<void> {
    if (this.loopbackGatewayClosing || !this.loopbackGateway) return Promise.resolve();
    this.loopbackGatewayClosing = true;
    const gateway = this.loopbackGateway;
    this.loopbackGateway = undefined;
    return gateway.close().catch(() => {});
  }
  get pid() {
    return this.child.pid;
  }
  writeLine(line: string) {
    return this.child.stdin!.write(line + "\n");
  }
  kill(signal?: number) {
    this.child.kill(signal);
  }
  waitForExit() {
    return this.child.exited;
  }
  cancelPending() {
    for (const [id, item] of this.pending) {
      item.cancel();
      this.emit({
        kind: "interactive_request_resolved",
        requestId: id,
        status: "cancelled",
      });
    }
  }
  hasPendingBackgroundWork(): boolean {
    return [...this.childLaunches].some((id) => {
      const child = this.childSnapshots.get(id);
      return !child || child.status === "running" ||
        (child.deliveredAt !== undefined && (!child.reportId || !this.acknowledgedChildReports.has(child.reportId)));
    });
  }
  private observeDelegation(toolUseId: string) {
    this.childLaunches.add(toolUseId);
    this.scheduleChildObservation();
  }
  private scheduleChildObservation() {
    if (this.childPoll || this.exited) return;
    const poll = setTimeout(async () => {
      const wasPending = this.hasPendingBackgroundWork();
      try {
        const snapshots = await readAntigravityChildren(this.brainDirectory, this.sessionId, this.childLaunches);
        if (this.childPoll !== poll || this.exited) return;
        const reportIds = new Set(snapshots.flatMap(child => child.reportId ? [child.reportId] : []));
        if (this.settledParentReplies.length || reportIds.size) {
          const acknowledgement = readAntigravityParentAcknowledgements(
            this.brainDirectory, this.sessionId, this.settledParentReplies, reportIds, this.parentPlannerStep,
          );
          this.parentPlannerStep = acknowledgement.plannerStep;
          this.settledParentReplies.splice(0, acknowledgement.matchedReplies);
          for (const id of acknowledgement.acknowledgedReportIds) this.acknowledgedChildReports.add(id);
        }
        for (const child of snapshots) {
          if (!this.childLaunches.has(child.toolCallId)) continue;
          const previous = this.childSnapshots.get(child.toolCallId);
          this.childSnapshots.set(child.toolCallId, child);
          if (!previous || previous.status === "running") {
            let trace = this.childTraces.get(child.sessionId);
            if (!trace) {
              trace = new AntigravityChildTrace(child);
              this.childTraces.set(child.sessionId, trace);
            }
            trace.observe(this.brainDirectory, this.emit);
          }
          if (previous?.status === child.status && previous?.deliveredAt === child.deliveredAt) continue;
          this.emit({
            kind: "subagent_lifecycle", parentToolUseId: child.toolCallId, agentId: child.sessionId,
            status: child.status, startedAt: child.startedAt, observedAt: child.finishedAt ?? Date.now(),
            description: child.role, agentType: child.agentType, result: child.result,
            mode: "continuable", affectsRootActivity: false,
          });
        }
      } catch {
        this.emit({ kind: "log", level: "warn", message: "Antigravity 子 Agent 状态读取失败" });
      } finally {
        if (this.childPoll === poll) {
          this.childPoll = undefined;
          if (this.hasPendingBackgroundWork()) this.scheduleChildObservation();
          else if (wasPending) this.emit({ kind: "background_work_settled" });
        }
      }
    }, 400);
    this.childPoll = poll;
    poll.unref();
  }
  finishBackgroundWork(status: "interrupted" | "failed" = "interrupted") {
    if (this.childLaunches.size > 0) {
      const children = [...this.childSnapshots.values()];
      this.emit({ kind: "log", level: "info", message:
        `Antigravity background teardown: status=${status} launched=${this.childLaunches.size}` +
        ` observed=${children.length} running=${children.filter(child => child.status === "running").length}` +
        ` reported=${children.filter(child => child.deliveredAt !== undefined).length}` +
        ` awaitingParentAck=${children.filter(child => child.deliveredAt !== undefined && (!child.reportId || !this.acknowledgedChildReports.has(child.reportId))).length}` +
        ` unmatchedParentReplies=${this.settledParentReplies.length} parentPlannerStep=${this.parentPlannerStep}` });
    }
    if (this.childPoll) clearTimeout(this.childPoll);
    this.childPoll = undefined;
    for (const child of this.childSnapshots.values()) {
      if (child.status !== "running") continue;
      this.emit({ kind: "subagent_lifecycle", parentToolUseId: child.toolCallId,
        status, observedAt: Date.now(), affectsRootActivity: false });
    }
    this.childLaunches.clear();
    this.childSnapshots.clear();
    this.childTraces.clear();
    this.acknowledgedChildReports.clear();
    this.settledParentReplies.length = 0;
  }
  private hasBufferedSafetyFilterReply(): boolean {
    return (
      this.safetyPrefixBuffering &&
      this.pendingSafetyPrefixBuffer.length > 0 &&
      isAntigravitySafetyFilterReply(this.pendingSafetyPrefixBuffer)
    );
  }
  private flushSafetyPrefixForTextStream() {
    this.safetyPrefixBuffering = false;
    if (!this.pendingSafetyPrefixBuffer) return;
    const buffered = this.pendingSafetyPrefixBuffer;
    this.pendingSafetyPrefixBuffer = '';
    if (buffered.trim()) this.hasReplyText = true;
    if (this.childLaunches.size) this.lastReplyText += buffered;
    this.stream = "text";
    this.emit({ kind: "text_delta", text: buffered });
  }
  private flushSafetyPrefixAndClose() {
    this.safetyPrefixBuffering = false;
    if (!this.pendingSafetyPrefixBuffer) return;
    const buffered = this.pendingSafetyPrefixBuffer;
    this.pendingSafetyPrefixBuffer = '';
    if (buffered.trim()) this.hasReplyText = true;
    if (this.childLaunches.size) this.lastReplyText += buffered;
    this.emit({ kind: "text_delta", text: buffered });
    this.emit({ kind: "text_stop" });
    this.stream = null;
  }
  private discardSafetyPrefixBuffer() {
    this.pendingSafetyPrefixBuffer = '';
    this.safetyPrefixBuffering = false;
  }
  private closeBlock() {
    if (this.pendingSafetyPrefixBuffer) {
      this.flushSafetyPrefixAndClose();
    }
    if (this.stream === "text") this.emit({ kind: "text_stop" });
    if (this.stream === "thinking")
      this.emit({ kind: "thinking_stop", index: this.thinkingIndex });
    this.stream = null;
  }
  private receiveUpdate(update: SessionUpdate) {
    const kind = update.sessionUpdate;
    // Antigravity emits a final context snapshot after each unsolicited reply.
    // A standalone usage update changes the context indicator, never the transcript.
    if (kind === "usage_update") {
      this.update(update);
      if (this.turnKind === "continuation" && ![...this.tools.values()].some(({ snapshot }) =>
        snapshot.status !== "completed" && snapshot.status !== "failed"
      )) {
        if (this.hasBufferedSafetyFilterReply()) {
          this.discardSafetyPrefixBuffer();
          this.finishTurn("failed", ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);
        } else {
          this.flushSafetyPrefixAndClose();
          this.finishTurn("completed");
        }
      }
      return;
    }
    if (!this.active) {
      if (kind === "tool_call_update" && this.tools.has(update.toolCallId)) {
        this.update(update);
        return;
      }
      if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk" && kind !== "tool_call") return;
      if (!this.startContinuation()) return;
    }
    this.update(update);
  }
  private startContinuation(): boolean {
    if (!this.initialized || !this.canContinue || this.exited) return false;
    this.beginTurn('continuation');
    this.emit({
      kind: "root_turn_admitted",
      origin: "collaboration",
      clientOperationId: this.turnId,
      runtimeTurnId: this.turnId,
    });
    return true;
  }
  private beginTurn(kind: 'prompt' | 'continuation') {
    if (kind === 'prompt' && !this.hasPendingBackgroundWork()) {
      this.finishBackgroundWork();
      this.parentPlannerStep = readAntigravityParentTailStep(this.brainDirectory, this.sessionId);
    }
    this.planPrompt = kind === 'prompt' && this.inPlanMode();
    this.planDenied = false;
    this.hasReplyText = false;
    this.turnKind = kind;
    this.turnId = randomUUID();
    this.lastReplyText = '';
    this.safetyPrefixBuffering = true;
    this.pendingSafetyPrefixBuffer = '';
    this.tools.clear();
    this.deniedTools.clear();
  }
  private finishTurn(status: string, error?: string) {
    if (this.hasBufferedSafetyFilterReply()) {
      this.discardSafetyPrefixBuffer();
    } else {
      this.flushSafetyPrefixAndClose();
    }
    this.publishReadResults(true);
    this.closeBlock();
    this.cancelPending();
    this.turnKind = null;
    this.canContinue = status === "completed";
    if (this.canContinue && this.childLaunches.size && this.lastReplyText.trim()) {
      this.settledParentReplies.push(this.lastReplyText);
    }
    this.emit({ kind: "turn_complete", status, error });
  }
  cancelTurn() {
    if (this.turnKind === "continuation") this.finishTurn("cancelled");
    else this.cancelPending();
  }
  private publishReadResults(turnEnded = false) {
    for (const [id, result] of this.pendingReadResults) {
      const content = readAntigravityFileResult(this.brainDirectory, this.sessionId, id);
      if (content === undefined && !turnEnded) continue;
      this.pendingReadResults.delete(id);
      this.emit({ ...result, content: content ?? result.content });
    }
  }
  private updateTool(update: ToolCallUpdate, subAgent?: SubAgentScope) {
    const id = update.toolCallId;
    const prior = this.tools.get(id);
    if (prior?.snapshot.status === "completed" || prior?.snapshot.status === "failed") return;
    const tool = { ...prior?.snapshot, ...update, name: update.name ?? prior?.snapshot.name };
    const { toolName, input } = presentAntigravityTool(tool, this.mcpServerIds);
    const { result, metadata } = antigravityToolResult(tool, toolName);
    const state = { snapshot: tool, visibleOutput: prior?.visibleOutput ?? "" };
    this.tools.set(id, state);
    if (!prior) {
      if (!subAgent) this.closeBlock();
      const watchdogHint = !subAgent ? antigravityToolWatchdogHint(tool) : undefined;
      this.emit({
        kind: "tool_use_start",
        toolUseId: id,
        toolName,
        input,
        subAgent,
        ...(watchdogHint ? { watchdogHint } : {}),
      });
    }
    if (tool.status !== "completed" && tool.status !== "failed") {
      // ACP content arrays are replacement snapshots. Preserve that boundary even
      // when a tool rewrites or clears its output while it is still running.
      if (result !== state.visibleOutput || tool.status !== prior?.snapshot.status) {
        this.emit({ kind: "tool_result_update", toolUseId: id,
          content: result, status: tool.status ?? undefined, subAgent });
        state.visibleOutput = result;
      }
      return;
    }

    this.emit({ kind: "tool_use_stop", toolUseId: id, input, subAgent });
    if (toolName === "CollabAgent" && tool.status === "completed") this.observeDelegation(id);
    const presentation = classifyToolAttachmentPresentation(tool.name ?? toolName);
    const attachments = tool.content?.flatMap((part) => {
      if (part.type !== "content") return [];
      const media = part.content;
      const payload = media.type === "image" || media.type === "audio"
        ? { data: media.data, mimeType: media.mimeType }
        : media.type === "resource" && "blob" in media.resource
          ? { data: media.resource.blob, mimeType: media.resource.mimeType ?? "application/octet-stream" }
          : null;
      if (!payload) return [];
      const ctx = {
        sessionId: this.productSessionId,
        turnId: this.turnId,
        toolUseId: id,
        mimeType: payload.mimeType,
        producedBy: "antigravity",
      };
      const { attachment, pendingId } = makePlaceholderAttachment(ctx);
      trackInFlightSave(
        saveToolAttachment({ kind: "base64", data: payload.data }, ctx)
          .catch((error) => makeErrorAttachment(ctx, error, pendingId))
          .then((saved) => this.emit({ kind: "tool_attachment_update",
            toolUseId: id, pendingId, attachment: presentation === "process" ? { ...saved, presentation } : saved })),
      );
      return [presentation === "process" ? { ...attachment, presentation } : attachment];
    });
    const declined = this.deniedTools.delete(id);
    const terminal: Extract<UnifiedEvent, { kind: "tool_result" }> = {
      kind: "tool_result", toolUseId: id, content: result,
      metadata: { ...metadata, ...(declined && tool.status === "failed" ? { status: "declined" } : {}) },
      attachments, subAgent,
      isError: tool.status === "failed" || (metadata.exitCode !== undefined && metadata.exitCode !== 0),
    };
    if (toolName === "Read" && !subAgent && !result && !attachments?.length && tool.status === "completed") {
      this.pendingReadResults.set(id, terminal);
      this.publishReadResults();
      return;
    }
    this.emit(terminal);
  }
  private update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        if (update.content.type !== "text") return;
        const stream =
          update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
        if (stream === "thinking") {
          if (this.stream !== "thinking") {
            this.publishReadResults();
            this.closeBlock();
            this.stream = "thinking";
            this.emit({ kind: "thinking_start", index: ++this.thinkingIndex });
          }
          this.emit({
            kind: "thinking_delta",
            text: update.content.text,
            index: this.thinkingIndex,
          });
          break;
        }

        // stream === "text"
        if (this.stream !== "text") {
          this.publishReadResults();
          if (this.stream !== null) {
            this.closeBlock();
          }
          if (!this.safetyPrefixBuffering) {
            this.lastReplyText = '';
          }
        }
        if (this.safetyPrefixBuffering) {
          const candidate = this.pendingSafetyPrefixBuffer + update.content.text;
          if (couldBeAntigravitySafetyFilterPrefix(candidate)) {
            this.pendingSafetyPrefixBuffer = candidate;
            return;
          }
          this.pendingSafetyPrefixBuffer = candidate;
          this.flushSafetyPrefixForTextStream();
          return;
        }
        this.stream = "text";
        if (update.content.text.trim()) this.hasReplyText = true;
        if (this.childLaunches.size) this.lastReplyText += update.content.text;
        this.emit({ kind: "text_delta", text: update.content.text });
        break;
      }
      case "tool_call":
      case "tool_call_update":
        this.updateTool(update);
        break;
      case "usage_update":
        this.emit({
          kind: "context_update",
          contextOccupiedTokens: update.used,
          runtimeContextWindow: update.size,
        });
        break;

      case "plan":
        this.emit({
          kind: "agent_plan_update",
          todos: update.entries.map((e, i) => ({
            key: String(i),
            content: e.content,
            activeForm: e.content,
            status: e.status,
          })),
        });
        break;
    }
  }
  async prompt(message: string, images: ResolvedImagePayload[] = []) {
    if (this.active || this.connection.signal.aborted)
      throw new Error("Antigravity 会话当前无法接收消息");
    if (images.length && !this.image)
      throw new Error("当前 Antigravity CLI 不支持图片输入");
    const budgetedImages =
      images.length > 0
        ? await prepareAntigravityImagesWithinBudget(images)
        : images;
    const imageBlocks = budgetedImages.map((i) => {
      if (!i.data) throw new Error("图片数据为空，无法发送");
      return {
        type: "image" as const,
        mimeType: normalizeImageMimeType(i.mimeType, i.data),
        data: i.data,
      };
    });
    const promptBlocks: Array<
      | { type: "text"; text: string }
      | { type: "image"; mimeType: string; data: string }
    > = [
      ...(message.length > 0 || imageBlocks.length === 0
        ? [{ type: "text" as const, text: message }]
        : []),
      ...imageBlocks,
    ];
    this.beginTurn('prompt');
    if (this.planPrompt) {
      // A denied shell call can abort sibling reads in the same native batch.
      promptBlocks.push({
        type: "text",
        text: "Plan 只读模式：用 read_file、grep_search 等原生只读工具检查文件，不要调用 run_command、Bash 或写入工具。若无法完成检查，请用正文说明受限项，不要空回复。",
      });
    }
    const written = new Promise<void>((resolve, reject) => {
      this.dispatched = { resolve, reject };
    });
    traceRuntimePhase("antigravity", "prompt_dispatched");
    void this.connection.agent
      .request<PromptResponse>("session/prompt", {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      })
      .then(
        (result) => {
          if (result.usage)
            this.emit({
              kind: "usage",
              // agy reports this prompt's Gemini counters. Cached input
              // and thinking are reported separately from regular tokens.
              semantics: "delta",
              inputTokens: result.usage.inputTokens ?? undefined,
              outputTokens: result.usage.outputTokens == null
                ? undefined
                : result.usage.outputTokens + (result.usage.thoughtTokens ?? 0),
              thinkingTokens: result.usage.thoughtTokens ?? undefined,
              cacheReadTokens: result.usage.cachedReadTokens ?? undefined,
              cacheCreationTokens: result.usage.cachedWriteTokens ?? undefined,
            });
          switch (result.stopReason) {
            case "end_turn":
              // end_turn only ends the ACP prompt. Thinking/tool events are not a reply.
              if (this.hasBufferedSafetyFilterReply()) {
                this.discardSafetyPrefixBuffer();
                this.finishTurn("failed", ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);
              } else {
                this.flushSafetyPrefixAndClose();
                if (!this.hasReplyText && (this.planPrompt || this.planDenied)) {
                  this.finishTurn("failed", this.planDenied
                    ? "[ANTIGRAVITY_PLAN_DENIED] 只读模式已拦截工具调用，Antigravity 未返回正文。请改用原生文件读取或搜索工具重试。"
                    : "[ANTIGRAVITY_PLAN_EMPTY] Antigravity 在只读模式下结束了本轮，但未返回正文。请重试。");
                } else {
                  this.finishTurn("completed");
                }
              }
              break;
            case "cancelled": this.finishTurn("cancelled"); break;
            case "max_tokens": this.finishTurn("failed", "Antigravity 已达到此轮输出长度上限"); break;
            case "max_turn_requests": this.finishTurn("failed", "Antigravity 已达到此轮请求次数上限"); break;
            case "refusal":
              if (this.hasBufferedSafetyFilterReply()) {
                this.discardSafetyPrefixBuffer();
                this.finishTurn("failed", ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);
              } else {
                this.flushSafetyPrefixAndClose();
                this.finishTurn("failed", "Antigravity 模型拒绝继续此轮请求");
              }
              break;
            default: this.finishTurn("failed", "Antigravity 返回了未知的结束状态");
          }
        },
        (e) => {
          const error = nativeError(e, "session/prompt", this.sessionId);
          this.dispatched?.reject(error);
          if (!this.exited) {
            this.finishTurn(
              "failed",
              error instanceof InlineMediaBudgetExceededError &&
                error.source === "runtime"
                ? error.rawDetail || error.message
                : error.message,
            );
          }
        },
      );
    try {
      await written;
    } finally {
      this.dispatched = undefined;
    }
  }
  hasConfigOption(id: string) {
    return this.selectOptions(id).length > 0;
  }
  selectOptions(id: string) {
    const entry = this.config.find((o) => o.id === id);
    if (!entry || entry.type !== "select") return [];
    return entry.options.flatMap((group) =>
      "options" in group ? group.options : [group],
    );
  }
  selectedOption(id: string) {
    const option = this.config.find((entry) => entry.id === id);
    return option?.type === "select" ? option.currentValue : undefined;
  }
  modelFamilies() {
    return this.selectOptions("model");
  }
  getCurrentModel() {
    return this.selectedOption("model") ?? this.selectedModel ?? this.models?.currentModelId;
  }
  captureDefaultThoughtLevel(model = this.getCurrentModel()) {
    // Keep the native starting value before the user overrides it. Selecting
    // the same model again can leave an existing thought-level override applied.
    const thoughtLevel = this.selectedOption("thought_level");
    if (model && thoughtLevel && !this.defaultThoughtLevels.has(model)) {
      this.defaultThoughtLevels.set(model, thoughtLevel);
    }
  }
  getDefaultThoughtLevel() {
    const model = this.selectedModel ?? this.getCurrentModel();
    return model ? this.defaultThoughtLevels.get(model) : undefined;
  }
  getEffectivePermissionMode() {
    return this.skipPermissions || (this.permissionMode === ANTIGRAVITY_FULL_ACCESS && this.requestedPermissionMode === ANTIGRAVITY_FULL_ACCESS)
      ? ANTIGRAVITY_FULL_ACCESS
      : this.enforceReadOnlyGuardrail && this.permissionMode
        ? this.permissionMode
        : this.selectedOption("mode") || this.permissionMode || getDefaultRuntimePermissionMode("antigravity");
  }
  requiresPermissionModeRestart(_mode: string | undefined) {
    // Official `agy` is always launched without `--dangerously-skip-permissions`;
    // all four modes (including full access & plan) switch live over ACP with zero restart.
    return false;
  }
  setPermissionMode(mode = getDefaultRuntimePermissionMode("antigravity")) {
    const selection = ++this.permissionSelection;
    this.requestedPermissionMode = mode;
    const update = this.permissionUpdate.catch(() => {}).then(async () => {
      if (this.closing || this.exited || this.connection.signal.aborted) throw new Error("Antigravity CLI 正在停止");
      if (this.requiresPermissionModeRestart(mode)) throw new Error("切换完全自主模式需要重新启动 Antigravity CLI");
      if (!this.skipPermissions) {
        const acpMode = this.enforceReadOnlyGuardrail
          ? "plan"
          : mode === ANTIGRAVITY_FULL_ACCESS
            ? "accept-edits"
            : mode;
        await this.setOption("mode", acpMode);
      }
      if (this.closing || this.exited || this.connection.signal.aborted) throw new Error("Antigravity CLI 已退出");
      // A later user selection can supersede this RPC before its read-back.
      // Never release a pending tool under an obsolete full-access request.
      this.permissionMode = selection === this.permissionSelection ? mode : this.selectedOption("mode") ?? "";
      if (selection === this.permissionSelection && mode === ANTIGRAVITY_FULL_ACCESS) {
        for (const pending of this.pending.values()) pending.allowForFullAccess?.();
      }
    });
    this.permissionUpdate = update;
    return update;
  }
  setTurnScenario(scenario: SessionStartOptions["scenario"]) {
    this.turnScenario = scenario;
  }
  async setOption(configId: string, value: string) {
    const result = await this.connection.agent
      .request(
        "session/set_config_option",
        { sessionId: this.sessionId, configId, value },
        rpcDeadline(),
      )
      .catch((error) => {
        throw nativeError(error, "session/set_config_option", this.sessionId);
      });
    this.config = result.configOptions;
    if (this.selectedOption(configId) !== value)
      throw new Error("Antigravity 未应用 " + configId);
  }
}

const DEFAULT_SET_MODEL_RETRY_DELAYS_MS: readonly number[] = [400, 800, 1600];
let setModelRetryDelaysMs: readonly number[] = DEFAULT_SET_MODEL_RETRY_DELAYS_MS;

export function setAntigravitySetModelRetryDelaysForTest(delays?: readonly number[]): void {
  setModelRetryDelaysMs = delays ?? DEFAULT_SET_MODEL_RETRY_DELAYS_MS;
}

const CROSS_RUNTIME_NON_ANTIGRAVITY_FAMILIES = [
  "gpt",
  "o1",
  "o3",
  "o4",
  "codex",
  "chatgpt",
  "deepseek",
  "qwen",
  "glm",
  "chatglm",
  "kimi",
  "moonshot",
  "minimax",
  "abab",
  "doubao",
  "grok",
  "mistral",
  "mixtral",
  "llama",
  "yi",
  "baichuan",
  "ernie",
  "hunyuan",
  "step",
  "spark",
  "mimo",
] as const;

const KNOWN_ANTIGRAVITY_FAMILIES = [
  "gemini",
  "claude",
  "sonnet",
  "opus",
  "haiku",
  "antigravity",
  "orchestrator",
] as const;

function matchesModelFamily(modelId: string, families: readonly string[]): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return false;
  return families.some((family) => {
    const escaped = family.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[./:_-])${escaped}([./:_-]|$)`).test(normalized);
  });
}

export function isCrossRuntimeNonAntigravityModel(modelId: string): boolean {
  return matchesModelFamily(modelId, CROSS_RUNTIME_NON_ANTIGRAVITY_FAMILIES);
}

export function isTransientUnknownModelError(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    error.code === -32602 &&
    /unknown model/i.test(error.message)
  );
}

export function isLikelyValidAntigravityModel(
  modelId: string,
  context: {
    availableModels: readonly string[];
    configFamilies: readonly string[];
    cachedModels?: readonly string[];
  },
): boolean {
  const trimmed = modelId.trim();
  if (!trimmed || isCrossRuntimeNonAntigravityModel(trimmed)) {
    return false;
  }
  const { familyId } = splitAntigravityModelSlug(trimmed);
  const candidates = new Set<string>([trimmed, familyId]);
  const matchesAny = (list?: readonly string[]) =>
    Boolean(list?.some((item) => candidates.has(item) || candidates.has(splitAntigravityModelSlug(item).familyId)));

  if (
    matchesAny(context.availableModels) ||
    matchesAny(context.configFamilies) ||
    matchesAny(context.cachedModels)
  ) {
    return true;
  }
  // When agy already reported a non-empty model catalogue and the requested ID
  // is absent from both live and cached catalogues, treat it as genuinely invalid.
  if (context.availableModels.length > 0 || context.configFamilies.length > 0) {
    return false;
  }
  return matchesModelFamily(trimmed, KNOWN_ANTIGRAVITY_FAMILIES);
}

function readCachedAntigravityModelIds(): string[] {
  const key = runtimeModelCatalogCacheKey("antigravity", "system-cli", {
    accountIdentity: process.env.HOME || process.env.USERPROFILE,
  });
  const entry = createRuntimeModelCatalogCache().read(key, RUNTIME_MODEL_CATALOG_FRESH_MS);
  const ids = (entry?.models ?? []).flatMap(item =>
    item && typeof item === "object" && "value" in item && typeof item.value === "string" ? [item.value] : []);
  const cache = cachedColdFamilyCatalog;
  if (cache && Date.now() >= cache.fetchedAt && Date.now() - cache.fetchedAt < COLD_FAMILY_CACHE_TTL_MS) {
    ids.push(...cache.byFamily.keys());
  }
  return ids;
}

interface AntigravityFamilyEffortFallback {
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort?: string;
  /**
   * True only when an authoritative cold `agy models` fold confirmed this
   * family has 0 reasoning tiers (e.g. Orchestrator). Unconfirmed empty entries
   * from a persisted hot catalog must never block a subsequent recovery probe.
   */
  confirmedZeroTier?: boolean;
}

const COLD_FAMILY_CACHE_TTL_MS = 10 * 60_000;
const COLD_FAMILY_FAILURE_COOLDOWN_MS = 30_000;

function extractFamilyEffortFallbacks(
  models: readonly RuntimeModelInfo[],
  options?: { authoritativeCold?: boolean },
): Map<string, AntigravityFamilyEffortFallback> {
  const byFamily = new Map<string, AntigravityFamilyEffortFallback>();
  if (models.length === 0) return byFamily;

  const hasColdSlugs = models.some(
    (model) => splitAntigravityModelSlug(model.value).effort !== undefined,
  );
  const isAuthoritative = Boolean(options?.authoritativeCold || hasColdSlugs);
  const normalized: readonly RuntimeModelInfo[] = hasColdSlugs
    ? antigravityFamiliesToRuntimeModels(
        foldAntigravityModels(
          models.map((model) => ({
            slug: model.value,
            displayName: model.displayName,
          })),
        ),
      )
    : models;

  for (const model of normalized) {
    const familyKey = splitAntigravityModelSlug(model.value).familyId.toLowerCase();
    if (!familyKey) continue;
    const efforts = (model.supportedReasoningEfforts ?? [])
      .filter((opt) => typeof opt?.reasoningEffort === "string" && opt.reasoningEffort.trim().length > 0)
      .map((opt) => ({
        reasoningEffort: opt.reasoningEffort,
        description: opt.description ?? opt.reasoningEffort,
      }));
    // Non-authoritative empty entries (e.g. a persisted hot catalog where a
    // non-current family had missing/empty efforts) are "missing", not 0-tier.
    if (efforts.length === 0 && !isAuthoritative) continue;
    const existing = byFamily.get(familyKey);
    const nextEntry: AntigravityFamilyEffortFallback = {
      supportedReasoningEfforts: efforts,
      ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
      ...(efforts.length === 0 && isAuthoritative ? { confirmedZeroTier: true } : {}),
    };
    if (
      !existing
      || (efforts.length > 0 && existing.supportedReasoningEfforts.length === 0)
      || (efforts.length === 0 && nextEntry.confirmedZeroTier && !existing.confirmedZeroTier)
    ) {
      byFamily.set(familyKey, nextEntry);
    }
  }
  return byFamily;
}

function readCachedAntigravityColdFamilyMap(): Map<string, AntigravityFamilyEffortFallback> {
  const combined = new Map<string, AntigravityFamilyEffortFallback>();
  try {
    const parsed = JSON.parse(
      readFileSync(getDefaultRuntimeModelCatalogCachePath(), "utf8"),
    ) as { entries?: Record<string, { models?: unknown[] }> };
    if (!parsed?.entries || typeof parsed.entries !== "object") return combined;
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (!key.startsWith("antigravity\u0000") || !Array.isArray(entry?.models)) continue;
      const validModels = entry.models.filter(
        (item): item is RuntimeModelInfo =>
          Boolean(item)
          && typeof item === "object"
          && typeof (item as { value?: unknown }).value === "string"
          && typeof (item as { displayName?: unknown }).displayName === "string",
      );
      const extracted = extractFamilyEffortFallbacks(validModels);
      for (const [familyKey, info] of extracted) {
        const existing = combined.get(familyKey);
        if (
          !existing
          || (info.supportedReasoningEfforts.length > 0 && existing.supportedReasoningEfforts.length === 0)
          || (info.confirmedZeroTier && !existing.confirmedZeroTier && existing.supportedReasoningEfforts.length === 0)
        ) {
          combined.set(familyKey, info);
        }
      }
    }
  } catch {
    // Missing or unreadable cache file: degrade cleanly.
  }
  return combined;
}

let cachedColdFamilyCatalog: {
  byFamily: Map<string, AntigravityFamilyEffortFallback>;
  fetchedAt: number;
} | null = null;
let coldFamilyProbeInFlight: Promise<Map<string, AntigravityFamilyEffortFallback>> | null = null;
let coldFamilyLastFailedAt = 0;
const knownLiveFamilyEfforts = new Map<string, AntigravityFamilyEffortFallback>();

function rememberColdFamilyCatalog(models: readonly RuntimeModelInfo[]): void {
  const byFamily = extractFamilyEffortFallbacks(models, { authoritativeCold: true });
  if (byFamily.size === 0) return;
  cachedColdFamilyCatalog = { byFamily, fetchedAt: Date.now() };
  coldFamilyLastFailedAt = 0;
}

export function resetAntigravityColdCatalogCacheForTest(): void {
  cachedColdFamilyCatalog = null;
  coldFamilyProbeInFlight = null;
  coldFamilyLastFailedAt = 0;
  knownLiveFamilyEfforts.clear();
}

function parseAgyModelsTable(output: string): RuntimeModelInfo[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const [value, displayName] = line.split("\t").map((part) => part.trim());
    return value && displayName ? [{ value, displayName }] : [];
  });
}

function awaitWithAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function resolveColdFamilyEffortFallbacks(
  modelIds: readonly string[],
  options?: { envPolicy?: RuntimeEnvPolicy; signal?: AbortSignal },
): Promise<Map<string, AntigravityFamilyEffortFallback>> {
  const merged = new Map<string, AntigravityFamilyEffortFallback>();
  const applyLayer = (layer: Map<string, AntigravityFamilyEffortFallback>) => {
    for (const [familyKey, info] of layer) {
      const existing = merged.get(familyKey);
      if (
        !existing
        || (info.supportedReasoningEfforts.length > 0 && existing.supportedReasoningEfforts.length === 0)
        || (existing.supportedReasoningEfforts.length === 0 && info.confirmedZeroTier && !existing.confirmedZeroTier)
      ) {
        merged.set(familyKey, info);
      }
    }
  };

  // Layer 1: durable on-disk catalog cache (0ms, zero spawn).
  applyLayer(readCachedAntigravityColdFamilyMap());

  // Layer 2: in-process authoritative folded cold catalog cache.
  const now = Date.now();
  const memoryCacheFresh =
    cachedColdFamilyCatalog !== null
    && now - cachedColdFamilyCatalog.fetchedAt < COLD_FAMILY_CACHE_TTL_MS;
  if (cachedColdFamilyCatalog) {
    applyLayer(cachedColdFamilyCatalog.byFamily);
  }

  // Layer 3: live ACP thought_level values observed earlier in this process.
  applyLayer(knownLiveFamilyEfforts);

  const hasMissingFamily = modelIds.some((id) => {
    const key = splitAntigravityModelSlug(id).familyId.toLowerCase();
    if (!key) return false;
    const entry = merged.get(key);
    if (!entry) return true;
    return entry.supportedReasoningEfforts.length === 0 && !entry.confirmedZeroTier;
  });

  if (
    !memoryCacheFresh
    && hasMissingFamily
    && now - coldFamilyLastFailedAt >= COLD_FAMILY_FAILURE_COOLDOWN_MS
  ) {
    options?.signal?.throwIfAborted();
    if (!coldFamilyProbeInFlight) {
      // Run the shared single-flight probe detached from any individual caller's
      // AbortSignal so one cancelled caller never kills the probe for sibling
      // waiters or poisons the global failure cooldown.
      const probe = (async () => {
        try {
          const { output } = await queryCli("models", options?.envPolicy);
          const models = parseAgyModelsTable(output);
          if (models.length === 0) {
            coldFamilyLastFailedAt = Date.now();
            return new Map<string, AntigravityFamilyEffortFallback>();
          }
          rememberColdFamilyCatalog(models);
          return cachedColdFamilyCatalog?.byFamily ?? new Map<string, AntigravityFamilyEffortFallback>();
        } catch {
          coldFamilyLastFailedAt = Date.now();
          return new Map<string, AntigravityFamilyEffortFallback>();
        }
      })();
      coldFamilyProbeInFlight = probe;
      void probe.finally(() => {
        if (coldFamilyProbeInFlight === probe) {
          coldFamilyProbeInFlight = null;
        }
      });
    }
    const probed = await awaitWithAbortSignal(coldFamilyProbeInFlight, options?.signal);
    options?.signal?.throwIfAborted();
    applyLayer(probed);
    // Keep live-observed efforts authoritative over cold fallback when both exist.
    applyLayer(knownLiveFamilyEfforts);
  }

  return merged;
}

export function catalogRetryDelay(attempt: number, hasCatalog: boolean): number | undefined {
  return hasCatalog ? undefined : setModelRetryDelaysMs[attempt];
}

export function waitForCatalogChange(ms: number, signal: AbortSignal, catalog: EventTarget): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      catalog.removeEventListener("ready", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    catalog.addEventListener("ready", finish, { once: true });
  });
}

export function isAcpSessionNotFoundError(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    (error.code === -32002 || /session not found/i.test(error.message))
  );
}

export const ANTIGRAVITY_CONTENT_SAFETY_MESSAGE =
  "本轮回复触发了 Antigravity 上游内容安全过滤（常见于超长上下文或敏感词误判）。请重试、调整表述，或执行 /compact 压缩上下文后再试。";

const ANTIGRAVITY_CONTENT_SAFETY_PHRASE_RE =
  /(?:blocked\s+by\s+(?:content\s+)?safety(?:\s+filters?)?|content\s+safety\s+filters?)/i;

// Case-sensitive enum tokens prevent false positives on benign lowercase paths/messages
// such as `failed to read blocklist.json` or `poetry recitation file missing`.
const ANTIGRAVITY_CONTENT_SAFETY_ENUM_RE =
  /\b(?:PROHIBITED_CONTENT|RECITATION|BLOCKLIST)\b/;

const ANTIGRAVITY_STANDALONE_SAFETY_REPLY_RE =
  /^(?:the\s+response\s+was\s+blocked\s+by\s+(?:content\s+)?safety(?:\s+filters?)?|response\s+blocked\s+by\s+(?:content\s+)?safety(?:\s+filters?)?)\.?$/i;

const ANTIGRAVITY_SAFETY_REPLY_TARGETS = [
  "the response was blocked by content safety filters.",
  "the response was blocked by content safety filter.",
  "the response was blocked by safety filters.",
  "the response was blocked by safety filter.",
  "response blocked by content safety filters.",
  "response blocked by content safety filter.",
  "response blocked by safety filters.",
  "response blocked by safety filter.",
] as const;

const ANTIGRAVITY_SAFETY_PREFIX_LABELS = ["warning:", "error:"] as const;

export function isAntigravityContentSafetyError(detail: string): boolean {
  if (!detail) return false;
  return (
    ANTIGRAVITY_CONTENT_SAFETY_PHRASE_RE.test(detail) ||
    ANTIGRAVITY_CONTENT_SAFETY_ENUM_RE.test(detail)
  );
}

/**
 * Strictly matches when an entire turn's text is ONLY the upstream standalone
 * content safety warning line (with optional ⚠️ / Warning: prefix and whitespace).
 * Never matches normal prose that merely quotes or discusses the warning string.
 */
export function isAntigravitySafetyFilterReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const stripped = trimmed
    .replace(/^(?:⚠️?\s*|(?:warning|error)\s*:\s*)+/i, "")
    .trim();
  return ANTIGRAVITY_STANDALONE_SAFETY_REPLY_RE.test(stripped);
}

/**
 * Bounded prefix check used to hold `text_delta` only while the leading chunks
 * of a turn could still form a standalone upstream content safety warning.
 * Normal Chinese/English/Markdown replies return `false` on the very first chunk
 * (zero streaming latency impact).
 */
export function couldBeAntigravitySafetyFilterPrefix(text: string): boolean {
  if (text.length > 256) return false;
  const trimmedStart = text.trimStart();
  if (!trimmedStart) return true;
  if (isAntigravitySafetyFilterReply(text)) return true;

  const rest = trimmedStart
    .replace(/^(?:⚠️?\s*|(?:warning|error)\s*:\s*)+/i, "")
    .trimStart();
  if (!rest) return true;

  const lowerRest = rest.toLowerCase();
  if (ANTIGRAVITY_SAFETY_PREFIX_LABELS.some((label) => label.startsWith(lowerRest))) {
    return true;
  }
  return ANTIGRAVITY_SAFETY_REPLY_TARGETS.some((target) => target.startsWith(lowerRest));
}

export function classifyAntigravityRpcError(
  error: unknown,
  method: string,
  runtimeSessionId = "",
): Error {
  return nativeError(error, method, runtimeSessionId);
}

function nativeError(error: unknown, method: string, runtimeSessionId = "") {
  if (error instanceof InlineMediaBudgetExceededError) {
    return error;
  }
  const detail = extractRequestErrorDetail(error);
  if (isMalformedMediaError(detail)) {
    return Object.assign(new Error(MALFORMED_MEDIA_MESSAGE), { code: "MALFORMED_MEDIA" });
  }
  if (error instanceof RequestError) {
    console.warn(
      `[antigravity] ${method} RPC failed: code=${error.code} message=${error.message}`,
    );
    if (error.code === -32000 && /auth/i.test(error.message))
      return new Error("请在终端运行 agy 并完成登录，然后重试");
    if (isAcpSessionNotFoundError(error))
      return new StaleRuntimeSessionError(
        runtimeSessionId,
        `Antigravity 原生会话已失效（${method}，ACP ${error.code}）`,
      );
    if (isInlineMediaBudgetExceededError(detail))
      return new InlineMediaBudgetExceededError(
        "antigravity",
        detail,
        "runtime",
      );
    const payloadTooLarge = classifyRuntimeMediaOrPayloadTooLargeError(
      detail,
      "antigravity",
    );
    if (payloadTooLarge) {
      return new Error(payloadTooLarge.userMessage);
    }
    if (isAntigravityContentSafetyError(detail)) {
      return Object.assign(new Error(ANTIGRAVITY_CONTENT_SAFETY_MESSAGE), {
        code: "CONTENT_SAFETY_FILTERED",
      });
    }
    if (/quota|capacity|resource.exhausted|rate.limit|429/i.test(error.message))
      return new Error("Antigravity 账号额度不足或请求过于频繁，请稍后重试");
    if (/network|unavailable|connection|timeout/i.test(error.message))
      return new Error("Antigravity 服务暂时无法连接，请检查网络后重试");
    if (method === "session/resume")
      return new Error(
        "Antigravity 未能恢复原生会话。聊天记录已保留，请检查登录账号后重试",
      );
    return new Error(
      "Antigravity " + method + " 失败（ACP " + error.code + "）",
    );
  }
  if (isInlineMediaBudgetExceededError(error)) {
    return new InlineMediaBudgetExceededError(
      "antigravity",
      detail,
      "runtime",
    );
  }
  return new Error("Antigravity " + method + " 连接失败，请检查本机 agy CLI");
}
function session(process: RuntimeProcess) {
  if (!(process instanceof AntigravitySession))
    throw new Error("Invalid Antigravity process");
  return process;
}

export class AntigravityRuntime implements AgentRuntime {
  readonly type = "antigravity";
  getPermissionModes() {
    return ANTIGRAVITY_PERMISSION_MODES;
  }
  getConfigCapabilities() {
    return {
      model: "live_session_rpc",
      permissionMode: "live_session_rpc",
      reasoningEffort: "live_session_rpc",
    } as const;
  }
  async detect() {
    try {
      const { path, output } = await queryCli("--version");
      const help = await queryCli(["acp", "--help"]).catch(() => null);
      const compatible = help?.output.includes("--process-per-session");
      return {
        installed: true,
        path,
        version: output,
        ...(compatible
          ? {}
          : {
              readiness: "unavailable" as const,
              reason: "protocol-mismatch" as const,
            }),
      };
    } catch {
      return { installed: false };
    }
  }
  async queryModels(
    options?: Parameters<AgentRuntime["queryModels"]>[0],
  ): Promise<RuntimeModelInfo[]> {
    if (options?.process) {
      const s = session(options.process);
      options.signal?.throwIfAborted();
      const currentModel = s.getCurrentModel();
      const currentReasoningEffort = s.selectedOption("thought_level");
      const liveSupportedReasoningEfforts = s.selectOptions("thought_level")
        .map((option) => ({ reasoningEffort: option.value, description: option.name }));
      if (currentModel && liveSupportedReasoningEfforts.length > 0) {
        knownLiveFamilyEfforts.set(
          splitAntigravityModelSlug(currentModel).familyId.toLowerCase(),
          {
            supportedReasoningEfforts: liveSupportedReasoningEfforts,
            defaultReasoningEffort: s.getDefaultThoughtLevel(),
          },
        );
      }
      const families = s.modelFamilies();
      const modelOptions = families.length
        ? families
        : (s.models?.availableModels ?? []).map((model) => ({
            value: model.modelId,
            name: model.name,
          }));
      const coldFallbacks = await resolveColdFamilyEffortFallbacks(
        modelOptions.map((model) => model.value),
        { envPolicy: options.envPolicy, signal: options.signal },
      );
      return modelOptions.map((model) => {
        const familyKey = splitAntigravityModelSlug(model.value).familyId.toLowerCase();
        const fallback = coldFallbacks.get(familyKey);
        if (model.value === currentModel) {
          const effectiveEfforts = liveSupportedReasoningEfforts.length > 0
            ? liveSupportedReasoningEfforts
            : (fallback?.supportedReasoningEfforts ?? []);
          const effectiveDefault =
            s.getDefaultThoughtLevel()
            ?? (effectiveEfforts.length > 0 ? fallback?.defaultReasoningEffort : undefined);
          return {
            value: model.value,
            displayName: model.name,
            ...(model.value === s.defaultModel ? { isDefault: true } : {}),
            isCurrent: true,
            supportedReasoningEfforts: effectiveEfforts,
            currentReasoningEffort,
            defaultReasoningEffort: effectiveDefault,
          };
        }
        const fallbackEfforts = fallback?.supportedReasoningEfforts ?? [];
        return {
          value: model.value,
          displayName: model.name,
          ...(model.value === s.defaultModel ? { isDefault: true } : {}),
          ...(fallbackEfforts.length > 0
            ? {
                supportedReasoningEfforts: fallbackEfforts,
                ...(fallback?.defaultReasoningEffort
                  ? { defaultReasoningEffort: fallback.defaultReasoningEffort }
                  : {}),
              }
            : {}),
        };
      });
    }
    const { output } = await queryCli(
      "models",
      options?.envPolicy,
      options?.signal,
    );
    const models = parseAgyModelsTable(output);
    // An exit-0 probe with no parsable rows is a failed catalogue read, not a
    // valid empty catalogue: caching and presenting it would look like an
    // unauthenticated account.
    if (models.length === 0) {
      throw new AntigravityModelQueryError(
        "unavailable",
        "agy 模型目录返回为空：未解析到任何模型",
      );
    }
    rememberColdFamilyCatalog(models);
    return models;
  }
  async startSession(options: SessionStartOptions & { prewarmSignal?: AbortSignal }, emit: UnifiedEventCallback) {
    const effectiveCwd = options.executionCwd || options.workspacePath;
    const { path, env } = await executable(options.envPolicy);
    // Never await this: warmup is an optimization for agy's MCP discovery, not a
    // precondition for starting the session (see warmNpxMcpServersInBackground).
    warmNpxMcpServersInBackground(options.mcpServers ?? [], env, effectiveCwd);
    // PoC-3: never launch with `--dangerously-skip-permissions`. Full access is mediated
    // at 0ms over ACP (`accept-edits` + auto `allow_once`) so every mode switches with zero restart.
    const skipPermissions = false;
    const trustedAdditionalDirs = [
      ...(options.additionalDirectories ?? []),
      resolveAgenteamDataPath("skills"),
    ];
    const args = buildAntigravitySpawnArgs(path, trustedAdditionalDirs);
    const spawnStart = benchmarkNow();
    options.prewarmSignal?.throwIfAborted();
    const child = spawn(args, {
      env: { ...env, AGENTEAM_SESSION_ID: options.sessionId },
      cwd: effectiveCwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      detached: process.platform !== "win32",
    });
    traceRuntimePhase("antigravity", "process_spawn", spawnStart);
    if (child.pid) {
      const pid = child.pid;
      // An exit listener cannot await session/close. killWithEscalation issues
      // the process-group signal / detached taskkill before its first await.
      if (process.env.AGENTEAM_ANTIGRAVITY_PREWARM === "1") {
        function shutdownAgyTree() {
          void killWithEscalation({ pid, kill: () => child.kill(), waitForExit: () => child.exited }, {
            killTree: true, gracefulSignal: "SIGKILL", gracefulMs: 0, hardMs: 0,
          });
        }
        process.once("exit", shutdownAgyTree);
        void child.exited.finally(() => process.off("exit", shutdownAgyTree));
      }
      const registered = await registerExternalCliProcessOrTerminate(pid, () => {
        try {
          child.kill();
        } catch {
          // best-effort termination; startup aborts below
        }
      }, "antigravity-cli");
      if (!registered) {
        throw new Error("Antigravity CLI 未能完成网络限制注册，已终止进程");
      }
      void child.exited.finally(() => {
        void reportExternalCliProcess(pid, "unregister");
      });
    }
    const s = new AntigravitySession(
      child,
      emit,
      fingerprintSessionMcp(options.mcpServers ?? []),
      options.scenario,
      options.sessionId,
      skipPermissions,
      antigravityBrainDirectory(env),
      Boolean(options.enforceReadOnlyGuardrail),
    );
    const agent = s.connection.agent;
    let phase = "initialize";
    const cancelWarm = () => {
      s.closing = true;
      s.catalogEvents.dispatchEvent(new Event("ready"));
      s.connection.close();
    };
    options.prewarmSignal?.addEventListener("abort", cancelWarm, { once: true });
    try {
      options.prewarmSignal?.throwIfAborted();
      const handshakeStart = benchmarkNow();
      const hello = await agent.request(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "AgenTeam", version: "1" },
          clientCapabilities:
            options.scenario.type === "desktop" ||
            supportsHostAskUserQuestion(options.scenario)
              ? { elicitation: { form: {} } }
              : {},
        },
        rpcDeadline(),
      );
      traceRuntimePhase("antigravity", "handshake", handshakeStart);
      if (hello.protocolVersion !== 1)
        throw new Error("Antigravity 需要 ACP v1");
      const caps = hello.agentCapabilities ?? {};
      s.image = caps.promptCapabilities?.image === true;
      if (options.resumeSessionId && !caps.sessionCapabilities?.resume)
        throw new Error("当前 Antigravity CLI 不支持恢复会话");
      if (
        options.systemPromptAppend &&
        !(
          caps._meta?.antigravity as
            | { systemPrompt?: { append?: boolean } }
            | undefined
        )?.systemPrompt?.append
      )
        throw new Error("当前 Antigravity CLI 不支持 AgenTeam 场景指令");
      const servers: McpServer[] = [];
      const projected: McpEffectiveServerSnapshot[] = [];
      const needsLoopbackGateway =
        !!caps.mcpCapabilities?.http &&
        ((options.mcpServers ?? []).some(
          (definition) =>
            definition.command === "__builtin__" ||
            (definition.type === "sse" && !caps.mcpCapabilities?.sse),
        ) ||
          Boolean(getImBridgeToolServer()));

      if (needsLoopbackGateway) {
        try {
          const gateway = await createLoopbackHttpMcpGateway({
            sessionId: options.sessionId,
            workspacePath: options.workspacePath,
            mcpServers: options.mcpServers,
            proxyLegacySse: !caps.mcpCapabilities?.sse,
          });
          if (gateway.hasTools) {
            s.loopbackGateway = gateway;
            servers.push(gateway.acpServerConfig);
          } else {
            await gateway.close();
          }
        } catch (error) {
          emit({
            kind: "log",
            level: "warn",
            message: `Loopback MCP gateway failed to start: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }

      for (const definition of options.mcpServers ?? []) {
        const bridgedByGateway =
          s.loopbackGateway !== undefined &&
          (definition.command === "__builtin__" ||
            (definition.type === "sse" && !caps.mcpCapabilities?.sse));
        const status = {
          id: definition.id,
          desired: true,
          toolCount: 0,
          attemptGeneration: 1,
          updatedAt: Date.now(),
        };
        if (bridgedByGateway) {
          projected.push({ ...status, state: "unreported" });
          continue;
        }
        try {
          let server = definition;
          if (
            definition.id === MANAGED_BROWSER_MCP_ID &&
            definition.command === "__browser_host__"
          ) {
            await adoptBrowserProductSession(options.sessionId);
            const capability = await acquireBrowserCapability();
            server = {
              ...definition,
              type: "http",
              url: capability.url,
              headers: { Authorization: "Bearer " + capability.token },
            };
          }
          servers.push(
            await mcpServer(
              server,
              !!caps.mcpCapabilities?.http,
              !!caps.mcpCapabilities?.sse,
              env,
            ),
          );
          projected.push({ ...status, state: "unreported" });
        } catch (error) {
          const errorCode = classifyMcpFailure(error);
          projected.push({
            ...status,
            state: errorCode === "MCP_NEEDS_AUTH" ? "needs_auth" : "failed",
            errorCode,
          });
        }
      }
      const params = {
        cwd: effectiveCwd,
        mcpServers: servers,
        _meta: {
          antigravity: {
            systemPrompt: { append: options.systemPromptAppend ?? "" },
          },
        },
      };
      phase = options.resumeSessionId ? "session/resume" : "session/new";
      const opened = options.resumeSessionId
        ? await agent.request<ResumeSessionResponse>(
            "session/resume",
            { ...params, sessionId: options.resumeSessionId },
            rpcDeadline(60_000),
          )
        : await agent.request<NewSessionResponse>(
            "session/new",
            params,
            rpcDeadline(60_000),
          );
      s.sessionId =
        options.resumeSessionId ||
        ("sessionId" in opened && typeof opened.sessionId === "string"
          ? opened.sessionId
          : "");
      if (!s.sessionId) throw new Error("Antigravity 没有返回会话 ID");
      s.mcpServerIds = servers.map((server) => server.name);
      s.models = (opened as { models?: ModelState }).models;
      s.bindConfig(opened.configOptions);
      s.defaultModel = s.getCurrentModel();
      s.captureDefaultThoughtLevel();
      phase = "session/config";
      const startModelPlan = resolveAntigravityStartModelPlan(options.model, {
        defaultModel: s.defaultModel,
        availableModels: (s.models?.availableModels ?? []).map((m) => m.modelId),
        configFamilies: s.modelFamilies().map((o) => o.value),
        requestedIsFallback: options.modelIsFallback,
      });
      let appliedStartModel: string | undefined;
      if (!startModelPlan.isAutoFallback && startModelPlan.candidates[0]) {
        const requestedModel = startModelPlan.candidates[0];
        try {
          await this.applySessionModel(s, requestedModel, {
            isResume: Boolean(options.resumeSessionId),
            explicitEffort: options.reasoningEffort,
          });
        } catch (error) {
          if (
            options.resumeSessionId &&
            error instanceof AntigravityResumeCatalogEmptyError
          ) {
            // ISS-021 P0-3: Before any business tool/action has run, perform a
            // single clean same-model rebind on a fresh native session instead
            // of continuing with an unknown native-default placeholder model.
            console.warn(
              `[antigravity] resumed session ${options.resumeSessionId} returned empty catalog (-32602) for ${requestedModel}; attempting one clean same-model rebind`,
            );
            phase = "session/new";
            s.openingConfig.clear();
            let rebound: NewSessionResponse;
            try {
              rebound = await agent.request<NewSessionResponse>(
                "session/new",
                params,
                rpcDeadline(60_000),
              );
            } catch (rebindError) {
              throw new AntigravityModelBlockedError(
                requestedModel,
                rebindError instanceof Error ? rebindError.message : String(rebindError),
              );
            }
            const reboundId =
              "sessionId" in rebound && typeof rebound.sessionId === "string"
                ? rebound.sessionId
                : "";
            if (!reboundId) {
              throw new AntigravityModelBlockedError(
                requestedModel,
                "重绑会话未返回有效 ID",
              );
            }
            s.sessionId = reboundId;
            s.models = (rebound as { models?: ModelState }).models;
            s.bindConfig(rebound.configOptions);
            s.defaultModel = s.getCurrentModel();
            s.captureDefaultThoughtLevel();
            phase = "session/config";
            try {
              await this.applySessionModel(s, requestedModel, {
                isResume: false,
                explicitEffort: options.reasoningEffort,
              });
            } catch (rebindError) {
              if (rebindError instanceof AntigravityModelBlockedError) {
                throw rebindError;
              }
              throw new AntigravityModelBlockedError(
                requestedModel,
                rebindError instanceof Error ? rebindError.message : String(rebindError),
              );
            }
          } else {
            throw error;
          }
        }
        appliedStartModel = requestedModel;
      } else if (startModelPlan.isAutoFallback && startModelPlan.candidates.length > 0) {
        for (const candidate of startModelPlan.candidates) {
          try {
            await this.applySessionModel(s, candidate, {
              isResume: Boolean(options.resumeSessionId),
              explicitEffort: options.reasoningEffort,
            });
            appliedStartModel = candidate;
            break;
          } catch (fallbackError) {
            console.warn(
              `[antigravity] auto-fallback model '${candidate}' failed during startSession; trying next candidate:`,
              fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            );
          }
        }
      }
      if (options.reasoningEffort)
        await this.setReasoningEffort(s, options.reasoningEffort);
      await this.setPermissionMode(s, options.permissionMode);
      // Later effort/mode replies can override an acknowledged model selection.
      // models.currentModelId is the opening snapshot, not a post-set_model readback.
      const reportedModel = s.selectedOption("model");
      if (!startModelPlan.isAutoFallback && appliedStartModel && reportedModel !== undefined &&
          splitAntigravityModelSlug(reportedModel).familyId.toLowerCase() !==
          splitAntigravityModelSlug(appliedStartModel).familyId.toLowerCase()) {
        throw new AntigravityModelBlockedError(appliedStartModel, `ACP reported ${reportedModel}`);
      }
      emit({
        kind: "session_init",
        sessionId: s.sessionId,
        model: s.selectedModel ?? s.getCurrentModel() ?? appliedStartModel ?? options.model ?? s.defaultModel ?? "",
        tools: [],
        supportsImageInput: s.image,
      });
      s.initialized = true;
      if (s.earlyCommands?.sessionId === s.sessionId)
        s.publishCommands(s.earlyCommands.update);
      s.earlyCommands = undefined;
      emit({
        kind: "mcp_effective_update",
        configGeneration: 1,
        catalogGeneration: 1,
        configFingerprint: s.sessionMcpFingerprint,
        dispatch: { state: "released", releaseReason: "status_read_failed" },
        servers: projected,
        tools: [],
      });
      const remote = new Set(
        options.mcpServers
          ?.filter(
            (server) =>
              server.type === "http" &&
              !Object.keys(server.headers ?? {}).some(
                (key) => key.toLowerCase() === "authorization",
              ),
          )
          .map((server) => server.id),
      );
      const unsubscribe = onOAuthCredentialChange(({ serverId }) => {
        if (remote.has(serverId) && !s.connection.signal.aborted)
          emit({ kind: "mcp_runtime_replacement_required", serverId });
      });
      void s.connection.closed.then(unsubscribe);
      if (options.initialTurn)
        await s.prompt(options.initialTurn.message, options.initialTurn.images);
      return s;
    } catch (error) {
      await this.stopSession(s);
      options.prewarmSignal?.throwIfAborted();
      throw error instanceof RequestError
        ? nativeError(
            error,
            phase,
            phase === "session/resume"
              ? (options.resumeSessionId ?? "")
              : s.sessionId,
          )
        : error;
    } finally {
      options.prewarmSignal?.removeEventListener("abort", cancelWarm);
    }
  }
  async setModel(process: RuntimeProcess, model?: string) {
    await this.applySessionModel(session(process), model, { isResume: false });
  }
  private availableVariant(s: AntigravitySession, id: string, explicitEffort?: string) {
    const requested = splitAntigravityModelSlug(id);
    const effort = explicitEffort ?? requested.effort;
    if (!effort) return undefined;
    return s.models?.availableModels?.find(({ modelId }) => {
      const parsed = splitAntigravityModelSlug(modelId);
      return parsed.familyId === requested.familyId && parsed.effort === effort;
    })?.modelId;
  }
  private async tryApplyModelViaConfigOrCurrent(
    s: AntigravitySession,
    id: string,
    explicitEffort?: string,
  ): Promise<boolean> {
    const families = s.modelFamilies();
    const requested = splitAntigravityModelSlug(id);
    const targetEffort = explicitEffort ?? requested.effort;
    const variant = targetEffort && families.find(({ value }) => {
      const parsed = splitAntigravityModelSlug(value);
      return parsed.familyId === requested.familyId && parsed.effort === targetEffort;
    });
    if (variant) {
      if (variant.value !== s.getCurrentModel()) await s.setOption("model", variant.value);
      s.selectedModel = requested.familyId;
      s.captureDefaultThoughtLevel(requested.familyId);
      return true;
    }
    if (families.some((option) => option.value === id)) {
      if (id !== s.getCurrentModel()) {
        await s.setOption("model", id);
      }
      s.selectedModel = id;
      s.captureDefaultThoughtLevel(id);
      return true;
    }
    const { familyId, effort } = splitAntigravityModelSlug(id);
    if (effort && familyId !== id && families.some((option) => option.value === familyId)) {
      if (familyId !== s.getCurrentModel()) {
        await s.setOption("model", familyId);
      }
      s.selectedModel = familyId;
      s.captureDefaultThoughtLevel(familyId);
      if (
        !explicitEffort &&
        s.selectOptions("thought_level").some((option) => option.value === effort) &&
        effort !== s.selectedOption("thought_level")
      ) {
        await s.setOption("thought_level", effort);
      }
      return true;
    }
    // A bare current family alone cannot prove the requested variant when
    // the ACP catalog distinguishes effort-specific IDs.
    if ((this.availableVariant(s, id, explicitEffort) ?? id) === s.getCurrentModel()) {
      s.selectedModel = id;
      s.captureDefaultThoughtLevel(id);
      return true;
    }
    return false;
  }
  private async applySessionModel(
    s: AntigravitySession,
    model: string | undefined,
    opts: { isResume: boolean; explicitEffort?: string },
  ) {
    const id = model || s.defaultModel;
    if (!id) throw new Error("Antigravity 没有报告默认模型");
    if (await this.tryApplyModelViaConfigOrCurrent(s, id, opts.explicitEffort)) {
      return;
    }

    const modelId = this.availableVariant(s, id, opts.explicitEffort) ?? id;
    for (let attempt = 0; ; attempt++) {
      try {
        await s.connection.agent.request(
          "session/set_model",
          { sessionId: s.sessionId, modelId },
          rpcDeadline(),
        );
        s.selectedModel = id;
        s.captureDefaultThoughtLevel(id);
        return;
      } catch (error) {
        if (!isTransientUnknownModelError(error)) {
          throw nativeError(error, "session/set_model");
        }
        // A config update can arrive during the final rejected RPC.
        if (await this.tryApplyModelViaConfigOrCurrent(s, id, opts.explicitEffort)) return;
        const availableModels = (s.models?.availableModels ?? []).map((m) => m.modelId);
        const configFamilies = s.modelFamilies().map((o) => o.value);
        const cachedModels = readCachedAntigravityModelIds();
        const likelyValid = isLikelyValidAntigravityModel(id, {
          availableModels,
          configFamilies,
          cachedModels,
        });
        if (!likelyValid) {
          throw nativeError(error, "session/set_model");
        }
        // A cache hit can rule out waiting, never authorize a model.
        const family = splitAntigravityModelSlug(id).familyId;
        const known = cachedModels.some(value => splitAntigravityModelSlug(value).familyId === family);
        const limit = opts.isResume ? Math.min(2, setModelRetryDelaysMs.length) : setModelRetryDelaysMs.length;
        if (s.closing || s.exited || s.connection.signal.aborted) throw nativeError(error, "session/set_model");
        const delayMs = catalogRetryDelay(attempt, Boolean(availableModels.length || configFamilies.length || known));
        if (attempt < limit && delayMs !== undefined) {
          console.warn(
            `[antigravity] session/set_model transient -32602 for ${id} (attempt ${attempt + 1}/${limit + 1}), retrying in ${delayMs}ms`,
          );
          await waitForCatalogChange(delayMs, s.connection.signal, s.catalogEvents);
          if (s.closing || s.exited || s.connection.signal.aborted) {
            throw nativeError(error, "session/set_model");
          }
          if (await this.tryApplyModelViaConfigOrCurrent(s, id, opts.explicitEffort)) {
            return;
          }
          if (s.modelFamilies().length) throw nativeError(error, "session/set_model");
          continue;
        }
        if (opts.isResume && availableModels.length === 0 && configFamilies.length === 0) {
          console.warn(
            `[antigravity] session/set_model transient -32602 persisted on resume for ${id} with empty catalog; refusing unknown native-default`,
          );
          throw new AntigravityResumeCatalogEmptyError(id);
        }
        console.warn(
          `[antigravity] session/set_model RPC failed after retries: code=-32602 message=Unknown model ID: ${id}`,
        );
        throw new AntigravityModelBlockedError(
          id,
          "Antigravity 模型目录尚未就绪，ACP -32602",
        );
      }
    }
  }
  async setReasoningEffort(process: RuntimeProcess, effort?: string) {
    const s = session(process);
    // PoC-4: some model families (e.g. Orchestrator) remove `thought_level` from
    // `configOptions` after `set_config_option("model", ...)`. Never issue an invalid RPC.
    const supported = s.selectOptions("thought_level");
    if (supported.length === 0) return;
    const thoughtLevel = effort ?? s.getDefaultThoughtLevel();
    if (thoughtLevel === undefined) return;
    if (!supported.some((option) => option.value === thoughtLevel)) return;
    if (thoughtLevel !== s.selectedOption("thought_level")) {
      await s.setOption("thought_level", thoughtLevel);
    }
  }
  async setPermissionMode(process: RuntimeProcess, mode?: string) {
    await session(process).setPermissionMode(mode);
  }
  setTurnScenario(process: RuntimeProcess, scenario: SessionStartOptions["scenario"]) {
    session(process).setTurnScenario(scenario);
  }
  sendMessage(
    process: RuntimeProcess,
    message: string,
    images?: ResolvedImagePayload[],
  ) {
    return session(process).prompt(message, images);
  }
  async respondPermission(
    process: RuntimeProcess,
    id: string,
    decision: PermissionDecision,
  ) {
    const pending = session(process).pending.get(id);
    if (!pending?.decide) throw new Error("Antigravity 审批已结束");
    pending.decide(decision);
  }
  async respondPermissionOption(process: RuntimeProcess, id: string, optionId: string) {
    const pending = session(process).pending.get(id);
    if (!pending?.choose) throw new Error("Antigravity 审批已结束");
    pending.choose(optionId);
  }
  async respondAskUserQuestion(
    process: RuntimeProcess,
    id: string,
    answers: AskUserQuestionAnswers | null,
  ) {
    const pending = session(process).pending.get(id);
    if (!pending?.answer) throw new Error("Antigravity 问答已结束");
    pending.answer(answers);
  }
  async interruptTurn(process: RuntimeProcess) {
    const s = session(process);
    if (s.active) {
      await s.connection.agent.notify("session/cancel", {
        sessionId: s.sessionId,
      });
      s.cancelTurn();
    }
  }
  async stopSession(process: RuntimeProcess, reason: "stop" | "failure" = "stop") {
    const s = session(process);
    s.closing = true;
    s.catalogEvents.dispatchEvent(new Event("ready"));
    // Classify children before cancel/close can race the process-exit callback.
    s.finishBackgroundWork(reason === "failure" ? "failed" : "interrupted");
    try {
      await this.interruptTurn(s);
      if (s.sessionId && !s.connection.signal.aborted)
        await s.connection.agent.request(
          "session/close",
          { sessionId: s.sessionId },
          rpcDeadline(1500),
        );
    } catch {
      /* Continue through process-tree cleanup if ACP is unavailable. */
    }
    s.connection.close();
    await s.closeLoopbackGateway();
    if (s.pid <= 0) return;
    const result = await killWithEscalation(s, {
      gracefulMs: 1000,
      hardMs: 1000,
      killTree: true,
    });
    if (!result.exited) throw new Error("Antigravity CLI 尚未退出");
  }
}
