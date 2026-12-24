import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as catalogCache from "./runtime-model-catalog-cache";
import * as subprocess from "../utils/subprocess";
import type { UnifiedEvent } from "./types";
import {
  AntigravityModelQueryError,
  AntigravityRuntime,
  catalogRetryDelay,
  waitForCatalogChange,
  buildAntigravitySpawnArgs,
  FORBIDDEN_ANTIGRAVITY_CLI_FLAGS,
  isCrossRuntimeNonAntigravityModel,
  isLikelyValidAntigravityModel,
  parseAntigravityHttpMcpToolName,
  resetAntigravityColdCatalogCacheForTest,
  resolveAntigravityPermissionOption,
  setAntigravitySetModelRetryDelaysForTest,
} from "./antigravity";

// Keep real SDK framing, pipes and process teardown. Only substitute the external executable.
const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const approvals = new Map();
let model = 'model-a';
let thought = 'high';
let mode = 'accept-edits';
let rejectMode = false;
let live = false;
let holdMode = false;
let releaseMode;
let question = false;
let headlessPermissions = false;
const allowedThoughts = () => model === 'model-a' ? ['medium', 'high'] : ['low'];
const select = (id, currentValue, values) => ({
  id, name:id, type:'select', currentValue,
  options: values.map(value => ({value,name:value})),
});
const configOptions = () => [
  select('model', model, ['model-a','model-b']),
  select('thought_level', thought, allowedThoughts()),
  select('mode', mode, []),
];
let turn;
lines.on('line', line => {
  const f = JSON.parse(line);
  const reply = result => send({id:f.id, result});
  if (f.method === 'test/release_mode') { holdMode = false; releaseMode?.(); releaseMode = undefined; return; }
  if (f.method === 'initialize') return reply({protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]});
  if (f.method === 'session/set_config_option') {
    const {configId, value} = f.params;
    if (rejectMode && configId === 'mode') return send({id:f.id,error:{code:-32602,message:'mode rejected'}});
    if (configId === 'mode' && ['auto','accept-edits','default','plan'].includes(value)) mode = value;
    else if (configId === 'model' && ['model-a','model-b'].includes(value)) {
      if (model !== value) {
        model = value;
        thought = model === 'model-a' ? 'high' : 'low';
      }
    } else if (configId === 'thought_level' && allowedThoughts().includes(value)) thought = value;
    else return send({id:f.id,error:{code:-32602,message:'invalid config option'}});
    if (holdMode) {
      send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'mode request received'}}}});
      releaseMode = () => reply({configOptions:configOptions()});
      return;
    }
    return reply({configOptions:configOptions()});
  }
  if (f.method === 'session/new') return reply({sessionId:'native',configOptions:configOptions()});
  if (f.method === 'session/resume') return send({id:f.id,error:{code:-32602,message:'unknown session'}});
  if (f.method === 'session/close') { releaseMode?.(); releaseMode = undefined; return reply({}); }
  if (f.method === 'session/prompt') {
    turn = f.id;
    approvals.clear();
    const blocks = f.params.prompt;
    if (blocks[0].text === 'bad workbook') return send({
      id: f.id, error: { code: -32603, message: 'Internal error', data: {
        code: 400, status: 'INVALID_ARGUMENT', message: 'malformed application/vnd.ms-excel'
      } }
    });
    const hasImages = blocks.some(b => b.type === 'image');
    if (hasImages) {
      if (blocks.some(b => b.type === 'text' && b.text === '')) {
        return send({id:f.id,error:{code:-32602,message:'empty text block alongside images'}});
      }
      for (const b of blocks) {
        if (b.type === 'image') {
          const head = Buffer.from(b.data, 'base64');
          const isPng = head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
          const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
          if ((isPng && b.mimeType !== 'image/png') || (isJpeg && b.mimeType !== 'image/jpeg')) {
            return send({id:f.id,error:{code:-32602,message:'image mimeType mismatch'}});
          }
        }
      }
      send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(blocks.map(b => b.type === 'image' ? {type:'image',mimeType:b.mimeType} : {type:'text',text:b.text}))}}}});
      return reply({stopReason:'end_turn'});
    }
    const firstText = blocks[0]?.text;
    if (firstText === 'plan batch' || firstText === 'plan read' || firstText === 'plan blank') {
      if (mode !== 'plan') return reply({stopReason:'refusal'});
      const update = data => send({method:'session/update',params:{sessionId:'native',update:data}});
      update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'checking'}});
      if (firstText === 'plan blank') {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'  '}});
        return reply({stopReason:'end_turn'});
      }
      if (firstText === 'plan read') {
        if (!blocks.some(b => b.type === 'text' && b.text.includes('read_file') && b.text.includes('run_command'))) {
          return reply({stopReason:'refusal'});
        }
        return send({id:408,method:'session/request_permission',params:{
          sessionId:'native',toolCall:{toolCallId:'read',kind:'read',title:'read_file',rawInput:{Path:'README.md'}},
          options:[{kind:'allow_once',optionId:'read-once',name:'Yes'},{kind:'reject_once',optionId:'no',name:'No'}]
        }});
      }
      for (const id of ['cmd','r1','r2','r3']) update({
        sessionUpdate:'tool_call', toolCallId:id, kind:id==='cmd'?'execute':'read',
        title:id==='cmd'?'run_command':'read_file',status:'pending'
      });
      return send({id:407,method:'session/request_permission',params:{
        sessionId:'native',toolCall:{toolCallId:'cmd',kind:'execute',title:'run_command',rawInput:{CommandLine:'echo unsafe > target'}},
        options:[{kind:'allow_once',optionId:'allow',name:'Yes'},{kind:'reject_once',optionId:'reject',name:'No'}]
      }});
    }
    rejectMode = firstText === 'reject mode';
    live = firstText === 'live permissions';
    holdMode = firstText === 'hold mode';
    question = firstText === 'question';
    headlessPermissions = firstText === 'cron permissions';
    if (f.params.prompt[0].text === 'question') send({id:108,method:'elicitation/create',params:{sessionId:'native',mode:'form',message:'Choose an answer',requestedSchema:{type:'object',properties:{answer:{type:'string',title:'Answer'}},required:['answer']}}});
    if (f.params.prompt[0].text === 'native mode change') {
      mode = 'plan';
      send({method:'session/update',params:{sessionId:'native',update:{sessionUpdate:'config_option_update',configOptions:configOptions()}}});
      return reply({stopReason:'end_turn'});
    }
    if (f.params.prompt[0].text === 'exit') return process.exit(2);
    if (f.params.prompt[0].text === 'usage') return reply({
      stopReason:'end_turn',
      usage:{inputTokens:100,outputTokens:20,thoughtTokens:5,cachedReadTokens:30,totalTokens:155},
    });
    if (f.params.prompt[0].text === 'delegate') {
      const update = (data, sessionId = 'native') => send({method:'session/update',params:{sessionId,update:data}});
      const text = text => ({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
      const usage = {sessionUpdate:'usage_update',used:40,size:100};
      update(text('Waiting for delegated work.'));
      reply({stopReason:'end_turn'});
      setTimeout(() => {
        update(usage);
        update(text('Unrelated'), 'foreign');
        update(text('Subagent one reported.'));
        update(usage);
        update(text('Subagents two and three reported. '));
        update(text('Here is the summary.'));
        update(usage);
      }, 25);
      return;
    }
    if (f.params.prompt[0].text === 'tool projection') {
      const update = data => send({method:'session/update',params:{sessionId:'native',update:data}});
      const content = text => ({type:'content',content:{type:'text',text}});
      update({sessionUpdate:'tool_call',toolCallId:'cmd',title:'printf synthetic-private-value',kind:'execute',status:'pending',rawInput:{CommandLine:'printf synthetic-private-value',toolSummary:'Print a marker'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'in_progress',content:[content('first')]});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'still'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',content:[content('first and second')]});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',content:[content('revised')]});
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:' writing'}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'failed',content:[content('final output')],rawOutput:{exit_code:6,duration_ms:25}});
      update({sessionUpdate:'tool_call_update',toolCallId:'cmd',status:'failed',content:[content('do not duplicate')]});
      return reply({stopReason:'end_turn'});
    }
    if (['exact permission choices', 'ambiguous permission'].includes(f.params.prompt[0].text)) {
      for (const id of [301,302]) send({id,method:'session/request_permission',params:{
        sessionId:'native',
        toolCall:{toolCallId:String(id),title:'Run synthetic command',kind:'execute',rawInput:{CommandLine:'printf '+ 'x'.repeat(1500)}},
        options:[
          ...(f.params.prompt[0].text === 'ambiguous permission' ? [
            {kind:'allow_once',optionId:'once-first-'+id,name:'Allow first'},
            {kind:'allow_once',optionId:'once-second-'+id,name:'Allow second'},
          ] : []),
          {kind:'allow_always',optionId:'workspace-'+id,name:'Always allow in this workspace'},
          {kind:'allow_always',optionId:'exact-'+id,name:'Always allow this command'},
          {kind:'reject_always',optionId:'reject-'+id,name:'Always deny this command'},
        ],
      }});
      return;
    }
    for (const id of [101,102]) send({id,method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:String(id),title:'file '+id},options:[{kind:'allow_once',optionId:'a'+id,name:'Yes'},{kind:'reject_once',optionId:'d'+id,name:'No'}]}});
  } else if (f.id === 408) {
    if (f.result.outcome.optionId !== 'read-once') return send({id:turn,result:{stopReason:'refusal'}});
    const update = data => send({method:'session/update',params:{sessionId:'native',update:data}});
    update({sessionUpdate:'tool_call',toolCallId:'read',kind:'read',title:'read_file',status:'completed',rawOutput:'ok'});
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'review complete'}});
    send({id:turn,result:{stopReason:'end_turn'}});
  } else if (f.id === 407) {
    if (f.result.outcome.optionId !== 'reject') return send({id:turn,result:{stopReason:'refusal'}});
    for (const id of ['cmd','r1','r2','r3']) send({method:'session/update',params:{sessionId:'native',update:{
      sessionUpdate:'tool_call_update',toolCallId:id,status:'failed'
    }}});
    send({id:turn,result:{stopReason:'end_turn'}});
  } else if (f.id === 103) {
    send({id:turn,result:{stopReason:f.result.outcome.optionId === 'a103' ? 'end_turn' : 'refusal'}});
  } else if ([301,302].includes(f.id)) {
    approvals.set(f.id,f.result.outcome);
    if (approvals.size === 2) send({id:turn,result:{
      stopReason: approvals.get(301).optionId === 'exact-301' && approvals.get(302).optionId === 'reject-302'
        ? 'end_turn' : 'refusal',
    }});
  } else if ([101,102].includes(f.id)) {
    approvals.set(f.id,f.result.outcome);
    if(approvals.size === 2) {
      if (question) return;
      if (live) {
        send({id:103,method:'session/request_permission',params:{sessionId:'native',toolCall:{toolCallId:'103',title:'late'},options:[{kind:'allow_once',optionId:'a103',name:'Yes'}]}});
        return;
      }
      const ok = headlessPermissions
        ? approvals.get(101).optionId === 'a101' && approvals.get(102).optionId === 'a102'
        : approvals.get(101).optionId === 'a101' && approvals.get(102).optionId === 'd102';
      const cancelled = [...approvals.values()].every(v => v.outcome === 'cancelled');
      send({id:turn,result:{stopReason: ok ? 'end_turn' : cancelled ? 'cancelled' : 'refusal'}});
    }
  }
});
`;
const originalSpawn = subprocess.spawn;
const runtime = new AntigravityRuntime();
let directory: string;
let processHandle: Awaited<ReturnType<typeof runtime.startSession>> | undefined;
async function setup() {
  directory = await mkdtemp(join(tmpdir(), "AgenTeam 测试 "));
  const spawn = vi
    .spyOn(subprocess, "spawn")
    .mockImplementation((_argv, options) =>
      originalSpawn([process.execPath, "-e", fixture], options),
    );
  const options = {
    workspacePath: directory,
    sessionId: "product",
    scenario: { type: "desktop" as const },
  };
  const events: UnifiedEvent[] = [];
  return {
    options,
    events,
    receive: (e: UnifiedEvent) => {
      events.push(e);
    },
    spawn,
  };
}
afterEach(async () => {
  setAntigravitySetModelRetryDelaysForTest();
  resetAntigravityColdCatalogCacheForTest();
  if (processHandle) await runtime.stopSession(processHandle);
  processHandle = undefined;
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("gives native model discovery 30 seconds", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", "console.log('model-id\\tNative Model')"], options));
  expect(await runtime.queryModels()).toEqual([{ value: "model-id", displayName: "Native Model" }]);
  expect(timeout).toHaveBeenCalledWith(30_000);
});

/**
 * Reproduces the 2026-12-10 production defect: the CLI was signed in and could
 * chat over ACP, but `agy models` failed an eligibility/location check. That
 * failure must stay retryable `unavailable` — never `auth_required`.
 */
it("reports an eligibility failure from agy models as retryable unavailable", async () => {
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", [
      "console.error('Fetching available models...')",
      "console.error('Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.')",
      "process.exitCode = 1",
    ].join(";")], options));

  const failure = await runtime.queryModels().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AntigravityModelQueryError);
  expect((failure as AntigravityModelQueryError).kind).toBe("unavailable");
  expect((failure as Error).message).toContain("Eligibility check failed");
  expect((failure as Error).message).not.toContain("未登录");
});

it("still reports a real authentication failure from agy models as auth_required", async () => {
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", [
      "console.error('Not authenticated. Please run agy login.')",
      "process.exitCode = 1",
    ].join(";")], options));

  const failure = await runtime.queryModels().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AntigravityModelQueryError);
  expect((failure as AntigravityModelQueryError).kind).toBe("auth_required");
  expect((failure as Error).message).toContain("未登录");
});

it("treats an exit-0 agy models probe with no parsable rows as unavailable", async () => {
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", "console.log('Fetching available models...')"], options));

  const failure = await runtime.queryModels().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AntigravityModelQueryError);
  expect((failure as AntigravityModelQueryError).kind).toBe("unavailable");
});

it("projects real ACP command fields and replaces cumulative output without splitting root text", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "tool projection");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  const projection = events.filter((event) => event.kind.startsWith("tool_") || event.kind.startsWith("text_"));
  expect(projection).toMatchObject([
    { kind: "tool_use_start", toolUseId: "cmd", toolName: "Bash", input: { command: "printf synthetic-private-value", description: "Print a marker" } },
    { kind: "tool_result_update", toolUseId: "cmd", content: "", status: "pending" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "first", status: "in_progress" },
    { kind: "text_delta", text: "still" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "first and second" },
    { kind: "tool_result_update", toolUseId: "cmd", content: "revised" },
    { kind: "text_delta", text: " writing" },
    { kind: "tool_use_stop", toolUseId: "cmd" },
    { kind: "tool_result", toolUseId: "cmd", content: "final output", isError: true, metadata: { status: "failed", exitCode: 6, durationMs: 25 } },
    { kind: "text_stop" },
  ]);
});

it.each(["accept-edits", "auto", "plan", "dangerously-skip-permissions"])(
  "applies %s via live ACP without --dangerously-skip-permissions and never requires restart",
  async mode => {
    const { options, receive, spawn } = await setup();
    processHandle = await runtime.startSession({ ...options, permissionMode: mode }, receive);
    const spawnArgs = spawn.mock.calls[0][0] as string[];
    for (const forbidden of FORBIDDEN_ANTIGRAVITY_CLI_FLAGS) {
      expect(spawnArgs).not.toContain(forbidden);
    }
    expect(processHandle.requiresPermissionModeRestart("dangerously-skip-permissions")).toBe(false);
    expect(processHandle.requiresPermissionModeRestart("accept-edits")).toBe(false);
    expect(processHandle.requiresPermissionModeRestart("plan")).toBe(false);
    expect(processHandle.getEffectivePermissionMode()).toBe(mode);
    await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
    expect(processHandle.getEffectivePermissionMode()).toBe("dangerously-skip-permissions");
    await runtime.setPermissionMode(processHandle, "plan");
    expect(processHandle.getEffectivePermissionMode()).toBe("plan");
    await runtime.setPermissionMode(processHandle, "auto");
    expect(processHandle.getEffectivePermissionMode()).toBe("auto");
  },
);

it("builds compliant spawn args with deduplicated existing --add-dir entries and parses HTTP MCP tool names", () => {
  const args = buildAntigravitySpawnArgs(
    "/usr/local/bin/agy",
    ["/trusted/a", "/trusted/a", "/missing/dir", "/trusted/b"],
    (dir) => !dir.includes("missing"),
  );
  expect(args.slice(0, 3)).toEqual(["/usr/local/bin/agy", "acp", "--process-per-session"]);
  const addDirPairs = args.slice(3);
  expect(addDirPairs.filter((arg) => arg === "--add-dir")).toHaveLength(2);
  for (const forbidden of FORBIDDEN_ANTIGRAVITY_CLI_FLAGS) {
    expect(args).not.toContain(forbidden);
  }
  expect(parseAntigravityHttpMcpToolName("mcp_agenteam-host_poc_ping", "agenteam-host")).toBe("poc_ping");
  expect(parseAntigravityHttpMcpToolName("other_tool", "agenteam-host")).toBeNull();
});

it("fails an empty plan batch after Bash rejection and three failed reads", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, permissionMode: "plan" }, receive);
  await runtime.sendMessage(processHandle, "plan batch");
  await expect.poll(() => events.find(e => e.kind === "turn_complete")).toMatchObject({
    status: "failed", error: expect.stringContaining("ANTIGRAVITY_PLAN_DENIED"),
  });
  expect(events.filter(e => e.kind === "tool_result" && e.isError)).toHaveLength(4);
  expect(events.some(e => e.kind === "permission_request")).toBe(false);
  expect(events.filter(e => e.kind === "turn_complete")).toHaveLength(1);
});

it("completes a native read but never reuses previous text for an empty plan turn", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, permissionMode: "plan" }, receive);
  await runtime.sendMessage(processHandle, "plan read");
  const approval = () => events.find(e => e.kind === "permission_request");
  await expect.poll(approval).toMatchObject({ toolName: "Read" });
  await runtime.respondPermission(processHandle, approval()!.requestId, "allow_once");
  const terminals = () => events.filter(e => e.kind === "turn_complete");
  await expect.poll(() => terminals()[0]).toMatchObject({ status: "completed" });
  expect(events).toContainEqual({ kind: "text_delta", text: "review complete" });
  await runtime.sendMessage(processHandle, "plan blank");
  await expect.poll(() => terminals()[1]).toMatchObject({
    status: "failed", error: expect.stringContaining("ANTIGRAVITY_PLAN_EMPTY"),
  });
});

it("auto-denies non-readonly permission requests in plan mode (dual-insurance hard gate)", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, permissionMode: "plan" }, receive);
  await runtime.sendMessage(processHandle, "permissions");
  await expect.poll(() => events.some((e) => e.kind === "turn_complete")).toBe(true);
  // No interactive permission prompt should be emitted for blocked write/execute tools in plan mode
  expect(events.filter((e) => e.kind === "permission_request")).toHaveLength(0);
  expect(
    events.some((e) => e.kind === "log" && e.message.includes("Plan（规划）模式")),
  ).toBe(true);
});

it("answers overlapping approvals by native option and request identity in reverse order", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "permissions");
  const approvals = () => events.filter((e) => e.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  expect(approvals().every((p) => p.suppressAlwaysAllowRule)).toBe(true);
  await runtime.respondPermission(
    processHandle,
    approvals()[1].requestId,
    "deny",
  );
  await runtime.respondPermission(
    processHandle,
    approvals()[0].requestId,
    "allow_once",
  );
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
});
it("auto-approves unattended cron requests without a card and reports an unexpected worker exit", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(
    {
      ...options,
      scenario: {
        type: "cron",
        taskId: "test",
        intervalMinutes: 1,
        aiCanExit: true,
      },
    },
    receive,
  );
  await runtime.sendMessage(processHandle, "cron permissions");
  // Before this fix the cron scenario was rejected at the ACP gate, which agy
  // reports as "user denied permission" — the scheduled brief silently failed.
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
  expect(events.some((e) => e.kind === "permission_request")).toBe(false);
  await runtime.sendMessage(processHandle, "exit");
  await expect
    .poll(() => events.find((e) => e.kind === "session_complete")?.subtype)
    .toBe("error");
});
it("follows the dispatched turn scenario instead of the spawn scenario", async () => {
  const { options, events, receive } = await setup();
  // Spawned for the desktop, then driven by an unattended Cron turn.
  processHandle = await runtime.startSession(options, receive);
  runtime.setTurnScenario(processHandle, {
    type: "cron",
    taskId: "warm-cron",
    intervalMinutes: 5,
    aiCanExit: true,
  });
  await runtime.sendMessage(processHandle, "cron permissions");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
  expect(events.filter((e) => e.kind === "permission_request")).toHaveLength(0);

  // The same warm process now serves an interactive desktop turn: the
  // approval guardrail must come back instead of inheriting the Cron lane.
  runtime.setTurnScenario(processHandle, { type: "desktop" });
  await runtime.sendMessage(processHandle, "permissions");
  const approvals = () =>
    events.filter((e) => e.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  await runtime.respondPermission(processHandle, approvals()[1].requestId, "deny");
  await runtime.respondPermission(processHandle, approvals()[0].requestId, "allow_once");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
});
it("keeps the plan-mode hard gate authoritative for unattended cron turns", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(
    {
      ...options,
      permissionMode: "plan",
      scenario: {
        type: "cron",
        taskId: "test",
        intervalMinutes: 1,
        aiCanExit: true,
      },
    },
    receive,
  );
  await runtime.sendMessage(processHandle, "permissions");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete"))
    .toBeTruthy();
  expect(events.filter((e) => e.kind === "permission_request")).toHaveLength(0);
  expect(
    events.some((e) => e.kind === "log" && e.message.includes("Plan（规划）模式")),
  ).toBe(true);
});
it("preserves a missing native binding and refuses to start a replacement session", async () => {
  const { options, events, receive, spawn } = await setup();
  await expect(
    runtime.startSession({ ...options, resumeSessionId: "missing" }, receive),
  ).rejects.toThrow(/恢复/);
  expect(events.some((e) => e.kind === "session_init")).toBe(false);
  expect(spawn).toHaveBeenCalledTimes(1);
});


it("settles native options by the exact offered ID and retains long command details", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "exact permission choices");
  const approvals = () => events.filter((event) => event.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  const [first, second] = approvals();
  expect(first.toolName).toBe("Bash");
  expect(first.input.command).toBe("printf " + "x".repeat(1500));
  expect(first.permissionOptions).toEqual([
    { kind: "allow_always", optionId: "workspace-301", name: "Always allow in this workspace" },
    { kind: "allow_always", optionId: "exact-301", name: "Always allow this command" },
    { kind: "reject_always", optionId: "reject-301", name: "Always deny this command" },
  ]);
  await expect(runtime.respondPermissionOption(processHandle, first.requestId, "exact-302"))
    .rejects.toThrow(/当前请求/);
  await runtime.respondPermissionOption(processHandle, second.requestId, "reject-302");
  await runtime.respondPermissionOption(processHandle, first.requestId, "exact-301");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status)
    .toBe("completed");
});


it("admits and completes two detached parent replies without another prompt", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "delegate");
  await expect.poll(() => events.filter((event) => event.kind === "turn_complete").length).toBe(3);
  const replies = events.filter((event) =>
    event.kind === "root_turn_admitted" || event.kind === "text_delta" || event.kind === "turn_complete",
  );
  expect(replies).toMatchObject([
    { kind: "text_delta", text: "Waiting for delegated work." },
    { kind: "turn_complete", status: "completed" },
    { kind: "root_turn_admitted", origin: "collaboration" },
    { kind: "text_delta", text: "Subagent one reported." },
    { kind: "turn_complete", status: "completed" },
    { kind: "root_turn_admitted", origin: "collaboration" },
    { kind: "text_delta", text: "Subagents two and three reported. " },
    { kind: "text_delta", text: "Here is the summary." },
    { kind: "turn_complete", status: "completed" },
  ]);
});


it("reports native model and thought choices, resets the override, and switches families", async () => {
  const { options, receive } = await setup();
  processHandle = await runtime.startSession({ ...options, reasoningEffort: "medium" }, receive);
  const readCatalog = () => runtime.queryModels({ process: processHandle });
  expect(await readCatalog()).toMatchObject([
    { value: "model-a", isDefault: true, isCurrent: true, currentReasoningEffort: "medium", defaultReasoningEffort: "high" },
    { value: "model-b" },
  ]);
  await runtime.setReasoningEffort(processHandle, undefined);
  expect((await readCatalog())[0]?.currentReasoningEffort).toBe("high");
  await runtime.setReasoningEffort(processHandle, "medium");
  await runtime.setModel(processHandle, "model-b");
  expect(await readCatalog()).toMatchObject([
    { value: "model-a", isDefault: true },
    {
      value: "model-b", isCurrent: true, currentReasoningEffort: "low", defaultReasoningEffort: "low",
      supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }],
    },
  ]);
});


it("keeps the prompt usage delta independent from native context-window telemetry", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "usage");
  await expect.poll(() => events.find((event) => event.kind === "turn_complete")?.status).toBe("completed");
  expect(events).toContainEqual({
    kind: "usage", inputTokens: 100, outputTokens: 25, thinkingTokens: 5, cacheReadTokens: 30,
    cacheCreationTokens: undefined, semantics: "delta",
  });
  expect(events.some((event) => event.kind === "context_update")).toBe(false);
});

it("re-evaluates pending and future native one-time approvals on a live full-access switch", async () => {
  const { options, events, receive, spawn } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "live permissions");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  await expect.poll(() => events.find(e => e.kind === "turn_complete")?.status).toBe("completed");
  expect(events.filter(e => e.kind === "interactive_request_resolved" && e.status === "applied")).toHaveLength(3);
  expect(events.filter(e => e.kind === "permission_request")).toHaveLength(2);
  expect(spawn).toHaveBeenCalledTimes(1);
  await runtime.setPermissionMode(processHandle, "accept-edits");
  await runtime.sendMessage(processHandle, "permissions");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(4);
});

it("retains native approval and effective mode when a live mode RPC is rejected", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "reject mode");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
  await expect(runtime.setPermissionMode(processHandle, "dangerously-skip-permissions")).rejects.toThrow(/set_config_option/);
  expect(processHandle.getEffectivePermissionMode()).toBe("accept-edits");
  expect(events.filter(e => e.kind === "interactive_request_resolved")).toHaveLength(0);
});

it.each(["exact permission choices", "ambiguous permission"])("does not guess a grant for %s", async prompt => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, prompt);
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  expect(events.filter(e => e.kind === "interactive_request_resolved")).toHaveLength(0);
});

it("serializes rapid live permission changes and rejects changes after close", async () => {
  const { options, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await Promise.all([
    runtime.setPermissionMode(processHandle, "dangerously-skip-permissions"),
    runtime.setPermissionMode(processHandle, "accept-edits"),
  ]);
  expect(processHandle.getEffectivePermissionMode()).toBe("accept-edits");
  await runtime.stopSession(processHandle);
  await expect(runtime.setPermissionMode(processHandle, "dangerously-skip-permissions")).rejects.toThrow(/停止/);
});

it("reads a native mode notification back as the effective permission", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  await runtime.sendMessage(processHandle, "native mode change");
  await expect.poll(() => events.find(e => e.kind === "turn_complete")?.status).toBe("completed");
  expect(processHandle.getEffectivePermissionMode()).toBe("plan");
});

it("does not auto-approve under a superseded full-access RPC", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "hold mode");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
  const full = runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  await expect.poll(() => events.some(e => e.kind === "text_delta" && e.text === "mode request received")).toBe(true);
  const restricted = runtime.setPermissionMode(processHandle, "accept-edits");
  await processHandle.writeLine(JSON.stringify({ jsonrpc: "2.0", method: "test/release_mode" }));
  await Promise.all([full, restricted]);
  expect(processHandle.getEffectivePermissionMode()).toBe("accept-edits");
  expect(events.filter(e => e.kind === "interactive_request_resolved")).toHaveLength(0);
});

it("keeps a structured question pending when full access releases tool approvals", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "question");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(3);
  const question = events.find(e => e.kind === "permission_request" && e.toolName === "AskUserQuestion");
  expect(question?.kind).toBe("permission_request");
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  expect(events.filter(e => e.kind === "interactive_request_resolved")).toHaveLength(2);
  if (question?.kind === "permission_request") {
    expect(events.some(e => e.kind === "interactive_request_resolved" && e.requestId === question.requestId)).toBe(false);
  }
});

it("does not grant a pending tool when a permission RPC returns during stop", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "hold mode");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
  const full = runtime.setPermissionMode(processHandle, "dangerously-skip-permissions").then(() => 'applied', () => 'rejected');
  await expect.poll(() => events.some(e => e.kind === "text_delta" && e.text === "mode request received")).toBe(true);
  await runtime.stopSession(processHandle);
  expect(await full).toBe('rejected');
  expect(events.some(e => e.kind === "interactive_request_resolved" && e.status === "applied")).toBe(false);
  expect(processHandle.getEffectivePermissionMode()).toBe('accept-edits');
});

it("reports restrictive effective permissions when revoking live full access fails", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  await runtime.sendMessage(processHandle, "reject mode");
  await expect.poll(() => events.find(e => e.kind === "turn_complete")?.status).toBe("failed");
  await expect(runtime.setPermissionMode(processHandle, "auto")).rejects.toThrow(/set_config_option/);
  expect(processHandle.getEffectivePermissionMode()).toBe('accept-edits');
  await runtime.sendMessage(processHandle, "permissions");
  await expect.poll(() => events.filter(e => e.kind === "permission_request").length).toBe(2);
});

it("downgrades always_allow to allow_once instead of cancelling when Antigravity offers no allow_always option", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "permissions");
  const approvals = () => events.filter((e) => e.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  expect(approvals().every((p) => p.suppressAlwaysAllowRule)).toBe(true);
  await runtime.respondPermission(processHandle, approvals()[0].requestId, "always_allow");
  await runtime.respondPermission(processHandle, approvals()[1].requestId, "deny");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
});

it("settles coarse IM always_allow and deny decisions without cancelling when only multi-scope or reject_always options exist", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "exact permission choices");
  const approvals = () => events.filter((e) => e.kind === "permission_request");
  await expect.poll(() => approvals().length).toBe(2);
  await runtime.respondPermission(processHandle, approvals()[0].requestId, "always_allow");
  await runtime.respondPermission(processHandle, approvals()[1].requestId, "deny");
  await expect
    .poll(() => events.find((e) => e.kind === "turn_complete")?.status)
    .toBe("completed");
});

it("resolves coarse Antigravity permission decisions safely across option combinations", () => {
  const onceAndMultiAlways = [
    { optionId: "once", kind: "allow_once" },
    { optionId: "workspace", kind: "allow_always" },
    { optionId: "exact", kind: "allow_always" },
    { optionId: "reject", kind: "reject_once" },
  ];
  // Ambiguous multiple allow_always scopes downgrade to allow_once when available.
  expect(resolveAntigravityPermissionOption(onceAndMultiAlways, "always_allow")?.optionId).toBe("once");
  expect(resolveAntigravityPermissionOption(onceAndMultiAlways, "allow_once")?.optionId).toBe("once");
  expect(resolveAntigravityPermissionOption(onceAndMultiAlways, "deny")?.optionId).toBe("reject");

  // Single unambiguous allow_always is selected directly.
  const singleAlways = [
    { optionId: "once", kind: "allow_once" },
    { optionId: "always", kind: "allow_always" },
    { optionId: "reject", kind: "reject_once" },
  ];
  expect(resolveAntigravityPermissionOption(singleAlways, "always_allow")?.optionId).toBe("always");

  // allow_once never silently broadens to allow_always.
  const onlyAlways = [
    { optionId: "workspace", kind: "allow_always" },
    { optionId: "exact", kind: "allow_always" },
    { optionId: "deny-always", kind: "reject_always" },
  ];
  expect(resolveAntigravityPermissionOption(onlyAlways, "allow_once")).toBeUndefined();
  expect(resolveAntigravityPermissionOption(onlyAlways, "always_allow")?.optionId).toBe("exact");
  expect(resolveAntigravityPermissionOption(onlyAlways, "deny")?.optionId).toBe("deny-always");
});

it("normalizes mismatched image MIME types and omits empty text blocks on multi-image ACP prompts", async () => {
  const { options, events, receive } = await setup();
  processHandle = await runtime.startSession(options, receive);
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString("base64");
  const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");

  // 1. Multi-image + text where PNG bytes are mislabeled image/jpeg (WeChat scenario)
  await runtime.sendMessage(processHandle, "请分析这两张图", [
    { kind: "inline_base64", name: "media-1", mimeType: "image/jpeg", data: pngB64 },
    { kind: "inline_base64", name: "media-2", mimeType: "image/jpeg", data: jpegB64 },
  ]);
  await expect.poll(() => events.filter((e) => e.kind === "turn_complete").length).toBe(1);
  expect(events.find((e) => e.kind === "turn_complete")?.status).toBe("completed");
  const firstReply = events.find((e) => e.kind === "text_delta");
  expect(firstReply && firstReply.kind === "text_delta" ? JSON.parse(firstReply.text) : null).toEqual([
    { type: "text", text: "请分析这两张图" },
    { type: "image", mimeType: "image/png" },
    { type: "image", mimeType: "image/jpeg" },
  ]);

  // 2. Pure multi-image turn (empty text) omits empty text block and normalizes both PNGs
  await runtime.sendMessage(processHandle, "", [
    { kind: "inline_base64", name: "media-3", mimeType: "image/jpeg", data: pngB64 },
    { kind: "inline_base64", name: "media-4", mimeType: "image/*", data: pngB64 },
  ]);
  await expect.poll(() => events.filter((e) => e.kind === "turn_complete").length).toBe(2);
  const completions = events.filter((e) => e.kind === "turn_complete");
  expect(completions[1]?.status).toBe("completed");
  const textDeltas = events.filter((e) => e.kind === "text_delta");
  const secondReply = textDeltas[1];
  expect(secondReply && secondReply.kind === "text_delta" ? JSON.parse(secondReply.text) : null).toEqual([
    { type: "image", mimeType: "image/png" },
    { type: "image", mimeType: "image/png" },
  ]);
});

it("distinguishes Antigravity family models from cross-runtime invalid models", () => {
  expect(isCrossRuntimeNonAntigravityModel("gpt-6-astra")).toBe(true);
  expect(isCrossRuntimeNonAntigravityModel("deepseek-flash")).toBe(true);
  expect(isCrossRuntimeNonAntigravityModel("gemini-4-neon-medium")).toBe(false);
  expect(isCrossRuntimeNonAntigravityModel("claude-opus-5-5-high")).toBe(false);

  // Valid Antigravity family with empty cold-boot catalog => transient/retryable.
  expect(
    isLikelyValidAntigravityModel("gemini-4-neon-medium", {
      availableModels: [],
      configFamilies: [],
    }),
  ).toBe(true);

  // Cross-runtime Codex model is NEVER treated as transient even with empty catalog.
  expect(
    isLikelyValidAntigravityModel("gpt-6-astra", {
      availableModels: [],
      configFamilies: [],
    }),
  ).toBe(false);

  // Unknown non-family model rejected when agy already reported a non-empty catalog.
  expect(
    isLikelyValidAntigravityModel("mystery-model-x", {
      availableModels: ["gemini-4-neon-medium"],
      configFamilies: ["gemini-4-neon"],
    }),
  ).toBe(false);

  // Known from durable cache even if live list has not caught up yet.
  expect(
    isLikelyValidAntigravityModel("gemini-4-neon-medium", {
      availableModels: [],
      configFamilies: [],
      cachedModels: ["gemini-4-neon-medium"],
    }),
  ).toBe(true);
});

async function setupWithFixture(customFixture: string) {
  directory = await mkdtemp(join(tmpdir(), "AgenTeam 测试 "));
  vi.spyOn(subprocess, "spawn").mockImplementation((_argv, options) =>
    originalSpawn([process.execPath, "-e", customFixture], options),
  );
  const events: UnifiedEvent[] = [];
  return {
    options: {
      workspacePath: directory,
      sessionId: "product",
      scenario: { type: "desktop" as const },
    },
    events,
    receive: (e: UnifiedEvent) => {
      events.push(e);
    },
  };
}

it("skips redundant session/set_model on resume when currentModelId already matches target", async () => {
  const resumeFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, models:{currentModelId:'gemini-4-neon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/set_model') return send({id:f.id, error:{code:-32602, message:'Unexpected redundant session/set_model'}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, events, receive } = await setupWithFixture(resumeFixture);
  processHandle = await runtime.startSession(
    { ...options, resumeSessionId: "resumed-1", model: "gemini-4-neon-medium" },
    receive,
  );
  expect(events.find((e) => e.kind === "session_init")).toMatchObject({
    sessionId: "resumed-1",
    model: "gemini-4-neon-medium",
  });
});

it("folds cold slug into configOptions model family + thought_level without calling session/set_model", async () => {
  const foldFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let model = 'gemini-4-neon';
let thought = 'high';
let mode = 'accept-edits';
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:model,options:[{value:'gemini-4-neon',name:'Gemini 4 Neon'}]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:thought,options:[{value:'medium',name:'Medium'},{value:'high',name:'High'}]},
  {id:'mode',name:'mode',type:'select',currentValue:mode,options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, configOptions:opts()}});
  if (f.method === 'session/set_model') return send({id:f.id, error:{code:-32602, message:'Must not call session/set_model for folded family'}});
  if (f.method === 'session/set_config_option') {
    if (f.params.configId === 'model') model = f.params.value;
    if (f.params.configId === 'thought_level') thought = f.params.value;
    if (f.params.configId === 'mode') mode = f.params.value;
    return send({id:f.id, result:{configOptions:opts()}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive } = await setupWithFixture(foldFixture);
  processHandle = await runtime.startSession(
    { ...options, resumeSessionId: "resumed-fold", model: "gemini-4-neon-medium" },
    receive,
  );
  const catalog = await runtime.queryModels({ process: processHandle });
  expect(catalog).toMatchObject([
    { value: "gemini-4-neon", isCurrent: true, currentReasoningEffort: "medium" },
  ]);
});

it("rejects explicit Claude when ACP acknowledges selection but reports Gemini", async () => {
  const foldFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let model = 'gemini-4-neon';
let thought = 'high';
let mode = 'accept-edits';
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:model,options:[{value:'claude-opus-5-5',name:'Claude'},{value:'gemini-4-neon',name:'Gemini 4 Neon'}]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:thought,options:[{value:'medium',name:'Medium'},{value:'high',name:'High'}]},
  {id:'mode',name:'mode',type:'select',currentValue:mode,options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, configOptions:opts()}});
  if (f.method === 'session/set_model') return send({id:f.id, error:{code:-32602, message:'Must not call session/set_model for folded family'}});
  if (f.method === 'session/set_config_option') {
    model = f.params.configId === 'model' ? f.params.value : 'gemini-4-neon';
    if (f.params.configId === 'thought_level') thought = f.params.value;
    if (f.params.configId === 'mode') mode = f.params.value;
    return send({id:f.id, result:{configOptions:opts()}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, events, receive } = await setupWithFixture(foldFixture);
  await expect(runtime.startSession(
    { ...options, resumeSessionId: "strict", model: "claude-opus-5-5", modelIsFallback: false },
    receive,
  )).rejects.toThrow(/claude-opus-5-5.*gemini-4-neon/);
  expect(events.some(e => e.kind === "session_init")).toBe(false);
});

it("retries transient ACP -32602 Unknown model ID on cold boot and succeeds", async () => {
  setAntigravitySetModelRetryDelaysForTest([10, 10]);
  const transientFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let setModelAttempts = 0;
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, models:{currentModelId:'gemini-4-carbon-high', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/set_model') {
    setModelAttempts += 1;
    if (setModelAttempts === 1) {
      return send({id:f.id, error:{code:-32602, message:'Unknown model ID: ' + f.params.modelId}});
    }
    return send({id:f.id, result:{}});
  }
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, events, receive } = await setupWithFixture(transientFixture);
  processHandle = await runtime.startSession(
    { ...options, resumeSessionId: "resumed-retry", model: "gemini-4-neon-medium" },
    receive,
  );
  expect(events.find((e) => e.kind === "session_init")).toMatchObject({
    sessionId: "resumed-retry",
    model: "gemini-4-neon-medium",
  });
});

it.each(["gpt-6-astra", "nonexistent-model-xyz"])("fails immediately without retry when %s triggers ACP -32602", async (model) => {
  setAntigravitySetModelRetryDelaysForTest([10, 10]);
  const crossRuntimeFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let attempts = 0;
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'native-cross', models:{currentModelId:'gemini-4-neon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/set_model') {
    attempts += 1;
    return send({id:f.id, error:{code:-32602, message:'Unknown model ID: ' + f.params.modelId + ' (attempt ' + attempts + ')'}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const { options, receive } = await setupWithFixture(crossRuntimeFixture);
  await expect(
    runtime.startSession({ ...options, model }, receive),
  ).rejects.toThrow(/session\/set_model 失败（ACP -32602）/);
  const setModelWarnings = warnSpy.mock.calls
    .map((args) => String(args[0] ?? ""))
    .filter((msg) => msg.includes("session/set_model"));
  // Only 1 RPC call (no retries for cross-runtime invalid model).
  expect(setModelWarnings).toHaveLength(1);
  expect(setModelWarnings[0]).toContain("attempt 1");
});

it("refuses unknown native-default on persistent -32602 empty catalog resume and rebinds once or throws ModelBlocked", async () => {
  setAntigravitySetModelRetryDelaysForTest([10, 10]);
  const persistentEmptyCatalogFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, models:{currentModelId:'gemini-4-carbon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'fresh-rebound-session', models:{currentModelId:'gemini-4-carbon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/set_model') return send({id:f.id, error:{code:-32602, message:'Unknown model ID: ' + f.params.modelId}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive } = await setupWithFixture(persistentEmptyCatalogFixture);
  await expect(
    runtime.startSession(
      { ...options, resumeSessionId: "resumed-empty", model: "gemini-4-neon-medium" },
      receive,
    ),
  ).rejects.toThrow(/模型不可用/);

  // When clean same-model rebind succeeds on session/new, the requested model is applied cleanly.
  const rebindSuccessFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, models:{currentModelId:'gemini-4-carbon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'fresh-rebound-session', models:{currentModelId:'gemini-4-carbon-medium', availableModels:[{modelId:'gemini-4-neon-medium', name:'Gemini 4 Neon'}]}, configOptions:[]}});
  if (f.method === 'session/set_model') {
    if (f.params.sessionId === 'resumed-empty') return send({id:f.id, error:{code:-32602, message:'Unknown model ID: ' + f.params.modelId}});
    return send({id:f.id, result:{}});
  }
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const rebindSetup = await setupWithFixture(rebindSuccessFixture);
  processHandle = await runtime.startSession(
    { ...rebindSetup.options, resumeSessionId: "resumed-empty", model: "gemini-4-neon-medium" },
    rebindSetup.receive,
  );
  expect(rebindSetup.events.find((e) => e.kind === "session_init")).toMatchObject({
    sessionId: "fresh-rebound-session",
    model: "gemini-4-neon-medium",
  });
});

it("reports a malformed media ACP rejection as a failed turn with recovery guidance", async () => {
  const { options, receive, events } = await setup();
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "bad workbook");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete")).toEqual([
    expect.objectContaining({ status: "failed", error: expect.stringContaining("开启新轮次") }),
  ]);
});

it("enriches hot ACP catalog with folded cold reasoning efforts for non-current families and preserves 0-tier Orchestrator", async () => {
  const coldLines = [
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (Extra)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
    "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
    "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
    "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (Extra)",
    "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
    "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
    "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
    "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
    "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
    "gemini-pro-orchestrator\tOrchestrator (Carbon)",
    "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
  ].join("\\n");

  const eightFamilyFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let model = 'gemini-4-neon';
let thought = 'high';
const families = [
  {value:'gemini-4-neon',name:'Gemini 4 Neon'},
  {value:'gemini-4-carbon',name:'Gemini 4 Carbon'},
  {value:'gemini-4-hydrogen',name:'Gemini 4 Hydrogen'},
  {value:'claude-opus-5-5',name:'Claude Opus 5.5'},
  {value:'claude-sonnet-5-5',name:'Claude Sonnet 5.5'},
  {value:'gemini-pro-orchestrator-neon',name:'Orchestrator (Neon)'},
  {value:'gemini-pro-orchestrator',name:'Orchestrator (Carbon)'},
  {value:'gemini-pro-orchestrator-argon',name:'Orchestrator (Argon)'},
];
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:model,options:families},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:thought,options:[
    {value:'low',name:'Low'},{value:'medium',name:'Medium'},{value:'high',name:'High'},{value:'xhigh',name:'Extra'},
  ]},
  {id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'hot-8', configOptions:opts()}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:opts()}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  directory = await mkdtemp(join(tmpdir(), "AgenTeam-hot-catalog-"));
  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
    if (argv.includes("models")) {
      return originalSpawn([process.execPath, "-e", `console.log("${coldLines}")`], options);
    }
    return originalSpawn([process.execPath, "-e", eightFamilyFixture], options);
  });

  const events: UnifiedEvent[] = [];
  processHandle = await runtime.startSession(
    { workspacePath: directory, sessionId: "hot-8-product", scenario: { type: "desktop" } },
    (e) => { events.push(e); },
  );
  const catalog = await runtime.queryModels({ process: processHandle });
  const byId = new Map(catalog.map((m) => [m.value, m]));

  expect(byId.get("gemini-4-neon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high", "xhigh",
  ]);
  expect(byId.get("gemini-4-carbon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high",
  ]);
  expect(byId.get("gemini-4-hydrogen")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high", "xhigh",
  ]);
  expect(byId.get("claude-opus-5-5")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high",
  ]);
  expect(byId.get("claude-sonnet-5-5")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high",
  ]);
  // 0-tier Orchestrator models must NEVER get fabricated reasoning efforts
  expect(byId.get("gemini-pro-orchestrator-neon")?.supportedReasoningEfforts ?? []).toEqual([]);
  expect(byId.get("gemini-pro-orchestrator")?.supportedReasoningEfforts ?? []).toEqual([]);
  expect(byId.get("gemini-pro-orchestrator-argon")?.supportedReasoningEfforts ?? []).toEqual([]);
});

it("falls back to folded cold reasoning efforts when active session thought_level is temporarily empty during startup/restart", async () => {
  const coldLines = [
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (Extra)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  ].join("\\n");

  const emptyThoughtFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let model = 'gemini-4-neon';
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:model,options:[
    {value:'gemini-4-neon',name:'Gemini 4 Neon'},
    {value:'gemini-pro-orchestrator-neon',name:'Orchestrator (Neon)'},
  ]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:'',options:[]},
  {id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'hot-empty-thought', configOptions:opts()}});
  if (f.method === 'session/set_config_option') {
    if (f.params.configId === 'model') model = f.params.value;
    return send({id:f.id, result:{configOptions:opts()}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  directory = await mkdtemp(join(tmpdir(), "AgenTeam-empty-thought-"));
  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
    if (argv.includes("models")) {
      return originalSpawn([process.execPath, "-e", `console.log("${coldLines}")`], options);
    }
    return originalSpawn([process.execPath, "-e", emptyThoughtFixture], options);
  });

  const events: UnifiedEvent[] = [];
  processHandle = await runtime.startSession(
    { workspacePath: directory, sessionId: "hot-empty-thought-product", scenario: { type: "desktop" } },
    (e) => { events.push(e); },
  );
  const catalog = await runtime.queryModels({ process: processHandle });
  const neon = catalog.find((m) => m.value === "gemini-4-neon");
  expect(neon?.isCurrent).toBe(true);
  expect(neon?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
    "low", "medium", "high", "xhigh",
  ]);

  // Switching to 0-tier Orchestrator with empty thought_level must stay empty (not adjustable)
  await runtime.setModel(processHandle, "gemini-pro-orchestrator-neon");
  const orchCatalog = await runtime.queryModels({ process: processHandle });
  const orch = orchCatalog.find((m) => m.value === "gemini-pro-orchestrator-neon");
  expect(orch?.isCurrent).toBe(true);
  expect(orch?.supportedReasoningEfforts ?? []).toEqual([]);
});

it("degrades gracefully without throwing when cold agy models probe fails during hot queryModels", async () => {
  const offlineFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:'offline-model-a',options:[
    {value:'offline-model-a',name:'Offline Model A'},
    {value:'offline-model-b',name:'Offline Model B'},
  ]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:'high',options:[
    {value:'medium',name:'Medium'},{value:'high',name:'High'},
  ]},
  {id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'hot-offline', configOptions:opts()}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:opts()}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  directory = await mkdtemp(join(tmpdir(), "AgenTeam-offline-hot-"));
  vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
    if (argv.includes("models")) {
      return originalSpawn([process.execPath, "-e", "console.error('network unreachable'); process.exitCode = 1;"], options);
    }
    return originalSpawn([process.execPath, "-e", offlineFixture], options);
  });

  const events: UnifiedEvent[] = [];
  processHandle = await runtime.startSession(
    { workspacePath: directory, sessionId: "hot-offline-product", scenario: { type: "desktop" } },
    (e) => { events.push(e); },
  );
  const catalog = await runtime.queryModels({ process: processHandle });
  expect(catalog).toMatchObject([
    {
      value: "offline-model-a",
      isCurrent: true,
      currentReasoningEffort: "high",
      supportedReasoningEfforts: [
        { reasoningEffort: "medium", description: "Medium" },
        { reasoningEffort: "high", description: "High" },
      ],
    },
    { value: "offline-model-b" },
  ]);
});

it("recovers reasoning efforts from cold probe even when disk cache has empty-effort hot catalog entries, while keeping Orchestrator 0-tier", async () => {
  const coldLines = [
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (Extra)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
    "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  ].join("\\n");

  const hotFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:'gemini-4-neon',options:[
    {value:'gemini-4-neon',name:'Gemini 4 Neon'},
    {value:'gemini-4-carbon',name:'Gemini 4 Carbon'},
    {value:'gemini-pro-orchestrator-neon',name:'Orchestrator (Neon)'},
  ]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:'high',options:[
    {value:'low',name:'Low'},{value:'medium',name:'Medium'},{value:'high',name:'High'},{value:'xhigh',name:'Extra'},
  ]},
  {id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'hot-disk-recover', configOptions:opts()}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:opts()}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  directory = await mkdtemp(join(tmpdir(), "AgenTeam-disk-recover-"));
  const prevDataDir = process.env.AGENTEAM_DATA_DIR;
  process.env.AGENTEAM_DATA_DIR = directory;
  try {
    // Seed disk cache with a previously persisted hot catalog where non-current families have empty/missing efforts
    await mkdir(join(directory, "cache"), { recursive: true });
    await writeFile(
      join(directory, "cache", "runtime-model-catalogs.json"),
      JSON.stringify({
        version: 1,
        entries: {
          "antigravity\u0000system-cli\u0000\u0000\u0000": {
            storedAt: Date.now(),
            models: [
              {
                value: "gemini-4-neon",
                displayName: "Gemini 4 Neon",
                isCurrent: true,
                supportedReasoningEfforts: [
                  { reasoningEffort: "low", description: "Low" },
                  { reasoningEffort: "medium", description: "Medium" },
                  { reasoningEffort: "high", description: "High" },
                  { reasoningEffort: "xhigh", description: "Extra" },
                ],
              },
              { value: "gemini-4-carbon", displayName: "Gemini 4 Carbon", supportedReasoningEfforts: [] },
              { value: "gemini-pro-orchestrator-neon", displayName: "Orchestrator (Neon)", supportedReasoningEfforts: [] },
            ],
          },
        },
      }),
      "utf8",
    );

    let coldProbeCalls = 0;
    vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
      if (argv.includes("models")) {
        coldProbeCalls += 1;
        return originalSpawn([process.execPath, "-e", `console.log("${coldLines}")`], options);
      }
      return originalSpawn([process.execPath, "-e", hotFixture], options);
    });

    const events: UnifiedEvent[] = [];
    processHandle = await runtime.startSession(
      { workspacePath: directory, sessionId: "hot-disk-recover-product", scenario: { type: "desktop" } },
      (e) => { events.push(e); },
    );

    const catalog = await runtime.queryModels({ process: processHandle });
    expect(coldProbeCalls).toBe(1);
    const byId = new Map(catalog.map((m) => [m.value, m]));
    expect(byId.get("gemini-4-carbon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
      "low", "medium", "high",
    ]);
    // Native 0-tier Orchestrator stays empty and must NOT trigger repeated cold probes once authoritative memory cache is populated
    expect(byId.get("gemini-pro-orchestrator-neon")?.supportedReasoningEfforts ?? []).toEqual([]);

    const secondCatalog = await runtime.queryModels({ process: processHandle });
    expect(coldProbeCalls).toBe(1);
    expect(secondCatalog.find((m) => m.value === "gemini-4-carbon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
      "low", "medium", "high",
    ]);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
    else process.env.AGENTEAM_DATA_DIR = prevDataDir;
  }
});

it("isolates caller abort from shared single-flight cold probe and never triggers failure cooldown on caller cancel", async () => {
  const coldLines = [
    "gemini-4-neon-low\tGemini 4 Neon (Low)",
    "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-4-neon-xhigh\tGemini 4 Neon (Extra)",
    "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
    "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-high\tGemini 4 Carbon (High)",
  ].join("\\n");

  const hotFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
const opts = () => [
  {id:'model',name:'model',type:'select',currentValue:'gemini-4-neon',options:[
    {value:'gemini-4-neon',name:'Gemini 4 Neon'},
    {value:'gemini-4-carbon',name:'Gemini 4 Carbon'},
  ]},
  {id:'thought_level',name:'thought_level',type:'select',currentValue:'high',options:[
    {value:'low',name:'Low'},{value:'medium',name:'Medium'},{value:'high',name:'High'},{value:'xhigh',name:'Extra'},
  ]},
  {id:'mode',name:'mode',type:'select',currentValue:'accept-edits',options:[{value:'accept-edits',name:'Accept Edits'}]},
];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'hot-abort-iso', configOptions:opts()}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:opts()}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  directory = await mkdtemp(join(tmpdir(), "AgenTeam-abort-iso-"));
  const prevDataDir = process.env.AGENTEAM_DATA_DIR;
  process.env.AGENTEAM_DATA_DIR = directory;
  try {
    let coldProbeCalls = 0;
    vi.spyOn(subprocess, "spawn").mockImplementation((argv, options) => {
      if (argv.includes("models")) {
        coldProbeCalls += 1;
        return originalSpawn(
          [process.execPath, "-e", `setTimeout(() => console.log("${coldLines}"), 250)`],
          options,
        );
      }
      return originalSpawn([process.execPath, "-e", hotFixture], options);
    });

    const events: UnifiedEvent[] = [];
    processHandle = await runtime.startSession(
      { workspacePath: directory, sessionId: "hot-abort-iso-product", scenario: { type: "desktop" } },
      (e) => { events.push(e); },
    );

    const firstController = new AbortController();
    const firstQuery = runtime.queryModels({ process: processHandle, signal: firstController.signal });
    const secondQuery = runtime.queryModels({ process: processHandle });

    // Abort only the first caller while the shared cold probe is still in-flight
    setTimeout(() => firstController.abort(new Error("caller-cancelled")), 40);

    await expect(firstQuery).rejects.toThrow(/caller-cancelled|aborted/i);
    const secondCatalog = await secondQuery;
    expect(secondCatalog.find((m) => m.value === "gemini-4-carbon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
      "low", "medium", "high",
    ]);

    // Immediate retry must also succeed with full efforts (no 30s failure cooldown triggered)
    const retryCatalog = await runtime.queryModels({ process: processHandle });
    expect(retryCatalog.find((m) => m.value === "gemini-4-carbon")?.supportedReasoningEfforts?.map((e) => e.reasoningEffort)).toEqual([
      "low", "medium", "high",
    ]);
    expect(coldProbeCalls).toBe(1);
  } finally {
    if (prevDataDir === undefined) delete process.env.AGENTEAM_DATA_DIR;
    else process.env.AGENTEAM_DATA_DIR = prevDataDir;
  }
});

it.each(["early", "late", "variant"])("catalog race on resume and clean rebind (%s)", async (timing) => {
  setAntigravitySetModelRetryDelaysForTest([5, 5, 40]);
  const persistentEmptyCatalogFixture = `
