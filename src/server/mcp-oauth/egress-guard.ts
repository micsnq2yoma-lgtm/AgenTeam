/**
 * Per-hop egress restriction admission guard for MCP OAuth & Loopback HTTP MCP
 * upstream calls (ISS-019).
 *
 * Security invariant: `proxyScope.ts`'s `generalRequests` toggle ONLY selects
 * the HTTP proxy dispatcher — it is NEVER an egress-restriction exemption.
 * Whenever host egress restriction is enabled (`expectedIp !== null`), every
 * OAuth discovery/DCR/token/refresh hop and every upstream `POST /mcp` call
 * must pass native `egress_restriction` admission via `/api/model-egress/admission`.
 */

import { getRestrictedModelExpectedIp, verifyNativeModelAdmission } from '../egress-model-policy';

export class McpEgressBlockedError extends Error {
  readonly code = 'EGRESS_RESTRICTED';

  constructor(message = '出口 IP 限制已锁定，已阻止远端 MCP/OAuth 出站请求。') {
    super(message);
    this.name = 'McpEgressBlockedError';
  }
}

export type McpEgressAdmitter = (signal?: AbortSignal, targetUrl?: string) => Promise<void>;

let testOverrideAdmitter: McpEgressAdmitter | null = null;

function isLoopbackUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Test-only hook to inject deterministic egress admission behavior in unit
 * and integration tests without touching real `~/.agenteam/config.json`.
 */
export function setMcpEgressAdmitterForTest(admitter: McpEgressAdmitter | null): void {
  testOverrideAdmitter = admitter;
}

/**
 * Enforce host `egress_restriction` before issuing any remote MCP or OAuth
 * HTTP request. Fail-closed: if policy cannot be read or native admission
 * rejects/locks, throws `McpEgressBlockedError` so zero outbound packets leave.
 * Loopback targets (`127.0.0.1` / `localhost` / `::1`) never cross external egress.
 */
export async function ensureMcpEgressAllowed(
  signal?: AbortSignal,
  targetUrl?: string,
): Promise<void> {
  if (testOverrideAdmitter) {
    try {
      await testOverrideAdmitter(signal, targetUrl);
      return;
    } catch (error) {
      if (error instanceof McpEgressBlockedError) throw error;
      throw new McpEgressBlockedError(
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (isLoopbackUrl(targetUrl)) {
    return;
  }

  let expectedIp: string | null;
  try {
    expectedIp = getRestrictedModelExpectedIp();
  } catch (error) {
    throw new McpEgressBlockedError(
      error instanceof Error ? error.message : '无法确认出口限制策略，已阻止远端请求。',
    );
  }

  if (expectedIp === null) {
    return;
  }

  const effectiveSignal = signal ?? AbortSignal.timeout(10_000);
  try {
    await verifyNativeModelAdmission(expectedIp, effectiveSignal);
  } catch (error) {
    throw new McpEgressBlockedError(
      error instanceof Error ? error.message : '出口 IP 限制已锁定，已阻止远端 MCP/OAuth 出站请求。',
    );
  }
}
