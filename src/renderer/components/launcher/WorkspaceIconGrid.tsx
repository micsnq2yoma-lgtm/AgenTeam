/**
 * WorkspaceIconGrid — the single Agent avatar picker.
 *
 * Agent Settings and the New Agent panel both pick a project avatar, and users
 * must see the exact same picker in both places. The avatar is two choices —
 * style and character — so the picker stays open while the user tries
 * combinations; callers own the floating container and close it on outside
 * click. Every selection reports a full avatar ID, including the default.
 */

import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DEFAULT_WORKSPACE_ICON,
  WORKSPACE_AVATAR_CHARACTERS,
  WORKSPACE_AVATAR_STYLES,
  resolveWorkspaceAvatar,
  workspaceIconId,
} from '@/assets/workspace-icons';
import WorkspaceIcon from './WorkspaceIcon';

/** Scroll box + padding shared by every caller's floating container. */
export const WORKSPACE_ICON_GRID_PANEL_CLASS = 'max-h-[min(440px,70vh)] w-[320px] overflow-y-auto overscroll-contain p-3';

interface WorkspaceIconGridProps {
  /** Current stored icon value (empty / unknown = default). */
  value: string | undefined;
  /** Receives the chosen avatar ID. */
  onSelect: (iconId: string) => void;
}

export default memo(function WorkspaceIconGrid({ value, onSelect }: WorkspaceIconGridProps) {
  const { t } = useTranslation('settings');
  const current = resolveWorkspaceAvatar(value);
  const defaultAvatar = resolveWorkspaceAvatar(DEFAULT_WORKSPACE_ICON);
  const isDefault = current.id === DEFAULT_WORKSPACE_ICON;

  return (
    <div>
      <div className="mb-1.5 text-xs text-[var(--ink-muted)]">{t('agentSettings.basics.avatarStyle')}</div>
      <div className="mb-3 grid grid-cols-3 gap-1.5">
        {WORKSPACE_AVATAR_STYLES.map((style) => {
          const selected = style === current.style;
          return (
            <button
              key={style}
              type="button"
              aria-pressed={selected}
              data-avatar-style={style}
              onClick={() => onSelect(workspaceIconId(style, current.character.id))}
              className={`flex flex-col items-center gap-1 rounded-lg border px-1 pb-1 pt-1.5 text-xs transition-colors ${
                selected
                  ? 'border-[var(--accent-warm)] bg-[var(--accent-warm-muted)] font-medium text-[var(--ink)]'
                  : 'border-[var(--line)] text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]'
              }`}
            >
              <WorkspaceIcon icon={workspaceIconId(style, current.character.id)} size={24} />
              {t(`agentSettings.basics.avatarStyles.${style}`)}
            </button>
          );
        })}
      </div>

      <div className="mb-1.5 flex items-center justify-between text-xs text-[var(--ink-muted)]">
        <span>
          {t('agentSettings.basics.avatarCharacter')} · {t(`agentSettings.basics.avatarCharacters.${current.character.id}`)}
        </span>
        {!isDefault && (
          <button
            type="button"
            onClick={() => onSelect(DEFAULT_WORKSPACE_ICON)}
            className="text-[var(--accent)] hover:underline"
          >
            {t('agentSettings.basics.resetIcon')}
          </button>
        )}
      </div>
      <div className="grid grid-cols-6 gap-1">
        {WORKSPACE_AVATAR_CHARACTERS.map((character) => {
          const id = workspaceIconId(current.style, character.id);
          const selected = character.id === current.character.id;
          const isDefaultCell = id === DEFAULT_WORKSPACE_ICON;
          return (
            <button
              key={character.id}
              type="button"
              aria-pressed={selected}
              data-avatar-character={character.id}
              onClick={() => onSelect(id)}
              title={
                isDefaultCell
                  ? `${t(`agentSettings.basics.avatarCharacters.${character.id}`)} · ${t('agentSettings.basics.defaultIcon')}`
                  : t(`agentSettings.basics.avatarCharacters.${character.id}`)
              }
              className={`flex h-10 items-center justify-center rounded-lg transition-colors ${
                selected
                  ? 'bg-[var(--accent-warm-muted)] ring-1 ring-[var(--accent-warm)]'
                  : 'hover:bg-[var(--hover-bg)]'
              }`}
            >
              <WorkspaceIcon icon={id} size={28} />
            </button>
          );
        })}
      </div>
      <p className="mt-2.5 text-xs leading-relaxed text-[var(--ink-muted)]">
        {t('agentSettings.basics.iconHint', {
          style: t(`agentSettings.basics.avatarStyles.${defaultAvatar.style}`),
          character: t(`agentSettings.basics.avatarCharacters.${defaultAvatar.character.id}`),
        })}
      </p>
    </div>
  );
});
