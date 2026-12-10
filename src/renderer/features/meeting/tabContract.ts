import type { TabBase } from '@/tab-workspace/contracts';

/** Agent Meeting resident group chat page (`sessionKind: 'meeting'`). */
export interface MeetingTab extends TabBase<'meeting'> {
  sessionId: string;
  agentDir: string;
}
