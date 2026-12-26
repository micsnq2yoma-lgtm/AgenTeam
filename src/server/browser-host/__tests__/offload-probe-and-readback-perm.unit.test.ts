import { describe, expect, it, vi } from 'vitest';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { MANAGED_BROWSER_MCP_ID } from '../../../shared/browserTools';
import {
  applyPermissionModeSelection,
  isPlanModeInEffect,
  shouldBlockToolInPlanMode,
} from '../../utils/plan-mode-gate';
import {
  MCP_MANAGED_BROWSER_READBACK_TOOL,
  canAutoReadbackWithoutConfirmation,
  isTrustedManagedReadbackTool,
  shouldAutoAllowManagedReadbackInCanUseTool,
} from '../../utils/managed-readback-policy';
import { peerReviewToolDenial } from '../../peer-review/guardrails';
import { PlaywrightBrowserHost } from '../browser-host';
import type { BrowserContextRegistry } from '../context-registry';
import {
  BrowserOffloadProbe,
  OFFLOAD_PROBE_THRESHOLD_BYTES,
  evaluateOffloadStopLossGate,
} from '../offload-probe';

const fakeToolHandlers = vi.hoisted(() => ({
  onCallTool: vi.fn<(name: string, args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: 'text'; text: string }>;
  }>>(),
}));

vi.mock('@playwright/mcp', () => ({
  createConnection: async () => {
    const server = new Server(
      { name: 'fake-playwright-mcp', version: '0.0.84' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'browser_snapshot', inputSchema: { type: 'object', properties: {} } },
        { name: 'browser_click', inputSchema: { type: 'object', properties: {} } },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const name = req.params.name;
      const args = (req.params.arguments ?? {}) as Record<string, unknown>;
      return fakeToolHandlers.onCallTool(name, args);
    });
    return server;
  },
}));

