import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { Subprocess } from '../utils/subprocess';
import type { RuntimeProcess, UnifiedEvent } from './types';
import type { ProductHostToolCall, ProductHostToolResult } from './product-extensions/contracts';

const fixture = vi.hoisted(() => ({ home: '', version: '0.177.3', spawn: vi.fn() }));
vi.mock('os', async original => ({ ...await original<typeof import('os')>(), homedir: () => fixture.home }));
vi.mock('../utils/subprocess', async original => ({ ...await original<typeof import('../utils/subprocess')>(), spawn: (...args: unknown[]) => fixture.spawn(...args) }));
vi.mock('./codex-command-context', () => ({ resolveCodexCommandContext: async () => ({ commandPath: '/fixture/codex', env: {}, version: fixture.version }) }));

describe('Codex native item and Host call lifetime', () => {
  let exit: (code: number) => void;
  let notify: (method: string, params: unknown) => void;
  let request: (id: number | string, method: string, params: unknown) => void;
  let runtime: import('./codex').CodexRuntime;
  let respond: MockInstance<import('./codex').JsonRpcClient['respond']>;
  let respondError: MockInstance<import('./codex').JsonRpcClient['respondError']>;
  let calls: Record<string, Record<string, unknown>>;
  let events: UnifiedEvent[];
  let resolveDispatch: (result: ProductHostToolResult) => void;
  let rejectDispatch: (error: Error) => void;
  let dispatch: ReturnType<typeof vi.fn<(call: ProductHostToolCall) => Promise<ProductHostToolResult>>>;
  const descriptor = { name: 'agenteam__mcp__local__write', description: 'Write', inputSchema: { type: 'object' } };
  const result: ProductHostToolResult = { success: true, contentItems: [{ type: 'text', text: 'done' }] };

  beforeEach(async () => {
    vi.resetModules();
    fixture.version = '0.177.3';
    vi.stubEnv('AGENTEAM_CODEX_DEFER_LOADING', undefined);
    fixture.home = await mkdtemp(join(tmpdir(), 'codex-host-lifetime-'));
    events = [];
    calls = {};
    dispatch = vi.fn(() => new Promise((resolve, reject) => {
      resolveDispatch = resolve;
      rejectDispatch = reject;
    }));
    fixture.spawn.mockReturnValue({
      pid: 987654321,
      exited: new Promise<number>(resolve => { exit = resolve; }),
      stdout: new ReadableStream({ start(controller) { controller.close(); } }),
      stderr: new ReadableStream({ start(controller) { controller.close(); } }),
      stdin: { write: vi.fn(async () => {}), flush: vi.fn(async () => {}), end: async () => { exit(0); } },
      kill: () => { exit(143); },
    } as unknown as Subprocess);
    const { CodexRuntime, JsonRpcClient } = await import('./codex');
    runtime = new CodexRuntime();
    vi.spyOn(JsonRpcClient.prototype, 'startReading').mockResolvedValue();
    vi.spyOn(JsonRpcClient.prototype, 'setNotificationHandler').mockImplementation(handler => { notify = handler; });
    vi.spyOn(JsonRpcClient.prototype, 'setServerRequestHandler').mockImplementation(handler => { request = handler; });
    respond = vi.spyOn(JsonRpcClient.prototype, 'respond').mockImplementation(() => {});
    respondError = vi.spyOn(JsonRpcClient.prototype, 'respondError').mockImplementation(() => {});
    vi.spyOn(JsonRpcClient.prototype, 'call').mockImplementation(async (method, params) => {
      calls[method] = params as Record<string, unknown>;
      if (method === 'turn/start') return { turn: { id: 'native-turn' } };
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'native-thread' }, model: 'fixture-model', approvalsReviewer: 'auto_review' };
      if (method === 'getAuthStatus') return { authMethod: 'apikey' };
      if (method === 'config/read') return { config: {} };
      return { data: [] };
    });
  });

  afterEach(async () => {
    exit?.(0);
    await Promise.resolve();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(fixture.home, { recursive: true, force: true });
  });

  async function start(
    permissionMode = 'auto-edit',
    source: 'managed-provider' | 'system-cli' = 'managed-provider',
    resumeSessionId?: string,
    enforceReadOnlyGuardrail = false,
  ): Promise<RuntimeProcess> {
    const descriptors = [descriptor, { ...descriptor, name: 'agenteam__mcp__other__write' }];
    const process = await runtime.startSession({
      sessionId: 'product-session', workspacePath: fixture.home, scenario: { type: 'desktop' },
      runtimeSource: source, permissionMode, resumeSessionId, reasoningEffort: 'medium',
      ...(enforceReadOnlyGuardrail ? { enforceReadOnlyGuardrail: true } : {}),
      managedCodexExtensions: {
        revision: 'fixture', workspacePath: fixture.home, scenario: { type: 'desktop' },
        skills: [], commands: [], agents: [], dynamicTools: descriptors, components: [], enabledPluginIds: [], mcpServers: [],
        hostToolDispatcher: { descriptors, resolveIdentity: (name: string) => ({ serverId: name === descriptor.name ? 'local' : 'other', nativeName: 'write' }), dispatch, dispose: vi.fn() },
      },
    }, event => { events.push(event); });
    notify('turn/started', { threadId: 'native-thread', turn: { id: 'native-turn' } });
    request(41, 'item/tool/call', {
      threadId: 'native-thread', turnId: 'native-turn', callId: 'call-one', tool: descriptor.name, arguments: {},
    });
    return process;
  }

  it('locks read-only unattended sandbox when enforceReadOnlyGuardrail is true even under no-restrictions', async () => {
    const proc = await start('no-restrictions', 'managed-provider', undefined, true);
    expect(proc.isReadOnlyGuardrailEnforced?.()).toBe(true);
    expect(proc.requiresPermissionModeRestart?.('full-auto')).toBe(false);
    expect(calls['thread/start']).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(calls['thread/start']).not.toHaveProperty('dynamicTools');
    await runtime.sendMessage(proc, 'review', undefined, { clientUserMessageId: 'review-1' });
    expect(calls['turn/start']).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
    request(42, 'item/fileChange/requestApproval', {});
    expect(respond).toHaveBeenCalledWith(42, { decision: 'decline' });
    expect(respond).toHaveBeenCalledWith(41, expect.objectContaining({ success: false }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(events.some(e => e.kind === 'permission_request')).toBe(false);

    // Hot switching outer permission mode must keep underlying read-only unattended sandbox locked.
    notify('turn/completed', { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed' } });
    await runtime.setPermissionMode(proc, 'full-auto');
    await runtime.sendMessage(proc, 'review-again', undefined, { clientUserMessageId: 'review-2' });
    expect(calls['turn/start']).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
  });

  it('locks read-only unattended sandbox under enforceReadOnlyGuardrail even in suggest mode and when hot-switching to suggest', async () => {
    const proc = await start('suggest', 'managed-provider', undefined, true);
    expect(proc.isReadOnlyGuardrailEnforced?.()).toBe(true);
    expect(calls['thread/start']).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(calls['thread/start']).not.toHaveProperty('dynamicTools');
    await runtime.sendMessage(proc, 'review-suggest', undefined, { clientUserMessageId: 'review-suggest-1' });
    expect(calls['turn/start']).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
    request(42, 'item/fileChange/requestApproval', {});
    request(43, 'item/permissions/requestApproval', { permissions: { fileSystem: { write: ['/tmp/x'] } } });
    expect(respond).toHaveBeenCalledWith(42, { decision: 'decline' });
    expect(respondError).toHaveBeenCalledWith(43, expect.any(Number), expect.any(String));
    expect(respond).toHaveBeenCalledWith(41, expect.objectContaining({ success: false }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(events.some(e => e.kind === 'permission_request')).toBe(false);

    // Hot switching to suggest must never relax approvalPolicy or allow approval prompts.
    notify('turn/completed', { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed' } });
    await runtime.setPermissionMode(proc, 'suggest');
    await runtime.sendMessage(proc, 'review-suggest-2', undefined, { clientUserMessageId: 'review-suggest-2' });
    expect(calls['turn/start']).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
    request(44, 'item/fileChange/requestApproval', {});
    expect(respond).toHaveBeenCalledWith(44, { decision: 'decline' });
    expect(events.some(e => e.kind === 'permission_request')).toBe(false);
  });

  it('locks unattended review at thread and turn and rejects host writes without prompts', async () => {
    const proc = await start('read-only-unattended');
    expect(calls['thread/start']).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never' });
    expect(calls['thread/start']).not.toHaveProperty('dynamicTools');
    await runtime.sendMessage(proc, 'review', undefined, { clientUserMessageId: 'review' });
    expect(calls['turn/start']).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' });
    request(42, 'item/fileChange/requestApproval', {});
    expect(respond).toHaveBeenCalledWith(42, { decision: 'decline' });
    expect(respond).toHaveBeenCalledWith(41, expect.objectContaining({ success: false }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(events.some(e => e.kind === 'permission_request')).toBe(false);
  });

  it.each(['default', 'unsupported', 'resume', 'system'])('preserves direct protocol for %s', async variant => {
    if (variant !== 'default') vi.stubEnv('AGENTEAM_CODEX_DEFER_LOADING', '1');
    if (variant === 'unsupported') fixture.version = '0.163.0';
    await start('auto-edit', variant === 'system' ? 'system-cli' : 'managed-provider', variant === 'resume' ? 'native-thread' : undefined);
    if (variant === 'resume' || variant === 'system') {
      expect(calls[variant === 'resume' ? 'thread/resume' : 'thread/start']).not.toHaveProperty('dynamicTools');
    } else {
      expect(calls['thread/start'].dynamicTools).toEqual([descriptor, { ...descriptor, name: 'agenteam__mcp__other__write' }]);
    }
  });

  it('binds same-name tools to separate services and approvals, rejecting unqualified calls', async () => {
    vi.stubEnv('AGENTEAM_CODEX_DEFER_LOADING', '1');
    const proc = await start();
    const tools = calls['thread/start'].dynamicTools as { name: string }[];
    expect(tools[0]).toMatchObject({ type: 'namespace', name: expect.any(String), tools: [{ type: 'function', name: 'write', deferLoading: true }] });
    expect(tools[1].name).not.toBe(tools[0].name);
    expect(respond).toHaveBeenCalledWith(41, expect.objectContaining({ success: false }));
    for (const [i, tool] of tools.entries()) {
      request(50 + i, 'item/tool/call', { threadId: 'native-thread', turnId: 'native-turn', callId: 'call-' + i,
        tool: 'write', namespace: tool.name, arguments: {} });
    }
    expect(dispatch).not.toHaveBeenCalled();
    await runtime.respondPermission(proc, '51', 'allow_once');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tool: 'agenteam__mcp__other__write' }));
    await runtime.setPermissionMode(proc, 'read-only-unattended');
    await runtime.respondPermission(proc, '50', 'allow_once');
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  function complete(threadId = 'native-thread', turnId = 'native-turn', id = 'call-one', success = false) {
    notify('item/completed', {
      threadId, turnId,
      item: { type: 'dynamicToolCall', id, tool: descriptor.name, status: success ? 'completed' : 'failed', success, contentItems: [] },
    });
  }

  it('expires approval at cell completion while the root turn continues', async () => {
    const process = await start();
    expect(events).toContainEqual(expect.objectContaining({ kind: 'permission_request', requestId: '41' }));
    complete();
    expect(events).toContainEqual({ kind: 'interactive_request_resolved', requestId: '41' });
    await runtime.respondPermission(process, '41', 'allow_once');
    expect(dispatch).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({ success: false }));
    expect(events.some(event => event.kind === 'turn_complete')).toBe(false);
  });

  it.each(['result', 'rejection'])('aborts the running call and ignores its late %s', async outcome => {
    await start('no-restrictions');
    const call = dispatch.mock.calls[0][0];
    complete();
    expect(call.signal.aborted).toBe(true);
    if (outcome === 'result') resolveDispatch(result);
    else rejectDispatch(new Error('late failure'));
    await Promise.resolve();
    complete();
    expect(respond).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({ success: false }));
    expect(events.some(event => event.kind === 'turn_complete')).toBe(false);
  });

  it.each([
    ['child-thread', 'native-turn', 'call-one'],
    ['native-thread', 'old-turn', 'call-one'],
    ['native-thread', 'native-turn', 'other-call'],
    ['', 'native-turn', 'call-one'],
    ['native-thread', '', 'call-one'],
  ])('does not cancel a call for unrelated item identity %s/%s/%s', async (thread, turn, id) => {
    await start('no-restrictions');
    complete(thread, turn, id);
    expect(dispatch.mock.calls[0][0].signal.aborted).toBe(false);
    expect(respond).not.toHaveBeenCalled();
    resolveDispatch(result);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({ success: true })));
  });

  it('does not settle again when the dispatcher response wins the race', async () => {
    await start('no-restrictions');
    resolveDispatch(result);
    await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
    complete();
    expect(dispatch.mock.calls[0][0].signal.aborted).toBe(false);
    expect(respond).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({ success: true }));
  });

  it.each(['stop', 'exit', 'turn'] as const)('preserves whole %s boundary cancellation', async boundary => {
    const process = await start('no-restrictions');
    if (boundary === 'stop') await runtime.stopSession(process);
    else if (boundary === 'exit') exit(1);
    else notify('turn/completed', { threadId: 'native-thread', turn: { id: 'native-turn', status: 'interrupted' } });
    await vi.waitFor(() => expect(dispatch.mock.calls[0][0].signal.aborted).toBe(true));
    resolveDispatch(result);
    await Promise.resolve();
    expect(respond).toHaveBeenCalledExactlyOnceWith(41, expect.objectContaining({ success: false }));
  });
});
