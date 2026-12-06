import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
  listenWithCleanup: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: mocks.listenWithCleanup }));

import { HubSkillsPanel } from './HubSkillsPanel';

const skill = (over: Record<string, unknown>) => ({
  name: 'invoice',
  description: '发票整理',
  policy: 'required',
  currentVersion: '20261202-a1b2c3d',
  installedVersion: '20261202-a1b2c3d',
  status: 'installed',
  error: null,
  ...over,
});

const state = (skills: unknown[], over: Record<string, unknown> = {}) => ({
  trustedKeys: true,
  checkedAt: 1_800_000_000,
  skills,
  lastError: null,
  ...over,
});

function renderPanel() {
  return render(
    <ToastProvider>
      <HubSkillsPanel />
    </ToastProvider>,
  );
}

describe('HubSkillsPanel', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.listenWithCleanup.mockImplementation(async (_e: string, l: (e: { payload: unknown }) => void) => {
      mocks.listener = l;
      return { unlisten: vi.fn(), isRegistered: () => true };
    });
    await i18n.changeLanguage('zh-CN');
  });

  it('lists team skills with policy and status, and offers install / update only where needed', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_skills_state')
        return state([
          skill({}),
          skill({ name: 'notes', policy: 'recommended', installedVersion: null, status: 'notInstalled' }),
          skill({ name: 'extra', policy: 'optional', installedVersion: 'v1', currentVersion: 'v2', status: 'updateAvailable' }),
          skill({ name: 'mine', status: 'conflict', installedVersion: null }),
        ]);
      throw new Error(cmd);
    });
    renderPanel();
    const invoice = await screen.findByText('invoice');
    const row = invoice.closest('li')!;
    expect(within(row).getByText('必装')).toBeInTheDocument();
    expect(within(row).getByText('已安装 20261202-a1b2c3d')).toBeInTheDocument();
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '安装 notes' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '更新 extra' })).toBeEnabled();
    expect(screen.getByText('已安装 v1，可更新到 v2')).toBeInTheDocument();
    expect(screen.getByText('本机已有同名技能（非组织安装），未覆盖')).toBeInTheDocument();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_hub_skills_sync');
  });

  it('installs on request through Rust and shows the result', async () => {
    const user = userEvent.setup();
    const onInstalled = vi.fn();
    mocks.invoke.mockImplementation(async (cmd: string, args?: { name?: string }) => {
      if (cmd === 'cmd_hub_skills_state')
        return state([skill({ name: 'notes', policy: 'recommended', installedVersion: null, status: 'notInstalled' })]);
      if (cmd === 'cmd_hub_skill_install') {
        expect(args).toEqual({ name: 'notes' });
        return state([skill({ name: 'notes', policy: 'recommended' })]);
      }
      throw new Error(cmd);
    });
    render(
      <ToastProvider>
        <HubSkillsPanel onSkillInstalled={onInstalled} />
      </ToastProvider>,
    );
    await user.click(await screen.findByRole('button', { name: '安装 notes' }));
    expect(await screen.findByText('已安装 20261202-a1b2c3d')).toBeInTheDocument();
    expect(onInstalled).toHaveBeenCalledOnce();
  });

  it('explains a refused install', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_skills_state')
        return state([skill({ name: 'notes', policy: 'optional', installedVersion: null, status: 'notInstalled' })]);
      if (cmd === 'cmd_hub_skill_install') throw { code: 'invalid_signature', message: 'x' };
      throw new Error(cmd);
    });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: '安装 notes' }));
    expect(await screen.findByText('技能包签名校验失败，已拒绝安装')).toBeInTheDocument();
  });

  it('warns and disables installs when the app has no signing key', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_skills_state')
        return state([skill({ installedVersion: null, status: 'notInstalled', error: 'no_trusted_keys' })], { trustedKeys: false });
      throw new Error(cmd);
    });
    renderPanel();
    expect(await screen.findByRole('alert')).toHaveTextContent('尚未内置组织专属技能签名公钥');
    expect(screen.getByRole('button', { name: '安装 invoice' })).toBeDisabled();
  });

  it('fetches the catalog on first open and follows Rust change events', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_skills_state') return state([], { checkedAt: null });
      if (cmd === 'cmd_hub_skills_sync') return state([]);
      throw new Error(cmd);
    });
    renderPanel();
    expect(await screen.findByText('所属组织还没有发布技能。')).toBeInTheDocument();
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_skills_sync');
    await waitFor(() => expect(mocks.listener).toBeDefined());
    act(() => mocks.listener?.({ payload: state([skill({})]) }));
    expect(await screen.findByText('invoice')).toBeInTheDocument();
  });
});
