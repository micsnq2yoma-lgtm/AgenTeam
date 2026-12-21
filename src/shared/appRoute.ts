export interface TaskCommentAppRoute {
  version: 1;
  name: 'task.comment';
  params: {
    taskId: string;
    commentId: string;
  };
}

export interface SessionMessageAppRoute {
  version: 1;
  name: 'session.message';
  params: {
    sessionId: string;
    messageId: string;
  };
}

export type AppRoute = TaskCommentAppRoute | SessionMessageAppRoute;

export interface PendingAppRoute {
  generation: number;
  route: AppRoute;
}

const APP_ROUTE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function isAppRouteId(value: string): boolean {
  return APP_ROUTE_ID.test(value);
}

export function createTaskCommentAppRoute(taskId: string, commentId: string): TaskCommentAppRoute {
  if (!isAppRouteId(taskId) || !isAppRouteId(commentId)) {
    throw new Error('App route contains an invalid identifier');
  }
  return {
    version: 1,
    name: 'task.comment',
    params: { taskId, commentId },
  };
}

export function createSessionMessageAppRoute(sessionId: string, messageId: string): SessionMessageAppRoute {
  if (!isAppRouteId(sessionId) || !isAppRouteId(messageId)) {
    throw new Error('App route contains an invalid identifier');
  }
  return {
    version: 1,
    name: 'session.message',
    params: { sessionId, messageId },
  };
}

export function serializeAppRoute(route: AppRoute): string {
  if (route.version !== 1) {
    throw new Error('Unsupported app route');
  }
  if (route.name === 'task.comment') {
    if (!isAppRouteId(route.params.taskId) || !isAppRouteId(route.params.commentId)) {
      throw new Error('Unsupported app route');
    }
    return `agenteam://open/v1/tasks/${encodeURIComponent(route.params.taskId)}/comments/${encodeURIComponent(route.params.commentId)}`;
  }
  if (route.name === 'session.message') {
    if (!isAppRouteId(route.params.sessionId) || !isAppRouteId(route.params.messageId)) {
      throw new Error('Unsupported app route');
    }
    return `agenteam://open/v1/sessions/${encodeURIComponent(route.params.sessionId)}/messages/${encodeURIComponent(route.params.messageId)}`;
  }
  throw new Error('Unsupported app route');
}

export function parseAppRouteUrl(raw: string): AppRoute | null {
  const value = raw.trim();
  if (!value || value.includes('?') || value.includes('#') || value.includes('\\')) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'agenteam:'
    || url.hostname !== 'open'
    || url.port
    || url.username
    || url.password
  ) {
    return null;
  }
  // URL parsers normalize dot segments before exposing pathname. Require the
  // source path to survive intact so unregistered segments cannot disappear.
  const sourcePath = /^[a-z][a-z\d+.-]*:\/\/[^/]*(\/.*)$/i.exec(value)?.[1];
  if (sourcePath !== url.pathname) return null;
  const segments = url.pathname.split('/').slice(1);
  if (segments.length !== 5 || segments[0] !== 'v1') return null;
  try {
    const parentId = decodeURIComponent(segments[2]);
    const childId = decodeURIComponent(segments[4]);
    if (!isAppRouteId(parentId) || !isAppRouteId(childId)) return null;
    if (segments[1] === 'tasks' && segments[3] === 'comments') {
      return createTaskCommentAppRoute(parentId, childId);
    }
    if (segments[1] === 'sessions' && segments[3] === 'messages') {
      return createSessionMessageAppRoute(parentId, childId);
    }
    return null;
  } catch {
    return null;
  }
}
