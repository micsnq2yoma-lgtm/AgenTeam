export interface InteractiveRequest {
    sessionId?: string | null;
    generation?: number;
    turnId?: string;
    requestId: string;
}

export function desktopRequestId(kind: string, request: InteractiveRequest): string {
  return JSON.stringify([kind, request.sessionId, request.generation, request.turnId, request.requestId]);
}

export function pendingDesktopRequestIds(sessionId: string, requests: Array<{ type: string; data: unknown }>): string[] {
  return requests.flatMap(({ type, data }) => {
    const kind = type === 'permission:request' ? 'permission'
      : type === 'ask-user-question:request' ? 'question'
      : type === 'exit-plan-mode:request' ? 'plan' : null;
    if (!kind || !data || typeof data !== 'object') return [];
    const request = data as Partial<InteractiveRequest>;
    if (typeof request.requestId !== 'string' || !request.requestId || (request.sessionId && request.sessionId !== sessionId)) return [];
    return [desktopRequestId(kind, { sessionId, requestId: request.requestId,
      generation: request.generation, turnId: request.turnId })];
  });
}
