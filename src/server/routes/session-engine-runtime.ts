import {
  getPermissionResponseEngine,
  prewarmExternalRuntimeAtSelector,
  updateExternalRuntimeConfigAtSelector,
  updateSessionActiveTargetAtSelector,
} from '../session-engine';
import { parseExecutionTarget, parseNativeThreadMap } from '../../shared/executionTarget';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export type SessionEngineRuntimeRouteDeps = {
  workspacePath: string;
  resolvePrewarmSessionId(requestedSessionId: string | undefined): string;
};

export async function handleSessionEngineRuntimeRoute(
  pathname: string,
  request: Request,
  deps: SessionEngineRuntimeRouteDeps,
): Promise<Response | null> {
  if (pathname === '/api/runtime/config' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      runtime?: string;
      runtimeConfig?: {
        model?: string | null;
        permissionMode?: string | null;
        reasoningEffort?: string | null;
      } | null;
      source?: unknown;
    };
    const runtimeConfig = body.runtimeConfig ?? {};
    const result = await updateExternalRuntimeConfigAtSelector({
      runtime: body.runtime,
      runtimeConfig,
      source: body.source,
    });
    return jsonResponse(result.body, result.httpStatus);
  }

  if (pathname === '/api/runtime/prewarm' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      sessionId?: string;
      model?: string;
    };
    const sessionId = deps.resolvePrewarmSessionId(body.sessionId);
    try {
      const result = await prewarmExternalRuntimeAtSelector({
        sessionId,
        workspacePath: deps.workspacePath,
        model: body.model,
      });
      return jsonResponse(result.body, result.httpStatus);
    } catch (error) {
      return jsonResponse(
        { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
        500,
      );
    }
  }

  if (pathname === '/api/runtime/permission-response' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const requestId = body.requestId as string;
    const decision: 'deny' | 'allow_once' | 'always_allow' = (body.decision as string) === 'deny' ? 'deny'
      : (body.decision as string) === 'always_allow' ? 'always_allow'
      : (body.decision as string) === 'allow_once' ? 'allow_once'
      : (body.approved === true) ? 'allow_once' : 'deny';
    const reason = body.reason as string | undefined;
    if (!requestId) return jsonResponse({ error: 'Missing requestId' }, 400);
    try {
      const engine = getPermissionResponseEngine();
      const optionId = body.optionId;
      if (optionId !== undefined && typeof optionId !== 'string') {
        return jsonResponse({ error: 'Invalid permission optionId' }, 400);
      }
      const success = optionId === undefined
        ? await engine.respondPermission(requestId, decision, reason)
        : await engine.respondPermission(requestId, decision, reason, optionId);
      return jsonResponse({ success });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : 'Unknown error' }, 500);
    }
  }

  if (pathname === '/api/session/active-target' && request.method === 'POST') {
    const body = (await request.json().catch(() => ({}))) as {
      sessionId?: unknown;
      target?: unknown;
      nativeSessions?: unknown;
      turnSeq?: unknown;
    };
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim()
      ? body.sessionId.trim()
      : deps.resolvePrewarmSessionId(undefined);
    const target = parseExecutionTarget(body.target);
    if (!target) {
      return jsonResponse({ success: false, error: 'Invalid or missing activeTarget' }, 400);
    }
    const nativeSessions = body.nativeSessions !== undefined
      ? parseNativeThreadMap(body.nativeSessions)
      : undefined;
    const turnSeq = typeof body.turnSeq === 'number' && Number.isFinite(body.turnSeq) && body.turnSeq >= 0
      ? Math.floor(body.turnSeq)
      : undefined;
    const result = await updateSessionActiveTargetAtSelector({
      sessionId,
      target,
      ...(nativeSessions !== undefined ? { nativeSessions } : {}),
      ...(turnSeq !== undefined ? { turnSeq } : {}),
    });
    return jsonResponse(result.body, result.httpStatus);
  }

  return null;
}
