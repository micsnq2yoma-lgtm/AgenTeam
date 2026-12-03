import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  updateConfig: vi.fn(),
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
  listenWithCleanup: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({ config: { cloudSpeechUploadConsent: true }, updateConfig: mocks.updateConfig }),
}));
vi.mock('@/utils/tauriListen', () => ({ listenWithCleanup: mocks.listenWithCleanup }));

import { HubAccountSection } from './HubAccountSection';

const signedOut = {
  baseUrl: 'https://hub.example.com',
  state: 'signedOut',
  userId: null,
  deviceId: null,
  identities: [],
};
const signedIn = {
  ...signedOut,
  state: 'signedIn',
  userId: 'user-1',
  deviceId: 'device-1',
  identities: [{ kind: 'email', value: 'alice@example.com' }],
};

function renderSection() {
  return render(
    <ToastProvider>
      <HubAccountSection />
    </ToastProvider>,
  );
}

describe('HubAccountSection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.listener = undefined;
    mocks.listenWithCleanup.mockImplementation(async (_event: string, listener: (e: { payload: unknown }) => void) => {
      mocks.listener = listener;
      return { unlisten: vi.fn(), isRegistered: () => true };
    });
    await i18n.changeLanguage('zh-CN');
  });

  it('revokes upload permission without changing the team account', async () => {
    mocks.invoke.mockResolvedValue(signedOut);
    renderSection();
    await userEvent.click(await screen.findByRole('button', { name: '撤回云转写音频上传授权' }));
    expect(mocks.updateConfig).toHaveBeenCalledWith({ cloudSpeechUploadConsent: false });
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_hub_logout');
  });

  it('asks for the Hub address first and saves it through Rust', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string, args?: { baseUrl?: string }) => {
      if (cmd === 'cmd_hub_account_status') return { ...signedOut, baseUrl: null };
      if (cmd === 'cmd_hub_set_base_url') return { ...signedOut, baseUrl: args?.baseUrl };
      throw new Error(cmd);
    });
    renderSection();
    expect(await screen.findByLabelText('Hub 地址')).toHaveValue('');
    expect(screen.queryByText('登录团队账号')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Hub 地址'), 'https://hub.example.com');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_set_base_url', { baseUrl: 'https://hub.example.com' });
    expect(await screen.findByRole('region', { name: '登录团队账号' })).toBeInTheDocument();
  });

  it('sends a code, counts down, and signs in', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_send_code') return { cooldownSeconds: 60, expiresInSeconds: 600 };
      if (cmd === 'cmd_hub_verify_code') return signedIn;
      throw new Error(cmd);
    });
    renderSection();
    await user.type(await screen.findByLabelText('邮箱'), ' alice@example.com ');
    await user.click(screen.getByRole('button', { name: '获取验证码' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_send_code', { kind: 'email', identifier: 'alice@example.com' });
    expect(await screen.findByRole('button', { name: '60 秒后重发' })).toBeDisabled();

    await user.type(screen.getByLabelText('验证码'), '12a3456');
    expect(screen.getByLabelText('验证码')).toHaveValue('123456');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_verify_code', {
      kind: 'email',
      identifier: 'alice@example.com',
      code: '123456',
    });
    expect(await screen.findByText('邮箱：alice@example.com')).toBeInTheDocument();
  });

  it('shows Hub error codes as readable messages and keeps the form', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_send_code') return { cooldownSeconds: 0, expiresInSeconds: 600 };
      if (cmd === 'cmd_hub_verify_code') throw { code: 'not_invited', message: 'x' };
      throw new Error(cmd);
    });
    renderSection();
    await user.click(await screen.findByRole('radio', { name: '手机号' }));
    await user.type(screen.getByLabelText('手机号'), '13800000000');
    await user.click(screen.getByRole('button', { name: '获取验证码' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_send_code', { kind: 'sms', identifier: '13800000000' });
    await user.type(await screen.findByLabelText('验证码'), '123456');
    await user.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByText('该手机号或邮箱尚未受邀，请联系团队管理员')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '登录团队账号' })).toBeInTheDocument();
  });

  it('starts the resend countdown from a rate limit', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_send_code') throw { code: 'rate_limited', message: 'x', retryAfterSeconds: 42 };
      throw new Error(cmd);
    });
    renderSection();
    await user.type(await screen.findByLabelText('邮箱'), 'alice@example.com');
    await user.click(screen.getByRole('button', { name: '获取验证码' }));
    expect(await screen.findByText('操作太频繁，请 42 秒后再试')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '42 秒后重发' })).toBeDisabled();
  });

  it('explains an expired login and follows Rust status events', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return { ...signedIn, state: 'needsRelogin' };
      throw new Error(cmd);
    });
    renderSection();
    expect(await screen.findByText('登录已失效，请重新获取验证码登录。')).toBeInTheDocument();
    await waitFor(() => expect(mocks.listener).toBeDefined());
    act(() => mocks.listener?.({ payload: signedIn }));
    expect(await screen.findByRole('region', { name: '团队账号' })).toBeInTheDocument();
  });

  it('signs out', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedIn;
      if (cmd === 'cmd_hub_logout') return signedOut;
      throw new Error(cmd);
    });
    renderSection();
    await user.click(await screen.findByRole('button', { name: '退出登录' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_logout');
    expect(await screen.findByRole('region', { name: '登录团队账号' })).toBeInTheDocument();
  });
});
