import type { HubAccountStatus, HubIdentity } from '@/config/services/hubAccountService';

/** 13812345678 → 138****5678; alice@example.com → a***@example.com. */
export function maskIdentity(identity: HubIdentity): string {
  const value = identity.value;
  if (identity.kind === 'phone') {
    const digits = value.replace(/^\+86/, '');
    return digits.length >= 7 ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : digits;
  }
  const at = value.indexOf('@');
  if (at <= 0) return value;
  return `${value[0]}***${value.slice(at)}`;
}

/** Display name, else a masked phone/email, else `fallback`. */
export function accountDisplayName(status: HubAccountStatus | null, fallback: string): string {
  if (!status) return fallback;
  const name = status.displayName?.trim();
  if (name) return name;
  const identity = status.identities[0];
  return identity ? maskIdentity(identity) : fallback;
}

/** One character for the avatar placeholder. */
export function accountInitial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?';
}
