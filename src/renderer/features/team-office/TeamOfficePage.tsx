/**
 * 智能体总览 page, opened from the global sidebar. Seats every active team
 * (the same set the sidebar's 团队管理 list shows) in the full-bleed pixel scene.
 */

import { useMemo } from 'react';

import type { SessionMetadata } from '@/api/sessionClient';
import { isProjectActiveForUser, type Project } from '@/config/types';
import { useConfig } from '@/hooks/useConfig';

import TeamOffice from './TeamOffice';

export default function TeamOfficePage({ onOpenEmployee, onHireEmployee, onOpenTeamMemory }: {
  onOpenEmployee: (session: SessionMetadata, project: Project) => unknown;
  onHireEmployee: (project: Project) => unknown;
  onOpenTeamMemory?: (project: Project) => unknown;
}) {
  const { projects } = useConfig();
  const activeProjects = useMemo(() => projects.filter(isProjectActiveForUser), [projects]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col px-4 pb-4 pt-3" data-team-office-page>
      <TeamOffice
        projects={activeProjects}
        onOpenEmployee={(session, project) => { void onOpenEmployee(session, project); }}
        onHireEmployee={(project) => { void onHireEmployee(project); }}
        onOpenTeamMemory={onOpenTeamMemory ? (project) => { void onOpenTeamMemory(project); } : undefined}
      />
    </div>
  );
}
