import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/openExternal', () => ({ openExternal: mocks.openExternal }));

import { MailAccountsSection } from './MailAccountsSection';

const DAY = 24 * 60 * 60 * 1000;
const AUTHORIZED = Date.UTC(2026, 10, 20, 12);
const passwordAccount = {
  name: 'qq-home',
  provider: 'qq',
  address: 'me@qq.example',
  auth: 'password',
  enabled: true,
  authorizedAtMs: null,
  authorizationExpiresAtMs: null,
  reauthorizationRequired: false,
};
const oauthAccount = {
  name: 'gmail-work',
  provider: 'gmail',
  address: 'me@gmail.example',
  auth: 'oauth',
  enabled: true,
  authorizedAtMs: AUTHORIZED,
  authorizationExpiresAtMs: AUTHORIZED + 7 * DAY,
  reauthorizationRequired: false,
};

function settings(accounts: unknown[], gmailOAuthClientId: string | null = null) {
  return { accounts, gmailOAuthClientId };
}

function renderSection() {
  return render(
    <ToastProvider>
      <MailAccountsSection />
    </ToastProvider>,
  );
}

describe('MailAccountsSection', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage('zh-CN');
  });

  it('states the no-send boundary and the HTTP-proxy limitation', async () => {
    mocks.invoke.mockResolvedValue(settings([]));
    renderSection();
    expect(await screen.findByText('还没有连接邮箱。')).toBeInTheDocument();
    expect(screen.getByText(/不发送、不删除、不移动邮件/)).toBeInTheDocument();
    expect(screen.getByText(/仅配置 HTTP 代理时，IMAP 连接可能不经过同一出口/)).toBeInTheDocument();
  });

  it('hands the authorization code to Rust once and keeps it out of state and the DOM', async () => {
    const user = userEvent.setup();
    const SECRET = 'abcd-efgh-SECRET-1234';
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_mail_settings') return settings([]);
      if (cmd === 'cmd_mail_add_account') return passwordAccount;
      if (cmd === 'cmd_mail_test_connection') return { draftsMailbox: 'Drafts' };
      throw new Error(cmd);
    });
    const { container } = renderSection();
    await screen.findByText('还没有连接邮箱。');
    await user.click(screen.getByRole('radio', { name: 'QQ 邮箱' }));
    await user.type(screen.getByLabelText('账号名称'), 'qq-home');
    await user.type(screen.getByLabelText('邮箱地址'), 'me@qq.example');
    const code = screen.getByLabelText('客户端授权码');
    expect(code).toHaveAttribute('type', 'password');
    await user.type(code, SECRET);
    await user.click(screen.getByRole('button', { name: '添加并测试' }));

    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_mail_test_connection', { name: 'qq-home' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_mail_add_account', {
      name: 'qq-home',
      provider: 'qq',
      address: 'me@qq.example',
      password: SECRET,
    });
    // Only the add command ever carried it.
    const carriers = mocks.invoke.mock.calls.filter(([, args]) => JSON.stringify(args ?? {}).includes(SECRET));
    expect(carriers.map(([cmd]) => cmd)).toEqual(['cmd_mail_add_account']);
    expect(code).toHaveValue('');
    expect(container.innerHTML).not.toContain(SECRET);
  });

  it('shows when a Google authorization was granted and when it is expected to expire', async () => {
    mocks.invoke.mockResolvedValue(settings([oauthAccount, passwordAccount], '123.apps.googleusercontent.com'));
    renderSection();
    const date = new Date(AUTHORIZED).toLocaleDateString('zh-CN');
    const expires = new Date(AUTHORIZED + 7 * DAY).toLocaleDateString('zh-CN');
    expect(await screen.findByText(`授权于 ${date}，预计 ${expires} 失效`)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '重新授权' })).toHaveLength(1);
  });

  it('flags an expired grant but opens a browser only when the user asks', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_mail_settings') {
        return settings([{ ...oauthAccount, reauthorizationRequired: true }], '123.apps.googleusercontent.com');
      }
      if (cmd === 'cmd_mail_oauth_begin') return { authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' };
      if (cmd === 'cmd_mail_oauth_complete') return oauthAccount;
      throw new Error(cmd);
    });
    renderSection();
    expect(await screen.findByText('授权已失效，需要重新授权。')).toBeInTheDocument();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_mail_oauth_begin', expect.anything());

    await user.click(screen.getByRole('button', { name: '重新授权' }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_mail_oauth_complete'));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_mail_oauth_begin', {
      name: 'gmail-work',
      address: null,
      reauthorize: true,
    });
    expect(mocks.openExternal).toHaveBeenCalledWith('https://accounts.google.com/o/oauth2/v2/auth?x=1');
  });

  it('removes an account only after confirmation', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_mail_settings') return settings([passwordAccount]);
      if (cmd === 'cmd_mail_remove_account') return settings([]);
      throw new Error(cmd);
    });
    renderSection();
    await user.click(await screen.findByRole('button', { name: '删除' }));
    expect(mocks.invoke).not.toHaveBeenCalledWith('cmd_mail_remove_account', expect.anything());
    const dialogButtons = await screen.findAllByRole('button', { name: '删除' });
    await user.click(dialogButtons[dialogButtons.length - 1]);
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_mail_remove_account', { name: 'qq-home' }));
    expect(await screen.findByText('还没有连接邮箱。')).toBeInTheDocument();
  });

  it('maps the stable error code to an actionable message', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_mail_settings') return settings([passwordAccount]);
      if (cmd === 'cmd_mail_test_connection') throw { code: 'imap_disabled', detail: 'IMAP is off' };
      throw new Error(cmd);
    });
    renderSection();
    await user.click(await screen.findByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('该邮箱未开启 IMAP，请先在邮箱网页设置中开启。')).toBeInTheDocument();
  });
});