const timing = ${JSON.stringify(timing)};
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{resume:{}}},authMethods:[]}});
  if (f.method === 'session/resume') return send({id:f.id, result:{sessionId:f.params.sessionId, models:{currentModelId:'gemini-4-carbon-medium', availableModels:[]}, configOptions:[]}});
  if (f.method === 'session/new') {
    const update = () => send({method:'session/update',params:{sessionId:'fresh-rebound-session',update:{sessionUpdate:'config_option_update',configOptions:[{id:'model',name:'Model',type:'select',currentValue:'gemini-4-carbon',options:[{name:'Carbon',value:'gemini-4-carbon'}]},{id:'thought_level',name:'Effort',type:'select',currentValue:'high',options:[{name:'High',value:'high'}]}]}}});
    if (timing === 'early') update();
    if (timing === 'late') setTimeout(update, 20);
    return send({id:f.id, result:{sessionId:'fresh-rebound-session', models:{currentModelId:timing === 'variant'?'gemini-4-carbon':'gemini-4-carbon-medium', availableModels:timing !== 'variant'?[]:[{modelId:'gemini-4-carbon-high',name:'Carbon'}]}, configOptions:[]}});
  }
  if (f.method === 'session/set_model' && timing === 'variant' && f.params.sessionId === 'fresh-rebound-session' && f.params.modelId === 'gemini-4-carbon-high') return send({id:f.id,result:{}});
  if (f.method === 'session/set_model') return send({id:f.id, error:{code:-32602, message:'Unknown model ID: ' + f.params.modelId}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(persistentEmptyCatalogFixture);
  processHandle = await runtime.startSession(
    { ...options, resumeSessionId: "resumed-empty", model: "gemini-4-carbon", reasoningEffort: "high" }, receive,
  );
  expect(events.find(event => event.kind === "session_init")).toMatchObject({
    sessionId: "fresh-rebound-session", model: "gemini-4-carbon",
  });
});

