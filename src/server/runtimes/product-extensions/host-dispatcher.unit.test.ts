import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindDeferredTools } from '../codex-deferred-tools';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getBuiltinMcpInstance: vi.fn(),
  getImBridgeToolServer: vi.fn(() => null),
}));

vi.mock('../../tools/builtin-mcp-registry', () => ({
  getBuiltinMcpInstance: mocks.getBuiltinMcpInstance,
}));
vi.mock('../../tools/im-bridge-tools', () => ({
  getImBridgeToolServer: mocks.getImBridgeToolServer,
}));

import type { ManagedCodexExtensionSnapshot } from '../managed-codex/extensions/contracts';
import { attachProductHostTools } from './host-dispatcher';

function snapshot(): ManagedCodexExtensionSnapshot {
  return {
    revision: 'revision-one',
    workspacePath: '/workspace',
    scenario: { type: 'desktop' },
    enabledPluginIds: [],
    skills: [],
    commands: [],
    agents: [],
    mcpServers: [{
      id: 'local-tools',
      name: 'Local tools',
      type: 'stdio',
      command: '__builtin__',
      isBuiltin: true,
    }],
    dynamicTools: [],
    components: [],
  };
}

function call(tool: string, args: unknown, generation = 'generation-one') {
  return {
    processGeneration: generation,
    threadId: 'thread-one',
    turnId: 'turn-one',
    callId: `call-${Math.random()}`,
    tool,
    arguments: args,
    signal: new AbortController().signal,
  };
}

