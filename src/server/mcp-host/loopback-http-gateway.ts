import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { McpServerDefinition } from '../../shared/config-types';
import { resolveRemoteMcpTransportConfig } from '../session-core/mcp-template-resolution';
import {
  ensureMcpEgressAllowed,
  forceRefreshAuthHeaders,
  resolveAuthHeaders,
  type McpEgressAdmitter,
} from '../mcp-oauth';
import { isReservedPlaudServerId } from '../../shared/plaudConnector';
import {
  PlaudGuardRejectedError,
  assertPlaudToolCallAllowed,
  filterPlaudToolsList,
  sanitizePlaudToolResult,
} from './plaud-guard';
import { fetchWithGeneralProxy } from '../utils/cancellation';
import { AGENTEAM_TOOL_CALL_TIMEOUT_MS } from '../session-core/tool-call-policy';
import { attachProductHostTools } from '../runtimes/product-extensions/host-dispatcher';
import type {
  ProductDynamicToolSpec,
  ProductHostToolDispatcher,
  ProductHostToolInventory,
  ProductHostToolResult,
} from '../runtimes/product-extensions/contracts';

export const DEFAULT_LOOPBACK_MCP_SERVER_NAME = 'agenteam-host';
const MAX_JSON_RPC_BODY_BYTES = 4 * 1024 * 1024;

export interface LoopbackGatewayCustomTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ProductHostToolResult>;
}

export interface LoopbackHttpMcpGatewayOptions {
  sessionId: string;
  workspacePath: string;
  serverName?: string;
  /**
   * Session MCP definitions. `__builtin__` entries are bridged via
   * `attachProductHostTools` (together with `im-bridge-tools` when active).
   * When `proxyLegacySse` is true, `type === 'sse'` servers are also proxied
   * behind this Streamable HTTP endpoint.
   */
  mcpServers?: readonly McpServerDefinition[];
  proxyLegacySse?: boolean;
  /**
   * When true, `type === 'http'` MCP servers in `mcpServers` are proxied
   * through this loopback gateway with per-request dynamic OAuth headers,
   * single 401 refresh retry, per-hop egress_restriction admission, and
   * fail-closed Plaud security gates for reserved `plaud` / `plaud-cn` IDs.
   */
  proxyStreamableHttp?: boolean;
  /** Optional allowlist of `server.id` values to proxy when `proxyStreamableHttp` is true. */
  proxyStreamableHttpServerIds?: readonly string[];
  /**
   * True (or callback returning true) when the current turn belongs to an
   * external IM group chat. Plaud tool calls are hard-blocked in group chats.
   */
  isExternalImGroupChat?: boolean | (() => boolean);
  /** Injectable hooks for deterministic unit/integration testing. */
  egressAdmitter?: McpEgressAdmitter;
  authHeaderResolver?: (serverId: string) => Promise<Record<string, string>>;
  forceRefreshAuthHeadersFn?: (serverId: string) => Promise<Record<string, string>>;
  upstreamFetch?: typeof fetch;
  /** Skip attaching global/in-process host tools (useful in focused unit tests). */
  attachHostTools?: boolean;
  /** Optional extra tools exposed alongside host-dispatcher tools. */
  extraTools?: readonly LoopbackGatewayCustomTool[];
}

export interface AcpHttpMcpServerConfig {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface LoopbackHttpMcpGateway {
  readonly serverName: string;
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly toolNames: readonly string[];
  readonly hasTools: boolean;
  readonly acpServerConfig: AcpHttpMcpServerConfig;
  close(): Promise<void>;
}

interface ProxiedSseClient {
  serverId: string;
  client: Client;
  transport: SSEClientTransport;
}

interface RoutedTool {
  spec: ProductDynamicToolSpec;
  call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<ProductHostToolResult>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function constantTimeBearerMatch(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_RPC_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function toMcpCallToolResult(result: ProductHostToolResult): {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'audio'; data: string; mimeType: string }
  >;
  isError?: boolean;
} {
  const content: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'audio'; data: string; mimeType: string }
  > = [];

