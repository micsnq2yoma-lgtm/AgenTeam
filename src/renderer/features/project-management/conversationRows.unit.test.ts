import { expect, it } from 'vitest';
import { desktopRows, cleanTitle, desktopAnchor, projectTitle } from './conversationRows';
import type { MatterRecord } from '../../../shared/types/matter';
it('caps verified desktop rows', () => {
  const sessions = [
    'cron',
    'heartbeat',
    'im_group',
    'automation',
    'task_run',
    'session-inbox',
    ...Array(7).fill(undefined),
  ].map((source, i) => ({
    id: String(i),
    source,
    title: '整理报告',
    origin: { kind: 'desktop', surface: 'agent_card' },
    lastActiveAt: '2026-12-22',
    agentDir: 'a',
  }));
  expect(desktopRows(sessions as never, new Set(sessions.slice(6).map(s => s.id))).map((s) => s.id)).toEqual(['6', '7', '8', '9', '10']);
});
it('keeps desktop ids out of quotes', () => {
  expect(desktopAnchor({ sourceKind: 'goal', goalId: 'g', sessionId: 's' })).toMatchObject({
    goalId: 'g',
    sourceKind: 'goal',
    quote: '',
  });
  expect(desktopAnchor({ sourceKind: 'legacy_migration', legacyId: 'l' })).toMatchObject({
    legacyId: 'l',
    sourceKind: 'legacy_migration',
    messageId: '',
  });
});
it('uses independent excerpts for two roots and preserves manual edits', () => {
  const m = {
    confidenceTier: 'candidate',
    title: '会话标题',
    hostAutoTitle: true,
    lockedFields: [],
    sourceAnchor: { quote: '请帮我整理报告 token=secret' },
  } as unknown as MatterRecord;
  expect(projectTitle(m, 2)).toBe('整理报告');
  expect(projectTitle({ ...m, sourceAnchor: { ...m.sourceAnchor, quote: '审核预算' } }, 2)).toBe('审核预算');
  expect(projectTitle({ ...m, lockedFields: ['title'] }, 2)).toBe('会话标题');
  expect(cleanTitle('请帮我整理报告 https://example.org?q=123 C:/a')).toBe('整理报告');
});
