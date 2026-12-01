import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createImBridgeMcpServer } from '../tools/im-bridge/mcp-server';
import { clearImBridgeToolsContext, ensureImBridgeToolSurface, getImBridgeToolServer } from '../tools/im-bridge-tools';

const bridgeFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/cancellation', () => ({ cancellableFetch: bridgeFetch }));

const schema = {
  type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } },
  required: ['args'], additionalProperties: false,
};
const close: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(close.splice(0).map(fn => fn())); clearImBridgeToolsContext(); });
async function connect(parameters = schema) {
  const call = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  const server = await createImBridgeMcpServer([{ name: 'wecom-cli', description: 'WeCom', parameters }], call);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(a);
  await client.connect(b);
  close.push(() => client.close(), () => server.instance.close());
  return { client, call };
}

describe('plugin declarative MCP surface', () => {
  it('retains the discovered Bridge schema through the real Session surface', async () => {
    bridgeFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true, tools: [
      { name: 'wecom-cli', description: 'WeCom', group: 'default', parameters: schema },
    ] }), { headers: { 'Content-Type': 'application/json' } }));
    await ensureImBridgeToolSurface({ bridgePort: 12345, pluginId: 'wecom', enabledToolGroups: ['default'] }, () => ({ senderId: 'user' }));
    const server = getImBridgeToolServer()!;
    const client = new Client({ name: 'session-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.instance.connect(a);
    await client.connect(b);
    close.push(() => client.close(), () => server.instance.close());
    expect((await client.listTools()).tools[0]?.inputSchema).toEqual(schema);
  });

  it('rejects missing, wrong-type, and unknown arguments before executing the plugin', async () => {
    const { client, call } = await connect();
    for (const args of [{}, { args: 'identity whoami' }, { args: ['identity'], unwanted: true }, { args: { args: ['identity'] } }]) {
      expect(await client.callTool({ name: 'wecom-cli', arguments: args })).toMatchObject({ isError: true });
    }
    expect(call).not.toHaveBeenCalled();
  });

});
