import {
  executorKindFromLegacyRuntime, legacyMetadataFromExecutionTarget, legacyRuntimeForExecutor,
  nativeThreadMapFromLegacyMetadata, parseNativeThreadMap, type NativeThreadMap,
} from '../../shared/executionTarget';
import { resolvePersistedRuntimeBinding } from '../../shared/integrated-runtimes/identity';
import type { SessionMetadata } from '../types/session';

// Called on the live transcript or inside the index lock. A selector's earlier
// read may predate the native handshake, so merge against the current row here.
export function nativeBindingPatch(current: SessionMetadata, patch: Partial<SessionMetadata>): Partial<SessionMetadata> {
  const next = { ...patch };
  if (next.sdkSessionId === undefined) delete next.sdkSessionId;
  if (next.runtimeSessionId === undefined) delete next.runtimeSessionId;
  if (next.nativeSessions === undefined) delete next.nativeSessions;
  if (!next.activeTarget && !next.nativeSessions && next.sdkSessionId === undefined && next.runtimeSessionId === undefined) {
    return next;
  }
  if (current.runtimeBindingCompatibility) return next;

  const owner = current.activeTarget?.executor ?? executorKindFromLegacyRuntime(current);
  const map: NativeThreadMap = { ...current.nativeSessions };
  // Older writers rotated the flat ID only. Keep an existing cursor's sync
  // watermark when the ID agrees, otherwise use the actual resume pointer.
  const legacy = nativeThreadMapFromLegacyMetadata({
    ...current, ...legacyRuntimeForExecutor(owner), providerId: undefined,
  })[owner];
  if (legacy && map[owner]?.nativeSessionId !== legacy.nativeSessionId) map[owner] = legacy;
  if (owner !== 'claude-sdk' && current.sdkSessionId && !map['claude-sdk']) {
    Object.assign(map, nativeThreadMapFromLegacyMetadata({ ...current, runtime: 'builtin', providerId: undefined }));
  }
  Object.assign(map, parseNativeThreadMap(next.nativeSessions));

  // session_init can arrive after an in-place switch. The writer's runtime
  // identifies its own cursor, never a request to change the active target.
  const writer = next.sdkSessionId !== undefined ? 'claude-sdk'
    : next.runtimeSessionId !== undefined && next.runtime ? executorKindFromLegacyRuntime(next) : owner;
  const key = writer === 'claude-sdk' ? 'sdkSessionId' : 'runtimeSessionId';
  const id = next[key];
  if (id === '') {
    // Explicit stale-thread reset. Undefined in an ordinary patch is omission.
    delete map[writer];
  } else if (id && id !== map[writer]?.nativeSessionId) {
    map[writer] = {
      nativeSessionId: id,
      updatedAt: new Date().toISOString(),
      lastSyncedTurnSeq: next.turnSeq ?? current.turnSeq ?? current.stats?.messageCount ?? 0,
    };
  }
  if (writer !== owner) {
    delete next[key];
    delete next.runtime;
    delete next.runtimeSource;
  }

  const target = next.activeTarget;
  if (target) {
    const projection = legacyMetadataFromExecutionTarget(target, map);
    const resolution = resolvePersistedRuntimeBinding(projection);
    if (resolution.status === 'resolved') {
      next.runtimeBinding = resolution.binding;
      next.runtimeBindingCompatibility = undefined;
    }
    next.sdkSessionId = projection.sdkSessionId;
    next.runtimeSessionId = projection.runtimeSessionId;
  } else if (next.nativeSessions && map[owner]) {
    next[owner === 'claude-sdk' ? 'sdkSessionId' : 'runtimeSessionId'] = map[owner].nativeSessionId;
  }
  next.nativeSessions = map;
  return next;
}
