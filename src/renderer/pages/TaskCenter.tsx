// TaskCenter — single-instance tab dedicated to the automation Task list.

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { TaskListPanel } from '@/components/task-center/TaskListPanel';
import { taskCenterAvailable } from '@/api/taskCenter';
import { CUSTOM_EVENTS } from '@/../shared/constants';
import type { TaskCreateRequest } from '@/../shared/taskDiscussion';
import type { PendingAppRoute } from '@/../shared/appRoute';

interface Props {
  isActive?: boolean;
  /** Canonical Session id of the Chat tab from which Task Center was opened. */
  currentSessionId?: string | null;
  /** Most recent OPEN_TASK_CENTER event payload. Forwarded to `TaskListPanel`
   *  so navigation with `{ autofocusSearch: true }` can open the task-list
   *  search input without the user touching the UI a second time. `nonce`
   *  forces the consumer's effect to re-fire when the same intent is sent
   *  back-to-back (e.g. user clicking the Launcher search icon twice). */
  pendingIntent?: {
    autofocusSearch?: boolean;
    nonce: number;
    consumed?: boolean;
  } | null;
  onSearchIntentConsumed?: (generation: number) => void;
  pendingRoute?: PendingAppRoute | null;
  onRouteConsumed?: (generation: number) => void;
}

export default function TaskCenter({
  isActive,
  pendingIntent,
  onSearchIntentConsumed,
  currentSessionId,
  pendingRoute,
  onRouteConsumed,
}: Props) {
  const { t } = useTranslation('task');

  // Child panels react to `isActive` transitions on their own (via refreshKey
  // derived from it below). We do NOT setState in an effect here — the lint
  // rule `react-hooks/set-state-in-effect` flags that. `isActive` itself is
  // passed down as the refresh signal.
  //
  // Tabs stay mounted with `content-visibility: hidden` when inactive, so
  // panels need to know "I just became active again" to reload. Passing
  // `isActive` straight through accomplishes that without a derived counter.

  const handleCreateTask = useCallback(() => {
    const request: TaskCreateRequest = {
      initialMode: 'smart',
      source: 'task-center',
      currentSessionId: currentSessionId ?? null,
    };
    window.dispatchEvent(
      new CustomEvent(CUSTOM_EVENTS.OPEN_TASK_CREATE, { detail: request }),
    );
  }, [currentSessionId]);

  if (!taskCenterAvailable()) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--paper)] px-8 text-center">
        <div className="max-w-md text-sm leading-relaxed text-[var(--ink-muted)]">
          <p className="font-medium text-[var(--ink-secondary)]">
            {t('center.title')}
          </p>
          <p className="mt-2">{t('center.desktopOnly')}</p>
          <p className="mt-2 text-[var(--ink-muted)]/70">
            {t('center.desktopUnavailable')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-[var(--paper)]">
      <div className="flex shrink-0 items-center px-5 pt-5 pb-3">
        <h1 className="text-xl font-semibold text-[var(--ink)]">
          {t('center.title')}
        </h1>
      </div>

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TaskListPanel
          refreshKey={isActive ? '1' : '0'}
          pendingIntent={pendingIntent ?? null}
          onSearchIntentConsumed={onSearchIntentConsumed}
          pendingRoute={pendingRoute ?? null}
          onRouteConsumed={onRouteConsumed}
          onCreateTask={handleCreateTask}
        />
      </div>
    </div>
  );
}