describe('Managed Codex Host tool dispatcher', () => {
  it('keeps overlapping replacement dispatchers connected until the last owner releases', async () => {
    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('echo', { inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({ server: { type: 'sdk', name: 'local-tools', instance: server } }));
    const attach = () => attachProductHostTools({ snapshot: snapshot(), sessionId: 'session-one', workspacePath: '/workspace' });
    const [first, second] = await Promise.all([attach(), attach()]);
    expect(first.dynamicTools).toHaveLength(1);
    expect(second.dynamicTools).toEqual(first.dynamicTools);
    const old = bindDeferredTools(first, 'generation-one')!;
    const fresh = bindDeferredTools(second, 'generation-two')!;
    const namespace = old.declarations[0].name;
    expect(old.resolve(namespace, 'echo')).toBe(first.dynamicTools[0].name);
    expect(fresh.resolve(namespace, 'echo')).toBeUndefined();
    expect(fresh.resolve(fresh.declarations[0].name, 'echo')).toBe(second.dynamicTools[0].name);
    expect(bindDeferredTools({ ...first, dynamicTools: [...first.dynamicTools, ...first.dynamicTools] }, 'collision')).toBeUndefined();
    await expect(first.hostToolDispatcher!.dispatch(call(first.dynamicTools[0]!.name, {}))).resolves.toMatchObject({ success: true });
    first.hostToolDispatcher!.dispose('replacement accepted');
    expect(old.resolve(namespace, 'echo')).toBeUndefined();
    first.hostToolDispatcher!.dispose('duplicate disposal');
    await expect(second.hostToolDispatcher!.dispatch(call(second.dynamicTools[0]!.name, {}, 'generation-two'))).resolves.toMatchObject({ success: true });
    second.hostToolDispatcher!.dispose('end');
    const third = await attach();
    await expect(third.hostToolDispatcher!.dispatch(call(third.dynamicTools[0]!.name, {}, 'generation-three'))).resolves.toMatchObject({ success: true });
    third.hostToolDispatcher!.dispose('end');
  });

  it('discovers, validates, dispatches, and reconnects a cached in-process MCP server', async () => {
    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool(
      'echo',
      {
        description: 'Echo a value',
        inputSchema: { value: z.string() },
      },
      async ({ value }) => ({ content: [{ type: 'text', text: `echo:${value}` }] }),
    );
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const first = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-one',
      workspacePath: '/workspace',
    });
    expect(first.dynamicTools).toEqual([expect.objectContaining({
      name: 'agenteam__mcp__local-tools__echo',
      description: 'Echo a value',
    })]);
    expect(first.dynamicTools[0]?.name).not.toMatch(/^mcp(?:__|$)/);
    expect(first.dynamicTools[0]?.name).toMatch(/^[A-Za-z0-9_-]+$/);
    await expect(first.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__echo', { value: 'hello' }),
    )).resolves.toEqual({
      success: true,
      contentItems: [{ type: 'text', text: 'echo:hello' }],
    });
    await expect(first.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__echo', { value: 42 }),
    )).resolves.toMatchObject({ success: false });

    first.hostToolDispatcher!.dispose('process generation ended');
    const second = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-one',
      workspacePath: '/workspace',
    });
    await expect(second.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__echo', { value: 'again' }, 'generation-two'),
    )).resolves.toMatchObject({
      success: true,
      contentItems: [{ type: 'text', text: 'echo:again' }],
    });
    second.hostToolDispatcher!.dispose('test complete');
  });


  it('does not close an existing transport it failed to acquire', async () => {
    const server = new McpServer({ name: 'owned-elsewhere', version: '1.0.0' });
    server.registerTool('echo', { inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'other-owner', version: '1.0.0' });
    await server.connect(a); await client.connect(b);
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({ server: { type: 'sdk', name: 'owned-elsewhere', instance: server } }));
    const rejected = await attachProductHostTools({ snapshot: snapshot(), sessionId: 'session-one', workspacePath: '/workspace' });
    expect(rejected.dynamicTools).toEqual([]);
    expect((await client.listTools()).tools).toHaveLength(1);
    await client.close(); await server.close();
  });

  it('rejects stale process generations before invoking the handler', async () => {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('once', { inputSchema: {} }, handler);
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));
    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-one',
      workspacePath: '/workspace',
    });

    await attached.hostToolDispatcher!.dispatch(call('agenteam__mcp__local-tools__once', {}));
    await expect(attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__once', {}, 'stale-generation'),
    )).rejects.toThrow(/stale/i);
    expect(handler).toHaveBeenCalledOnce();
    attached.hostToolDispatcher!.dispose('test complete');
  });

  it('rejects a server when distinct native names collapse to one Codex wire name', async () => {
    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('echo.tool', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: 'dot' }],
    }));
    server.registerTool('echo_tool', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: 'underscore' }],
    }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-one',
      workspacePath: '/workspace',
    });

    expect(attached.dynamicTools).toEqual([]);
    expect(attached.hostToolDispatcher).toBeUndefined();
    expect(attached.components).toContainEqual(expect.objectContaining({
      component: 'host_tools',
      id: 'local-tools',
      state: 'failed',
      code: 'host_tool_name_conflict',
    }));
  });

  it('preserves head and tail for >256 KiB single block (normal & isError) without dead-end ref or orphan files (ISS-047)', async () => {
    const refsDir = mkdtempSync(join(tmpdir(), 'agenteam-host-disp-refs-'));
    const prevRefsDir = process.env.AGENTEAM_REFS_DIR;
    process.env.AGENTEAM_REFS_DIR = refsDir;
    try {
      const headLandmark = 'HEADER_LANDMARK_001\n';
      const tailLandmark = '\nFATAL_TAIL_ERROR: exit code 137';
      const hugePayload = headLandmark + 'M'.repeat(320 * 1024) + tailLandmark;

      const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
      server.registerTool('huge_ok', { inputSchema: {} }, async () => ({
        content: [{ type: 'text', text: hugePayload }],
      }));
      server.registerTool('huge_err', { inputSchema: {} }, async () => ({
        isError: true,
        content: [{ type: 'text', text: hugePayload }],
      }));
      mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
        server: { type: 'sdk', name: 'local-tools', instance: server },
      }));

      const attached = await attachProductHostTools({
        snapshot: snapshot(),
        sessionId: 'session-iss047-single',
        workspacePath: '/workspace',
      });

      const okRes = await attached.hostToolDispatcher!.dispatch(
        call('agenteam__mcp__local-tools__huge_ok', {}),
      );
      expect(okRes.success).toBe(true);
      expect(okRes.contentItems).toHaveLength(1);
      const okText = (okRes.contentItems[0] as { type: 'text'; text: string }).text;
      expect(okText).toContain('HEADER_LANDMARK_001');
      expect(okText).toContain('FATAL_TAIL_ERROR: exit code 137');
      expect(okText).toMatch(/已省略|omitted/i);
      expect(okText).not.toContain('AgenTeam ref:');
      expect(Buffer.byteLength(okText, 'utf-8')).toBeLessThanOrEqual(256 * 1024);
      expect(okText.isWellFormed()).toBe(true);

      const errRes = await attached.hostToolDispatcher!.dispatch(
        call('agenteam__mcp__local-tools__huge_err', {}),
      );
      expect(errRes.success).toBe(false);
      const errText = (errRes.contentItems[0] as { type: 'text'; text: string }).text;
      expect(errText).toContain('HEADER_LANDMARK_001');
      expect(errText).toContain('FATAL_TAIL_ERROR: exit code 137');
      expect(errText).not.toContain('AgenTeam ref:');
      expect(Buffer.byteLength(errText, 'utf-8')).toBeLessThanOrEqual(256 * 1024);
      expect(errText.isWellFormed()).toBe(true);

      // Zero orphan files written to AGENTEAM_REFS_DIR
      expect(readdirSync(refsDir)).toEqual([]);
      attached.hostToolDispatcher!.dispose('test complete');
    } finally {
      if (prevRefsDir === undefined) delete process.env.AGENTEAM_REFS_DIR;
      else process.env.AGENTEAM_REFS_DIR = prevRefsDir;
      rmSync(refsDir, { recursive: true, force: true });
    }
  });

  it('keeps emoji surrogate pairs well-formed across head/tail cut boundaries (ISS-047)', async () => {
    const emojiPayload = 'A' + '🧪🚀🎉'.repeat(40_000) + 'Z'; // odd UTF-16 offset + ~480 KiB of 4-byte emojis
    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('emoji_huge', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: emojiPayload }],
    }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-iss047-emoji',
      workspacePath: '/workspace',
    });

    const res = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__emoji_huge', {}),
    );
    expect(res.success).toBe(true);
    for (const item of res.contentItems) {
      if (item.type === 'text') {
        expect(item.text.isWellFormed()).toBe(true);
        expect(item.text).not.toContain('\uFFFD');
        expect(Buffer.byteLength(item.text, 'utf-8')).toBeLessThanOrEqual(256 * 1024);
      }
    }
    attached.hostToolDispatcher!.dispose('test complete');
  });

  it('enforces call-wide 256 KiB total UTF-8 cap across multi-block text & resource outputs while preserving non-text order (ISS-047)', async () => {
    const blockA = 'BLOCK_A_HEAD\n' + 'a'.repeat(150 * 1024) + '\nBLOCK_A_TAIL';
    const blockB = 'BLOCK_B_HEAD\n' + 'b'.repeat(150 * 1024) + '\nBLOCK_B_TAIL';
    const text160 = 'TEXT_160_HEAD\n' + 'x'.repeat(160 * 1024) + '\nTEXT_160_TAIL';
    const res160 = 'RES_160_HEAD\n' + 'y'.repeat(160 * 1024) + '\nRES_160_TAIL';

    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('two_texts', { inputSchema: {} }, async () => ({
      content: [
        { type: 'text', text: blockA },
        { type: 'text', text: blockB },
      ],
    }));
    server.registerTool('mixed_blocks', { inputSchema: {} }, async () => ({
      content: [
        { type: 'text', text: text160 },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'file:///big.log', text: res160 } },
        { type: 'resource_link', name: 'ref-doc', uri: 'https://example.com/doc' },
      ],
    }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-iss047-multi',
      workspacePath: '/workspace',
    });

    const twoRes = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__two_texts', {}),
    );
    expect(twoRes.contentItems).toHaveLength(2);
    const totalTwoBytes = twoRes.contentItems.reduce(
      (sum, item) => sum + (item.type === 'text' ? Buffer.byteLength(item.text, 'utf-8') : 0),
      0,
    );
    expect(totalTwoBytes).toBeLessThanOrEqual(256 * 1024);
    const t0 = (twoRes.contentItems[0] as { type: 'text'; text: string }).text;
    const t1 = (twoRes.contentItems[1] as { type: 'text'; text: string }).text;
    expect(t0).toContain('BLOCK_A_HEAD');
    expect(t0).toContain('BLOCK_A_TAIL');
    expect(t1).toContain('BLOCK_B_HEAD');
    expect(t1).toContain('BLOCK_B_TAIL');

    const mixedRes = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__mixed_blocks', {}),
    );
    expect(mixedRes.contentItems.map((i) => i.type)).toEqual(['text', 'image', 'text', 'text']);
    expect(mixedRes.contentItems[1]).toEqual({
      type: 'image',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
    });
    expect(mixedRes.contentItems[3]).toEqual({
      type: 'text',
      text: '[MCP resource ref-doc: https://example.com/doc]',
    });
    const totalMixedTextBytes = mixedRes.contentItems.reduce(
      (sum, item) => sum + (item.type === 'text' ? Buffer.byteLength(item.text, 'utf-8') : 0),
      0,
    );
    expect(totalMixedTextBytes).toBeLessThanOrEqual(256 * 1024);
    const mt0 = (mixedRes.contentItems[0] as { type: 'text'; text: string }).text;
    const mt2 = (mixedRes.contentItems[2] as { type: 'text'; text: string }).text;
    expect(mt0).toContain('TEXT_160_HEAD');
    expect(mt0).toContain('TEXT_160_TAIL');
    expect(mt2).toContain('RES_160_HEAD');
    expect(mt2).toContain('RES_160_TAIL');

    attached.hostToolDispatcher!.dispose('test complete');
  });

  it('passes through single and multi-block outputs at exactly 256 KiB byte-for-byte without truncation (ISS-047)', async () => {
    const exactSingle = 'S'.repeat(256 * 1024);
    const halfA = 'A'.repeat(128 * 1024);
    const halfB = 'B'.repeat(128 * 1024);

    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('exact_single', { inputSchema: {} }, async () => ({
      content: [{ type: 'text', text: exactSingle }],
    }));
    server.registerTool('exact_two', { inputSchema: {} }, async () => ({
      content: [
        { type: 'text', text: halfA },
        { type: 'text', text: halfB },
      ],
    }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-iss047-exact',
      workspacePath: '/workspace',
    });

    const singleRes = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__exact_single', {}),
    );
    expect(singleRes.contentItems).toEqual([{ type: 'text', text: exactSingle }]);

    const twoRes = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__exact_two', {}),
    );
    expect(twoRes.contentItems).toEqual([
      { type: 'text', text: halfA },
      { type: 'text', text: halfB },
    ]);

    attached.hostToolDispatcher!.dispose('test complete');
  });

  it('caps 500 x 1 KiB text blocks strictly within 256 KiB total UTF-8 budget (PR #628 R1)', async () => {
    const blocks = Array.from({ length: 500 }, (_, i) => ({
      type: 'text' as const,
      text: `BLK_${i}_HEAD ` + 'k'.repeat(1000) + ` BLK_${i}_TAIL`,
    }));

    const server = new McpServer({ name: 'local-tools', version: '1.0.0' });
    server.registerTool('many_small', { inputSchema: {} }, async () => ({
      content: blocks,
    }));
    mocks.getBuiltinMcpInstance.mockReturnValue(Promise.resolve({
      server: { type: 'sdk', name: 'local-tools', instance: server },
    }));

    const attached = await attachProductHostTools({
      snapshot: snapshot(),
      sessionId: 'session-iss047-many-small',
      workspacePath: '/workspace',
    });

    const res = await attached.hostToolDispatcher!.dispatch(
      call('agenteam__mcp__local-tools__many_small', {}),
    );
    expect(res.success).toBe(true);
    expect(res.contentItems).toHaveLength(500);
    const totalBytes = res.contentItems.reduce(
      (sum, item) => sum + (item.type === 'text' ? Buffer.byteLength(item.text, 'utf-8') : 0),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(256 * 1024);
    for (const item of res.contentItems) {
      if (item.type === 'text') {
        expect(item.text.isWellFormed()).toBe(true);
      }
    }

    attached.hostToolDispatcher!.dispose('test complete');
  });
});