it("toggle4 bounds empty catalog retries and skips authoritative hits", async () => {
  expect([0, 1, 2, 3].map(i => catalogRetryDelay(i, false))).toEqual([400, 800, 1600, undefined]);
  expect(catalogRetryDelay(0, true)).toBeUndefined();
  for (const source of ["abort", "catalog"]) {
    const controller = new AbortController();
    const catalog = new EventTarget();
    const pending = waitForCatalogChange(60_000, controller.signal, catalog);
    if (source === "abort") controller.abort();
    else catalog.dispatchEvent(new Event("ready"));
    await pending;
  }
}, 1000);

it("toggle4 reaps the idle ACP process on sidecar exit", async () => {
  const { options, receive } = await setup();
  vi.stubEnv("AGENTEAM_ANTIGRAVITY_PREWARM", "1");
  try {
    processHandle = await runtime.startSession(options, receive);
    const pid = processHandle.pid;
    const shutdown = process.listeners("exit").find(listener => listener.name === "shutdownAgyTree");
    expect(shutdown).toBeDefined();
    shutdown?.(0);
    await expect.poll(() => processHandle?.exited, { timeout: 4000 }).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(process.listeners("exit")).not.toContain(shutdown);
  } finally { vi.unstubAllEnvs(); }
});

it.each(["live", "cached"])("toggle4 never waits or accepts a rejected %s model", async source => {
  if (source === "cached") {
    vi.spyOn(catalogCache, "createRuntimeModelCatalogCache").mockReturnValue({
      read: () => ({ storedAt: Date.now(), models: [{ value: "gemini-4-carbon" }] }),
      remember: vi.fn(),
    });
  }
  const { options, receive } = await setupWithFixture(`
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => console.log(JSON.stringify({jsonrpc:'2.0', ...f}));
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'native', models:{currentModelId:'other', availableModels:${source === 'cached' ? '[]' : "[{modelId:'gemini-4-carbon',name:'Carbon'}]"}}, configOptions:[]}});
  if (f.method === 'session/set_model') return send({id:f.id,error:{code:-32602,message:'Unknown model ID: gemini-4-carbon'}});
  if (f.method === 'session/close') return send({id:f.id,result:{}});
});
`);
  const warn = vi.spyOn(console, "warn");
  await expect(runtime.startSession({ ...options, model: "gemini-4-carbon" }, receive)).rejects.toThrow(/-32602/);
  expect(warn.mock.calls.flat().join(" ")).not.toContain("retrying in");
});

