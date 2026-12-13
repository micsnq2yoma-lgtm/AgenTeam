import { cancellableFetch } from '../utils/cancellation';
import { managementRequestHeaders } from '../utils/management-api-client';

const HUB_TEAM_BUNDLE_TIMEOUT_MS = 70_000;

export interface HubTeamBundlePayload {
  action?: unknown;
  org?: unknown;
  bundle?: unknown;
  version?: unknown;
  limit?: unknown;
  offset?: unknown;
  file?: unknown;
  out?: unknown;
  ifMatch?: unknown;
  idempotencyKey?: unknown;
  reason?: unknown;
}

export interface HubTeamBundleAdminResult extends Record<string, unknown> {
  success: boolean;
  ok?: boolean;
  httpStatus?: number;
  code?: string;
  error?: string;
  etag?: string | null;
  data?: unknown;
}

export interface HubTeamBundleDeps {
  managementPort?: string;
  fetchFn?: typeof cancellableFetch;
}

/**
 * Thin Sidecar bridge for `agenteam hub team-bundle <action>`.
 * Delegates all credential lookup, `AT-TB-POP-1` Device PoP signing, egress
 * admission, raw zip streaming, and SHA-256 verification to the Rust Host
 * (`/api/hub/team-bundle`, protected by `require_internal_cli_request`).
 */
export async function handleHubTeamBundle(
  payload: HubTeamBundlePayload,
  deps?: HubTeamBundleDeps,
): Promise<HubTeamBundleAdminResult> {
  const action = typeof payload.action === 'string' ? payload.action.trim() : '';
  const org = typeof payload.org === 'string' ? payload.org.trim() : '';
  if (!action) {
    return {
      success: false,
      ok: false,
      code: 'ACTION_REQUIRED',
      error: 'hub team-bundle requires a subcommand: list|show|push|update|download|yank|delete|claim.',
    };
  }
  if (!org) {
    return {
      success: false,
      ok: false,
      code: 'ORG_REQUIRED',
      error: 'hub team-bundle requires --org <slug>.',
    };
  }

  const mgmtPort = deps?.managementPort ?? process.env.AGENTEAM_MANAGEMENT_PORT;
  if (!mgmtPort) {
    return {
      success: false,
      ok: false,
      code: 'MANAGEMENT_API_UNAVAILABLE',
      error: 'Host management API port is unavailable in this environment.',
    };
  }

  const fetchImpl = deps?.fetchFn ?? cancellableFetch;
  const url = `http://127.0.0.1:${mgmtPort}/api/hub/team-bundle`;
  const requestBody: Record<string, unknown> = {
    action,
    org,
    ...(typeof payload.bundle === 'string' && payload.bundle.trim()
      ? { bundle: payload.bundle.trim() }
      : {}),
    ...(typeof payload.version === 'number' && Number.isInteger(payload.version)
      ? { version: payload.version }
      : {}),
    ...(typeof payload.limit === 'number' && Number.isInteger(payload.limit)
      ? { limit: payload.limit }
      : {}),
    ...(typeof payload.offset === 'number' && Number.isInteger(payload.offset)
      ? { offset: payload.offset }
      : {}),
    ...(typeof payload.file === 'string' && payload.file.trim()
      ? { file: payload.file.trim() }
      : {}),
    ...(typeof payload.out === 'string' && payload.out.trim()
      ? { out: payload.out.trim() }
      : {}),
    ...(typeof payload.ifMatch === 'string' && payload.ifMatch.trim()
      ? { ifMatch: payload.ifMatch.trim() }
      : {}),
    ...(typeof payload.idempotencyKey === 'string' && payload.idempotencyKey.trim()
      ? { idempotencyKey: payload.idempotencyKey.trim() }
      : {}),
    ...(typeof payload.reason === 'string' && payload.reason.trim()
      ? { reason: payload.reason.trim() }
      : {}),
  };

  let response: Response;
  try {
    response = await fetchImpl(
      url,
      {
        method: 'POST',
        headers: managementRequestHeaders(),
        body: JSON.stringify(requestBody),
      },
      { timeoutMs: HUB_TEAM_BUNDLE_TIMEOUT_MS },
    );
  } catch (error) {
    return {
      success: false,
      ok: false,
      code: 'HOST_PROXY_ERROR',
      error: error instanceof Error ? error.message : 'Failed to reach Host management API',
    };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const raw = (await response.json()) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }

  if (!parsed) {
    return {
      success: false,
      ok: false,
      httpStatus: response.status,
      code: 'INVALID_HOST_RESPONSE',
      error: `Host management API returned non-JSON response (HTTP ${response.status})`,
    };
  }

  const success = parsed.success === true && response.ok;
  return {
    ...parsed,
    success,
    ok: success,
    httpStatus: typeof parsed.httpStatus === 'number' ? parsed.httpStatus : response.status,
  };
}
