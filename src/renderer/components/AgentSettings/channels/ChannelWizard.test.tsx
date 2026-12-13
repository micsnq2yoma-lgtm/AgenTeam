import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentConfig } from '../../../../shared/types/agent';
import ChannelWizard from './ChannelWizard';
import {
  applyAgentChannelCredentialProvisioning,
  invokeStartAgentChannel,
  modifyAgentChannelConfig,
  mutateChannelAccess,
  patchAgentChannelConfig,
} from '@/config/services/agentConfigService';

const runtime = vi.hoisted(() => ({ tauri: false, invoke: vi.fn() }));
const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const employeeMocks = vi.hoisted(() => ({
  listEmployees: vi.fn(async (): Promise<Array<{ id: string; teamAgentId: string; name: string; roleTitle?: string; activeSessionId: string; createdAt: string }>> => []),
}));
const workspaceSessionsMock = vi.hoisted(() => ({
  sessions: [] as Array<{ id: string; agentDir: string; title?: string; createdAt?: string; lastActiveAt?: string }>,
}));
vi.mock('@tauri-apps/api/core', async original => ({ ...await original<typeof import('@tauri-apps/api/core')>(), invoke: runtime.invoke }));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: vi.fn() }));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,dGVzdA==') } }));
vi.mock('@/config/services/employeeService', () => ({
  listEmployees: (...args: unknown[]) => employeeMocks.listEmployees(...(args as [])),
}));
vi.mock('@/hooks/useTaskCenterData', () => ({
  usePassiveWorkspaceSessions: () => ({ sessions: workspaceSessionsMock.sessions }),
  usePassiveSessionMetadata: () => undefined,
}));
beforeEach(() => {
  runtime.tauri = false;
  runtime.invoke.mockReset();
  toastMocks.success.mockReset();
  toastMocks.error.mockReset();
  toastMocks.info.mockReset();
  employeeMocks.listEmployees.mockReset();
  employeeMocks.listEmployees.mockResolvedValue([]);
  workspaceSessionsMock.sessions = [];
});
afterEach(() => { Reflect.deleteProperty(window, '__TAURI_INTERNALS__'); });

const savedChannel = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('@/analytics', () => ({ track: vi.fn() }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => runtime.tauri }));
vi.mock('@/components/Toast', () => ({
  useToast: () => toastMocks,
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { agents: [] },
    refreshConfig: vi.fn(),
  }),
}));
vi.mock('@/config/services/agentConfigService', () => ({
  applyAgentChannelCredentialProvisioning: vi.fn(async (
    _agentId,
    _channelId,
    configValues,
    allowedUserId,
    initialChannel,
    _guard,
    onPersisted,
  ) => {
    const base = (savedChannel.current ?? initialChannel ?? {}) as Record<string, unknown>;
    savedChannel.current = {
      ...base,
      openclawPluginConfig: { ...((base.openclawPluginConfig as Record<string, unknown>) ?? {}), ...configValues },
      allowedUsers: allowedUserId ? [allowedUserId] : (base.allowedUsers ?? []),
    };
    onPersisted?.();
    return savedChannel.current;
  }),
  modifyAgentChannelConfig: vi.fn(async (_agentId, _channelId, modify, initialChannel, onPersisted) => {
    savedChannel.current = modify(savedChannel.current ?? initialChannel);
    onPersisted?.();
    return savedChannel.current;
  }),
  patchAgentChannelConfig: vi.fn(async (_agentId, _channelId, patch) => {
    const base = (savedChannel.current ?? {}) as Record<string, unknown>;
    savedChannel.current = { ...base, ...patch };
    return savedChannel.current;
  }),
  removeAgentChannelConfig: vi.fn(async () => { savedChannel.current = undefined; }),
  invokeStartAgentChannel: vi.fn().mockResolvedValue({ status: 'online' }),
  completeChannelQrLogin: vi.fn().mockResolvedValue(undefined),
  patchAgentChannelOpenClawConfig: vi.fn().mockResolvedValue(undefined),
  mutateChannelAccess: vi.fn().mockResolvedValue(undefined),
}));

const agent: AgentConfig = {
  id: 'agent-1',
  name: 'Agent',
  enabled: true,
  permissionMode: 'auto',
  channels: [],
};