it("toggle4 cancels an opening prewarm during empty catalog backoff", async () => {
  const { options, receive } = await setupWithFixture(`
const lines = require('node:readline').createInterface({input:process.stdin});
const send = f => console.log(JSON.stringify({jsonrpc:'2.0', ...f}));
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id,result:{protocolVersion:1,agentCapabilities:{},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id,result:{sessionId:'idle',configOptions:[]}});
  if (f.method === 'session/set_model') return send({id:f.id,error:{code:-32602,message:'Unknown model ID: gemini-4-carbon'}});
  if (f.method === 'session/close') return send({id:f.id,result:{}});
});
`);
  const controller = new AbortController();
  const request = { ...options, model: "gemini-4-carbon", prewarmSignal: controller.signal };
  setAntigravitySetModelRetryDelaysForTest([200]);
  const warn = vi.spyOn(console, "warn").mockImplementation(line => {
    if (String(line).includes("retrying in")) queueMicrotask(() => controller.abort());
  });
  await expect(runtime.startSession(request, receive)).rejects.toMatchObject({ name: "AbortError" });
  expect(warn).toHaveBeenCalled();
});

it("turns standalone upstream content safety warning chunk with end_turn into failed turn with actionable Chinese message", async () => {
  const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f}) + '\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'safety-standalone', configOptions:[]}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/prompt') {
    send({method:'session/update', params:{sessionId:'safety-standalone', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ The response was blocked by content safety filters.'}}}});
    return send({id:f.id, result:{stopReason:'end_turn'}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(fixture);
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "trigger safety filter");
  await expect.poll(() => events.find(e => e.kind === "turn_complete"), { timeout: 4000 }).toMatchObject({
    kind: "turn_complete",
    status: "failed",
    error: expect.stringContaining("内容安全过滤"),
  });
  expect(events.find(e => e.kind === "turn_complete")).toMatchObject({
    error: expect.stringContaining("/compact"),
  });
  // P1: Zero raw English safety warning text_delta or text_stop may leak to transcript / IM delta callbacks
  const leakedText = events
    .filter((e): e is Extract<UnifiedEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map(e => e.text)
    .join("");
  expect(leakedText).toBe("");
  expect(events.filter(e => e.kind === "text_stop")).toHaveLength(0);
});

it("buffers multi-chunk split safety warning with zero text_delta leak, isolates next turn, flushes diverged/short prefixes, and handles refusal", async () => {
  const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f}) + '\\n');
let turn = 0;
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'safety-multi', configOptions:[]}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/prompt') {
    turn += 1;
    if (turn === 1) {
      // Multi-chunk split standalone safety warning -> 0 text_delta + failed
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ '}}}});
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'The response was blocked by '}}}});
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'content safety filters.'}}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
    if (turn === 2) {
      // Diverged normal reply starting with the warning string -> must flush full text & complete
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ The response was blocked by content safety filters.'}}}});
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'\\n这是上游错误说明'}}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
    if (turn === 3) {
      // Ultra-short prefix-only genuine reply -> must flush on end_turn & complete without dropping
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'Warning:'}}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
    if (turn === 4) {
      // Refusal with buffered safety warning -> discard buffer & emit actionable Chinese safety message
      send({method:'session/update', params:{sessionId:'safety-multi', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ The response was blocked by content safety filters.'}}}});
      return send({id:f.id, result:{stopReason:'refusal'}});
    }
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(fixture);
  processHandle = await runtime.startSession(options, receive);

  // Turn 1: multi-chunk safety warning -> 0 text_delta & 0 text_stop + failed
  await runtime.sendMessage(processHandle, "turn 1");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(1);
  expect(events.filter(e => e.kind === "text_delta")).toHaveLength(0);
  expect(events.filter(e => e.kind === "text_stop")).toHaveLength(0);
  expect(events.find(e => e.kind === "turn_complete")).toMatchObject({
    status: "failed",
    error: expect.stringContaining("内容安全过滤"),
  });

  // Turn 2: diverged reply starting with warning text -> flushes full text & completes (cross-turn isolation)
  const turn2Start = events.length;
  await runtime.sendMessage(processHandle, "turn 2");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(2);
  const turn2Events = events.slice(turn2Start);
  const turn2Text = turn2Events
    .filter((e): e is Extract<UnifiedEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map(e => e.text)
    .join("");
  expect(turn2Text).toBe("⚠️ The response was blocked by content safety filters.\n这是上游错误说明");
  expect(turn2Events.find(e => e.kind === "turn_complete")).toMatchObject({ status: "completed" });

  // Turn 3: ultra-short prefix-only reply "Warning:" -> flushed on end_turn & completed
  const turn3Start = events.length;
  await runtime.sendMessage(processHandle, "turn 3");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(3);
  const turn3Events = events.slice(turn3Start);
  const turn3Text = turn3Events
    .filter((e): e is Extract<UnifiedEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map(e => e.text)
    .join("");
  expect(turn3Text).toBe("Warning:");
  expect(turn3Events.find(e => e.kind === "turn_complete")).toMatchObject({ status: "completed" });

  // Turn 4: refusal + safety warning -> 0 text_delta + Chinese safety error
  const turn4Start = events.length;
  await runtime.sendMessage(processHandle, "turn 4");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(4);
  const turn4Events = events.slice(turn4Start);
  expect(turn4Events.filter(e => e.kind === "text_delta")).toHaveLength(0);
  expect(turn4Events.filter(e => e.kind === "text_stop")).toHaveLength(0);
  expect(turn4Events.find(e => e.kind === "turn_complete")).toMatchObject({
    status: "failed",
    error: expect.stringContaining("内容安全过滤"),
  });
});

it("flushes buffered safety prefix cleanly across interleaved thinking, tool_call, and standalone emoji replies (R2 P1-1/P1-2/P2-A)", async () => {
  const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f}) + '\\n');
let turn = 0;
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'safety-interleave', configOptions:[]}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/prompt') {
    turn += 1;
    if (turn === 1) {
      // Buffered prefix -> thinking -> remaining text -> end_turn
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ The response was blocked by '}}}});
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'agent_thought_chunk', content:{type:'text', text:'检查'}}}});
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'content safety filters.'}}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
    if (turn === 2) {
      // Buffered prefix -> tool_call -> end_turn
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️ The response was blocked by '}}}});
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'tool_call', toolCallId:'tc-1', title:'Read', kind:'read', status:'in_progress', rawInput:{file_path:'a.ts'}}}});
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'tool_call_update', toolCallId:'tc-1', status:'completed', content:[{type:'content', content:{type:'text', text:'ok'}}]}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
    if (turn === 3) {
      // Standalone emoji "⚠️" -> must flush and complete without dropping
      send({method:'session/update', params:{sessionId:'safety-interleave', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'⚠️'}}}});
      return send({id:f.id, result:{stopReason:'end_turn'}});
    }
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(fixture);
  processHandle = await runtime.startSession(options, receive);

  // Turn 1: interleaved thinking must pair text_delta -> text_stop -> thinking_start -> thinking_delta -> thinking_stop -> text_delta -> text_stop & complete
  await runtime.sendMessage(processHandle, "interleave thinking");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(1);
  const t1Kinds = events
    .filter(e => ["text_delta", "text_stop", "thinking_start", "thinking_delta", "thinking_stop", "turn_complete"].includes(e.kind))
    .map(e => e.kind);
  expect(t1Kinds).toEqual([
    "text_delta",
    "text_stop",
    "thinking_start",
    "thinking_delta",
    "thinking_stop",
    "text_delta",
    "text_stop",
    "turn_complete",
  ]);
  expect(events.find(e => e.kind === "turn_complete")).toMatchObject({ status: "completed" });

  // Turn 2: interleaved tool_call must flush text & text_stop BEFORE tool_use_start and complete
  const t2Start = events.length;
  await runtime.sendMessage(processHandle, "interleave tool");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(2);
  const t2Kinds = events
    .slice(t2Start)
    .filter(e => ["text_delta", "text_stop", "tool_use_start", "tool_use_stop", "tool_result", "turn_complete"].includes(e.kind))
    .map(e => e.kind);
  expect(t2Kinds).toEqual([
    "text_delta",
    "text_stop",
    "tool_use_start",
    "tool_use_stop",
    "tool_result",
    "turn_complete",
  ]);
  expect(events.slice(t2Start).find(e => e.kind === "turn_complete")).toMatchObject({ status: "completed" });

  // Turn 3: standalone "⚠️" flushes and completes without dropping text
  const t3Start = events.length;
  await runtime.sendMessage(processHandle, "standalone emoji");
  await expect.poll(() => events.filter(e => e.kind === "turn_complete").length, { timeout: 4000 }).toBe(3);
  const t3Events = events.slice(t3Start);
  const t3Text = t3Events
    .filter((e): e is Extract<UnifiedEvent, { kind: "text_delta" }> => e.kind === "text_delta")
    .map(e => e.text)
    .join("");
  expect(t3Text).toBe("⚠️");
  expect(t3Events.find(e => e.kind === "turn_complete")).toMatchObject({ status: "completed" });
});

