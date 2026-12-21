import { lazy, memo, Suspense } from 'react';

import type { Project } from '@/config/types';
import type { TabModuleDefinition } from '@/tab-workspace/contracts';
import { PAGE_FALLBACK } from '@/tab-workspace/PageFallback';

import type { ProjectManagementTab } from './tabContract';

const ProjectManagementPage = lazy(() => import('./ProjectManagementPage'));

export interface ProjectManagementBinding {
  /** Jump to the source session (and optionally highlight a message) via App's session pipeline. */
  onOpenSession: (sessionId: string, messageId?: string) => void;
  /** Fallback: open a team workspace when no active leader session exists yet. */
  onOpenWorkspace: (project: Project) => void;
}

const Renderer = memo(function ProjectManagementTabRenderer({
  isActive,
  isDeferred,
  binding,
}: {
  tab: ProjectManagementTab;
  isActive: boolean;
  isDeferred: boolean;
  binding: ProjectManagementBinding;
}) {
  if (isDeferred) return PAGE_FALLBACK;
  return (
    <Suspense fallback={PAGE_FALLBACK}>
      <ProjectManagementPage isActive={isActive} {...binding} />
    </Suspense>
  );
});

export const projectManagementTabModule = {
  kind: 'projectmanagement',
  render: Renderer,
  chrome: (_tab, { t }) => ({
    title: t('tabs.projectManagement'),
    subtitle: t('tabs.projectManagement'),
  }),
  identity: () => 'projectmanagement',
  open: {
    findExisting: (tabs) => tabs[0],
    create: (intent, { id }) => ({
      id,
      view: 'projectmanagement',
      title: intent.title,
    }),
  },
  initialMount: () => 'deferred-content',
} satisfies TabModuleDefinition<
  ProjectManagementTab,
  { title: string },
  ProjectManagementBinding
>;
