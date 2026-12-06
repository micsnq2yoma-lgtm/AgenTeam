import { getSessionMetadata } from '../SessionStore';
import { getSessionEngine } from '../session-engine';
import { beginSessionActivityRebind } from '../session-engine/activity-reporter';
import type { CapabilityOperationResult } from '../session-engine/types';
import { refreshSubscriptionQuota } from '../subscription-quota-refresh';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function parseJsonObject(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function operationResponse(result: CapabilityOperationResult): Response {
  const { status, ...body } = result;
  return jsonResponse(body, result.success ? 200 : status ?? 200);
}

export async function handleSessionOperationRoute(
  pathname: string,
  request: Request,
  deps: { workspacePath: string },
): Promise<Response | null> {
  if (pathname === '/api/mcp/retry') {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    const body = await parseJsonObject(request);
    if (typeof body.serverId !== 'string' || !body.serverId.trim() || body.serverId.length > 256) {
      return jsonResponse({ success: false, errorCode: 'server_not_failed' }, 400);
    }
    try {
      const { status, ...result } = await getSessionEngine().retryMcpServer(body.serverId);
      return jsonResponse(result, result.success ? 200 : status ?? 409);
    } catch {
      return jsonResponse({ success: false, errorCode: 'retry_failed' }, 500);
    }
  }

  if (pathname === '/chat/reset' && request.method === 'POST') {
    return jsonResponse({ success: false, error: 'New conversations require Rust Session lifecycle admission' }, 409);
  }

  // Live subscription quota read (no model call); readings reach the panel
  // through the Rust store's subscription-quota:changed event.
  if (pathname === '/api/subscription-quota/refresh' && request.method === 'POST') {
    return jsonResponse(await refreshSubscriptionQuota());
  }

  if (pathname === '/api/session/compact' && request.method === 'POST') {
    const result = await getSessionEngine().compactContext();
    return operationResponse(result);
  }

  if (pathname === '/chat/rewind' && request.method === 'POST') {
    const body = await parseJsonObject(request);
    const userMessageId = typeof body.userMessageId === 'string' ? body.userMessageId : '';
    if (!userMessageId) {
      return jsonResponse({ success: false, error: 'Missing userMessageId' }, 400);
    }
    const result = await getSessionEngine().rewindToUserMessage(userMessageId);
    return operationResponse(result);
  }

  if ((pathname === '/chat/retry' || pathname === '/chat/external-retry') && request.method === 'POST') {
    const body = await parseJsonObject(request);
    const userMessageId = typeof body.userMessageId === 'string' ? body.userMessageId : '';
    if (!userMessageId) {
      return jsonResponse({ success: false, error: 'Missing userMessageId' }, 400);
    }
    // These are the same per-send choices as /chat/send. The engine still
    // owns input recovery, Session identity, permissions, rewind and admission.
    if ((body.model !== undefined && typeof body.model !== 'string')
      || (body.reasoningEffort !== undefined && typeof body.reasoningEffort !== 'string')) {
      return jsonResponse({ success: false, error: 'Retry model and reasoningEffort must be strings.' }, 400);
    }
    const result = await getSessionEngine().retryUserMessage(userMessageId, {
      model: body.model as string | undefined,
      reasoningEffort: body.reasoningEffort as string | undefined,
    });
    return operationResponse(result);
  }

  if (pathname === '/sessions/fork' && request.method === 'GET') {
    const targetId = new URL(request.url).searchParams.get('targetSessionId') ?? '';
    const target = getSessionMetadata(targetId);
    const sourceId = getSessionEngine().getCurrentSessionContext().sessionId;
    if (!target || target.forkOrigin?.sessionId !== sourceId) return jsonResponse({ success: false, pending: true });
    if (target.materializationState) return jsonResponse({ success: false, pending: true });
    return jsonResponse({ success: true, newSessionId: target.id, agentDir: target.agentDir, title: target.title });
  }

  if (pathname === '/sessions/fork' && request.method === 'POST') {
    const body = await parseJsonObject(request);
    const messageId = typeof body.messageId === 'string' ? body.messageId : '';
    const targetSessionId = typeof body.targetSessionId === 'string' ? body.targetSessionId : undefined;
    if (!messageId) {
      return jsonResponse({ success: false, error: 'Missing messageId' }, 400);
    }
    if (targetSessionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetSessionId)) {
      return jsonResponse({ success: false, error: 'Invalid targetSessionId' }, 400);
    }
    const result = await getSessionEngine().forkAtAssistantMessage(messageId, { targetSessionId });
    return operationResponse(result);
  }

  if (pathname === '/api/session/new-conversation' && request.method === 'POST') {
    try {
      const body = await parseJsonObject(request);
      const targetSessionId = typeof body.targetSessionId === 'string' ? body.targetSessionId : '';
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetSessionId)) {
        return jsonResponse({ success: false, error: 'Missing or invalid targetSessionId' }, 400);
      }
      const sourceSessionId = typeof body.sourceSessionId === 'string' ? body.sourceSessionId : '';
      if (!sourceSessionId || typeof body.channelBound !== 'boolean') {
        return jsonResponse({ success: false, error: 'Missing Session transition admission' }, 400);
      }
      const migrationOptions: {
        sourceSessionId: string;
        channelBound: boolean;
        targetSessionId: string;
        metadataBirthPending: boolean;
        metadataIndexed?: boolean;
      } = {
        sourceSessionId,
        channelBound: body.channelBound,
        targetSessionId,
        metadataBirthPending: body.metadataBirthPending === true,
      };
      if (typeof body.metadataIndexed === 'boolean') {
        migrationOptions.metadataIndexed = body.metadataIndexed;
      }
      const finishActivityRebind = beginSessionActivityRebind(
        request.headers.get('x-agenteam-session-activity-token'),
        body.nextActivityToken,
      );
      if (!finishActivityRebind) {
        return jsonResponse({
          success: false,
          sourceUnchanged: true,
          error: 'Session activity binding was not admitted',
        }, 409);
      }
      let outcome: Parameters<typeof finishActivityRebind>[0] = 'uncertain';
      try {
        const result = await getSessionEngine().transitionDesktopSession(
          deps.workspacePath,
          migrationOptions,
        );
        if (!result.success) {
          if (result.sourceUnchanged) outcome = 'unchanged';
          return jsonResponse(result, result.sourceUnchanged ? 409 : 500);
        }
        if (result.sessionId !== targetSessionId) {
          return jsonResponse({ success: false, error: 'Runtime adopted an unexpected Session identity' }, 500);
        }
        outcome = 'committed';
        return jsonResponse({ sessionId: result.sessionId });
      } finally {
        finishActivityRebind(outcome);
      }
    } catch (error) {
      console.error('[session/new-conversation] Error:', error);
      return jsonResponse(
        { success: false, error: error instanceof Error ? error.message : 'Reset error' },
        500,
      );
    }
  }

  return null;
}
