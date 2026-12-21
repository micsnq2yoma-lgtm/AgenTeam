import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { CUSTOM_EVENTS } from '../../../shared/constants';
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
    <div key={team.id} className="flex items-center justify-between rounded-lg bg-[var(--paper-inset)] p-3 text-sm text-[var(--ink-muted)]">
      {team.name}<SignInAgain />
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
    const name = status?.teams?.find(team => 'org:' + team.slug === selected)?.name ?? selected.slice(4);
    return [...visible, { id: selected, name, iconVendorHint: '', models: [],
      notice: expired ? <SignInAgain /> : undefined }];
  }, [groups, selected, status]);
}
