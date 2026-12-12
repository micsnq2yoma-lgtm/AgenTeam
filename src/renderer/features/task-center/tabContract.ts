import type { TabBase } from '@/tab-workspace/contracts';
import type { PendingAppRoute } from '@/../shared/appRoute';

export interface TaskCenterSearchIntent {
  generation: number;
  autofocusSearch: true;
  consumed?: boolean;
}

export interface TaskCenterCreateIntent {
  generation: number;
  openCreateModal: true;
  consumed?: boolean;
}

export interface TaskCenterTab extends TabBase<'taskcenter'> {
  searchIntent?: TaskCenterSearchIntent;
  createIntent?: TaskCenterCreateIntent;
  routeIntent?: PendingAppRoute;
  currentSessionId?: string | null;
}
