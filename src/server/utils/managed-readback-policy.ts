/**
 * ISS-047 D2-A — Exact managed browser readback (`result_read`) permission contract.
 *
 * Security invariants:
 * 1. Matches ONLY the exact managed browser server identity + exact tool name
 *    (`result_read`). Never widens permissions to sibling browser tools
 *    (`browser_snapshot`, `browser_click`, `browser_navigate`, `browser_evaluate`, etc.)
 *    or to untrusted / third-party MCP servers (`playwright`, custom servers).
 * 2. When the caller provides `mcpServerId`, it MUST also match the managed browser
 *    server identity encoded in `toolName`, blocking server-name spoofing.
 * 3. When the managed browser MCP is disabled/revoked in the session, or when the
 *    session's permission mode requires per-call confirmation, auto-readback returns
 *    `false` so any future offload path must inline original text instead of emitting
 *    an unreadable handle.
 */

import {
  MANAGED_BROWSER_MCP_ID,
  isManagedBrowserMcpId,
} from '../../shared/browserTools';

export const MANAGED_READBACK_TOOL_NAME = 'result_read' as const;

export const MCP_MANAGED_BROWSER_READBACK_TOOL =
  `mcp__${MANAGED_BROWSER_MCP_ID}__${MANAGED_READBACK_TOOL_NAME}` as const;

const MCP_TOOL_PREFIX = 'mcp__';
const READBACK_TOOL_SUFFIX = `__${MANAGED_READBACK_TOOL_NAME}`;

/**
 * Permission modes in which exact managed `result_read` can be auto-allowed
 * without triggering an interactive confirmation prompt (provided the managed
 * browser MCP server itself is enabled in the session).
 */
const AUTO_READBACK_PERMISSION_MODES: ReadonlySet<string> = new Set([
  'plan',
  'auto',
  'smartAuto',
  'fullAgency',
  'acceptEdits',
  'bypassPermissions',
]);

/**
 * Returns `true` ONLY when `toolName` is the exact `result_read` tool exposed
 * by the product-managed browser MCP server AND (if supplied) `mcpServerId`
 * independently confirms the same managed browser server identity.
 */
export function isTrustedManagedReadbackTool(
  toolName: string,
  mcpServerId?: string,
): boolean {
  if (!toolName.startsWith(MCP_TOOL_PREFIX) || !toolName.endsWith(READBACK_TOOL_SUFFIX)) {
    return false;
  }
  const serverSegment = toolName.slice(
    MCP_TOOL_PREFIX.length,
    toolName.length - READBACK_TOOL_SUFFIX.length,
  );
  if (!serverSegment || !isManagedBrowserMcpId(serverSegment)) {
    return false;
  }
  if (mcpServerId !== undefined && mcpServerId !== '') {
    if (!isManagedBrowserMcpId(mcpServerId) || mcpServerId !== serverSegment) {
      return false;
    }
  }
  return true;
}

export interface AutoReadbackCheckParams {
  permissionMode: string;
  isManagedBrowserMcpEnabled: boolean;
  toolName?: string;
  mcpServerId?: string;
}

/**
 * Pre-flight and runtime check for whether managed `result_read` can complete
 * without interactive user confirmation in the current session.
 */
export function canAutoReadbackWithoutConfirmation(
  params: AutoReadbackCheckParams,
): boolean {
  if (!params.isManagedBrowserMcpEnabled) {
    return false;
  }
  if (params.toolName !== undefined) {
    if (!isTrustedManagedReadbackTool(params.toolName, params.mcpServerId)) {
      return false;
    }
  } else if (
    params.mcpServerId !== undefined &&
    params.mcpServerId !== '' &&
    !isManagedBrowserMcpId(params.mcpServerId)
  ) {
    return false;
  }
  return AUTO_READBACK_PERMISSION_MODES.has(params.permissionMode);
}

export interface ManagedReadbackCanUseToolInput {
  mcpCheckAllowed: boolean;
  sessionOriginSurface?: string;
  permissionMode: string;
  toolName: string;
  mcpServer?: { name?: string };
}

/**
 * Shared production decision entry invoked by `agent-session.ts`'s `canUseTool`
 * callback (after `checkMcpToolPermission` & `peerReviewToolDenial`).
 */
export function shouldAutoAllowManagedReadbackInCanUseTool(
  input: ManagedReadbackCanUseToolInput,
): boolean {
  if (!input.mcpCheckAllowed) {
    return false;
  }
  if (input.sessionOriginSurface === 'peer_review') {
    return false;
  }
  return canAutoReadbackWithoutConfirmation({
    permissionMode: input.permissionMode,
    isManagedBrowserMcpEnabled: true,
    toolName: input.toolName,
    mcpServerId: input.mcpServer?.name,
  });
}