  for (const item of result.contentItems) {
    if (item.type === 'text') {
      content.push({ type: 'text', text: item.text });
      continue;
    }
    const match = /^data:([^;]+);base64,(.*)$/.exec(item.dataUrl);
    if (match) {
      content.push({
        type: item.type,
        mimeType: match[1],
        data: match[2],
      });
    } else {
      content.push({ type: 'text', text: item.dataUrl });
    }
  }
  if (content.length === 0) {
    content.push({
      type: 'text',
      text: result.success ? 'Tool completed.' : 'Tool failed without output.',
    });
  }
  return {
    content,
    ...(result.success ? {} : { isError: true }),
  };
}

interface UpstreamToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface UpstreamJsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function parseSseJsonRpcResponse(rawText: string): UpstreamJsonRpcResponse | null {
  const lines = rawText.split(/\r?\n/);
  let dataLines: string[] = [];
  let lastParsed: UpstreamJsonRpcResponse | null = null;
  const flush = (): void => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n').trim();
    dataLines = [];
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload) as UpstreamJsonRpcResponse;
      if (parsed && typeof parsed === 'object' && ('result' in parsed || 'error' in parsed)) {
        lastParsed = parsed;
      }
    } catch {
      // Ignore non-JSON SSE comments/events.
    }
  };
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === '') {
      flush();
    }
  }
  flush();
  return lastParsed;
}

class UpstreamHttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'UpstreamHttpStatusError';
  }
}

class StreamableHttpUpstreamProxy {
  readonly serverId: string;
  readonly isPlaud: boolean;
  private readonly server: McpServerDefinition;
  private readonly admitEgress: McpEgressAdmitter;
  private readonly resolveAuth: (serverId: string) => Promise<Record<string, string>>;
  private readonly forceRefreshAuth: (serverId: string) => Promise<Record<string, string>>;
  private readonly fetchFn: typeof fetch;
  private readonly resolveIsGroupChat: () => boolean;
  private upstreamSessionId: string | undefined;
  private initialized = false;
  private nextRpcId = 1;

  constructor(params: {
    server: McpServerDefinition;
    admitEgress: McpEgressAdmitter;
    resolveAuth: (serverId: string) => Promise<Record<string, string>>;
    forceRefreshAuth: (serverId: string) => Promise<Record<string, string>>;
    fetchFn: typeof fetch;
    resolveIsGroupChat: () => boolean;
  }) {
    this.server = params.server;
    this.serverId = params.server.id;
    this.isPlaud = isReservedPlaudServerId(params.server.id);
    this.admitEgress = params.admitEgress;
    this.resolveAuth = params.resolveAuth;
    this.forceRefreshAuth = params.forceRefreshAuth;
    this.fetchFn = params.fetchFn;
    this.resolveIsGroupChat = params.resolveIsGroupChat;
  }

