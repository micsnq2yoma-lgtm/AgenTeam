import { lazy, memo, Suspense, useCallback } from 'react';

import type { Project } from '@/config/types';
import type { InitialMessage, LaunchSessionBirthHint } from '@/features/chat/tabContract';
import type { LauncherNavigationIntent, LauncherTab } from '@/features/launcher/tabContract';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';
import { createPendingSessionId } from '@/../shared/constants';
import type { AssistantEntry, EntryIntent, Surface } from '@/analytics';

const Launcher = lazy(() => import('@/pages/Launcher'));

export interface LauncherOpenIntent {
  reuseExisting?: boolean;
  workspacePath?: string | null;
  navigationIntent?: LauncherNavigationIntent;
}

export interface LauncherRenderBinding {
  isStarting: (tabId: string) => boolean;
  startError: (tabId: string) => string | null;
  onWorkspaceSelectionChange: (tabId: string, workspacePath: string | null) => void;
  onModeChange?: (tabId: string, mode: 'chat' | 'knowledge') => void;
  onNavigationConsumed?: (tabId: string, generation: number) => void;
  onLaunchProject: (
    project: Project,
    initialMessage?: InitialMessage,
    analyticsContext?: {
      surface?: Surface;
      entryIntent?: EntryIntent;
      assistantEntry?: AssistantEntry;
    },
    sessionBirthHint?: LaunchSessionBirthHint,
    launchOptions?: {
      onInitialMessageCommitted?: () => void;
    },
  ) => Promise<boolean>;
  /** Opens the app-wide New Agent panel (the launcher's "add folder" entry). */
  onOpenNewAgentPanel: () => void;
}

const LauncherTabRenderer = memo(function LauncherTabRenderer({
  tab,
  isActive,
  isDeferred,
  binding,
}: {
  tab: LauncherTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: LauncherRenderBinding;
}) {
  const handleModeIntentConsumed = useCallback(
    (generation: number) => {
      binding.onNavigationConsumed?.(tab.id, generation);
    },
    [binding, tab.id],
  );

  if (isDeferred) {
    return <div className="h-full w-full bg-[var(--paper)]" />;
  }
  const chatModeNonce =
    tab.navigationIntent?.mode === 'chat' ? tab.navigationIntent.generation : undefined;
  const knowledgeModeNonce =
    tab.navigationIntent?.mode === 'knowledge' ? tab.navigationIntent.generation : undefined;
  return (
    <Suspense fallback={PAGE_FALLBACK}>
      <Launcher
        onLaunchProject={binding.onLaunchProject}
        isStarting={binding.isStarting(tab.id)}
        startError={binding.startError(tab.id)}
        isActive={isActive}
        attachmentSessionId={createPendingSessionId(tab.id)}
        selectedWorkspacePath={tab.launcherWorkspacePath}
        onWorkspaceSelectionChange={(workspacePath) => binding.onWorkspaceSelectionChange(tab.id, workspacePath)}
        initialMode={tab.launcherMode}
        onModeChange={(mode) => binding.onModeChange?.(tab.id, mode)}
        chatModeNonce={chatModeNonce}
        onChatModeIntentConsumed={handleModeIntentConsumed}
        knowledgeModeNonce={knowledgeModeNonce}
        onKnowledgeModeIntentConsumed={handleModeIntentConsumed}
        onOpenNewAgentPanel={binding.onOpenNewAgentPanel}
        recordingBusy={binding.isStarting(tab.id)}
      />
    </Suspense>
  );
});

export const launcherTabModule = {
  kind: 'launcher',
  render: LauncherTabRenderer,
  chrome: (_tab, { t }) => ({
    title: t('tabs.launcher'),
    subtitle: t('tabs.launcher'),
  }),
  identity: (tab) => tab.id,
  open: {
    findExisting: (tabs, intent) => (intent.reuseExisting ? tabs[0] : undefined),
    create: (intent, { id }) => ({
      id,
      view: 'launcher',
      title: 'New Tab',
      ...(intent.workspacePath !== undefined ? { launcherWorkspacePath: intent.workspacePath } : {}),
      ...(intent.navigationIntent !== undefined
        ? {
            launcherMode: intent.navigationIntent.mode,
            navigationIntent: intent.navigationIntent,
          }
        : {}),
    }),
    reopen: (tab, intent) => {
      const hasWorkspaceUpdate =
        intent.workspacePath !== undefined && tab.launcherWorkspacePath !== intent.workspacePath;
      const hasNavigationUpdate =
        intent.navigationIntent !== undefined && tab.navigationIntent !== intent.navigationIntent;
      if (!hasWorkspaceUpdate && !hasNavigationUpdate) {
        return tab;
      }
      return {
        ...tab,
        ...(intent.workspacePath !== undefined ? { launcherWorkspacePath: intent.workspacePath } : {}),
        ...(intent.navigationIntent !== undefined
          ? {
              launcherMode: intent.navigationIntent.mode,
              navigationIntent: intent.navigationIntent,
            }
          : {}),
      };
    },
  },
  initialMount: () => 'deferred-content',
} satisfies TabModuleDefinition<LauncherTab, LauncherOpenIntent, LauncherRenderBinding>;
