import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNotifyRowLayoutChanged } from '@/context/ChatRowLayoutContext';
import { parseChannelPrefixedLabel } from '@/utils/taskCenterUtils';
import { ChevronDownIcon, ChevronUpIcon, ReplyIcon } from './icons';
import './CrossSessionRequest.css';

function excerpt(text: string) {
  return text
    .replace(/^\s*(?:#{1,6}|>|[-+*]|\d+\.)\s+/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/[*~\x60]|_{2}/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[。！？!?])|(?<=\.)\s/, 1)[0];
}

function useDisclosure() {
  const [expanded, setExpanded] = useState(false);
  const notify = useNotifyRowLayoutChanged();
  return {
    expanded,
    toggle() {
      notify(expanded ? 'process-row-collapse' : 'process-row-expand');
      setExpanded(!expanded);
    },
  };
}

export function CrossSessionRequest({ id, source, text, time }: { id: string; source?: string; text: string; time: string }) {
  const { t } = useTranslation('app');
  const { expanded, toggle } = useDisclosure();
  const parsed = source ? parseChannelPrefixedLabel(source) : null;
  return (
    <div className={expanded ? 'cross-session-card' : 'cross-session-request'} data-role="user" data-message-id={id}>
      <button type="button" className={expanded ? 'cross-session-header' : 'cross-session-bar'}
        aria-expanded={expanded} onClick={toggle}>
        <span className="cs-source" data-session-request-badge="true">
          <ReplyIcon className="cs-reply" />
          {expanded ? t('message.systemTags.sessionRequest') : t('message.crossSession')}
          {parsed && <>
            <span aria-hidden="true">·</span>
            {parsed.brand?.icon && <img src={parsed.brand.icon} alt={parsed.brand.label}
              title={parsed.brand.label} draggable={false} data-session-request-channel={parsed.channelToken} />}
            <span className="cs-label">{parsed.label}</span>
          </>}
        </span>
        <span className="cs-excerpt">{expanded ? time : excerpt(text)}</span>
        <span className="cs-action">
          {expanded ? t('message.collapseRequest') : t('message.expand')}
          {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
        </span>
      </button>
      {expanded && <div className="cs-body select-text">{text}</div>}
    </div>
  );
}

export function SilentRequests({ requests, ops, children }: { requests: number; ops: number; children: ReactNode }) {
  const { t } = useTranslation('app');
  const { expanded, toggle } = useDisclosure();
  return (
    <div className="silent-requests">
      <button type="button" className="silent-merged-row" aria-expanded={expanded} onClick={toggle}>
        <span className="cs-label">{t('message.silentRequests', { requests, ops })}</span>
        <ChevronDownIcon />
      </button>
      {expanded && <div className="cs-drawer">{children}</div>}
    </div>
  );
}
