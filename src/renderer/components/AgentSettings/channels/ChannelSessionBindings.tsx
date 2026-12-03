import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActiveSessionData } from '@/hooks/useAgentStatuses';
import { usePassiveSessionMetadata } from '@/hooks/useTaskCenterData';
import { getFullSessionDisplayText } from '@/utils/sessionDisplay';

type Detach = (peer: ActiveSessionData) => Promise<void>;

function Binding({ peer, detach }: { peer: ActiveSessionData; detach?: Detach }) {
  const { t } = useTranslation('settings');
  const [pending, setPending] = useState(false);
  const metadata = usePassiveSessionMetadata(peer.workspacePath, peer.sessionId);
  return <li className="break-all">{metadata && <span>{getFullSessionDisplayText(metadata)} · </span>}<code>{peer.sessionId}</code>
    {detach && <button type="button" disabled={pending} className="ml-2 underline" onClick={async () => {
      setPending(true);
      try { await detach(peer); } finally { setPending(false); }
    }}>{t('agentSettings.channelDetail.detachSession')}</button>}
  </li>;
}

export function ChannelSessionBindings({ peers, detach }: { peers?: ActiveSessionData[]; detach?: Detach }) {
  const { t } = useTranslation('settings');
  if (!peers?.length) return null;
  return <div className="mt-1 text-xs text-[var(--ink-muted)]">
    {t('agentSettings.channelDetail.boundSessions')}
    <ul>{peers.map(peer => <Binding key={peer.sessionKey} peer={peer} detach={detach} />)}</ul>
  </div>;
}
