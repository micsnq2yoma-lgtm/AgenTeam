/**
 * Shared OpenClaw IM channel driver package sniffer (ISS-003 PR-4).
 *
 * Historically `agenteam plugin install/remove` managed OpenClaw npm-packaged IM
 * channel adapters (`@openclaw/*`, `openclaw-*`, `qqbot`, etc.). Those commands
 * now live under `agenteam im-driver`, while `agenteam plugin` is the unified
 * plugin primary command. This helper preserves 100% backward compatibility by
 * detecting IM channel driver specs when invoked via `agenteam plugin`.
 */

const EXACT_IM_DRIVER_PACKAGES = new Set([
  'qqbot',
  '@sliverp/qqbot',
  'feishu',
  'wechat',
  'weixin',
]);

export const IM_DRIVER_MIGRATION_HINT =
  '兼容提示：已自动按 IM 渠道驱动路由至 `agenteam im-driver`（后续建议直接使用 `agenteam im-driver list|install|update|remove`）。';

/**
 * Strip an optional trailing npm version/tag specifier (e.g. `@scope/pkg@1.2.3`
 * -> `@scope/pkg`, `openclaw-weixin@latest` -> `openclaw-weixin`) without
 * stripping the leading scope `@`.
 */
function stripNpmVersionTag(spec: string): string {
  const trimmed = spec.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('@')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx === -1) return trimmed;
    const atIdx = trimmed.indexOf('@', slashIdx + 1);
    return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
  }
  const atIdx = trimmed.indexOf('@');
  return atIdx === -1 ? trimmed : trimmed.slice(0, atIdx);
}

/**
 * Returns `true` when `raw` clearly refers to an OpenClaw IM channel driver npm
 * package or plugin ID rather than a GitHub repository, local path, URL, or
 * unified plugin ID (`skill:*`, `mcp:*`, `plugin:*`, `tool:*`, `agenteam`, etc.).
 */
export function isOpenClawImDriverSpec(raw: string | undefined | null): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  // Never treat URLs, local paths, npx commands, or prefixed unified plugin IDs as IM drivers.
  if (
    /^(https?:\/\/|file:\/\/|\.{1,2}[\\/]|[\\/]|[a-zA-Z]:[\\/]|npx\s+)/i.test(trimmed)
    || /^(skill|mcp|plugin|tool):/i.test(trimmed)
  ) {
    return false;
  }

  const normalized = stripNpmVersionTag(trimmed).toLowerCase();
  if (!normalized) return false;

  // Scoped OpenClaw packages: `@openclaw/*`, `@tencent-weixin/openclaw-*`, `@myagents/openclaw-*`, `@agenteam/openclaw-*`
  if (normalized.startsWith('@openclaw/')) return true;
  if (/^@[a-z0-9._-]+\/openclaw-[a-z0-9._-]+$/i.test(normalized)) return true;

  // Unscoped OpenClaw packages or plugin IDs: `openclaw-weixin`, `openclaw-lark`, etc.
  if (/^openclaw-[a-z0-9._-]+$/i.test(normalized)) return true;

  // Known standalone OpenClaw IM driver packages / IDs
  if (EXACT_IM_DRIVER_PACKAGES.has(normalized)) return true;

  return false;
}
