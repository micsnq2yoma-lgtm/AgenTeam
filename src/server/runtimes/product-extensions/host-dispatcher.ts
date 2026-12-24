import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getBuiltinMcpInstance } from '../../tools/builtin-mcp-registry';
import { getImBridgeToolServer } from '../../tools/im-bridge-tools';
import { AGENTEAM_TOOL_CALL_TIMEOUT_MS } from '../../session-core/tool-call-policy';
import { maybeSpill } from '../../utils/large-value-store';
import type {
  ProductDynamicToolSpec,
  ProductExtensionComponentResult,
  ProductHostToolCall,
  ProductHostToolDispatcher,
  ProductHostToolInventory,
  ProductHostToolResult,
} from './contracts';

type ConnectedMcpTool = {
  exposedName: string;
  serverId: string;
  nativeName: string;
  descriptor: ProductDynamicToolSpec;
  client: Client;
};

type InProcessMcpServer = {
  type: 'sdk';
  name: string;
  instance: McpServer;
};

type ConnectedServer = {
  ownership: { count: number };
  client: Client;
  server: McpServer;
  clientTransport: InMemoryTransport;
  serverTransport: InMemoryTransport;
};

/** Cached builtin MCP instances reconnect across Codex process generations. */
const serverReleaseByInstance = new WeakMap<McpServer, Promise<void>>();

async function shutdownConnection(connection: ConnectedServer): Promise<void> {
  const release = Promise.allSettled([
    connection.client.close(),
    connection.server.close(),
    connection.clientTransport.close(),
    connection.serverTransport.close(),
  ]).then(() => undefined);
  serverReleaseByInstance.set(connection.server, release);
  try {
    await release;
  } finally {
    if (serverReleaseByInstance.get(connection.server) === release) {
      serverReleaseByInstance.delete(connection.server);
    }
  }
}

function codexDynamicToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^A-Za-z0-9_-]/g, '_');
  const safeTool = toolName.replace(/[^A-Za-z0-9_-]/g, '_');
  // Codex reserves `mcp` and `mcp__*` for MCP tools that it owns natively.
  // These tools are proxied by AgenTeam through `thread/start.dynamicTools`,
  // so their wire identity must live in a separate namespace.
  return `agenteam__mcp__${safeServer}__${safeTool}`;
}

// A cached SDK server has one transport. Replacement candidates lease that
// connection while the previous generation remains callable until admission.
const connectionsByServer = new WeakMap<McpServer, { ownership: { count: number }; pending: Promise<ConnectedServer> }>();

async function releaseConnection(connection: ConnectedServer): Promise<void> {
  if (--connection.ownership.count > 0) return;
  connectionsByServer.delete(connection.server);
  await shutdownConnection(connection);
}

async function openConnection(serverId: string, config: InProcessMcpServer, ownership: { count: number }): Promise<ConnectedServer> {
  await serverReleaseByInstance.get(config.instance);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: `agenteam-managed-codex-${serverId}`, version: '0.4.6' });
  const connection = { ownership, client, server: config.instance, clientTransport, serverTransport };
  let acquired = false;
  try {
    await config.instance.connect(serverTransport);
    acquired = true;
    await client.connect(clientTransport);
    return connection;
  } catch (error) {
    // A failed connect never owns a pre-existing transport (e.g. another host).
    if (acquired) await shutdownConnection(connection);
    else await Promise.allSettled([client.close(), clientTransport.close(), serverTransport.close()]);
    throw error;
  }
}