describe('ISS-047 PR 2: exact managed result_read permission contract (D2-A)', () => {
  it('allows only exact managed browser result_read in plan mode and blocks sibling or spoofed MCP tools', () => {
    // Trusted managed browser result_read -> allowed in plan mode
    expect(shouldBlockToolInPlanMode(MCP_MANAGED_BROWSER_READBACK_TOOL, 'plan')).toBe(false);
    expect(
      shouldBlockToolInPlanMode(MCP_MANAGED_BROWSER_READBACK_TOOL, 'plan', MANAGED_BROWSER_MCP_ID),
    ).toBe(false);

    // Sibling tools on the same managed browser MCP MUST remain blocked in plan mode
    for (const sibling of [
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_snapshot`,
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_click`,
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_navigate`,
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_evaluate`,
    ]) {
      expect(shouldBlockToolInPlanMode(sibling, 'plan', MANAGED_BROWSER_MCP_ID), sibling).toBe(true);
      expect(isTrustedManagedReadbackTool(sibling, MANAGED_BROWSER_MCP_ID), sibling).toBe(false);
    }

    // Untrusted / spoofed servers MUST remain blocked in plan mode
    expect(shouldBlockToolInPlanMode('mcp__playwright__result_read', 'plan', 'playwright')).toBe(true);
    expect(shouldBlockToolInPlanMode('mcp__evil__result_read', 'plan', 'evil')).toBe(true);
    expect(
      shouldBlockToolInPlanMode(MCP_MANAGED_BROWSER_READBACK_TOOL, 'plan', 'evil'),
    ).toBe(true);
    expect(isTrustedManagedReadbackTool(MCP_MANAGED_BROWSER_READBACK_TOOL, 'evil')).toBe(false);
  });

  it('auto-allows managed result_read across auto / smartAuto -> plan mode transition and immediately revokes when MCP is disabled', () => {
    // auto & smartAuto allow managed result_read without confirmation
    for (const mode of ['auto', 'smartAuto'] as const) {
      expect(
        canAutoReadbackWithoutConfirmation({
          permissionMode: mode,
          isManagedBrowserMcpEnabled: true,
          toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
          mcpServerId: MANAGED_BROWSER_MCP_ID,
        }),
        mode,
      ).toBe(true);

      // Non-readback sibling or third-party tool does NOT get this privilege
      expect(
        canAutoReadbackWithoutConfirmation({
          permissionMode: mode,
          isManagedBrowserMcpEnabled: true,
          toolName: `mcp__${MANAGED_BROWSER_MCP_ID}__browser_click`,
          mcpServerId: MANAGED_BROWSER_MCP_ID,
        }),
      ).toBe(false);
      expect(
        canAutoReadbackWithoutConfirmation({
          permissionMode: mode,
          isManagedBrowserMcpEnabled: true,
          toolName: 'mcp__other__tool',
          mcpServerId: 'other',
        }),
      ).toBe(false);

      // Mid-session transition from auto/smartAuto -> plan: old handle readback stays auto-allowed
      const transitioned = applyPermissionModeSelection(mode, null, 'plan');
      expect(transitioned.permissionMode).toBe('plan');
      expect(
        shouldBlockToolInPlanMode(
          MCP_MANAGED_BROWSER_READBACK_TOOL,
          transitioned.permissionMode,
          MANAGED_BROWSER_MCP_ID,
        ),
      ).toBe(false);
      expect(
        canAutoReadbackWithoutConfirmation({
          permissionMode: transitioned.permissionMode,
          isManagedBrowserMcpEnabled: true,
          toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
          mcpServerId: MANAGED_BROWSER_MCP_ID,
        }),
      ).toBe(true);
    }

    // Modes requiring explicit per-call confirmation return false (caller must inline original text, never emit handle)
    expect(
      canAutoReadbackWithoutConfirmation({
        permissionMode: 'custom',
        isManagedBrowserMcpEnabled: true,
        toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
        mcpServerId: MANAGED_BROWSER_MCP_ID,
      }),
    ).toBe(false);

    // Mid-session revocation of managed browser MCP immediately denies readback in every mode
    for (const mode of ['plan', 'auto', 'smartAuto', 'fullAgency']) {
      expect(
        canAutoReadbackWithoutConfirmation({
          permissionMode: mode,
          isManagedBrowserMcpEnabled: false,
          toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
          mcpServerId: MANAGED_BROWSER_MCP_ID,
        }),
        `revoked in ${mode}`,
      ).toBe(false);
    }
  });
});