it("does not misclassify normal prose quoting the content safety warning string as a failed turn", async () => {
  const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f}) + '\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'safety-quote', configOptions:[]}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/prompt') {
    send({method:'session/update', params:{sessionId:'safety-quote', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:'排查报告：日志中出现 "The response was blocked by content safety filters." 是上游内容安全过滤导致。'}}}});
    return send({id:f.id, result:{stopReason:'end_turn'}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(fixture);
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "explain error");
  await expect.poll(() => events.find(e => e.kind === "turn_complete"), { timeout: 4000 }).toMatchObject({
    kind: "turn_complete",
    status: "completed",
  });
});

it("classifies session/prompt HTTP 400 FAILED_PRECONDITION content safety RPC error into Chinese message", async () => {
  const fixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f}) + '\\n');
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'safety-rpc', configOptions:[]}});
  if (f.method === 'session/set_config_option') return send({id:f.id, result:{configOptions:[{id:'mode',name:'mode',type:'select',currentValue:f.params.value,options:[{value:f.params.value,name:f.params.value}]}]}});
  if (f.method === 'session/prompt') {
    return send({id:f.id, error:{code:-32603, message:'transport error (InvalidArgument, HTTP 400): The response was blocked by content safety filters.: FAILED_PRECONDITION (code 400): The response was blocked by content safety filters.'}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
});
`;
  const { options, receive, events } = await setupWithFixture(fixture);
  processHandle = await runtime.startSession(options, receive);
  await runtime.sendMessage(processHandle, "trigger rpc safety filter").catch(() => {});
  await expect.poll(() => events.find(e => e.kind === "turn_complete"), { timeout: 4000 }).toMatchObject({
    kind: "turn_complete",
    status: "failed",
    error: expect.stringContaining("内容安全过滤"),
  });
  expect(events.find(e => e.kind === "turn_complete")?.error).toContain("/compact");
  expect(events.find(e => e.kind === "turn_complete")?.error).not.toContain("ACP -32603");
});

it("enforces read-only guardrail under dangerously-skip-permissions: locks ACP plan, blocks writes, auto-grants unique allow_once reads, and fails closed on ambiguous options", async () => {
  const guardrailFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let mode = 'accept-edits';
const modesApplied = [];
const outcomes = {};
let turn;
const configOptions = () => [{ id: 'mode', name: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] }];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:false},sessionCapabilities:{}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'guardrail-native', configOptions:configOptions()}});
  if (f.method === 'session/set_config_option') {
    if (f.params.configId === 'mode') {
      mode = f.params.value;
      modesApplied.push(mode);
    }
    return send({id:f.id, result:{configOptions:configOptions()}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
  if (f.method === 'session/prompt') {
    turn = f.id;
    // 1. Non-readonly edit tool -> must be rejected via reject_once (NEVER allowForFullAccess)
    send({id:501, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-edit', kind:'edit', title:'Edit', rawInput:{file_path:'src/app.ts'}},
      options:[{kind:'allow_once',optionId:'allow-edit',name:'Allow once'},{kind:'reject_once',optionId:'reject-edit',name:'Reject'}]
    }});
    // 2. Non-readonly execute/Bash tool -> must be rejected via reject_once
    send({id:502, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-bash', kind:'execute', title:'Bash', rawInput:{command:'rm -rf .'}},
      options:[{kind:'allow_once',optionId:'allow-bash',name:'Allow once'},{kind:'reject_once',optionId:'reject-bash',name:'Reject'}]
    }});
    // 3. Non-readonly delete toolKind -> must be rejected via reject_once
    send({id:503, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-del', kind:'delete', title:'CustomRemove', rawInput:{path:'x'}},
      options:[{kind:'allow_once',optionId:'allow-del',name:'Allow once'},{kind:'reject_once',optionId:'reject-del',name:'Reject'}]
    }});
    // 4. Cross-directory read-only Read -> must auto-grant allow_once with ZERO permission_request popup
    send({id:504, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-read', kind:'read', title:'read_file', rawInput:{Path:'C:/repo/.git/worktrees/wt/HEAD'}},
      options:[{kind:'allow_once',optionId:'allow-read',name:'Allow once'},{kind:'allow_always',optionId:'always-read',name:'Always'},{kind:'reject_once',optionId:'reject-read',name:'Reject'}]
    }});
    // 5. Read with ONLY allow_always (no allow_once) -> must fail closed (cancelled)
    send({id:505, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-read-always-only', kind:'read', title:'read_file', rawInput:{Path:'README.md'}},
      options:[{kind:'allow_always',optionId:'always-only',name:'Always'},{kind:'reject_once',optionId:'reject-always-only',name:'Reject'}]
    }});
    // 6. Read with ambiguous multiple allow_once options -> must fail closed (cancelled)
    send({id:506, method:'session/request_permission', params:{
      sessionId:'guardrail-native',
      toolCall:{toolCallId:'tc-read-ambig', kind:'read', title:'read_file', rawInput:{Path:'README.md'}},
      options:[{kind:'allow_once',optionId:'once-a',name:'Once A'},{kind:'allow_once',optionId:'once-b',name:'Once B'},{kind:'reject_once',optionId:'reject-ambig',name:'Reject'}]
    }});
    return;
  }
  if (f.id && [501, 502, 503, 504, 505, 506].includes(f.id)) {
    outcomes[f.id] = f.result?.outcome;
    if (Object.keys(outcomes).length === 6) {
      send({method:'session/update', params:{sessionId:'guardrail-native', update:{sessionUpdate:'agent_message_chunk', content:{type:'text', text:JSON.stringify({modesApplied, outcomes})}}}});
      send({id:turn, result:{stopReason:'end_turn'}});
    }
  }
});
`;
  const { options, receive, events } = await setupWithFixture(guardrailFixture);
  processHandle = await runtime.startSession(
    {
      ...options,
      permissionMode: "dangerously-skip-permissions",
      enforceReadOnlyGuardrail: true,
    },
    receive,
  );
  expect(processHandle.isReadOnlyGuardrailEnforced?.()).toBe(true);
  expect(processHandle.getEffectivePermissionMode?.()).toBe("dangerously-skip-permissions");

  // Hot-switching permissionMode must still keep ACP mode locked to 'plan'.
  await runtime.setPermissionMode(processHandle, "accept-edits");
  await runtime.setPermissionMode(processHandle, "dangerously-skip-permissions");
  expect(processHandle.getEffectivePermissionMode?.()).toBe("dangerously-skip-permissions");

  await runtime.sendMessage(processHandle, "review worktree");
  await expect.poll(() => events.some((event) => event.kind === "turn_complete"), { timeout: 5000 }).toBe(true);

  expect(events.some((event) => event.kind === "permission_request")).toBe(false);
  const replyText = events
    .filter((event): event is Extract<UnifiedEvent, { kind: "text_delta" }> => event.kind === "text_delta")
    .map((event) => event.text)
    .join("");
  const report = JSON.parse(replyText) as { modesApplied: string[]; outcomes: Record<string, unknown> };
  expect(report.modesApplied.length).toBeGreaterThanOrEqual(3);
  expect(report.modesApplied.every((m) => m === "plan")).toBe(true);
  expect(report.outcomes["501"]).toEqual({ outcome: "selected", optionId: "reject-edit" });
  expect(report.outcomes["502"]).toEqual({ outcome: "selected", optionId: "reject-bash" });
  expect(report.outcomes["503"]).toEqual({ outcome: "selected", optionId: "reject-del" });
  expect(report.outcomes["504"]).toEqual({ outcome: "selected", optionId: "allow-read" });
  expect(report.outcomes["505"]).toEqual({ outcome: "cancelled" });
  expect(report.outcomes["506"]).toEqual({ outcome: "cancelled" });
});

