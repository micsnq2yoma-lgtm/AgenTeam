import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { CUSTOM_EVENTS } from '../../../shared/constants';
import { OrgEmblem } from './OrgEmblem';
import { useAccount } from './useAccount';

function SignInAgain() {
  const { t } = useTranslation('settings');
  return (
    <button type="button" className="text-xs text-[var(--ink-muted)] hover:underline"
      onClick={() => window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_ACCOUNT_LOGIN))}>
      {t('account.signInAgain')}
    </button>
  );
}

export function ExpiredOrganizations() {
  const { status } = useAccount();
  if (status?.state !== 'needsRelogin') return null;
  return status.teams?.map(team => (
    <div key={team.id} className="flex items-center justify-between gap-2.5 rounded-lg bg-[var(--paper-inset)] p-3 text-sm text-[var(--ink-muted)]">
      <span className="flex min-w-0 items-center gap-2.5">
        <OrgEmblem
          name={team.name}
          slug={team.slug}
          seed={team.slug || team.id}
          teamId={team.id}
          iconMode={team.iconMode}
          iconPreset={team.iconPreset}
          iconSha256={team.iconSha256}
          size={24}
          muted
        />
        <span className="truncate">{team.name}</span>
      </span>
      <SignInAgain />
    </div>
  ));
}

// Presentation only. Never register an expired membership as a Provider.
export function useOrganizationGroups<T extends { id: string }>(groups: T[], selected?: string) {
  const { status } = useAccount();
  return useMemo(() => {
    const expired = status?.state === 'needsRelogin';
    const visible = expired ? groups.filter(group => !group.id.startsWith('org:')) : groups;
    if (!selected?.startsWith('org:') || visible.some(group => group.id === selected)) return visible;
    const team = status?.teams?.find(item => 'org:' + item.slug === selected);
    const name = team?.name ?? selected.slice(4);
    return [...visible, { id: selected, name, iconVendorHint: '', models: [],
      notice: expired ? <SignInAgain /> : undefined }];
  }, [groups, selected, status]);
}