describe('ISS-047 PR 2: default-off Browser Host >16 KiB offload probe & 15% stop-loss gate', () => {
  it('stays completely off by default (zero records, zero mutation)', () => {
    const prevEnv = process.env.AGENTEAM_OFFLOAD_PROBE;
    delete process.env.AGENTEAM_OFFLOAD_PROBE;
    try {
      const probe = new BrowserOffloadProbe();
      expect(probe.enabled).toBe(false);
      const rawText = 'SECRET_PAGE_TOKEN_XYZ ' + 'A'.repeat(32 * 1024);
      const result = { content: [{ type: 'text', text: rawText }] };
      const sample = probe.observeToolResult({
        productSessionId: 'sess-default-off',
        toolName: 'browser_snapshot',
        hasFilenameArg: false,
        result,
        durationMs: 12,
      });
      expect(sample).toBeNull();
      expect(probe.getGlobalSummary().totalCalls).toBe(0);
      expect(result.content[0].text).toBe(rawText);
    } finally {
      if (prevEnv !== undefined) process.env.AGENTEAM_OFFLOAD_PROBE = prevEnv;
    }
  });

  it('classifies Playwright MCP snapshot variants accurately with zero plaintext retention and zero response mutation', () => {
    const probe = new BrowserOffloadProbe({ enabled: true });
    const secretUrl = 'https://private.internal.example/secret-invoice?token=TOP_SECRET_999';
    const fullSnapshotText = `Page URL: ${secretUrl}\n` + 'DOM_NODE_CONTENT '.repeat(2200); // > 32 KiB
    const fullResult = { content: [{ type: 'text', text: fullSnapshotText }] };

    // 1. Explicit full browser_snapshot (no filename, >16 KiB, single text, non-error) -> eligible
    const s1 = probe.observeToolResult({
      productSessionId: 'sess-1',
      toolName: 'browser_snapshot',
      hasFilenameArg: false,
      result: fullResult,
      durationMs: 42,
    });
    expect(s1).not.toBeNull();
    expect(s1!.snapshotKind).toBe('explicit_full_snapshot');
    expect(s1!.exceeds16KiB).toBe(true);
    expect(s1!.eligibleForPhase1Offload).toBe(true);
    expect(s1!.utf8Bytes).toBe(Buffer.byteLength(fullSnapshotText, 'utf-8'));
    expect(s1!.wouldSaveUtf8Bytes).toBe(s1!.utf8Bytes - 4 * 1024);
    // Original response untouched byte-for-byte
    expect(fullResult.content[0].text).toBe(fullSnapshotText);

    // 2. Explicit file browser_snapshot (filename provided) -> NOT eligible
    const s2 = probe.observeToolResult({
      productSessionId: 'sess-1',
      toolName: 'browser_snapshot',
      hasFilenameArg: true,
      result: { content: [{ type: 'text', text: 'Saved snapshot to snap.md' }] },
      durationMs: 18,
    });
    expect(s2!.snapshotKind).toBe('explicit_file_snapshot');
    expect(s2!.eligibleForPhase1Offload).toBe(false);

    // 3. Action returning Playwright linked snapshot reference -> action_linked_snapshot, NOT eligible
    const s3 = probe.observeToolResult({
      productSessionId: 'sess-1',
      toolName: 'browser_click',
      hasFilenameArg: false,
      result: {
        content: [
          {
            type: 'text',
            text: `### Result\nClicked button\n### Page\n- Page Snapshot: [snapshot](.playwright-mcp/page-1.yml)`,
          },
        ],
      },
      durationMs: 25,
    });
    expect(s3!.snapshotKind).toBe('action_linked_snapshot');
    expect(s3!.eligibleForPhase1Offload).toBe(false);

    // 4. Oversized error response & mixed text+image response -> NOT eligible (D4-A)
    const sErr = probe.observeToolResult({
      productSessionId: 'sess-1',
      toolName: 'browser_snapshot',
      hasFilenameArg: false,
      result: { isError: true, content: [{ type: 'text', text: 'E'.repeat(32 * 1024) }] },
      durationMs: 10,
    });
    expect(sErr!.isError).toBe(true);
    expect(sErr!.eligibleForPhase1Offload).toBe(false);
    expect(sErr!.wouldSaveUtf8Bytes).toBe(0);

    const sMixed = probe.observeToolResult({
      productSessionId: 'sess-1',
      toolName: 'browser_snapshot',
      hasFilenameArg: false,
      result: {
        content: [
          { type: 'text', text: 'T'.repeat(32 * 1024) },
          { type: 'image', data: 'abc', mimeType: 'image/png' },
        ],
      },
      durationMs: 15,
    });
    expect(sMixed!.hasNonTextBlock).toBe(true);
    expect(sMixed!.contentBlockCount).toBe(2);
    expect(sMixed!.eligibleForPhase1Offload).toBe(false);

    // Zero plaintext/URL/DOM leaked into probe state or summary
    const serialized = JSON.stringify({
      session: probe.getSessionSummary('sess-1'),
      global: probe.getGlobalSummary(),
      samples: [s1, s2, s3, sErr, sMixed],
    });
    expect(serialized).not.toContain('TOP_SECRET_999');
    expect(serialized).not.toContain('private.internal.example');
    expect(serialized).not.toContain('DOM_NODE_CONTENT');
    expect(serialized).not.toContain('snap.md');
  });

  it('evaluates D6-A 15% stop-loss gate accurately (insufficient_samples / stop_below_15pct / pass)', () => {
    // 1. Insufficient samples
    const smallProbe = new BrowserOffloadProbe({ enabled: true });
    smallProbe.observeToolResult({
      productSessionId: 'sess-small',
      toolName: 'browser_snapshot',
      hasFilenameArg: false,
      result: { content: [{ type: 'text', text: 'X'.repeat(OFFLOAD_PROBE_THRESHOLD_BYTES + 8192) }] },
      durationMs: 10,
    });
    expect(
      evaluateOffloadStopLossGate(smallProbe.getGlobalSummary(), { minCalls: 10 }).decision,
    ).toBe('insufficient_samples');

    // 2. Below 15% theoretical max savings (e.g. ~8%) -> stop_below_15pct_threshold
    const lowSavings = evaluateOffloadStopLossGate(
      {
        totalCalls: 40,
        totalBrowserToolBytes: 1_000_000,
        explicitFullSnapshotCalls: 2,
        explicitFullSnapshotBytes: 88_000,
        explicitFileSnapshotCalls: 5,
        actionLinkedSnapshotCalls: 30,
        readbackCalls: 0,
        exceeds16KiBCount: 2,
        eligibleForPhase1Count: 2,
        eligibleForPhase1Bytes: 88_000,
        totalWouldSaveBytes: 80_000, // 8% < 15%
        errorCalls: 0,
      },
      { minCalls: 20, minSavingsRatio: 0.15 },
    );
    expect(lowSavings.decision).toBe('stop_below_15pct_threshold');
    expect(lowSavings.theoreticalMaxSavingsRatio).toBeCloseTo(0.08, 4);

    // 3. >= 15% theoretical max savings (e.g. 28%) -> pass_eligible_for_pilot
    const highSavings = evaluateOffloadStopLossGate(
      {
        totalCalls: 40,
        totalBrowserToolBytes: 1_000_000,
        explicitFullSnapshotCalls: 10,
        explicitFullSnapshotBytes: 320_000,
        explicitFileSnapshotCalls: 2,
        actionLinkedSnapshotCalls: 20,
        readbackCalls: 3,
        exceeds16KiBCount: 10,
        eligibleForPhase1Count: 10,
        eligibleForPhase1Bytes: 320_000,
        totalWouldSaveBytes: 280_000, // 28% >= 15%
        errorCalls: 0,
      },
      { minCalls: 20, minSavingsRatio: 0.15 },
    );
    expect(highSavings.decision).toBe('pass_eligible_for_pilot');
    expect(highSavings.theoreticalMaxSavingsRatio).toBeCloseTo(0.28, 4);
  });

  it('is immune to ReDoS catastrophic backtracking on pathological bracket/snapshot payloads (< 50ms)', () => {
    const probe = new BrowserOffloadProbe({ enabled: true });
    const payloads = [
      '[snapshot'.repeat(5_000), // 45 KB
      '['.repeat(50_000) + 'snapshot', // 50 KB
      '[a'.repeat(20_000) + 'snapshot](x', // ~40 KB
    ];
    for (const payload of payloads) {
      for (const toolName of ['browser_click', 'browser_snapshot'] as const) {
        const start = performance.now();
        const sample = probe.observeToolResult({
          productSessionId: 'sess-redos',
          toolName,
          hasFilenameArg: false,
          result: { content: [{ type: 'text', text: payload }] },
          durationMs: 1,
        });
        const elapsedMs = performance.now() - start;
        expect(sample).not.toBeNull();
        expect(elapsedMs, `${toolName} len=${payload.length}`).toBeLessThan(50);
      }
    }
  });
});

