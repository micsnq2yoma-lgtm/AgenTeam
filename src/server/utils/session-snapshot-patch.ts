import type { SessionMetadata } from '../types/session';
import {
  getDefaultRuntimePermissionMode,
  type RuntimeSource,
  type RuntimeType,
} from '../../shared/types/runtime';
import { isPermissionModeForRuntimeIdentity } from '../../shared/providerExecution';
import { isConcreteProviderRoute } from '../../shared/providerRoute';

type SessionSnapshotPatchKey =
  | 'runtime'
  | 'runtimeSource'
  | 'model'
  | 'reasoningEffort'
  | 'permissionMode'
  | 'mcpEnabledServers'
  | 'enabledPluginIds'
  | 'enabledOfficialToolIds'
  | 'pluginOverrides'
  | 'knowledgeBaseIds'
  | 'providerId'
  | 'providerRoute'
  | 'providerExecutionIdentity'
  | 'providerEnvJson'
  | 'activeTarget';

export type SessionSnapshotPatchPayload = {
  [K in SessionSnapshotPatchKey]?: SessionMetadata[K] | null;
};

const SNAPSHOT_KEYS = [
  'runtime',
  'runtimeSource',
  'model',
  'reasoningEffort',
  'permissionMode',
  'mcpEnabledServers',
  'enabledPluginIds',
  'enabledOfficialToolIds',
  'pluginOverrides',
  'knowledgeBaseIds',
  'providerId',
  'providerRoute',
  'providerExecutionIdentity',
  'providerEnvJson',
  'activeTarget',
] as const satisfies ReadonlyArray<keyof SessionSnapshotPatchPayload>;

const BASELINE_KEYS = [
  ...SNAPSHOT_KEYS,
] as const satisfies ReadonlyArray<keyof SessionMetadata>;

type SnapshotUpdate = Partial<Pick<SessionMetadata, (typeof BASELINE_KEYS)[number] | 'configSnapshotAt'>>;

function copyPresentSnapshotFields(source: Partial<SessionMetadata> | undefined): SnapshotUpdate {
  const copied: SnapshotUpdate = {};
  if (!source) return copied;
  for (const key of BASELINE_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      (copied as Record<string, unknown>)[key] = Array.isArray(value) ? [...value] : value;
    }
  }
  return copied;
}

function hasOwnSnapshotPayloadKey<K extends keyof SessionSnapshotPatchPayload>(
  payload: SessionSnapshotPatchPayload,
  key: K,
): boolean {
  return Object.prototype.hasOwnProperty.call(payload, key);
}