async function connectServer(
  serverId: string,
  config: InProcessMcpServer,
): Promise<{ connection: ConnectedServer; tools: ConnectedMcpTool[] }> {
  let slot = connectionsByServer.get(config.instance);
  if (!slot) {
    const ownership = { count: 0 };
    slot = { ownership, pending: openConnection(serverId, config, ownership) };
    connectionsByServer.set(config.instance, slot);
    const admitted = slot;
    void slot.pending.catch(() => {
      if (connectionsByServer.get(config.instance) === admitted) connectionsByServer.delete(config.instance);
    });
  }
  // Reserve before yielding, including when the shared promise is already ready.
  slot.ownership.count += 1;
  let connection: ConnectedServer;
  try { connection = await slot.pending; }
  catch (error) { slot.ownership.count -= 1; throw error; }
  try {
    const listed = await connection.client.listTools(undefined, { timeout: 5_000 });
    return {
      connection,
      tools: listed.tools.map(tool => ({
        exposedName: codexDynamicToolName(serverId, tool.name), serverId, nativeName: tool.name,
        descriptor: {
          name: codexDynamicToolName(serverId, tool.name),
          description: tool.description ?? '', inputSchema: tool.inputSchema as Record<string, unknown>,
        },
        client: connection.client,
      })),
    };
  } catch (error) {
    await releaseConnection(connection);
    throw error;
  }
}

async function mapMcpResult(
  result: {
    isError?: boolean;
    content?: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
      | { type: 'audio'; data: string; mimeType: string }
      | { type: 'resource'; resource: { uri: string; text?: string } }
      | { type: 'resource_link'; name: string; uri: string }
    >;
  },
  sessionId: string,
): Promise<ProductHostToolResult> {
  const contentItems: ProductHostToolResult['contentItems'] = [];
  for (const item of result.content ?? []) {
    if (item.type === 'text') {
      const spilled = await maybeSpill(item.text, {
        mimetype: 'text/plain; charset=utf-8',
        sessionId,
      });
      contentItems.push({
        type: 'text',
        text: 'inline' in spilled
          ? item.text
          : `${spilled.preview}\n\n[完整结果已保存为 AgenTeam ref: ${spilled.id}]`,
      });
      continue;
    }
    if (item.type === 'image') {
      contentItems.push({
        type: 'image',
        dataUrl: `data:${item.mimeType};base64,${item.data}`,
      });
      continue;
    }
    if (item.type === 'audio') {
      contentItems.push({
        type: 'audio',
        dataUrl: `data:${item.mimeType};base64,${item.data}`,
      });
      continue;
    }
    if (item.type === 'resource') {
      const resource = item.resource;
      const resourceText = typeof resource.text === 'string'
        ? resource.text
        : `[MCP resource ${resource.uri}]`;
      const spilled = await maybeSpill(resourceText, {
        mimetype: 'text/plain; charset=utf-8',
        sessionId,
      });
      contentItems.push({
        type: 'text',
        text: 'inline' in spilled
          ? resourceText
          : `${spilled.preview}\n\n[完整结果已保存为 AgenTeam ref: ${spilled.id}]`,
      });
      continue;
    }
    if (item.type === 'resource_link') {
      contentItems.push({ type: 'text', text: `[MCP resource ${item.name}: ${item.uri}]` });
    }
  }
  if (contentItems.length === 0) {
    contentItems.push({ type: 'text', text: result.isError ? 'Host tool failed without output.' : 'Host tool completed.' });
  }
  return { success: result.isError !== true, contentItems };
}

class McpHostToolDispatcher implements ProductHostToolDispatcher {
  readonly descriptors: readonly ProductDynamicToolSpec[];
  private readonly tools: Map<string, ConnectedMcpTool>;
  private disposed = false;
  private processGeneration: string | null = null;

  constructor(
    tools: readonly ConnectedMcpTool[],
    private readonly connections: readonly ConnectedServer[],
    private readonly sessionId: string,
  ) {
    this.tools = new Map(tools.map(tool => [tool.exposedName, tool]));
    this.descriptors = tools.map(tool => tool.descriptor);
  }

  resolveIdentity(exposedName: string) {
    const tool = this.tools.get(exposedName);
    if (!this.disposed && tool) return { serverId: tool.serverId, nativeName: tool.nativeName };
    return undefined;
  }