describe('ISS-047 PR 2 R1: real PlaywrightBrowserHost transport round-trip & PreToolUse/canUseTool wiring', () => {
  const TEST_PORT = 31_425;
  const TEST_AUTHORITY = `127.0.0.1:${TEST_PORT}`;
  const TEST_TOKEN = 'f'.repeat(32);

  function makeFakeRegistry(): BrowserContextRegistry {
    return {
      retainConnection: vi.fn(),
      releaseConnection: vi.fn(),
      cancelPendingContext: vi.fn(),
      rekeyProductSession: vi.fn(() => true),
      reconcileTabAction: vi.fn(),
      getContext: vi.fn(async () => ({}) as never),
      checkpoint: vi.fn(async () => {}),
      closeSessionContext: vi.fn(async () => {}),
      scheduleCheckpoint: vi.fn(),
      shutdown: vi.fn(async () => {}),
    } as unknown as BrowserContextRegistry;
  }

  function makeMcpPost(body: unknown, sessionId?: string): Request {
    return new Request(`http://${TEST_AUTHORITY}/mcp/browser`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Host: TEST_AUTHORITY,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function initHostSession(host: PlaywrightBrowserHost): Promise<string> {
    const initResp = await host.handleRequest(
      makeMcpPost({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'probe-e2e-test', version: '1' },
        },
      }),
    );
    expect(initResp.status).toBe(200);
    const sid = initResp.headers.get('mcp-session-id');
    expect(sid).toBeTruthy();
    return sid!;
  }

  it('exercises real bindManagedTransport round-trip: default OFF, enabled classification (incl. whitespace filename), throwing probe isolation, and retireProductSession cleanup', async () => {
    const prevEnv = process.env.AGENTEAM_OFFLOAD_PROBE;
    delete process.env.AGENTEAM_OFFLOAD_PROBE;
    try {
      const payload32k = 'SNAPSHOT_HEAD_001\n' + 'D'.repeat(32 * 1024) + '\nSNAPSHOT_TAIL_001';
      fakeToolHandlers.onCallTool.mockImplementation(async (name, args) => {
        if (name === 'browser_snapshot' && typeof args.filename === 'string' && args.filename.trim()) {
          return { content: [{ type: 'text', text: 'Saved snapshot' }] };
        }
        if (name === 'browser_click') {
          return {
            content: [{ type: 'text', text: 'Clicked\n- Page Snapshot: [snapshot](page-1.md)' }],
          };
        }
        return { content: [{ type: 'text', text: payload32k }] };
      });

      // 1. Default OFF host: zero probe records, byte-identical 32 KiB response
      const offHost = new PlaywrightBrowserHost(TEST_PORT, {
        registry: makeFakeRegistry(),
        verifyCapability: vi.fn(async () => ({
          productSessionId: 'prod-sess-off',
          workspacePath: '/workspace/off',
          hostGeneration: 1,
        })),
      });
      const offSid = await initHostSession(offHost);
      const offResp = await offHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'browser_snapshot', arguments: {} },
          },
          offSid,
        ),
      );
      expect(offResp.status).toBe(200);
      const offJson = (await offResp.json()) as { result: { content: Array<{ text: string }> } };
      expect(offJson.result.content[0].text).toBe(payload32k);
      expect(offHost.getOffloadProbe().getGlobalSummary().totalCalls).toBe(0);
      await offHost.retireProductSession('prod-sess-off');

      // 2. Enabled probe host: real handleRequest round-trips for all variants + retire cleanup
      const onHost = new PlaywrightBrowserHost(TEST_PORT, {
        registry: makeFakeRegistry(),
        offloadProbeEnabled: true,
        verifyCapability: vi.fn(async () => ({
          productSessionId: 'prod-sess-on',
          workspacePath: '/workspace/on',
          hostGeneration: 1,
        })),
      });
      const onSid = await initHostSession(onHost);

      // 2a. Explicit full snapshot (no filename)
      const fullResp = await onHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name: 'browser_snapshot', arguments: {} },
          },
          onSid,
        ),
      );
      expect(fullResp.status).toBe(200);
      const fullJson = (await fullResp.json()) as { result: { content: Array<{ text: string }> } };
      expect(fullJson.result.content[0].text).toBe(payload32k);

      // 2b. Whitespace-only filename MUST still classify as explicit_full_snapshot
      const wsResp = await onHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'browser_snapshot', arguments: { filename: '   ' } },
          },
          onSid,
        ),
      );
      expect(wsResp.status).toBe(200);

      // 2c. Explicit file snapshot
      const fileResp = await onHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 12,
            method: 'tools/call',
            params: { name: 'browser_snapshot', arguments: { filename: 'snap.md' } },
          },
          onSid,
        ),
      );
      expect(fileResp.status).toBe(200);

      // 2d. Action linked snapshot
      const clickResp = await onHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 13,
            method: 'tools/call',
            params: { name: 'browser_click', arguments: { ref: 'e1' } },
          },
          onSid,
        ),
      );
      expect(clickResp.status).toBe(200);

      const summary = onHost.getOffloadProbe().getSessionSummary('prod-sess-on');
      expect(summary.totalCalls).toBe(4);
      expect(summary.explicitFullSnapshotCalls).toBe(2); // no filename + whitespace-only filename
      expect(summary.eligibleForPhase1Count).toBe(2);
      expect(summary.explicitFileSnapshotCalls).toBe(1);
      expect(summary.actionLinkedSnapshotCalls).toBe(1);

      await onHost.retireProductSession('prod-sess-on');
      expect(onHost.getOffloadProbe().getSessionSummary('prod-sess-on').totalCalls).toBe(0);

      // 3. Faulty probe throwing inside observeToolResult MUST NOT disrupt HTTP 200 delivery
      const throwingProbe = new BrowserOffloadProbe({ enabled: true });
      vi.spyOn(throwingProbe, 'observeToolResult').mockImplementation(() => {
        throw new Error('boom');
      });
      const faultHost = new PlaywrightBrowserHost(TEST_PORT, {
        registry: makeFakeRegistry(),
        offloadProbe: throwingProbe,
        verifyCapability: vi.fn(async () => ({
          productSessionId: 'prod-sess-fault',
          workspacePath: '/workspace/fault',
          hostGeneration: 1,
        })),
      });
      const faultSid = await initHostSession(faultHost);
      const faultResp = await faultHost.handleRequest(
        makeMcpPost(
          {
            jsonrpc: '2.0',
            id: 20,
            method: 'tools/call',
            params: { name: 'browser_snapshot', arguments: {} },
          },
          faultSid,
        ),
      );
      expect(faultResp.status).toBe(200);
      const faultJson = (await faultResp.json()) as { result: { content: Array<{ text: string }> } };
      expect(faultJson.result.content[0].text).toBe(payload32k);
      await faultHost.retireProductSession('prod-sess-fault');
    } finally {
      if (prevEnv !== undefined) process.env.AGENTEAM_OFFLOAD_PROBE = prevEnv;
    }
  });

  it('wires PreToolUse + canUseTool production gates with McpServerProvenance, anti-spoofing, mode switch, revocation, and peer_review precedence', () => {
    const managedProvenance = { name: MANAGED_BROWSER_MCP_ID, source: 'sdk' };
    const evilProvenance = { name: 'evil', source: 'user' };

    const runGates = (params: {
      localMode: string;
      hookMode?: string;
      mcpCheckAllowed: boolean;
      toolName: string;
      mcpServer?: { name?: string; source?: string };
      sessionOriginSurface?: 'peer_review' | 'launcher_input';
    }) => {
      // Mirrors agent-session.ts PreToolUse order: peerReview -> mcpCheck -> planModeGate
      if (params.sessionOriginSurface === 'peer_review') {
        const prDenial = peerReviewToolDenial(
          { origin: { kind: 'desktop', surface: 'peer_review' } },
          params.toolName,
          {},
        );
        if (prDenial) return { preToolUse: 'deny' as const, canUseToolAutoAllow: false };
      }
      if (!params.mcpCheckAllowed) {
        return { preToolUse: 'deny' as const, canUseToolAutoAllow: false };
      }
      const effectiveMode = isPlanModeInEffect(params.localMode, params.hookMode)
        ? 'plan'
        : params.localMode;
      if (shouldBlockToolInPlanMode(params.toolName, effectiveMode, params.mcpServer?.name)) {
        return { preToolUse: 'deny' as const, canUseToolAutoAllow: false };
      }
      // Mirrors agent-session.ts canUseTool production helper
      const canUseToolAutoAllow = shouldAutoAllowManagedReadbackInCanUseTool({
        mcpCheckAllowed: params.mcpCheckAllowed,
        sessionOriginSurface: params.sessionOriginSurface,
        permissionMode: params.localMode,
        toolName: params.toolName,
        mcpServer: params.mcpServer,
      });
      return { preToolUse: 'allow' as const, canUseToolAutoAllow };
    };

    // 1. Managed result_read with { name, source } provenance auto-allowed in plan/auto/smartAuto
    for (const mode of ['plan', 'auto', 'smartAuto'] as const) {
      expect(
        runGates({
          localMode: mode,
          mcpCheckAllowed: true,
          toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
          mcpServer: managedProvenance,
        }),
        mode,
      ).toEqual({ preToolUse: 'allow', canUseToolAutoAllow: true });
    }

    // 2. Sibling tools blocked in plan and NOT auto-allowed by readback privilege in auto/smartAuto
    for (const sibling of [
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_click`,
      `mcp__${MANAGED_BROWSER_MCP_ID}__browser_snapshot`,
    ]) {
      expect(
        runGates({
          localMode: 'plan',
          mcpCheckAllowed: true,
          toolName: sibling,
          mcpServer: managedProvenance,
        }),
      ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });
      expect(
        runGates({
          localMode: 'auto',
          mcpCheckAllowed: true,
          toolName: sibling,
          mcpServer: managedProvenance,
        }),
      ).toEqual({ preToolUse: 'allow', canUseToolAutoAllow: false });
    }

    // 3. Spoofed tool names and cross-server forgery rejected 100%
    expect(
      runGates({
        localMode: 'plan',
        mcpCheckAllowed: true,
        toolName: `${MCP_MANAGED_BROWSER_READBACK_TOOL}__extra`,
        mcpServer: managedProvenance,
      }),
    ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });
    expect(
      runGates({
        localMode: 'plan',
        mcpCheckAllowed: true,
        toolName: 'mcp__evil__result_read',
        mcpServer: evilProvenance,
      }),
    ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });
    expect(
      runGates({
        localMode: 'plan',
        mcpCheckAllowed: true,
        toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
        mcpServer: evilProvenance,
      }),
    ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });

    // 4. Mid-session auto/smartAuto -> plan switch keeps result_read auto-allowed
    const switched = applyPermissionModeSelection('smartAuto', null, 'plan');
    expect(
      runGates({
        localMode: switched.permissionMode,
        hookMode: 'plan',
        mcpCheckAllowed: true,
        toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
        mcpServer: managedProvenance,
      }),
    ).toEqual({ preToolUse: 'allow', canUseToolAutoAllow: true });

    // 5. Revocation (mcpCheckAllowed=false) denies IMMEDIATELY even under bypassPermissions + plan
    expect(
      runGates({
        localMode: 'fullAgency',
        hookMode: 'plan',
        mcpCheckAllowed: false,
        toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
        mcpServer: managedProvenance,
      }),
    ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });

    // 6. peer_review session never bypasses peer_review read-only auto-deny contract
    expect(
      runGates({
        localMode: 'plan',
        mcpCheckAllowed: true,
        toolName: MCP_MANAGED_BROWSER_READBACK_TOOL,
        mcpServer: managedProvenance,
        sessionOriginSurface: 'peer_review',
      }),
    ).toEqual({ preToolUse: 'allow', canUseToolAutoAllow: false });
    expect(
      runGates({
        localMode: 'plan',
        mcpCheckAllowed: true,
        toolName: 'Write',
        sessionOriginSurface: 'peer_review',
      }),
    ).toEqual({ preToolUse: 'deny', canUseToolAutoAllow: false });
  });
});