  private async postJsonRpc(
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<UpstreamJsonRpcResponse> {
    const resolved = resolveRemoteMcpTransportConfig(this.server);
    const hasStaticAuth = Object.keys(resolved.headers).some(
      (key) => key.toLowerCase() === 'authorization',
    );
    const rpcId = this.nextRpcId++;
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const executeAttempt = async (overrideAuth?: Record<string, string>): Promise<Response> => {
      await this.admitEgress(signal, resolved.url);
      const headers: Record<string, string> = {
        ...resolved.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (this.upstreamSessionId) {
        headers['Mcp-Session-Id'] = this.upstreamSessionId;
      }
      if (!hasStaticAuth) {
        const dynamicAuth = overrideAuth ?? (await this.resolveAuth(this.serverId));
        if (dynamicAuth.Authorization || dynamicAuth.authorization) {
          Object.assign(headers, dynamicAuth);
        }
      }
      const timeoutSignal = AbortSignal.timeout(AGENTEAM_TOOL_CALL_TIMEOUT_MS);
      const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      return await this.fetchFn(resolved.url, {
        method: 'POST',
        headers,
        body,
        signal: combinedSignal,
      });
    };

    let response = await executeAttempt();
    if (response.status === 401 && !hasStaticAuth) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore body cancel errors before retry.
      }
      const refreshed = await this.forceRefreshAuth(this.serverId);
      if (refreshed.Authorization || refreshed.authorization) {
        response = await executeAttempt(refreshed);
      }
    }

    const sessionHeader = response.headers.get('mcp-session-id');
    if (sessionHeader && sessionHeader.trim()) {
      this.upstreamSessionId = sessionHeader.trim();
    }

    if (!response.ok) {
      const snippet = (await response.text().catch(() => '')).slice(0, 200);
      throw new UpstreamHttpStatusError(
        response.status,
        `Upstream MCP '${this.serverId}' returned HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    const rawText = await response.text();
    if (contentType.includes('text/event-stream')) {
      const parsed = parseSseJsonRpcResponse(rawText);
      if (!parsed) {
        throw new Error(`Upstream MCP '${this.serverId}' returned empty SSE stream`);
      }
      return parsed;
    }
    return JSON.parse(rawText) as UpstreamJsonRpcResponse;
  }

  private async postNotification(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const resolved = resolveRemoteMcpTransportConfig(this.server);
    const hasStaticAuth = Object.keys(resolved.headers).some(
      (key) => key.toLowerCase() === 'authorization',
    );
    await this.admitEgress(signal, resolved.url);
    const headers: Record<string, string> = {
      ...resolved.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.upstreamSessionId) {
      headers['Mcp-Session-Id'] = this.upstreamSessionId;
    }
    if (!hasStaticAuth) {
      const dynamicAuth = await this.resolveAuth(this.serverId);
      if (dynamicAuth.Authorization || dynamicAuth.authorization) {
        Object.assign(headers, dynamicAuth);
      }
    }
    const timeoutSignal = AbortSignal.timeout(5_000);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    try {
      const res = await this.fetchFn(resolved.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method,
          ...(params !== undefined ? { params } : {}),
        }),
        signal: combinedSignal,
      });
      try {
        await res.body?.cancel();
      } catch {
        // Ignore body cancel errors on notification ack.
      }
    } catch {
      // Best-effort per MCP Streamable HTTP spec; do not fail session init if server ignores notification.
    }
  }

  private async ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.initialized) return;
    const initRes = await this.postJsonRpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'AgenTeam-Loopback-Gateway', version: '1.0.0' },
      },
      signal,
    );
    if (initRes.error) {
      throw new Error(initRes.error.message ?? `Upstream MCP '${this.serverId}' initialize failed`);
    }
    this.initialized = true;
    await this.postNotification('notifications/initialized', undefined, signal);
  }

  private async postWithSessionRecovery(
    method: string,
    params: Record<string, unknown> | undefined,
    signal?: AbortSignal,
  ): Promise<UpstreamJsonRpcResponse> {
    await this.ensureInitialized(signal);
    try {
      return await this.postJsonRpc(method, params, signal);
    } catch (error) {
      if (error instanceof UpstreamHttpStatusError && error.status === 404 && this.upstreamSessionId) {
        this.initialized = false;
        this.upstreamSessionId = undefined;
        await this.ensureInitialized(signal);
        return await this.postJsonRpc(method, params, signal);
      }
      throw error;
    }
  }

  async listTools(signal?: AbortSignal): Promise<ProductDynamicToolSpec[]> {
    const res = await this.postWithSessionRecovery('tools/list', {}, signal);
    if (res.error) {
      throw new Error(res.error.message ?? `Upstream MCP '${this.serverId}' tools/list failed`);
    }
    const rawTools = Array.isArray((res.result as { tools?: unknown })?.tools)
      ? ((res.result as { tools: UpstreamToolDescriptor[] }).tools)
      : [];
    const filtered = this.isPlaud ? filterPlaudToolsList(rawTools) : rawTools;
    return filtered.map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {
        type: 'object',
        properties: {},
      },
    }));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ProductHostToolResult> {
    if (this.isPlaud) {
      // Fail-closed Gate 1 (allowlist) & Gate 2 (IM group chat block) BEFORE any network hop.
      assertPlaudToolCallAllowed(toolName, {
        isExternalImGroupChat: this.resolveIsGroupChat(),
      });
    }
    const res = await this.postWithSessionRecovery(
      'tools/call',
      { name: toolName, arguments: args },
      signal,
    );
    if (res.error) {
      throw new Error(res.error.message ?? `Upstream MCP '${this.serverId}' tool '${toolName}' failed`);
    }
    const raw = (res.result ?? {}) as {
      isError?: boolean;
      content?: Array<
        | { type: 'text'; text: string }
        | { type: 'image'; data: string; mimeType: string }
        | { type: 'audio'; data: string; mimeType: string }
      >;
    };
    const contentItems: ProductHostToolResult['contentItems'] = [];
    for (const entry of raw.content ?? []) {
      if (entry.type === 'text') {
        contentItems.push({ type: 'text', text: entry.text });
      } else if (entry.type === 'image') {
        contentItems.push({ type: 'image', dataUrl: `data:${entry.mimeType};base64,${entry.data}` });
      } else if (entry.type === 'audio') {
        contentItems.push({ type: 'audio', dataUrl: `data:${entry.mimeType};base64,${entry.data}` });
      }
    }
    const baseResult: ProductHostToolResult = {
      success: raw.isError !== true,
      contentItems: contentItems.length > 0
        ? contentItems
        : [{ type: 'text', text: raw.isError ? 'Tool failed.' : 'Tool completed.' }],
    };
    return this.isPlaud ? sanitizePlaudToolResult(toolName, baseResult) : baseResult;
  }
}

function sanitizeToolSegment(segment: string): string {
  return segment.replace(/[^A-Za-z0-9_-]/g, '_');
}

async function connectLegacySseProxies(
  mcpServers: readonly McpServerDefinition[],
): Promise<{ clients: ProxiedSseClient[]; tools: RoutedTool[] }> {
  const clients: ProxiedSseClient[] = [];
  const tools: RoutedTool[] = [];

  for (const server of mcpServers) {
    if (server.type !== 'sse' || !server.url) continue;
    let client: Client | undefined;
    let transport: SSEClientTransport | undefined;
    try {
      const resolved = resolveRemoteMcpTransportConfig(server);
      const headers: Record<string, string> = { ...resolved.headers };
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) {
        Object.assign(headers, await resolveAuthHeaders(server.id));
      }
      transport = new SSEClientTransport(new URL(resolved.url), {
        requestInit: Object.keys(headers).length > 0 ? { headers } : undefined,
      });
      client = new Client({ name: `agenteam-sse-proxy-${server.id}`, version: '1.0.0' });
      await client.connect(transport);
      const listed = await client.listTools(undefined, { timeout: 5_000 });
      const connectedClient = client;
      clients.push({ serverId: server.id, client, transport });

      for (const tool of listed.tools) {
        const exposedName = `sse__${sanitizeToolSegment(server.id)}__${sanitizeToolSegment(tool.name)}`;
        tools.push({
          spec: {
            name: exposedName,
            description: tool.description ?? '',
            inputSchema: (tool.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
          },
          call: async (args, signal) => {
            const raw = await connectedClient.callTool(
              { name: tool.name, arguments: args },
              undefined,
              {
                signal,
                timeout: AGENTEAM_TOOL_CALL_TIMEOUT_MS,
                maxTotalTimeout: AGENTEAM_TOOL_CALL_TIMEOUT_MS,
              },
            ) as {
              isError?: boolean;
              content?: Array<
                | { type: 'text'; text: string }
                | { type: 'image'; data: string; mimeType: string }
                | { type: 'audio'; data: string; mimeType: string }
              >;
            };
            const contentItems: ProductHostToolResult['contentItems'] = [];
            for (const entry of raw.content ?? []) {
              if (entry.type === 'text') {
                contentItems.push({ type: 'text', text: entry.text });
              } else if (entry.type === 'image') {
                contentItems.push({ type: 'image', dataUrl: `data:${entry.mimeType};base64,${entry.data}` });
              } else if (entry.type === 'audio') {
                contentItems.push({ type: 'audio', dataUrl: `data:${entry.mimeType};base64,${entry.data}` });
              }
            }
            return {
              success: raw.isError !== true,
              contentItems: contentItems.length > 0
                ? contentItems
                : [{ type: 'text', text: raw.isError ? 'SSE tool failed.' : 'SSE tool completed.' }],
            };
          },
        });
      }
    } catch (error) {
      console.warn(
        `[loopback-mcp-gateway] Failed to proxy legacy SSE server '${server.id}':`,
        error instanceof Error ? error.message : String(error),
      );
      await Promise.allSettled([client?.close(), transport?.close()]);
    }
  }

  return { clients, tools };
}

/**
 * Start a loopback-only Streamable HTTP MCP gateway on `127.0.0.1:<ephemeralPort>/mcp`.
 *
 * Implements the exact protocol subset verified in Phase 0 PoC-1 against official `agy`:
 * - Bearer token auth on `/mcp` (401 when missing/invalid)
 * - Silent 404 on unauthenticated `GET /.well-known/oauth-protected-resource*` probes
 * - `POST /mcp` JSON-RPC 2.0 returning `application/json` + `Mcp-Session-Id`
 * - `server/discover` → JSON-RPC `-32601 Method not found`
 * - `notifications/*` → `202 Accepted`
 * - `DELETE /mcp` → `200 OK` session teardown
 */
export async function createLoopbackHttpMcpGateway(
  options: LoopbackHttpMcpGatewayOptions,
): Promise<LoopbackHttpMcpGateway> {
  const serverName = options.serverName?.trim() || DEFAULT_LOOPBACK_MCP_SERVER_NAME;
  const token = randomBytes(32).toString('hex');
  const processGeneration = `loopback-${randomUUID()}`;
  const routedTools = new Map<string, RoutedTool>();

  let hostDispatcher: ProductHostToolDispatcher | undefined;
  let sseClients: ProxiedSseClient[] = [];
  const admitEgress: McpEgressAdmitter = options.egressAdmitter ?? ensureMcpEgressAllowed;
  const authHeaderResolver = options.authHeaderResolver ?? resolveAuthHeaders;
  const forceRefreshFn = options.forceRefreshAuthHeadersFn ?? forceRefreshAuthHeaders;
  const upstreamFetch: typeof fetch =
    options.upstreamFetch ??
    ((input, init) =>
      fetchWithGeneralProxy(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        init,
      ));
  const resolveIsGroupChat = (): boolean =>
    typeof options.isExternalImGroupChat === 'function'
      ? Boolean(options.isExternalImGroupChat())
      : Boolean(options.isExternalImGroupChat);

  let dedicatedHttpProxy: StreamableHttpUpstreamProxy | undefined;

  if (options.attachHostTools !== false) {
    const initialInventory: ProductHostToolInventory = {
      mcpServers: [...(options.mcpServers ?? [])],
      dynamicTools: [],
      components: [],
    };
    const attached = await attachProductHostTools({
      snapshot: initialInventory,
      sessionId: options.sessionId,
      workspacePath: options.workspacePath,
    });
    hostDispatcher = attached.hostToolDispatcher;
    if (hostDispatcher) {
      const dispatcher = hostDispatcher;
      for (const spec of dispatcher.descriptors) {
        routedTools.set(spec.name, {
          spec,
          call: (args, signal) => {
            const callId = randomUUID();
            return dispatcher.dispatch({
              tool: spec.name,
              arguments: args,
              callId,
              threadId: options.sessionId,
              turnId: callId,
              processGeneration,
              signal,
            });
          },
        });
      }
    }
  }

  if (options.proxyLegacySse && options.mcpServers && options.mcpServers.length > 0) {
    const proxied = await connectLegacySseProxies(options.mcpServers);
    sseClients = proxied.clients;
    for (const tool of proxied.tools) {
      if (!routedTools.has(tool.spec.name)) {
        routedTools.set(tool.spec.name, tool);
      }
    }
  }

  if (options.proxyStreamableHttp && options.mcpServers && options.mcpServers.length > 0) {
    const allowedIds = options.proxyStreamableHttpServerIds
      ? new Set(options.proxyStreamableHttpServerIds)
      : null;
    const httpServers = options.mcpServers.filter(
      (server) =>
        server.type === 'http' &&
        Boolean(server.url) &&
        (!allowedIds || allowedIds.has(server.id)),
    );

    const isDedicatedSingleHttpMode =
      options.attachHostTools === false &&
      httpServers.length === 1 &&
      routedTools.size === 0 &&
      (options.extraTools?.length ?? 0) === 0;

    if (isDedicatedSingleHttpMode) {
      dedicatedHttpProxy = new StreamableHttpUpstreamProxy({
        server: httpServers[0]!,
        admitEgress,
        resolveAuth: authHeaderResolver,
        forceRefreshAuth: forceRefreshFn,
        fetchFn: upstreamFetch,
        resolveIsGroupChat,
      });
    } else {
      for (const httpServer of httpServers) {
        const proxy = new StreamableHttpUpstreamProxy({
          server: httpServer,
          admitEgress,
          resolveAuth: authHeaderResolver,
          forceRefreshAuth: forceRefreshFn,
          fetchFn: upstreamFetch,
          resolveIsGroupChat,
        });
        try {
          const listed = await proxy.listTools();
          for (const spec of listed) {
            const exposedName = `http__${sanitizeToolSegment(httpServer.id)}__${sanitizeToolSegment(spec.name)}`;
            if (!routedTools.has(exposedName)) {
              routedTools.set(exposedName, {
                spec: { ...spec, name: exposedName },
                call: (args, signal) => proxy.callTool(spec.name, args, signal),
              });
            }
          }
        } catch (error) {
          console.warn(
            `[loopback-mcp-gateway] Failed to pre-list Streamable HTTP server '${httpServer.id}':`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
  }

  for (const custom of options.extraTools ?? []) {
    routedTools.set(custom.name, {
      spec: {
        name: custom.name,
        description: custom.description ?? '',
        inputSchema: custom.inputSchema,
      },
      call: custom.call,
    });
  }

  const sessions = new Set<string>();
  const activeAbortControllers = new Set<AbortController>();
  let closed = false;

  const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;

    // PoC-1: `agy` sends unauthenticated RFC 9728 OAuth metadata probes.
    // Return 404 silently without logging an auth warning.
    if (
      req.method === 'GET' &&
      (pathname === '/.well-known/oauth-protected-resource' ||
        pathname.startsWith('/.well-known/oauth-protected-resource/'))
    ) {
      res.writeHead(404);
      res.end();
      return;
    }

    if (pathname !== '/mcp') {
      res.writeHead(404);
      res.end();
      return;
    }

    if (!constantTimeBearerMatch(req.headers.authorization, token)) {
      writeJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized' },
      });
      return;
    }

    if (req.method === 'DELETE') {
      const sessionHeader = req.headers['mcp-session-id'];
      if (typeof sessionHeader === 'string') {
        sessions.delete(sessionHeader);
      }
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      res.end();
      return;
    }

    let message: JsonRpcRequest;
    try {
      const raw = await readRequestBody(req);
      message = JSON.parse(raw) as JsonRpcRequest;
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const method = typeof message?.method === 'string' ? message.method : '';
    const hasId = message !== null && typeof message === 'object' && 'id' in message && message.id !== undefined;

    // JSON-RPC notifications (no id, e.g. notifications/initialized, notifications/roots/list_changed)
    if (!hasId || method.startsWith('notifications/')) {
      res.writeHead(202);
      res.end();
      return;
    }

    const id = message.id ?? null;

    if (method === 'server/discover') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      });
      return;
    }

    if (method === 'initialize') {
      const mcpSessionId = randomUUID();
      sessions.add(mcpSessionId);
      const clientProtocolVersion =
        typeof message.params?.protocolVersion === 'string'
          ? message.params.protocolVersion
          : '2025-03-26';
      writeJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProtocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: serverName, version: '1.0.0' },
          },
        },
        { 'Mcp-Session-Id': mcpSessionId },
      );
      return;
    }