  async dispatch(call: ProductHostToolCall): Promise<ProductHostToolResult> {
    if (this.disposed) throw new Error('Product Host tool generation is closed');
    if (this.processGeneration === null) this.processGeneration = call.processGeneration;
    if (this.processGeneration !== call.processGeneration) {
      throw new Error('Stale Product Host tool generation');
    }
    const tool = this.tools.get(call.tool);
    if (!tool) throw new Error(`Unknown Product Host tool: ${call.tool}`);
    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
      throw new Error(`Invalid arguments for Product Host tool: ${call.tool}`);
    }
    const result = await tool.client.callTool(
      { name: tool.nativeName, arguments: call.arguments as Record<string, unknown> },
      undefined,
      {
        signal: call.signal,
        timeout: AGENTEAM_TOOL_CALL_TIMEOUT_MS,
        maxTotalTimeout: AGENTEAM_TOOL_CALL_TIMEOUT_MS,
      },
    );
    return mapMcpResult(result as Parameters<typeof mapMcpResult>[0], this.sessionId);
  }

  dispose(reason: string): void {
    if (this.disposed) return;
    this.disposed = true;
    console.log(`[product-host-tools] disposing ${this.connections.length} in-process MCP connection(s): ${reason}`);
    for (const connection of this.connections) {
      void releaseConnection(connection);
    }
  }
}

export async function attachProductHostTools<T extends ProductHostToolInventory>(input: {
  snapshot: T;
  sessionId: string;
  workspacePath: string;
}): Promise<T> {
  const reports: ProductExtensionComponentResult[] = [...input.snapshot.components];
  const serverConfigs: Array<{ id: string; config: InProcessMcpServer }> = [];
  for (const server of input.snapshot.mcpServers) {
    if (server.command !== '__builtin__') continue;
    const entryPromise = getBuiltinMcpInstance(server.id);
    if (!entryPromise) {
      reports.push({
        component: 'host_tools',
        id: server.id,
        state: 'failed',
        code: 'builtin_host_tool_unregistered',
      });
      continue;
    }
    try {
      const entry = await entryPromise;
      entry.configure?.(server.env ?? {}, { sessionId: input.sessionId, workspace: input.workspacePath });
      serverConfigs.push({ id: server.id, config: entry.server as InProcessMcpServer });
    } catch {
      reports.push({
        component: 'host_tools',
        id: server.id,
        state: 'failed',
        code: 'builtin_host_tool_load_failed',
      });
    }
  }
  const imBridgeServer = getImBridgeToolServer();
  if (imBridgeServer) serverConfigs.push({ id: 'im-bridge-tools', config: imBridgeServer });

  const connections: ConnectedServer[] = [];
  const tools: ConnectedMcpTool[] = [];
  for (const server of serverConfigs) {
    try {
      const connected = await connectServer(server.id, server.config);
      const exposedNames = new Set(tools.map(tool => tool.exposedName));
      const duplicate = connected.tools.find((tool) => {
        if (exposedNames.has(tool.exposedName)) return true;
        exposedNames.add(tool.exposedName);
        return false;
      });
      if (duplicate) {
        await releaseConnection(connected.connection);
        reports.push({
          component: 'host_tools',
          id: server.id,
          state: 'failed',
          code: 'host_tool_name_conflict',
        });
        continue;
      }
      connections.push(connected.connection);
      tools.push(...connected.tools);
      reports.push({
        component: 'host_tools',
        id: server.id,
        state: 'applied',
        code: 'host_tools_connected',
        message: `${connected.tools.length} tool(s)`,
      });
    } catch {
      reports.push({
        component: 'host_tools',
        id: server.id,
        state: 'failed',
        code: 'host_tools_connect_failed',
      });
    }
  }

  if (tools.length === 0) {
    for (const connection of connections) void releaseConnection(connection);
    return { ...input.snapshot, components: reports };
  }
  const dispatcher = new McpHostToolDispatcher(tools, connections, input.sessionId);
  return {
    ...input.snapshot,
    dynamicTools: [...dispatcher.descriptors],
    hostToolDispatcher: dispatcher,
    components: reports,
  };
}
