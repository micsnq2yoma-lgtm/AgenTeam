import { invoke } from '@tauri-apps/api/core';

/**
 * AgenTeam Hub account. Rust owns the credentials (keychain) and every Hub
 * request; the Renderer only drives login and reads this status — it never
 * sees a token. Contract: AgenTeam-Protocol hub-api/auth.openapi.yaml.
 */
export type HubAccountState = 'signedOut' | 'signedIn' | 'needsRelogin';
export type HubLoginKind = 'sms' | 'email';

export interface HubIdentity {
  kind: string;
  value: string;
}

export interface HubAccountStatus {
  baseUrl: string | null;
  state: HubAccountState;
  userId: string | null;
  deviceId: string | null;
  identities: HubIdentity[];
}

export interface HubCodeSent {
  cooldownSeconds: number;
  expiresInSeconds: number;
}

/** `code` is a local code or the Hub's stable error code (e.g. invalid_code). */
export interface HubAccountError {
  code: string;
  message: string;
  retryAfterSeconds?: number | null;
}

export const HUB_ACCOUNT_CHANGED_EVENT = 'hub-account:changed';

export function isHubAccountError(value: unknown): value is HubAccountError {
  return typeof value === 'object' && value !== null && typeof (value as HubAccountError).code === 'string';
}

export const getHubAccountStatus = () => invoke<HubAccountStatus>('cmd_hub_account_status');

export const setHubBaseUrl = (baseUrl: string | null) =>
  invoke<HubAccountStatus>('cmd_hub_set_base_url', { baseUrl });

export const sendHubCode = (kind: HubLoginKind, identifier: string) =>
  invoke<HubCodeSent>('cmd_hub_send_code', { kind, identifier });

export const verifyHubCode = (kind: HubLoginKind, identifier: string, code: string) =>
  invoke<HubAccountStatus>('cmd_hub_verify_code', { kind, identifier, code });

export const logoutHub = () => invoke<HubAccountStatus>('cmd_hub_logout');

// ------------------------------------------------------------- team Skills

export type HubSkillStatus = 'installed' | 'updateAvailable' | 'notInstalled' | 'conflict' | 'notInCatalog';

export interface HubSkill {
  name: string;
  description: string;
  /** required | recommended | optional (empty for Skills no longer in the catalog). */
  policy: string;
  currentVersion: string | null;
  installedVersion: string | null;
  status: HubSkillStatus;
  /** Last install error code for this Skill, if any. */
  error: string | null;
}

export interface HubSkillsState {
  /** False when the app has no pinned signing key: nothing can be installed. */
  trustedKeys: boolean;
  checkedAt: number | null;
  skills: HubSkill[];
  lastError: HubAccountError | null;
}

export const HUB_SKILLS_CHANGED_EVENT = 'hub-skills:changed';

export const getHubSkillsState = () => invoke<HubSkillsState>('cmd_hub_skills_state');

export const syncHubSkills = () => invoke<HubSkillsState>('cmd_hub_skills_sync');

export const installHubSkill = (name: string) => invoke<HubSkillsState>('cmd_hub_skill_install', { name });
