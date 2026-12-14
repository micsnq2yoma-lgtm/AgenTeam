/**
 * Shared contract & single source of truth for the official AgenTeam Plaud
 * read-only connector (ISS-019 Phase 1).
 *
 * All region routing, reserved serverId isolation, OAuth scope/issuer rules,
 * read-only tool allowlists, and content-disclosure bounds live here so the
 * OAuth layer, LoopbackHttpMcpGateway, 4 runtimes, and UI stay 100% aligned.
 */

export const PLAUD_SERVER_IDS = {
  ai: 'plaud',
  cn: 'plaud-cn',
} as const;

export type PlaudRegion = keyof typeof PLAUD_SERVER_IDS;
export type PlaudServerId = (typeof PLAUD_SERVER_IDS)[PlaudRegion];

export interface PlaudRegionConfig {
  readonly region: PlaudRegion;
  readonly serverId: PlaudServerId;
  readonly mcpUrl: string;
  readonly issuer: string;
  readonly accountSettingsUrl: string;
  readonly defaultVisible: boolean;
  readonly supportsRevocation: boolean;
}

export const PLAUD_REGIONS: Readonly<Record<PlaudRegion, PlaudRegionConfig>> = Object.freeze({
  ai: Object.freeze({
    region: 'ai',
    serverId: PLAUD_SERVER_IDS.ai,
    mcpUrl: 'https://mcp.plaud.ai/mcp',
    issuer: 'https://mcp.plaud.ai/',
    accountSettingsUrl: 'https://web.plaud.ai',
    defaultVisible: true,
    supportsRevocation: true,
  }),
  cn: Object.freeze({
    region: 'cn',
    serverId: PLAUD_SERVER_IDS.cn,
    mcpUrl: 'https://mcp.plaud.cn/mcp',
    issuer: 'https://mcp.plaud.cn/',
    accountSettingsUrl: 'https://web.plaud.cn',
    defaultVisible: false,
    supportsRevocation: false,
  }),
});

/**
 * Default text-only read-only OAuth scopes requested for Plaud (4A decision).
 * Deliberately excludes `file-audio`, `files-write`, and `share-write`.
 */
export const PLAUD_READONLY_SCOPES = Object.freeze([
  'files-all',
  'file-sources',
  'file-notes',
] as const);

/**
 * Permanently forbidden OAuth scopes in Phase 1/2 (write & raw audio layers).
 */
export const PLAUD_FORBIDDEN_SCOPES = Object.freeze([
  'files-write',
  'share-write',
  'file-audio',
] as const);

const PLAUD_FORBIDDEN_SCOPE_SET: ReadonlySet<string> = new Set<string>(PLAUD_FORBIDDEN_SCOPES);

/**
 * Strict fail-closed read-only tool allowlist (16 tools: 10 V2 + 6 V1).
 * The gateway NEVER trusts remote `readOnlyHint` annotations.
 */
export const PLAUD_V2_READONLY_TOOLS = Object.freeze([
  'list_recordings',
  'search_recordings',
  'search_files',
  'list_folder',
  'read_content',
  'batch_read',
  'get_changes',
  'get_user',
  'list_tags',
  'list_templates',
] as const);

export const PLAUD_V1_READONLY_TOOLS = Object.freeze([
  'get_current_user',
  'list_files',
  'get_file',
  'get_note',
  'get_transcript',
  'get_workflow',
] as const);

export const PLAUD_READONLY_TOOL_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  ...PLAUD_V2_READONLY_TOOLS,
  ...PLAUD_V1_READONLY_TOOLS,
]);

/**
 * Known upstream write/mutation tools (9 tools) that MUST be physically
 * stripped from `tools/list` and hard-blocked on `tools/call`.
 */
export const PLAUD_KNOWN_WRITE_TOOLS: ReadonlySet<string> = new Set<string>([
  'create_folder',
  'rename_node',
  'move_nodes',
  'restore_nodes',
  'trash_nodes',
  'update_content',
  'trim_recording',
  'create_share_link',
  'revoke_share_link',
]);

/**
 * Content-bearing tools whose text responses MUST be wrapped in
 * `<untrusted-plaud-data>...</untrusted-plaud-data>` to mitigate indirect
 * prompt injection from third-party meeting transcripts or notes.
 */
export const PLAUD_CONTENT_TOOLS: ReadonlySet<string> = new Set<string>([
  'read_content',
  'batch_read',
  'search_recordings',
  'get_note',
  'get_transcript',
  'get_file',
]);

export const PLAUD_MAX_PAGE_BYTES = 65_536;
export const PLAUD_MAX_PAGE_CHARS = 16_000;

export const PLAUD_UNTRUSTED_TAG_OPEN = '<untrusted-plaud-data>';
export const PLAUD_UNTRUSTED_TAG_CLOSE = '</untrusted-plaud-data>';

export function isReservedPlaudServerId(
  serverId: string | undefined | null,
): serverId is PlaudServerId {
  return serverId === PLAUD_SERVER_IDS.ai || serverId === PLAUD_SERVER_IDS.cn;
}

export function getPlaudRegionConfigByServerId(
  serverId: string | undefined | null,
): PlaudRegionConfig | undefined {
  if (serverId === PLAUD_SERVER_IDS.ai) return PLAUD_REGIONS.ai;
  if (serverId === PLAUD_SERVER_IDS.cn) return PLAUD_REGIONS.cn;
  return undefined;
}

export function isPlaudToolAllowed(toolName: string): boolean {
  return PLAUD_READONLY_TOOL_ALLOWLIST.has(toolName);
}

export function isPlaudContentTool(toolName: string): boolean {
  return PLAUD_CONTENT_TOOLS.has(toolName);
}

function normalizeIssuer(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}/`;
  } catch {
    return null;
  }
}

/**
 * Strict issuer check for reserved Plaud connectors to prevent cross-region
 * credential mixing or discovery spoofing.
 */
export function matchesPlaudIssuer(
  serverId: string,
  discoveredIssuer: string | undefined | null,
): boolean {
  const region = getPlaudRegionConfigByServerId(serverId);
  if (!region || !discoveredIssuer) return false;
  const expected = normalizeIssuer(region.issuer);
  const actual = normalizeIssuer(discoveredIssuer);
  return expected !== null && actual !== null && expected === actual;
}

export type PlaudScopeValidationResult =
  | { readonly ok: true; readonly scopes: readonly string[] }
  | { readonly ok: false; readonly forbidden: readonly string[]; readonly reason: string };

/**
 * Validate requested OAuth scopes for a Plaud connector.
 * - Rejects any forbidden write/audio scope (`files-write`, `share-write`, `file-audio`).
 * - Falls back to `PLAUD_READONLY_SCOPES` when no scopes are explicitly supplied.
 */
export function validatePlaudScopes(
  requestedScopes: readonly string[] | undefined,
): PlaudScopeValidationResult {
  const tokens = (requestedScopes ?? [])
    .flatMap((entry) => entry.split(/\s+/))
    .map((entry) => entry.trim())
    .filter(Boolean);

  const forbidden = [...new Set(tokens.filter((scope) => PLAUD_FORBIDDEN_SCOPE_SET.has(scope.toLowerCase())))];
  if (forbidden.length > 0) {
    return {
      ok: false,
      forbidden,
      reason: `Plaud connector forbids write/audio scopes: ${forbidden.join(', ')}`,
    };
  }

  return {
    ok: true,
    scopes: tokens.length > 0 ? [...new Set(tokens)] : [...PLAUD_READONLY_SCOPES],
  };
}