function normalizeProviderId(value: SessionMetadata['providerId'] | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function providerIdBeforePatch(args: {
  existing: SessionMetadata;
  baseSnapshot?: Partial<SessionMetadata>;
}): string | undefined {
  if (args.existing.providerId !== undefined) {
    return normalizeProviderId(args.existing.providerId);
  }
  return normalizeProviderId(args.baseSnapshot?.providerId);
}

/**
 * Build the metadata update for PATCH /sessions/:id config-snapshot fields.
 *
 * Important ownership rule: the first desktop config edit promotes a legacy
 * session into a self-owned session. That promotion must freeze a complete
 * baseline before applying the explicit patch; otherwise a model-only patch
 * creates `model + configSnapshotAt` and silently drops permission/provider.
 */
export function buildSessionSnapshotPatchUpdates(args: {
  existing: SessionMetadata;
  payload: SessionSnapshotPatchPayload;
  baseSnapshot?: Partial<SessionMetadata>;
  nowIso: string;
}): SnapshotUpdate {
  const explicit: SnapshotUpdate = {};
  let wroteSnapshotField = false;

  for (const key of SNAPSHOT_KEYS) {
    if (!hasOwnSnapshotPayloadKey(args.payload, key)) continue;
    const value = args.payload[key];
    (explicit as Record<string, unknown>)[key] = value === null
      ? key === 'knowledgeBaseIds' ? [] : undefined
      : value;
    wroteSnapshotField = true;
  }

  if (hasOwnSnapshotPayloadKey(args.payload, 'providerRoute')) {
    const route = args.payload.providerRoute;
    if (isConcreteProviderRoute(route)) {
      explicit.providerId = route.providerId;
      explicit.model = route.model;
      explicit.providerExecutionIdentity = undefined;
      explicit.providerEnvJson = undefined;
    } else if (route === null) {
      explicit.providerId = undefined;
      explicit.providerEnvJson = undefined;
    }
  }

  if (hasOwnSnapshotPayloadKey(args.payload, 'providerExecutionIdentity')) {
    const identity = args.payload.providerExecutionIdentity;
    if (identity) {
      explicit.providerId = identity.providerId;
      explicit.model = identity.model;
      explicit.providerRoute = undefined;
      explicit.providerEnvJson = undefined;
    }
  }

  if (
    hasOwnSnapshotPayloadKey(args.payload, 'providerId') &&
    !hasOwnSnapshotPayloadKey(args.payload, 'providerEnvJson') &&
    normalizeProviderId(args.payload.providerId) !== providerIdBeforePatch(args)
  ) {
    explicit.providerEnvJson = undefined;
    if (!hasOwnSnapshotPayloadKey(args.payload, 'providerRoute')) {
      explicit.providerRoute = undefined;
    }
    wroteSnapshotField = true;
  }

  if (!wroteSnapshotField) return {};

  if (args.existing.configSnapshotAt) {
    return {
      ...explicit,
      configSnapshotAt: args.nowIso,
    };
  }

  const baseline = {
    ...copyPresentSnapshotFields(args.baseSnapshot),
    ...copyPresentSnapshotFields(args.existing),
  };
  // A legacy Session never inherited library access from the current Agent.
  if (args.existing.knowledgeBaseIds === undefined) delete baseline.knowledgeBaseIds;
  const runtime = (baseline.runtime ?? args.baseSnapshot?.runtime ?? args.existing.runtime ?? 'builtin') as RuntimeType;
  baseline.runtime ??= runtime;
  baseline.permissionMode ??= getDefaultRuntimePermissionMode(runtime);
  baseline.reasoningEffort ??= 'default';

  return {
    ...baseline,
    ...explicit,
    configSnapshotAt: args.nowIso,
  };
}

const ALLOWED_PATCH_RUNTIMES = new Set<string>([
  'builtin',
  'claude-code',
  'codex',
  'antigravity',
]);

const ALLOWED_PATCH_RUNTIME_SOURCES = new Set<string>([
  'system-cli',
  'managed-provider',
]);

/**
 * Validate `runtime` and `runtimeSource` fields on PATCH /sessions/:id against
 * canonical whitelists. Returns 400-ready error on invalid values.
 */
export function validateSessionRuntimeFieldsForPatch(
  payload: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  const hasRuntime = Object.prototype.hasOwnProperty.call(payload, 'runtime');
  const hasRuntimeSource = Object.prototype.hasOwnProperty.call(payload, 'runtimeSource');

  let normalizedRuntime: string | null | undefined;
  if (hasRuntime) {
    const raw = payload.runtime;
    if (raw === null || raw === undefined) {
      normalizedRuntime = raw;
    } else if (typeof raw === 'string' && ALLOWED_PATCH_RUNTIMES.has(raw.trim())) {
      normalizedRuntime = raw.trim();
      payload.runtime = normalizedRuntime;
    } else {
      return {
        ok: false,
        error: `Invalid runtime '${String(raw)}'.`,
      };
    }
  }

  if (hasRuntimeSource) {
    const rawSource = payload.runtimeSource;
    if (rawSource === null || rawSource === undefined) {
      // valid clear / omitted
    } else if (typeof rawSource === 'string' && ALLOWED_PATCH_RUNTIME_SOURCES.has(rawSource.trim())) {
      const trimmedSource = rawSource.trim();
      if (normalizedRuntime === 'builtin') {
        return {
          ok: false,
          error: `Invalid runtimeSource '${trimmedSource}' for builtin runtime.`,
        };
      }
      payload.runtimeSource = trimmedSource;
    } else {
      return {
        ok: false,
        error: `Invalid runtimeSource '${String(rawSource)}'.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Validate `payload.permissionMode` against the post-patch effective runtime
 * identity (`payload.runtime` / `payload.activeTarget` take precedence over
 * `existing` / `baseSnapshot`) so cross-runtime `target + permissionMode`
 * patches are validated against their destination runtime.
 */
export function validateSessionPermissionModeForPatch(args: {
  existing: SessionMetadata;
  payload: SessionSnapshotPatchPayload;
  baseSnapshot?: Partial<SessionMetadata>;
}): { ok: true; permissionMode?: string } | { ok: false; error: string } {
  if (typeof args.payload.permissionMode !== 'string') {
    return { ok: true };
  }
  const requestedPermissionMode = args.payload.permissionMode.trim();
  const targetExecutor = args.payload.activeTarget?.executor;
  const targetDerivedRuntime: RuntimeType | undefined =
    targetExecutor === 'agy-acp'
      ? 'antigravity'
      : targetExecutor === 'claude-code'
        ? 'claude-code'
        : targetExecutor === 'system-codex' || targetExecutor === 'managed-codex'
          ? 'codex'
          : targetExecutor === 'claude-sdk'
            ? 'builtin'
            : undefined;
  const targetDerivedRuntimeSource: RuntimeSource | undefined =
    targetExecutor === 'managed-codex'
      ? 'managed-provider'
      : targetExecutor === 'agy-acp' || targetExecutor === 'claude-code' || targetExecutor === 'system-codex'
        ? 'system-cli'
        : undefined;

  const permissionRuntime = (
    (typeof args.payload.runtime === 'string' && args.payload.runtime.trim()
      ? args.payload.runtime.trim()
      : undefined) ??
    targetDerivedRuntime ??
    args.existing.runtime ??
    args.baseSnapshot?.runtime ??
    'builtin'
  ) as RuntimeType;

  const permissionRuntimeSource: RuntimeSource | undefined =
    permissionRuntime === 'builtin'
      ? undefined
      : args.payload.runtimeSource === null
        ? targetDerivedRuntimeSource
        : (args.payload.runtimeSource ??
            targetDerivedRuntimeSource ??
            args.payload.providerExecutionIdentity?.runtimeSource ??
            args.existing.runtimeSource ??
            args.existing.providerExecutionIdentity?.runtimeSource ??
            args.baseSnapshot?.runtimeSource);

  if (
    !isPermissionModeForRuntimeIdentity(
      requestedPermissionMode,
      permissionRuntime,
      permissionRuntimeSource,
    )
  ) {
    return {
      ok: false,
      error: `Invalid permissionMode '${args.payload.permissionMode}' for ${permissionRuntimeSource ?? permissionRuntime}.`,
    };
  }
  return { ok: true, permissionMode: requestedPermissionMode };
}
