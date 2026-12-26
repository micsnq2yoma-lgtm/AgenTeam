import { describe, expect, it } from 'vitest';
import { MANAGED_BROWSER_MCP_ID } from '../../../shared/browserTools';
import {
  applyPermissionModeSelection,
  shouldBlockToolInPlanMode,
} from '../../utils/plan-mode-gate';
import {
  MCP_MANAGED_BROWSER_READBACK_TOOL,
  canAutoReadbackWithoutConfirmation,
  isTrustedManagedReadbackTool,
} from '../../utils/managed-readback-policy';
import {
  BrowserOffloadProbe,
  OFFLOAD_PROBE_THRESHOLD_BYTES,
  evaluateOffloadStopLossGate,
} from '../offload-probe';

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
});
