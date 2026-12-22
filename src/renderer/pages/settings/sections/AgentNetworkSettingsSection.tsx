import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';
import AgentNetwork from '@/pages/AgentNetwork';

export function AgentNetworkSettingsSection({ isActive }: { isActive?: boolean }) {
  const { t } = useTranslation('settings');
  const { config, updateConfig } = useConfig();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const enabled = config.agentNetworkSelfhostDevGate === true;

  async function toggle() {
    setSaving(true);
    try {
      await updateConfig({ agentNetworkSelfhostDevGate: !enabled });
    } catch {
      toast.error(t('general.saveFailedRetry'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-8 py-8 text-[var(--ink)]">
      <h1 className="mb-5 text-xl font-semibold">{t('sidebar.nav.agentNetwork')}</h1>
      <div className="mb-6 flex items-center justify-between gap-4 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">{t('agentNetwork.enableTitle')}</h2>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label={t('agentNetwork.enableTitle')}
          disabled={saving}
          onClick={() => void toggle()}
          className="settings-switch"
        >
          <span aria-hidden="true" />
        </button>
      </div>
      <AgentNetwork mode="settings" isActive={isActive} />
    </div>
  );
}
