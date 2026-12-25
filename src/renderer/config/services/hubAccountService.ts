import { invoke } from '@tauri-apps/api/core';

/**
 * The AgenTeam account, served by the official AgenTeam Hub. Rust owns the
 * credentials (keychain), the fixed Hub URL and every Hub request; the Renderer
 * only drives login and reads this status — it never sees a token.
 * Contract: AgenTeam-Protocol hub-api/auth.openapi.yaml.
 */
export type HubAccountState = 'signedOut' | 'signedIn' | 'needsRelogin';
export type HubLoginKind = 'sms' | 'email';

export interface HubIdentity {
  kind: string;
  value: string;
}

export type HubOrgIconMode = 'none' | 'preset' | 'uploaded';
export type HubOrgIconContentType = 'image/png' | 'image/webp';
export type HubOrgIconPreset =
  | 'agenteam'
  | 'building'
  | 'hospital'
  | 'flask'
  | 'graduation'
  | 'briefcase'
  | 'shield'
  | 'globe'
  | 'cpu'
  | 'stethoscope'
  | 'sparkles';

export interface HubTeamView {
  id: string;
  slug: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
  joinedAt: string;
  iconMode?: HubOrgIconMode | null;
  iconPreset?: string | null;
  iconSha256?: string | null;
  iconContentType?: HubOrgIconContentType | null;
}

export interface HubSpeechQuotaSummary {
  enabled: boolean;
  dailyMinutes: number;
  monthlyMinutes: number;
}

export interface HubAccountStatus {
  baseUrl: string | null;
  state: HubAccountState;
  userId: string | null;
  deviceId: string | null;
  identities: HubIdentity[];
  displayName: string | null;
  /** Hex SHA-256 of the avatar; load the image with `getHubAvatar`. */
  avatarSha256: string | null;
  /** Changes whenever the signed-in account changes (login, logout, relogin). */
  generation: number;
  teams?: HubTeamView[];
  speechQuota?: HubSpeechQuotaSummary | null;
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

export const sendHubCode = (kind: HubLoginKind, identifier: string) =>
  invoke<HubCodeSent>('cmd_hub_send_code', { kind, identifier });

export const verifyHubCode = (kind: HubLoginKind, identifier: string, code: string) =>
  invoke<HubAccountStatus>('cmd_hub_verify_code', { kind, identifier, code });

export const logoutHub = () => invoke<HubAccountStatus>('cmd_hub_logout');

export const refreshHubProfile = () => invoke<HubAccountStatus>('cmd_hub_refresh_profile');

/**
 * Re-read the signed-in account's organization model catalogue and refresh the
 * local `org:<slug>` provider projection. Rust throttles non-forced calls, so
 * calling this on session open is cheap.
 */
export const syncHubLlmCatalog = (force = false) => invoke<void>('cmd_hub_llm_catalog_sync', { force });

/** `null` or blank clears the display name. */
export const updateHubProfile = (displayName: string | null) =>
  invoke<HubAccountStatus>('cmd_hub_update_profile', { displayName });

/** Rust reads, crops and uploads the image at `path`. */
export const setHubAvatar = (path: string) => invoke<HubAccountStatus>('cmd_hub_set_avatar', { path });

/** Upload pre-cropped avatar image bytes encoded as base64 (optionally with a `data:` prefix). */
export const setHubAvatarBytes = (base64Data: string) =>
  invoke<HubAccountStatus>('cmd_hub_set_avatar_bytes', { base64Data });

export const clearHubAvatar = () => invoke<HubAccountStatus>('cmd_hub_clear_avatar');

/** The avatar as a `data:` URL, or `null`. */
export const getHubAvatar = () => invoke<string | null>('cmd_hub_avatar');

/** Verified organization icon from private Rust cache as a `data:image/png|webp;base64,...` URL, or `null`. */
export const getHubOrgIcon = (teamId: string, revalidate = false) =>
  invoke<string | null>('cmd_hub_org_icon', { teamId, revalidate });

export const joinHubTeam = (code: string) =>
  invoke<HubAccountStatus>('cmd_hub_join_team', { code });

export const leaveHubTeam = (teamId: string) =>
  invoke<HubAccountStatus>('cmd_hub_leave_team', { teamId });

export const sendHubDeleteCode = (kind: HubLoginKind) =>
  invoke<HubCodeSent>('cmd_hub_send_delete_code', { kind });

export const deleteHubAccount = (kind: HubLoginKind, code: string) =>
  invoke<void>('cmd_hub_delete_account', { kind, code });

// ------------------------------------------------------------- team Skills

export type HubSkillStatus = 'installed' | 'updateAvailable' | 'notInstalled' | 'conflict' | 'notInCatalog';

export type HubSkillVisibility = 'public' | 'team';

export interface HubSkillTeamRef {
  id?: string | null;
  slug?: string | null;
  name?: string | null;
}

export interface HubSkill {
  name: string;
  displayName?: string;
  description: string;
  iconUrl?: string;
  /** required | recommended | optional (empty for Skills no longer in the catalog). */
  policy: string;
  /**
   * `public` Skills are official plugins available to every signed-in user;
   * `team` Skills belong to an organization. Absent on legacy Hub catalogs.
   */
  visibility?: HubSkillVisibility | null;
  /** Owning organization, present only when the catalog names one. */
  team?: HubSkillTeamRef | null;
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
