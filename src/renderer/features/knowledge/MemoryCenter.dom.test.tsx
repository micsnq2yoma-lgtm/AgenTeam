import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import MemoryCenter, { MemoryAccess } from './MemoryCenter';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./KnowledgeHome', () => ({ default: () => <div>library-host</div> }));
vi.mock('./useKnowledgeEvents', () => ({ useKnowledgeChangeSubscription: vi.fn() }));
beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  let locked = true;
  invoke.mockReset().mockImplementation(async (cmd, { request } = {}) => {
    if (cmd === 'memory_profiles')
      return {
        profiles: [
          { global: true, identity: 'g', body: '我的偏好', sections: { preferences: '茶' } },
          { identity: 'a', conflict: 'v', external: '新内容' },
        ],
        proposals: [{ section: 'preferences', operationId: 'op', text: '茶' }],
      };
    if (cmd === 'cmd_memory_curator')
      return request.action === 'undo'
        ? { skippedUserLocked: ['locked'], missing: [], conflicts: [] }
        : {
            policy: { localRulesOnly: true, dailyBudget: 400 },
            used: 10,
            rounds: [
              { roundId: 'r', at: 1, changes: [{ id: 'locked', after: { text: '保留我', refs: {} } }] },
            ],
            archives: {},
          };
    if (cmd === 'memory_vault_lock') {
      locked = !invoke.mock.calls.at(-1)?.[1]?.password;
      return true;
    }
    if (cmd === 'cmd_kb_list_feeds') return [];
    if (request?.action === 'access') return { enabled: true, shared: true };
    return {
      items: [
        {
          id: 'a',
          title: '访谈',
          kind: 'episode',
          scope: 'library',
          state: 'active',
          editable: true,
          removable: true,
        },
        { id: 'p', title: '新记录', state: 'pending', kind: 'episode' },
        { id: 'b', title: '旧记录', state: 'archived', restorable: true, kind: 'material' },
      ],
      locked,
      protected: true,
      hits: 4,
      fields: {},
      retention: {},
    };
  });
});
async function click(text: string) {
  fireEvent.click(await screen.findByText(text));
}
async function action(name: string) {
  await waitFor(() => expect(invoke.mock.calls.some(([, a]) => a?.request?.action === name)).toBe(true));
}
it('exposes the six destinations without a task inbox', async () => {
  render(<MemoryCenter />);
  for (const name of ['记忆流', '整理动态', '我', '实体与脉络', '资料库', '插件与隐私'])
    expect(screen.getByRole('button', { name })).toBeTruthy();
  expect(screen.queryByText('人与项目')).toBeNull();
  await click('资料库');
  expect(await screen.findByText('library-host')).toBeTruthy();
});
it('manages admission, scope, removal and restoration', async () => {
  render(<MemoryCenter />);
  await click('收录');
  await action('approve');
  await click('忽略');
  await action('dismiss');
  fireEvent.click(await screen.findByLabelText('访谈 · 可见范围'));
  await click('用户级');
  await action('scope');
  await click('忘掉');
  await click('确认忘掉');
  await action('forget');
  await click('恢复');
  await action('restore');
});
it('undoes items and rounds and shows preserved edits', async () => {
  render(<MemoryCenter />);
  await click('整理动态');
  await click('撤销');
  await action('undo');
  await click('撤销整轮');
  expect(await screen.findByText(/已保留.*保留我/)).toBeTruthy();
  await click('仅本地规则');
  await action('configure');
});
it('reviews profile sections, proposals and conflicts', async () => {
  render(<MemoryCenter />);
  await click('我');
  expect(await screen.findByDisplayValue('茶')).toBeTruthy();
  await click('批准');
  await action('approve');
  await click('采纳外改');
  await action('accept');
});
it('keeps hard filtering mandatory and unlocks the vault', async () => {
  render(<MemoryCenter />);
  await click('插件与隐私');
  expect(await screen.findByText(/硬过滤/)).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: /硬过滤/ })).toBeNull();
  fireEvent.change(screen.getByLabelText('保险箱口令'), { target: { value: 'phrase' } });
  await click('解锁');
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('memory_vault_lock', { password: 'phrase' }));
  await click('锁定');
  expect(await screen.findByText('解锁')).toBeTruthy();
});
it('shows shared team semantics and updates access', async () => {
  render(<MemoryAccess agent="agent" />);
  expect(await screen.findByText('共享团队规则文件')).toBeTruthy();
  await click('读取用户级记忆');
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('memory_center', {
      request: { action: 'access', agent: 'agent', enabled: false },
    }),
  );
});

it('separates retry from the failure and logs only the approved error code', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    invoke.mockRejectedValueOnce({ code: 'KB_STORE_UNAVAILABLE', message: 'private-path' });
    render(<MemoryCenter />);
    const alert = await screen.findByRole('alert');
    expect(warn).toHaveBeenCalledWith('[MemoryCenter]', 'KB_STORE_UNAVAILABLE');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-path');
    expect(alert.className).toContain('gap-3');
    const retry = screen.getByRole('button', { name: '重试' });
    expect(retry.className).toContain('border');
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  } finally {
    warn.mockRestore();
  }
});

it('uses the same localized Agent Memory name for navigation and library setup', () => {
  for (const [lng, title] of [['zh-CN', '智能体记忆'], ['en-US', 'Agent Memory']]) {
    expect(i18n.t('settings:agentSettings.knowledge.empty', { lng })).toContain(title + ' →');
    for (const key of ['app:globalSidebar.knowledge', 'launcher:memory.title'] as const) {
      expect(i18n.t(key, { lng })).toBe(title);
    }
  }
});
