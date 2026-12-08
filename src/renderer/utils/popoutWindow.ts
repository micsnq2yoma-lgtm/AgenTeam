import { invoke } from '@tauri-apps/api/core';

import { isTauriEnvironment } from '@/utils/browserMock';

export const EVENT_FOCUS_MAIN_SESSION = 'session-popout:focus-main';
export const EVENT_POPOUT_STATE_CHANGED = 'session-popout:state-changed';

export interface PopoutWindowParams {
  sessionId: string;
  projectId?: string;
  agentDir?: string;
}

export interface OpenSessionWindowRequest {
  sessionId: string;
  projectId?: string;
  agentDir?: string;
  title?: string;
  x?: number;
  y?: number;
}

export interface OpenSessionWindowResult {
  label: string;
  reused: boolean;
}

export interface FocusMainSessionPayload {
  sessionId: string;
  projectId?: string;
  agentDir?: string;
}

export interface PopoutStateChangedPayload {
  sessionIds: string[];
}

export function parsePopoutWindowParams(search: string): PopoutWindowParams | null {
  const query = new URLSearchParams(search);
  const flag = query.get('popout');
  if (flag !== '1' && flag !== 'true') {
    return null;
  }

  const sessionId = query.get('sessionId')?.trim();
  if (!sessionId) {
    return null;
  }

  const projectId = query.get('projectId')?.trim() || undefined;
  const agentDir = query.get('agentDir')?.trim() || undefined;

  return {
    sessionId,
    ...(projectId ? { projectId } : {}),
    ...(agentDir ? { agentDir } : {}),
  };
}

export function buildPopoutTabId(sessionId: string, windowLabel?: string): string {
  const trimmedLabel = windowLabel?.trim();
  if (trimmedLabel && trimmedLabel.startsWith('chat-popout-')) {
    return trimmedLabel;
  }
  return `chat-popout-${sessionId.trim()}`;
}

export async function openSessionPopoutWindow(
  request: OpenSessionWindowRequest,
): Promise<OpenSessionWindowResult | null> {
  if (!isTauriEnvironment()) {
    return null;
  }
  const sessionId = request.sessionId.trim();
  if (!sessionId) {
    return null;
  }
  return invoke<OpenSessionWindowResult>('cmd_open_session_window', {
    sessionId,
    projectId: request.projectId ?? null,
    agentDir: request.agentDir ?? null,
    title: request.title ?? null,
    x: typeof request.x === 'number' && Number.isFinite(request.x) ? request.x : null,
    y: typeof request.y === 'number' && Number.isFinite(request.y) ? request.y : null,
  });
}

export async function focusMainSessionWindow(
  payload: FocusMainSessionPayload,
): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  const sessionId = payload.sessionId.trim();
  if (!sessionId) {
    return;
  }
  await invoke('cmd_focus_main_session', {
    sessionId,
    projectId: payload.projectId ?? null,
    agentDir: payload.agentDir ?? null,
  });
}

export async function listPopoutSessionIds(): Promise<string[]> {
  if (!isTauriEnvironment()) {
    return [];
  }
  try {
    return await invoke<string[]>('cmd_list_popout_sessions');
  } catch {
    return [];
  }
}
