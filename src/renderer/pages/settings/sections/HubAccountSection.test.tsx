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
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));

import { __resetAccountStoreForTest } from '@/features/account/accountStore';
import { HubAccountSection } from './HubAccountSection';

const signedOut = {
  baseUrl: 'https://hub.example.com',
  state: 'signedOut',
  userId: null,
  deviceId: null,
  identities: [],
  displayName: null,
  avatarSha256: null,
  generation: 0,
};
const signedIn = {
  ...signedOut,
  state: 'signedIn',
  userId: 'user-1',
  deviceId: 'device-1',
  identities: [{ kind: 'email', value: 'alice@example.com' }],
  generation: 1,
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
    __resetAccountStoreForTest();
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

  it('has no server address field: the account always uses the official Hub', async () => {
    mocks.invoke.mockResolvedValue(signedOut);
    renderSection();
    expect(await screen.findByRole('region', { name: '登录 AgenTeam 账号' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Hub 地址')).not.toBeInTheDocument();
  });

  it('shows the profile and opens the editor', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return { ...signedIn, displayName: '爱丽丝' };
      if (cmd === 'cmd_hub_skills_state') return { trustedKeys: true, checkedAt: null, skills: [], lastError: null };
      if (cmd === 'cmd_hub_update_profile') return { ...signedIn, displayName: 'Alice' };
      throw new Error(cmd);
    });
    renderSection();
    expect(await screen.findByText('爱丽丝')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '编辑资料' }));
    const input = await screen.findByLabelText('昵称');
    await user.clear(input);
    await user.type(input, ' Alice ');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_update_profile', { displayName: 'Alice' });
    expect(await screen.findByText('Alice')).toBeInTheDocument();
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
    expect(await screen.findByText('邮箱：a***@example.com')).toBeInTheDocument();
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
    expect(screen.getByRole('region', { name: '登录 AgenTeam 账号' })).toBeInTheDocument();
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
    expect(await screen.findByRole('region', { name: 'AgenTeam 账号' })).toBeInTheDocument();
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
    expect(await screen.findByRole('region', { name: '登录 AgenTeam 账号' })).toBeInTheDocument();
  });
});