    if (method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (dedicatedHttpProxy) {
        const controller = new AbortController();
        activeAbortControllers.add(controller);
        req.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        try {
          const tools = await dedicatedHttpProxy.listTools(controller.signal);
          writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
        } catch (error) {
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        } finally {
          activeAbortControllers.delete(controller);
        }
        return;
      }
      const tools = [...routedTools.values()].map(({ spec }) => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema,
      }));
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof message.params?.name === 'string' ? message.params.name : '';
      const rawArgs = message.params?.arguments;
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {};

      if (dedicatedHttpProxy) {
        const controller = new AbortController();
        activeAbortControllers.add(controller);
        req.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        try {
          const result = await dedicatedHttpProxy.callTool(toolName, args, controller.signal);
          writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: toMcpCallToolResult(result),
          });
        } catch (error) {
          if (error instanceof PlaudGuardRejectedError) {
            writeJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: {
                code: error.code === 'PLAUD_IM_GROUP_BLOCKED' ? -32003 : -32602,
                message: `${error.code}: ${error.message}`,
                data: { code: error.code },
              },
            });
          } else {
            writeJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: error instanceof Error ? error.message : String(error),
                  },
                ],
                isError: true,
              },
            });
          }
        } finally {
          activeAbortControllers.delete(controller);
        }
        return;
      }

      const target = routedTools.get(toolName);
      if (!target) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        });
        return;
      }

      const controller = new AbortController();
      activeAbortControllers.add(controller);
      req.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      try {
        const result = await target.call(args, controller.signal);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: toMcpCallToolResult(result),
        });
      } catch (error) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          },
        });
      } finally {
        activeAbortControllers.delete(controller);
      }
      return;
    }

    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found' },
    });
  };

  const httpServer: Server = createServer((req, res) => {
    void handleHttpRequest(req, res).catch((error) => {
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : 'Internal error',
          },
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;
  const port = address.port;
  const url = `http://127.0.0.1:${port}/mcp`;
  const toolNames = [...routedTools.keys()];

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const controller of activeAbortControllers) {
      controller.abort();
    }
    activeAbortControllers.clear();
    sessions.clear();
    hostDispatcher?.dispose('loopback-mcp-gateway-closed');
    await Promise.allSettled([
      ...sseClients.flatMap(({ client, transport }) => [client.close(), transport.close()]),
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      }),
    ]);
    sseClients = [];
  };

  return {
    serverName,
    url,
    port,
    token,
    toolNames,
    hasTools: dedicatedHttpProxy !== undefined || toolNames.length > 0,
    acpServerConfig: {
      type: 'http',
      name: serverName,
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    close,
  };
}
