import { lazy, memo, Suspense } from 'react';

import TabProvider from '@/context/TabProvider';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';

import type { MeetingTab } from './tabContract';

const MeetingPage = lazy(() => import('./MeetingPage'));

export interface MeetingOpenIntent {
  sessionId: string;
  agentDir: string;
  title: string;
}

export interface MeetingBinding {
  onOpenSession: (sessionId: string) => void;
}

const noop = () => {};
const noopAsync = async () => false;
const noopClaim = () => null;

const Renderer = memo(function MeetingTabRenderer({
  tab,
  isActive,
  isDeferred,
  binding,
}: {
  tab: MeetingTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: MeetingBinding;
}) {
  return (
    <TabProvider
      tabId={tab.id}
      agentDir={tab.agentDir}
      sessionId={tab.sessionId}
      sessionTitle={tab.title}
      sidecarConfigDisposition="adopt"
      isActive={isActive}
      onGeneratingChange={noop}
      onTitleChange={noop}
      onUnreadChange={noop}
      onSessionIdChange={noopAsync}
      claimSessionOpeningTransition={noopClaim}
    >
      {isDeferred ? (
        PAGE_FALLBACK
      ) : (
        <Suspense fallback={PAGE_FALLBACK}>
          <MeetingPage key={tab.sessionId} meetingSessionId={tab.sessionId} title={tab.title} onOpenSession={binding.onOpenSession} />
        </Suspense>
      )}
    </TabProvider>
  );
});

export const meetingTabModule = {
  kind: 'meeting',
  render: Renderer,
  chrome: (tab, { t }) => ({
    title: tab.title || t('tabs.meeting'),
    subtitle: tab.title || t('tabs.meeting'),
  }),
  identity: (tab) => tab.sessionId,
  open: {
    findExisting: (tabs) => tabs[0],
    create: (intent, { id }) => ({
      id,
      view: 'meeting',
      title: intent.title,
      sessionId: intent.sessionId,
      agentDir: intent.agentDir,
    }),
  },
  initialMount: () => 'immediate',
} satisfies TabModuleDefinition<MeetingTab, MeetingOpenIntent, MeetingBinding>;
