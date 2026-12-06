import { afterEach, describe, expect, it } from 'vitest';
import {
  createLoopbackHttpMcpGateway,
  type LoopbackHttpMcpGateway,
} from './loopback-http-gateway';

describe('createLoopbackHttpMcpGateway', () => {
  const gateways: LoopbackHttpMcpGateway[] = [];

  afterEach(async () => {
    while (gateways.length > 0) {
      await gateways.pop()?.close();
    }
  });

  it('implements the PoC-1 Streamable HTTP MCP protocol, auth, probes, tool calls, and clean close', async () => {
    const gateway = await createLoopbackHttpMcpGateway({
      sessionId: 'sess-loopback-1',
      workspacePath: process.cwd(),
      serverName: 'agenteam-host',
      attachHostTools: false,
      extraTools: [
        {
          name: 'poc_ping',
          description: 'Echoes input',
          inputSchema: {
            type: 'object',
            properties: { echo: { type: 'string' } },
            required: ['echo'],
          },
          call: async (args) => ({
            success: true,
            contentItems: [{ type: 'text', text: `PONG:${String(args.echo ?? '')}` }],
          }),
        },
      ],
    });
    gateways.push(gateway);

    expect(gateway.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(gateway.hasTools).toBe(true);
    expect(gateway.toolNames).toEqual(['poc_ping']);
    expect(gateway.acpServerConfig).toEqual({
      type: 'http',
      name: 'agenteam-host',
      url: gateway.url,
      headers: [{ name: 'Authorization', value: `Bearer ${gateway.token}` }],
    });

    const baseUrl = `http://127.0.0.1:${gateway.port}`;
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${gateway.token}`,
    };

    // 1. Unauthenticated RFC 9728 OAuth metadata probes return silent 404
    const probe1 = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(probe1.status).toBe(404);
    const probe2 = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(probe2.status).toBe(404);

    // 2. Unauthenticated or wrong-token /mcp returns 401
    const unauth = await fetch(gateway.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(unauth.status).toBe(401);

    const wrongToken = await fetch(gateway.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(wrongToken.status).toBe(401);

    // 3. server/discover returns JSON-RPC -32601 Method not found
    const discoverRes = await fetch(gateway.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
    });
    expect(discoverRes.status).toBe(200);
    expect(await discoverRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32601, message: 'Method not found' },
    });

    // 4. initialize returns application/json + Mcp-Session-Id header
    const initRes = await fetch(gateway.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('content-type')).toContain('application/json');
    const sessionId = initRes.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    const initBody = await initRes.json() as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe('agenteam-host');

    // 5. notifications/* return 202 Accepted
    const notif1 = await fetch(gateway.url, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sessionId! },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notif1.status).toBe(202);

    const notif2 = await fetch(gateway.url, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sessionId! },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }),
    });
    expect(notif2.status).toBe(202);

    // 6. tools/list & tools/call
    const listRes = await fetch(gateway.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({
      jsonrpc: '2.0',
      id: 3,
      result: {
        tools: [{ name: 'poc_ping', description: 'Echoes input' }],
      },
    });

    const callRes = await fetch(gateway.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'poc_ping', arguments: { echo: 'hello-agy' } },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(await callRes.json()).toEqual({
      jsonrpc: '2.0',
      id: 4,
      result: {
        content: [{ type: 'text', text: 'PONG:hello-agy' }],
      },
    });

    // 7. DELETE /mcp returns 200
    const delRes = await fetch(gateway.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${gateway.token}`, 'Mcp-Session-Id': sessionId! },
    });
    expect(delRes.status).toBe(200);

    // 8. close() shuts down server cleanly (idempotent)
    await gateway.close();
    await gateway.close();
    await expect(fetch(gateway.url, { method: 'DELETE', headers: authHeaders })).rejects.toThrow();
  });
});
