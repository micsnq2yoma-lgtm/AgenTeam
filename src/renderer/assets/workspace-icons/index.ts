/**
 * Agent workspace avatars: one rounded-square head (the AgenTeam logo tile)
 * drawn in one of six styles, worn by one of twelve characters.
 *
 * `project.icon` stores the pair as `<style>-<character>` (e.g. `pixel-lead`),
 * so each project chooses its own style and character through the existing
 * persistence path. Every other stored value — IDs from the retired glyph and
 * portrait libraries, emoji, values written by newer clients — renders as the
 * default avatar; saved configs are not rewritten on disk. Rendering lives in
 * `components/launcher/WorkspaceIcon`, the art in `./avatarArt`.
 */
import { DEFAULT_PROJECT_ICON } from '../../../shared/config-types';

export const WORKSPACE_AVATAR_STYLES = ['pixel', 'line', 'clay', 'cyber', 'oil', 'watercolor'] as const;
export type WorkspaceAvatarStyle = (typeof WORKSPACE_AVATAR_STYLES)[number];

export type WorkspaceAvatarEyes = 'pill' | 'round' | 'happy' | 'wink' | 'sleepy';
export type WorkspaceAvatarMouth = 'smile' | 'o' | null;

export interface WorkspaceAvatarCharacter {
  id: string;
  /** Body colour; the `line` style reads the Theme-aware `--agent-avatar-<id>` token instead. */
  base: string;
  /** Glow colour for the `cyber` style. */
  neon: string;
  eyes: WorkspaceAvatarEyes;
  mouth: WorkspaceAvatarMouth;
}

/** Picker order. The first character is the default lead (the coral agent of the logo). */
export const WORKSPACE_AVATAR_CHARACTERS = [
  { id: 'lead', base: '#E3876A', neon: '#FF7A59', eyes: 'pill', mouth: null },
  { id: 'sky', base: '#3F7FC0', neon: '#2EE6FF', eyes: 'happy', mouth: 'smile' },
  { id: 'sprout', base: '#4F9466', neon: '#39FF8F', eyes: 'wink', mouth: 'smile' },
  { id: 'violet', base: '#8657BD', neon: '#B36BFF', eyes: 'pill', mouth: 'smile' },
  { id: 'amber', base: '#C98F1F', neon: '#FFD23F', eyes: 'round', mouth: 'o' },
  { id: 'ink', base: '#3A4654', neon: '#FF3DCB', eyes: 'pill', mouth: null },
  { id: 'teal', base: '#2F8A86', neon: '#2EF2D0', eyes: 'happy', mouth: null },
  { id: 'rose', base: '#CC566F', neon: '#FF5FA2', eyes: 'pill', mouth: 'smile' },
  { id: 'indigo', base: '#5562C4', neon: '#7C8BFF', eyes: 'wink', mouth: null },
  { id: 'olive', base: '#7F8F2E', neon: '#C6FF3D', eyes: 'round', mouth: null },
  { id: 'cocoa', base: '#8B6A52', neon: '#FFA24A', eyes: 'sleepy', mouth: 'smile' },
  { id: 'slate', base: '#5D6977', neon: '#9EE7FF', eyes: 'happy', mouth: 'smile' },
] as const satisfies readonly WorkspaceAvatarCharacter[];

export type WorkspaceAvatarCharacterId = (typeof WORKSPACE_AVATAR_CHARACTERS)[number]['id'];
export type WorkspaceIconId = `${WorkspaceAvatarStyle}-${WorkspaceAvatarCharacterId}`;

export interface WorkspaceAvatar {
  id: WorkspaceIconId;
  style: WorkspaceAvatarStyle;
  character: WorkspaceAvatarCharacter & { id: WorkspaceAvatarCharacterId };
}

export function workspaceIconId(style: WorkspaceAvatarStyle, character: WorkspaceAvatarCharacterId): WorkspaceIconId {
  return `${style}-${character}`;
}

const AVATARS = new Map<string, WorkspaceAvatar>(
  WORKSPACE_AVATAR_STYLES.flatMap((style) =>
    WORKSPACE_AVATAR_CHARACTERS.map((character): [string, WorkspaceAvatar] => {
      const id = workspaceIconId(style, character.id);
      return [id, { id, style, character }];
    }),
  ),
);

/** Every new project and template starts here: the pixel lead. */
export const DEFAULT_WORKSPACE_ICON = DEFAULT_PROJECT_ICON as WorkspaceIconId;

export function isWorkspaceIconId(icon: string | null | undefined): icon is WorkspaceIconId {
  return typeof icon === 'string' && AVATARS.has(icon);
}

/** Resolve any stored icon value to a current avatar ID; anything unknown is the default. */
export function resolveWorkspaceIconId(icon: string | null | undefined): WorkspaceIconId {
  return isWorkspaceIconId(icon) ? icon : DEFAULT_WORKSPACE_ICON;
}

export function resolveWorkspaceAvatar(icon: string | null | undefined): WorkspaceAvatar {
  return AVATARS.get(resolveWorkspaceIconId(icon))!;
}
