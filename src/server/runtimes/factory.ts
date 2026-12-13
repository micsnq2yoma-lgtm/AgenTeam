// RuntimeFactory — creates and caches AgentRuntime instances (v0.1.59)

import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../shared/executionTarget';
import type { ExternalRuntimeId } from '../../shared/integrated-runtimes/identity';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import type { AgentRuntime } from './types';
import { ClaudeCodeRuntime } from './claude-code';
import { AntigravityRuntime } from './antigravity';
import { CodexRuntime } from './codex';
import { admitModelAccess, admitModelTurn, modelEgressHostsForRuntime } from '../model-turn-admission';

// ─── Runtime registry ───

const runtimes: Partial<Record<RuntimeType, AgentRuntime>> = {};

// Runtime types that have actual implementations
const SUPPORTED_AGENT_RUNTIMES = new Set<RuntimeType>(['claude-code', 'codex', 'antigravity']);

function canonicalProviderIdForExternalRuntime(type: ExternalRuntimeId): string {
  switch (type) {
    case 'claude-code':
      return CLAUDE_CODE_CLI_PROVIDER_ID;
    case 'codex':
      return SYSTEM_CODEX_PROVIDER_ID;
    case 'antigravity':
      return ANTIGRAVITY_CLI_PROVIDER_ID;
  }
}

/**
 * Restricted-mode admission for every external runtime in one place (design: proxy_config.md).
 * A session start needs the host's egress verdict; each turn additionally needs fresh evidence and,
 * where the provider's edge supports it, a matching edge-observed IP. Both are no-ops when no
 * restriction is configured.
 */
function withModelAdmission(runtime: AgentRuntime, type: ExternalRuntimeId): AgentRuntime {
  return new Proxy(runtime, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (prop === 'startSession') {
        return async (...args: unknown[]) => {
          await admitModelAccess();
          return method.apply(target, args);
        };
      }
      if (prop === 'sendMessage') {
        return async (...args: unknown[]) => {
          await admitModelTurn({
            hosts: modelEgressHostsForRuntime(type),
            runtimeId: type,
            providerId: canonicalProviderIdForExternalRuntime(type),
          });
          return method.apply(target, args);
        };
      }
      return method.bind(target);
    },
  });
}

function ensureRuntime(type: RuntimeType): AgentRuntime {
  if (!runtimes[type]) {
    let instance: AgentRuntime;
    let externalType: ExternalRuntimeId;
    switch (type) {
      case 'claude-code':
        instance = new ClaudeCodeRuntime();
        externalType = 'claude-code';
        break;
      case 'antigravity':
        instance = new AntigravityRuntime();
        externalType = 'antigravity';
        break;
      case 'codex':
        instance = new CodexRuntime();
        externalType = 'codex';
        break;
      default:
        throw new Error(`Runtime "${type}" is not yet supported. Available: ${[...SUPPORTED_AGENT_RUNTIMES].join(', ')}`);
    }
    runtimes[type] = withModelAdmission(instance, externalType);
  }
  return runtimes[type]!;
}

/**
 * Check if a runtime type has an actual implementation (not just type definition)
 */
export function isRuntimeSupported(type: RuntimeType): boolean {
  return type === 'builtin' || SUPPORTED_AGENT_RUNTIMES.has(type);
}

/**
 * Get a runtime instance by type.
 * 'builtin' is not handled here — it uses the existing agent-session.ts path.
 */
export function getExternalRuntime(type: RuntimeType): AgentRuntime {
  if (type === 'builtin') {
    throw new Error('builtin runtime does not use AgentRuntime interface — use existing agent-session.ts path');
  }
  return ensureRuntime(type);
}

/**
 * External CLI classification (Claude Code / Codex / Antigravity).
 * This does not imply SDK ownership: builtin-only operations must check
 * `type === 'builtin'` explicitly.
 */
export function isExternalRuntime(type: RuntimeType | undefined): boolean {
  return type === 'claude-code' || type === 'codex' || type === 'antigravity';
}

/**
 * Get the current runtime type from environment or default to 'builtin'
 */
export function getCurrentRuntimeType(): RuntimeType {
  const env = process.env.AGENTEAM_RUNTIME;
  if (env === 'claude-code' || env === 'codex' || env === 'antigravity') return env;
  return 'builtin';
}

/**
 * Get the current runtime source from environment.
 *
 * Missing source on existing external runtime sessions is intentionally
 * interpreted as system-cli for backward compatibility.
 */
export function getCurrentRuntimeSource(): RuntimeSource | undefined {
  if (!isExternalRuntime(getCurrentRuntimeType())) return undefined;
  return getCurrentRuntimeType() === 'codex' && process.env.AGENTEAM_RUNTIME_SOURCE === 'managed-provider'
    ? 'managed-provider'
    : 'system-cli';
}