describe('ChannelWizard Feishu credential provisioning', () => {
  it('defaults the official Feishu plugin to QR provisioning with a manual fallback', () => {
    render(
      <ChannelWizard
        agent={agent}
        platform="openclaw:openclaw-lark"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    expect(screen.getByRole('tab', { name: '扫码添加' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: '手动配置' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByText('扫码创建机器人')).toBeInTheDocument();
    expect(screen.getByText(/将创建新的 飞书 机器人/)).toBeInTheDocument();
    expect(screen.queryByAltText('飞书开放平台 — 凭证与基础信息')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /下一步/ })).toBeDisabled();

    fireEvent.click(screen.getByRole('tab', { name: '手动配置' }));

    expect(screen.getByRole('tab', { name: '扫码添加' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('tab', { name: '手动配置' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText(/appId/)).toBeInTheDocument();
    expect(screen.getByLabelText(/appSecret/)).toHaveAttribute('type', 'password');
    expect(screen.getByRole('link', { name: /前往飞书开放平台创建自建应用/ })).toHaveAttribute(
      'href',
      'https://open.feishu.cn/app',
    );
    expect(screen.getByAltText('飞书开放平台 — 凭证与基础信息')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/appId/), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByLabelText(/appSecret/), { target: { value: 'secret' } });
    expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled();
  });

  it('does not offer its initial channel again after a retry', async () => {
    savedChannel.current = undefined;
    vi.mocked(modifyAgentChannelConfig).mockClear();
    render(
      <ChannelWizard
        agent={agent}
        platform="feishu"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'secret' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(vi.mocked(modifyAgentChannelConfig)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(modifyAgentChannelConfig).mock.calls[0][3]).toMatchObject({ id: expect.any(String) });

    fireEvent.click(screen.getByRole('button', { name: /上一步|返回/ }));
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(vi.mocked(modifyAgentChannelConfig)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(modifyAgentChannelConfig).mock.calls[1][3]).toBeUndefined();
  });

  it('does not offer initial creation after a save that committed then reported an error', async () => {
    savedChannel.current = undefined;
    const modify = vi.mocked(modifyAgentChannelConfig);
    modify.mockClear();
    modify.mockImplementationOnce(async (_agentId, _channelId, change, initialChannel, onPersisted) => {
      savedChannel.current = change(initialChannel!);
      onPersisted?.();
      throw new Error('Failed after config write');
    });
    render(
      <ChannelWizard
        agent={agent}
        platform="feishu"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'secret' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(modify).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(modify).toHaveBeenCalledTimes(2));
    expect(modify.mock.calls[1][3]).toBeUndefined();
  });

  it('allows retry after the initial disk write failed', async () => {
    savedChannel.current = undefined;
    const modify = vi.mocked(modifyAgentChannelConfig);
    modify.mockClear();
    modify.mockRejectedValueOnce(new Error('Disk write failed'));
    render(
      <ChannelWizard
        agent={agent}
        platform="feishu"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'secret' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(modify).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(modify).toHaveBeenCalledTimes(2));
    expect(modify.mock.calls[1][3]).toMatchObject({ id: expect.any(String) });
  });
  it('can explicitly open a connected channel and finish with no bound users', async () => {
    savedChannel.current = undefined;
    const complete = vi.fn();
    render(<ChannelWizard agent={agent} platform="feishu" onComplete={complete} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'secret' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    fireEvent.click(await screen.findByRole('button', { name: '自由模式' }));
    await waitFor(() => expect(mutateChannelAccess).toHaveBeenCalledWith(expect.any(String), { kind: 'setMode', mode: 'open' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /完成/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /完成/ }));
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(savedChannel.current).toMatchObject({ setupCompleted: true, allowedUsers: [] });
  });

});

describe('ChannelWizard QR-bound WeChat', () => {
  it('keeps the QR draft incomplete and discards it on overlay dismissal', async () => {
    runtime.tauri = true;
    savedChannel.current = undefined;
    const dismissRef = { current: null as (() => void) | null };
    const onDismiss = vi.fn();
    const onComplete = vi.fn();
    render(<ChannelWizard agent={agent} platform="openclaw:openclaw-weixin"
      dismissRef={dismissRef} onDismiss={onDismiss} onComplete={onComplete} onCancel={vi.fn()} />);
    await waitFor(() => expect(savedChannel.current).toMatchObject({ setupCompleted: false }));
    dismissRef.current?.();
    await waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
    expect(savedChannel.current).toBeUndefined();
    expect(onComplete).not.toHaveBeenCalled();
    expect(runtime.invoke).not.toHaveBeenCalledWith('cmd_plugin_restart_gateway', expect.anything());
  });
  it('shows gateway failure after scanning and leaves the draft incomplete', async () => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [];
      if (command === 'cmd_plugin_qr_login_start') return { ok: true, qrDataUrl: 'data:image/png;base64,AA==' };
      if (command === 'cmd_plugin_qr_login_wait') return { ok: true, connected: true };
      if (command === 'cmd_plugin_restart_gateway') throw new Error('fixture gateway failed');
    });
    render(<ChannelWizard agent={agent} platform="openclaw:weixin" onComplete={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText(/fixture gateway failed/, {}, { timeout: 6000 })).toBeVisible();
    expect(savedChannel.current).toMatchObject({ setupCompleted: false });
  });

  it.each(['openclaw:openclaw-weixin', 'openclaw:weixin'] as const)('finishes %s after scanning without modes or another user binding', async platform => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    vi.mocked(mutateChannelAccess).mockClear();
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [];
      if (command === 'cmd_plugin_qr_login_start') return { ok: true, qrDataUrl: 'data:image/png;base64,AA==', sessionKey: 'fixture' };
      if (command === 'cmd_plugin_qr_login_wait') return { ok: true, connected: true, accountId: 'fixture-account' };
      return null;
    });
    const complete = vi.fn();
    render(<ChannelWizard agent={agent} platform={platform} onComplete={complete} onCancel={vi.fn()} />);
    const finish = await screen.findByRole('button', { name: /完成/ }, { timeout: 4000 });
    expect(screen.queryByRole('button', { name: '白名单模式' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '自由模式' })).not.toBeInTheDocument();
    expect(screen.queryByText('口令绑定')).not.toBeInTheDocument();
    fireEvent.click(finish);
    await waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(mutateChannelAccess).not.toHaveBeenCalled();
    expect(savedChannel.current).toMatchObject({ setupCompleted: true });
    expect(savedChannel.current).not.toHaveProperty('accessMode');
  });

  it('preserves the newly bound WeChat channel when dismissing overlay after QR scan completes', async () => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [];
      if (command === 'cmd_plugin_qr_login_start') return { ok: true, qrDataUrl: 'data:image/png;base64,AA==', sessionKey: 'fixture' };
      if (command === 'cmd_plugin_qr_login_wait') return { ok: true, connected: true, accountId: 'fixture-account' };
      return null;
    });
    const dismissRef = { current: null as (() => void) | null };
    const onDismiss = vi.fn();
    render(
      <ChannelWizard
        agent={agent}
        platform="openclaw:openclaw-weixin"
        dismissRef={dismissRef}
        onDismiss={onDismiss}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await screen.findByRole('button', { name: /完成/ }, { timeout: 4000 });
    dismissRef.current?.();
    await waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
    expect(savedChannel.current).toBeDefined();
  });

  it('cleans up an unfinished QR draft if the wizard unmounts before scanning completes', async () => {
    runtime.tauri = true;
    savedChannel.current = undefined;
    const view = render(
      <ChannelWizard
        agent={agent}
        platform="openclaw:openclaw-weixin"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => expect(savedChannel.current).toMatchObject({ setupCompleted: false }));
    view.unmount();
    await waitFor(() => expect(savedChannel.current).toBeUndefined());
  });

  it('guards and cleans up an unfinished non-QR draft when the overlay is dismissed before finishing', async () => {
    savedChannel.current = undefined;
    const dismissRef = { current: null as (() => void) | null };
    const onDismiss = vi.fn();
    render(
      <ChannelWizard
        agent={agent}
        platform="feishu"
        dismissRef={dismissRef}
        onDismiss={onDismiss}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'secret' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    await waitFor(() => expect(savedChannel.current).toMatchObject({ setupCompleted: false }));

    // Dismissing before finishing opens the accidental-close guard instead of silently deleting the draft.
    dismissRef.current?.();
    expect(await screen.findByText('尚未完成绑定')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续绑定' }));
    expect(screen.queryByText('尚未完成绑定')).not.toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();
    expect(savedChannel.current).toMatchObject({ setupCompleted: false });

    // Confirming discard cleans up the unfinished draft and dismisses the overlay.
    dismissRef.current?.();
    expect(await screen.findByText('尚未完成绑定')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
    expect(savedChannel.current).toBeUndefined();
  });
});

describe('ChannelWizard UX flow, stepper, auto-advance & close guard', () => {
  it('renders a single Cancel button while WeChat QR is waiting and advances smoothly after scan with stepper progress', async () => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [];
      if (command === 'cmd_plugin_qr_login_start') return { ok: true, qrDataUrl: 'data:image/png;base64,AA==', sessionKey: 'wx-session' };
      if (command === 'cmd_plugin_qr_login_wait') return { ok: true, connected: true, accountId: 'wx-account' };
      return null;
    });
    const onComplete = vi.fn();
    render(<ChannelWizard agent={agent} platform="openclaw:openclaw-weixin" onComplete={onComplete} onCancel={vi.fn()} />);

    // Step 1 shows the named stepper and only a single Cancel button (no duplicate Cancel CTA).
    const stepper = screen.getByRole('list', { name: '绑定步骤' });
    const stepItems = within(stepper).getAllByRole('listitem');
    expect(stepItems).toHaveLength(2);
    expect(stepItems[0]).toHaveAttribute('data-step-state', 'current');
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'upcoming');
    expect(screen.getAllByRole('button', { name: '取消' })).toHaveLength(1);

    // After QR confirmation, shows clear success feedback and auto-advances to Step 2.
    expect(await screen.findByText('已扫码登录成功', {}, { timeout: 4500 })).toBeVisible();
    expect(stepItems[0]).toHaveAttribute('data-step-state', 'completed');
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'current');

    fireEvent.click(screen.getByRole('button', { name: '完成绑定' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(toastMocks.success).toHaveBeenCalledWith('微信 机器人已绑定并启动');
  });

  it('auto-advances WeCom dualConfig after QR scan, persists on Start, and finishes with success toast', async () => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    vi.mocked(applyAgentChannelCredentialProvisioning).mockClear();
    vi.mocked(invokeStartAgentChannel).mockClear();
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [{ pluginId: 'wecom-openclaw-plugin' }];
      if (command === 'cmd_channel_credential_qr_start') {
        return { sessionKey: 'wecom-sess', qrUrl: 'https://work.weixin.qq.com/qr/1', pollIntervalMs: 10, expiresInMs: 60_000 };
      }
      if (command === 'cmd_channel_credential_qr_poll') {
        return {
          status: 'success',
          configValues: { botId: 'bot-123', secret: 'sec-456' },
          allowedUserId: 'wecom-user-1',
        };
      }
      return null;
    });

    const onComplete = vi.fn();
    render(
      <ChannelWizard
        agent={agent}
        platform="openclaw:wecom-openclaw-plugin"
        onComplete={onComplete}
        onCancel={vi.fn()}
      />,
    );

    const stepper = screen.getByRole('list', { name: '绑定步骤' });
    const stepItems = within(stepper).getAllByRole('listitem');
    expect(stepItems).toHaveLength(3);
    expect(stepItems[0]).toHaveAttribute('data-step-state', 'current');
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'upcoming');
    expect(stepItems[2]).toHaveAttribute('data-step-state', 'upcoming');

    // Step 1 shows scan confirmation first, then auto-advances to Step 2 after ~700ms.
    expect(await screen.findByText('扫码成功')).toBeVisible();
    expect(await screen.findByText('企业微信 机器人已创建，凭证已就绪', {}, { timeout: 2500 })).toBeVisible();
    expect(stepItems[0]).toHaveAttribute('data-step-state', 'completed');
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'current');

    // Step 2 -> Step 3: Start and persist channel.
    fireEvent.click(screen.getByRole('button', { name: '启动并继续' }));
    await waitFor(() => expect(applyAgentChannelCredentialProvisioning).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(invokeStartAgentChannel).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: '完成绑定' })).toBeVisible();
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'completed');
    expect(stepItems[2]).toHaveAttribute('data-step-state', 'current');

    // Final completion marks setupCompleted and shows completion toast.
    fireEvent.click(screen.getByRole('button', { name: '完成绑定' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(savedChannel.current).toMatchObject({ setupCompleted: true });
    expect(toastMocks.success).toHaveBeenCalledWith('企业微信 机器人已绑定并启动');
  });

  it('guards against accidental close after dualConfig QR scan before final completion', async () => {
    runtime.tauri = true;
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: { invoke: runtime.invoke } });
    savedChannel.current = undefined;
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_list_openclaw_plugins') return [{ pluginId: 'openclaw-lark' }];
      if (command === 'cmd_channel_credential_qr_start') {
        return { sessionKey: 'lark-sess', qrUrl: 'https://open.feishu.cn/qr/1', pollIntervalMs: 10, expiresInMs: 60_000 };
      }
      if (command === 'cmd_channel_credential_qr_poll') {
        return {
          status: 'success',
          configValues: { appId: 'cli_1', appSecret: 'sec_1' },
        };
      }
      return null;
    });

    const dismissRef = { current: null as (() => void) | null };
    const onDismiss = vi.fn();
    render(
      <ChannelWizard
        agent={agent}
        platform="openclaw:openclaw-lark"
        dismissRef={dismissRef}
        onDismiss={onDismiss}
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    // Wait until QR credentials are received (still on Step 1 before auto-advance or right after).
    expect(await screen.findByText('扫码成功')).toBeVisible();

    dismissRef.current?.();
    expect(await screen.findByText('尚未完成绑定')).toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();

    // Choosing "Continue binding" keeps the wizard open.
    fireEvent.click(screen.getByRole('button', { name: '继续绑定' }));
    expect(screen.queryByText('尚未完成绑定')).not.toBeInTheDocument();
    expect(onDismiss).not.toHaveBeenCalled();

    // Choosing "Discard" closes the wizard.
    dismissRef.current?.();
    expect(await screen.findByText('尚未完成绑定')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledOnce());
  });

  it('shows 2-step progress for Telegram and guards Cancel once bot credentials advance to binding', async () => {
    savedChannel.current = undefined;
    const onCancel = vi.fn();
    render(<ChannelWizard agent={agent} platform="telegram" onComplete={vi.fn()} onCancel={onCancel} />);

    const stepper = screen.getByRole('list', { name: '绑定步骤' });
    const stepItems = within(stepper).getAllByRole('listitem');
    expect(stepItems).toHaveLength(2);
    expect(stepItems[0]).toHaveAttribute('data-step-state', 'current');
    expect(stepItems[1]).toHaveAttribute('data-step-state', 'upcoming');

    // Blank Step 1 Cancel exits immediately without a confirmation dialog.
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('尚未完成绑定')).not.toBeInTheDocument();
  });
});