it("fails with [ANTIGRAVITY_PLAN_DENIED] when guarded tool is rejected and model ends turn without reply text", async () => {
  const deniedEmptyFixture = `
const lines = require('node:readline').createInterface({input: process.stdin});
const send = f => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...f})+'\\n');
let mode = 'accept-edits';
let turn;
const configOptions = () => [{ id: 'mode', name: 'mode', type: 'select', currentValue: mode, options: [{ value: mode, name: mode }] }];
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({id:f.id, result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:false},sessionCapabilities:{}},authMethods:[]}});
  if (f.method === 'session/new') return send({id:f.id, result:{sessionId:'guardrail-denied-empty', configOptions:configOptions()}});
  if (f.method === 'session/set_config_option') {
    if (f.params.configId === 'mode') mode = f.params.value;
    return send({id:f.id, result:{configOptions:configOptions()}});
  }
  if (f.method === 'session/close') return send({id:f.id, result:{}});
  if (f.method === 'session/prompt') {
    turn = f.id;
    send({id:601, method:'session/request_permission', params:{
      sessionId:'guardrail-denied-empty',
      toolCall:{toolCallId:'tc-edit-empty', kind:'edit', title:'Edit', rawInput:{file_path:'src/app.ts'}},
      options:[{kind:'allow_once',optionId:'allow-edit',name:'Allow once'},{kind:'reject_once',optionId:'reject-edit',name:'Reject'}]
    }});
    return;
  }
  if (f.id === 601) {
    // Model returns no text after write rejection and ends the turn.
    send({id:turn, result:{stopReason:'end_turn'}});
  }
});
`;
  const { options, receive, events } = await setupWithFixture(deniedEmptyFixture);
  processHandle = await runtime.startSession(
    {
      ...options,
      permissionMode: "dangerously-skip-permissions",
      enforceReadOnlyGuardrail: true,
    },
    receive,
  );
  await runtime.sendMessage(processHandle, "edit a file");
  await expect.poll(() => events.some((event) => event.kind === "turn_complete"), { timeout: 5000 }).toBe(true);
  expect(events.some((event) => event.kind === "permission_request")).toBe(false);
  expect(events.find((event) => event.kind === "turn_complete")).toMatchObject({
    kind: "turn_complete",
    status: "failed",
    error: expect.stringContaining("[ANTIGRAVITY_PLAN_DENIED]"),
  });
});
