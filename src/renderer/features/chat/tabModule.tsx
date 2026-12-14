import { lazy, memo, Suspense } from 'react';

import ChatBootOverlay from '@/components/ChatBootOverlay';
import TabProvider from '@/context/TabProvider';
import type { AdoptMigratedSessionOptions } from '@/context/TabContext';
import type { Project } from '@/config/types';
import type {
  ChatTab,
  FilePreviewIntent,
  InitialMessage,
  LaunchSessionBirthHint,
  SidecarConfigDisposition,
} from '@/features/chat/tabContract';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import type { MainWindowPresentation } from '@/utils/mainWindowPresentation';
import type { HistoryEntrySource } from '@/analytics';
import type { RuntimeBackedProviderIdentity } from '@/../shared/providerExecution';
import { chatTabPersistenceCodec, type PersistedChatTab } from '@/features/chat/tabPersistence';
import { isIncompatibleRuntimeBindingError } from '@/features/chat/runtimeBindingRefusal';

const Chat = lazy(() => import('@/pages/Chat'));
const ReadOnlySessionHistory = lazy(() => import('@/features/chat/ReadOnlySessionHistory'));

function getWorkspaceName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) ?? path;
}

export interface ChatOpenIntent {
  agentDir: string;
  sessionId: string;
  title: string;
  sidecarConfigDisposition: SidecarConfigDisposition;
  initialMessage?: InitialMessage;
  pendingFilePreview?: FilePreviewIntent;
}

export interface ChatRenderBinding {
  startupError?: (tabId: string) => string | null;
  onRetryStartup?: (tabId: string) => Promise<void>;
  registerFileEditSubmitter?: (tabId: string, submit: () => Promise<boolean>) => () => void;
  windowPresentation: MainWindowPresentation;
  onOpenHistorySession: (
    tabId: string,
    sessionId: string,
    title: string,
    historyEntrySource?: HistoryEntrySource,
  ) => Promise<void>;
  onOpenHistoryTag?: (tag: string) => void;
  onNewSession: (tabId: string, sourceSessionId: string) => Promise<boolean>;
  onLaunchRuntimeBackedProviderSession: (
    project: Project,
    sessionBirthHint: LaunchSessionBirthHint & {
      providerExecutionIdentity: RuntimeBackedProviderIdentity;
    },
    title: string,
    /** Optional first turn sent as soon as the new Session opens. */
    firstTurn?: Pick<InitialMessage, 'text' | 'primaryContext'>,
  ) => Promise<string | null>;
  onUpdateGenerating: (tabId: string, isGenerating: boolean) => void;
  onUpdateTitle: (tabId: string, title: string) => void;
  onUpdateUnread: (tabId: string, hasUnread: boolean) => void;
  onRenameSession: (tabId: string, newTitle: string) => void;
  onForkSession: (
    tabId: string,
    newSessionId: string,
    agentDir: string,
    title: string,
    initialMessage?: string,
    context?: import("../../../shared/agentMentions").QueryMentionContext,
  ) => Promise<boolean>;
  onContinueSessionInTab: (
    tabId: string,
    sourceSessionId: string,
    targetSessionId: string,
    agentDir: string,
    title: string,
  ) => Promise<boolean>;
  onUpdateSessionId: (tabId: string, newSessionId: string, options?: AdoptMigratedSessionOptions) => Promise<boolean>;
  claimSessionOpeningTransition: (sessionId: string, ownerId: string) => (() => void) | null;
  onEnsureSessionSidecar?: (
    tabId: string,
    sessionId: string,
    agentDir: string,
    options?: { silentError?: boolean },
  ) => Promise<boolean>;
  onClearInitialMessage: (tabId: string) => void;
  onSidecarConfigAdopted: (tabId: string) => void;
  onFilePreviewIntentConsumed: (tabId: string, intentId: string) => void;
  sessionNotificationBadgeCounts?: ReadonlyMap<string, number>;
}