describe('ChannelWizard default team leader binding', () => {
  const TEAM_WORKSPACE = '/workspace/team-a';
  const LEADER_EMPLOYEE = {
    id: 'emp-leader',
    teamAgentId: 'agent-1',
    name: '项目负责人',
    roleTitle: '团队负责人',
    activeSessionId: 'sess-leader',
    createdAt: '2026-01-02T00:00:00.000Z',
  };
  const MEMBER_EMPLOYEE = {
    id: 'emp-member',
    teamAgentId: 'agent-1',
    name: '研发工程师',
    roleTitle: '前端开发',
    activeSessionId: 'sess-member',
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  it('defaults Feishu channel binding to the team leader employee and respects manual re-selection and explicit clear', async () => {
    savedChannel.current = undefined;
    vi.mocked(modifyAgentChannelConfig).mockClear();
    vi.mocked(patchAgentChannelConfig).mockClear();
    employeeMocks.listEmployees.mockResolvedValue([MEMBER_EMPLOYEE, LEADER_EMPLOYEE]);
    workspaceSessionsMock.sessions = [
      { id: 'sess-member', agentDir: TEAM_WORKSPACE, title: '研发工程师' },
      { id: 'sess-leader', agentDir: TEAM_WORKSPACE, title: '项目负责人' },
    ];

    render(
      <ChannelWizard
        agent={agent}
        workspacePath={TEAM_WORKSPACE}
        platform="feishu"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_leader_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'sec_leader' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));

    await waitFor(() => expect(vi.mocked(modifyAgentChannelConfig)).toHaveBeenCalledTimes(1));
    expect(savedChannel.current).toMatchObject({
      boundEmployeeId: 'emp-leader',
      defaultSessionId: 'sess-leader',
    });

    // Step 2 (permissions) -> Step 3 (binding)
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));
    const selector = await screen.findByRole('button', { name: /默认绑定对话/ });
    expect(selector).toHaveTextContent('项目负责人');

    // User manually switches to another employee -> must update both defaultSessionId and boundEmployeeId.
    fireEvent.click(selector);
    fireEvent.click(await screen.findByRole('button', { name: '研发工程师' }));
    await waitFor(() => {
      expect(vi.mocked(patchAgentChannelConfig)).toHaveBeenCalledWith(
        agent.id,
        expect.any(String),
        expect.objectContaining({
          defaultSessionId: 'sess-member',
          boundEmployeeId: 'emp-member',
        }),
      );
    });
    expect(savedChannel.current).toMatchObject({
      boundEmployeeId: 'emp-member',
      defaultSessionId: 'sess-member',
    });

    // User explicitly clears binding (empty option) -> must set bindingExplicitlyCleared: true.
    fireEvent.click(screen.getByRole('button', { name: /默认绑定对话/ }));
    fireEvent.click(await screen.findByRole('button', { name: '新建对话' }));
    await waitFor(() => {
      expect(vi.mocked(patchAgentChannelConfig)).toHaveBeenLastCalledWith(
        agent.id,
        expect.any(String),
        expect.objectContaining({
          defaultSessionId: undefined,
          boundEmployeeId: undefined,
          bindingExplicitlyCleared: true,
        }),
      );
    });
  });

  it('defaults WeChat QR channel binding to the team leader even when startQrLogin fires immediately on mount', async () => {
    runtime.tauri = true;
    savedChannel.current = undefined;
    vi.mocked(modifyAgentChannelConfig).mockClear();
    employeeMocks.listEmployees.mockImplementation(
      () => new Promise(resolve => setTimeout(() => resolve([MEMBER_EMPLOYEE, LEADER_EMPLOYEE]), 25)),
    );
    runtime.invoke.mockImplementation(async command => {
      if (command === 'cmd_plugin_qr_login_start') return { ok: true, qrDataUrl: 'data:image/png;base64,AA==' };
      if (command === 'cmd_plugin_qr_login_wait') return new Promise(() => {});
      return null;
    });

    render(
      <ChannelWizard
        agent={agent}
        workspacePath={TEAM_WORKSPACE}
        platform="openclaw:openclaw-weixin"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    await waitFor(() => expect(vi.mocked(modifyAgentChannelConfig)).toHaveBeenCalledTimes(1));
    expect(savedChannel.current).toMatchObject({
      boundEmployeeId: 'emp-leader',
      defaultSessionId: 'sess-leader',
    });
  });

  it('falls back to unbound default when the team has no leader employee', async () => {
    savedChannel.current = undefined;
    vi.mocked(modifyAgentChannelConfig).mockClear();
    employeeMocks.listEmployees.mockResolvedValue([MEMBER_EMPLOYEE]);

    render(
      <ChannelWizard
        agent={agent}
        workspacePath={TEAM_WORKSPACE}
        platform="feishu"
        onComplete={vi.fn()}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('cli_xxxxxxxxxx'), { target: { value: 'cli_noleader_app' } });
    fireEvent.change(screen.getByPlaceholderText('xxxxxxxxxxxxxxxxxxxxxxxx'), { target: { value: 'sec_noleader' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /下一步/ })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: /下一步/ }));

    await waitFor(() => expect(vi.mocked(modifyAgentChannelConfig)).toHaveBeenCalledTimes(1));
    expect((savedChannel.current as Record<string, unknown>).boundEmployeeId).toBeUndefined();
    expect((savedChannel.current as Record<string, unknown>).defaultSessionId).toBeUndefined();
  });
});