const ChatTabRenderer = memo(function ChatTabRenderer({
  tab,
  isActive,
  isDeferred,
  binding,
}: {
  tab: ChatTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: ChatRenderBinding;
}) {
  // Rust refused this Session's frozen Runtime (e.g. retired Integrated DSH):
  // there is no Session Sidecar to drive a live Chat, so show history only.
  if (tab.sessionId && isIncompatibleRuntimeBindingError(binding.startupError?.(tab.id))) {
    const sessionId = tab.sessionId;
    return (
      <Suspense fallback={<ChatBootOverlay />}>
        <ReadOnlySessionHistory
          sessionId={sessionId}
          onNewSession={() => { void binding.onNewSession(tab.id, sessionId); }}
        />
      </Suspense>
    );
  }
  return (
    <TabProvider
      tabId={tab.id}
      agentDir={tab.agentDir}
      sessionId={tab.sessionId}
      sessionTitle={tab.title}
      sidecarConfigDisposition={tab.sidecarConfigDisposition}
      coldReadOnly={tab.coldReadOnly}
      isActive={isActive}
      onEnsureSessionSidecar={
        tab.sessionId && binding.onEnsureSessionSidecar
          ? (options) =>
              binding.onEnsureSessionSidecar!(
                tab.id,
                tab.sessionId!,
                tab.agentDir,
                options,
              )
          : undefined
      }
      onGeneratingChange={(isGenerating) => binding.onUpdateGenerating(tab.id, isGenerating)}
      onTitleChange={(title) => binding.onUpdateTitle(tab.id, title)}
      onUnreadChange={(hasUnread) => binding.onUpdateUnread(tab.id, hasUnread)}
      onSessionIdChange={(newSessionId, options) => binding.onUpdateSessionId(tab.id, newSessionId, options)}
      claimSessionOpeningTransition={(sessionId) => binding.claimSessionOpeningTransition(sessionId, tab.id)}
    >
      {isDeferred ? (
        <ChatBootOverlay />
      ) : (
        <Suspense fallback={<ChatBootOverlay />}>
          <Chat
            registerFileEditSubmitter={binding.registerFileEditSubmitter}
            windowPresentation={binding.windowPresentation}
            onOpenSession={(sessionId, title, source) => binding.onOpenHistorySession(tab.id, sessionId, title, source)}
            onOpenSessionInNewTab={(sessionId, title) =>
              binding.onOpenHistorySession(tab.id, sessionId, title, 'chat_dropdown_new_tab')
            }
            onNewSession={(sourceSessionId) => binding.onNewSession(tab.id, sourceSessionId)}
            onLaunchRuntimeBackedProviderSession={binding.onLaunchRuntimeBackedProviderSession}
            startupError={binding.startupError?.(tab.id)}
            onRetryStartup={async () => { await binding.onRetryStartup?.(tab.id); }}
            discussionId={tab.discussionId}
            initialMessage={tab.initialMessage}
            onInitialMessageConsumed={() => binding.onClearInitialMessage(tab.id)}
            sidecarConfigDisposition={tab.sidecarConfigDisposition}
            onSidecarConfigAdopted={() => binding.onSidecarConfigAdopted(tab.id)}
            pendingFilePreview={tab.pendingFilePreview}
            onFilePreviewIntentConsumed={(intentId) => binding.onFilePreviewIntentConsumed(tab.id, intentId)}
            sessionTitle={tab.title}
            onRenameSession={(title) => binding.onRenameSession(tab.id, title)}
            onForkSession={(sessionId, agentDir, title, initialMessage, context) =>
              binding.onForkSession(tab.id, sessionId, agentDir, title, initialMessage, context)
            }
            onContinueSessionInTab={(sourceSessionId, targetSessionId, agentDir, title) =>
              binding.onContinueSessionInTab(tab.id, sourceSessionId, targetSessionId, agentDir, title)
            }
            sessionNotificationBadgeCounts={binding.sessionNotificationBadgeCounts}
            onOpenHistoryTag={binding.onOpenHistoryTag}
          />
        </Suspense>
      )}
    </TabProvider>
  );
});

export const chatTabModule = {
  kind: 'chat',
  render: ChatTabRenderer,
  chrome: (tab) => {
    const workspace = getWorkspaceName(tab.agentDir);
    const hasSessionTitle = !!tab.title && tab.title !== 'New Tab' && tab.title !== 'New Chat';
    return {
      title: hasSessionTitle ? tab.title : workspace || tab.title,
      subtitle: workspace,
      contextualSubtitle: hasSessionTitle,
      isGenerating: tab.isGenerating,
      hasUnread: tab.hasUnread,
    };
  },
  identity: (tab) => `${tab.sessionId ?? ''}\n${tab.agentDir}`,
  open: {
    findExisting: (tabs, intent) => tabs.find((tab) => tab.sessionId !== null && tab.sessionId === intent.sessionId),
    create: (intent, { id }) => ({
      id,
      view: 'chat',
      title: intent.title,
      agentDir: intent.agentDir,
      sessionId: intent.sessionId,
      sidecarConfigDisposition: intent.sidecarConfigDisposition,
      ...(intent.initialMessage ? { initialMessage: intent.initialMessage } : {}),
      ...(intent.pendingFilePreview ? { pendingFilePreview: intent.pendingFilePreview } : {}),
    }),
    reopen: (tab, intent) => ({
      ...tab,
      ...(intent.pendingFilePreview ? { pendingFilePreview: intent.pendingFilePreview } : {}),
    }),
  },
  initialMount: ({ source }) => (source === 'restore' ? 'deferred-content' : 'immediate'),
  persistence: chatTabPersistenceCodec,
} satisfies TabModuleDefinition<ChatTab, ChatOpenIntent, ChatRenderBinding, PersistedChatTab>;
