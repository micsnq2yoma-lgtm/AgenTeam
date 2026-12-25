import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastProvider } from '@/components/Toast';
import { i18n } from '@/i18n';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listener: undefined as undefined | ((event: { payload: unknown }) => void),
  consent: true,
  updateConfig: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('@/utils/browserMock', () => ({ isTauriEnvironment: () => true }));
vi.mock('@/utils/openExternal', () => ({ openExternal: mocks.openExternal }));
vi.mock('@/utils/tauriListen', () => ({
  listenWithCleanup: async (_event: string, listener: (e: { payload: unknown }) => void) => {
    mocks.listener = listener;
    return { unlisten: vi.fn(), isRegistered: () => true };
  },
}));
vi.mock('@/hooks/useConfig', () => ({
  useConfig: () => ({
    config: { cloudSpeechUploadConsent: mocks.consent },
    updateConfig: mocks.updateConfig,
  }),
}));

import { CUSTOM_EVENTS } from '../../../shared/constants';
import AccountEntry from './AccountEntry';
import { accountDisplayName, maskIdentity } from './accountDisplay';
import { __resetAccountStoreForTest, getAccountSnapshot, retainAccountProjection } from './accountStore';
import {
  AvatarCropDialog,
  clampCropOffset,
  computeBaseScale,
  rotatedDimensions,
} from './AvatarCropDialog';
import { HUB_PRIVACY_URL, HUB_TERMS_URL } from './LoginDialog';
import { extractOrgMonogram, OrgEmblem, resolveOrgPalette } from './OrgEmblem';

const signedOut = {
  baseUrl: 'https://api.agenteamhub.com',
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
  identities: [{ kind: 'phone', value: '+8613812345678' }],
  generation: 1,
};

beforeEach(async () => {
  vi.clearAllMocks();
  __resetAccountStoreForTest();
  mocks.listener = undefined;
  mocks.consent = true;
  mocks.updateConfig.mockResolvedValue(undefined);
  await i18n.changeLanguage('zh-CN');
});

describe('accountDisplay', () => {
  it('prefers the display name and masks identities otherwise', () => {
    expect(maskIdentity({ kind: 'phone', value: '+8613812345678' })).toBe('138****5678');
    expect(maskIdentity({ kind: 'email', value: 'alice@example.com' })).toBe('a***@example.com');
    expect(accountDisplayName(signedIn as never, 'x')).toBe('138****5678');
    expect(accountDisplayName({ ...signedIn, displayName: ' 爱丽丝 ' } as never, 'x')).toBe('爱丽丝');
    expect(accountDisplayName(null, '登录')).toBe('登录');
  });
});

describe('accountStore', () => {
  it('follows pushed status and loads the avatar for the current hash only', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_avatar') return 'data:image/webp;base64,AAAA';
      throw new Error(cmd);
    });
    const release = retainAccountProjection();
    await waitFor(() => expect(getAccountSnapshot().status?.state).toBe('signedOut'));

    act(() => mocks.listener?.({ payload: { ...signedIn, avatarSha256: 'a'.repeat(64) } }));
    await waitFor(() => expect(getAccountSnapshot().avatarUrl).toBe('data:image/webp;base64,AAAA'));

    // Signing out drops the previous account's image at once.
    act(() => mocks.listener?.({ payload: { ...signedOut, generation: 2 } }));
    expect(getAccountSnapshot().avatarUrl).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === 'cmd_hub_avatar')).toHaveLength(1);
    release();
  });

  it('never lets a slower initial read overwrite a newer push', async () => {
    let resolveRead: (value: unknown) => void = () => {};
    mocks.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return new Promise((r) => { resolveRead = r; });
      return Promise.resolve(null);
    });
    const release = retainAccountProjection();
    await waitFor(() => expect(mocks.listener).toBeDefined());
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_account_status'));
    act(() => mocks.listener?.({ payload: signedIn }));
    await act(async () => resolveRead(signedOut));
    expect(getAccountSnapshot().status?.state).toBe('signedIn');
    release();
  });
});

describe('AccountEntry', () => {
  function renderEntry(
    options: {
      expanded?: boolean;
      appearance?: 'default' | 'toolbar';
      onOpenSurface?: ReturnType<typeof vi.fn>;
    } = {},
  ) {
    const onOpenSurface = options.onOpenSurface ?? vi.fn();
    render(
      <ToastProvider>
        <AccountEntry
          expanded={options.expanded ?? true}
          appearance={options.appearance}
          onOpenSurface={onOpenSurface}
        />
      </ToastProvider>,
    );
    return { onOpenSurface };
  }

  it('defaults to phone login, isolates phone/email inputs across tab switches, omits redundant hints, and signs in in place', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_send_code') return { cooldownSeconds: 60, expiresInSeconds: 600 };
      if (cmd === 'cmd_hub_verify_code') return { ...signedIn, displayName: '爱丽丝' };
      return null;
    });
    const { onOpenSurface } = renderEntry();
    const trigger = await screen.findByRole('button', { name: '登录' });
    await user.click(trigger);

    expect(onOpenSurface).toHaveBeenCalledOnce();
    const dialog = await screen.findByRole('dialog', { name: '登录 AgenTeam 账号' });
    expect(dialog).toBeInTheDocument();
    const logo = dialog.querySelector('svg');
    expect(logo).toBeInTheDocument();
    expect(logo).toHaveClass('h-8', 'w-8', 'shrink-0');
    expect(logo).not.toHaveClass('rounded-lg');
    expect(within(dialog).queryByText('不离开当前页面，使用验证码快速登录')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('模型 API、邮箱等密钥仍只保存在本机')).not.toBeInTheDocument();

    const radios = within(dialog).getAllByRole('radio');
    expect(radios.map((radio) => radio.textContent)).toEqual(['手机号', '邮箱']);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');

    // Type phone + code, switch to email: input and code must not bleed across tabs.
    await user.type(within(dialog).getByLabelText('手机号'), '13800001111');
    await user.type(within(dialog).getByLabelText('验证码'), '9999');
    await user.click(within(dialog).getByRole('radio', { name: '邮箱' }));
    expect(within(dialog).getByLabelText('邮箱')).toHaveValue('');
    expect(within(dialog).getByLabelText('验证码')).toHaveValue('');

    await user.type(within(dialog).getByLabelText('邮箱'), 'alice@example.com');
    // Switching back to phone restores only the phone value.
    await user.click(within(dialog).getByRole('radio', { name: '手机号' }));
    expect(within(dialog).getByLabelText('手机号')).toHaveValue('13800001111');
    await user.click(within(dialog).getByRole('radio', { name: '邮箱' }));
    expect(within(dialog).getByLabelText('邮箱')).toHaveValue('alice@example.com');

    await user.click(within(dialog).getByRole('button', { name: '获取验证码' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_send_code', { kind: 'email', identifier: 'alice@example.com' });

    await user.type(within(dialog).getByLabelText('验证码'), '123456');
    await user.click(within(dialog).getByRole('button', { name: '登录' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_verify_code', {
      kind: 'email',
      identifier: 'alice@example.com',
      code: '123456',
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '登录 AgenTeam 账号' })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('button', { name: '爱丽丝' })).toBeInTheDocument();
  });

  it('opens LoginDialog in place when receiving OPEN_ACCOUNT_LOGIN event', async () => {
    mocks.invoke.mockResolvedValue(signedOut);
    renderEntry();
    await screen.findByRole('button', { name: '登录' });
    act(() => {
      window.dispatchEvent(new CustomEvent(CUSTOM_EVENTS.OPEN_ACCOUNT_LOGIN));
    });
    expect(await screen.findByRole('dialog', { name: '登录 AgenTeam 账号' })).toBeInTheDocument();
  });

  it('stays accessible in rail mode and opens the login dialog from the rail avatar', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockResolvedValue(signedOut);
    renderEntry({ expanded: false });
    const railTrigger = await screen.findByRole('button', { name: '登录' });
    expect(railTrigger).toHaveAttribute('data-global-account-trigger');
    await user.click(railTrigger);
    expect(await screen.findByRole('dialog', { name: '登录 AgenTeam 账号' })).toBeInTheDocument();
  });

  it('consolidates profile, identities, cloud speech consent, and logout in the sidebar account panel without settings nav', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return { ...signedIn, displayName: '爱丽丝' };
      if (cmd === 'cmd_hub_refresh_profile') return { ...signedIn, displayName: '爱丽丝' };
      if (cmd === 'cmd_hub_logout') return { ...signedOut, generation: 2 };
      return null;
    });
    renderEntry();
    await user.click(await screen.findByRole('button', { name: '爱丽丝' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_refresh_profile');
    expect(await screen.findByRole('dialog', { name: '账号菜单' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '账号设置' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '编辑资料' }));
    const profileDialog = await screen.findByRole('dialog', { name: '个人资料' });
    expect(within(profileDialog).getByText('138****5678')).toBeInTheDocument();
    const speechSwitch = within(profileDialog).getByRole('switch', { name: '云端语音授权' });
    expect(speechSwitch).toHaveAttribute('aria-checked', 'true');
    await user.click(speechSwitch);
    await waitFor(() => expect(mocks.updateConfig).toHaveBeenCalledWith({ cloudSpeechUploadConsent: false }));
    const closeButtons = within(profileDialog).getAllByRole('button', { name: '关闭' });
    await user.click(closeButtons[closeButtons.length - 1]);

    await user.click(await screen.findByRole('button', { name: '爱丽丝' }));
    await user.click(screen.getByRole('button', { name: '退出登录' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_logout');
    expect(await screen.findByRole('button', { name: '登录' })).toBeInTheDocument();
  });

  it('opens the relogin dialog directly when the session has expired', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockResolvedValue({ ...signedIn, state: 'needsRelogin' });
    renderEntry();
    await user.click(await screen.findByRole('button', { name: '重新登录' }));
    expect(await screen.findByRole('dialog', { name: '重新验证 AgenTeam 账号' })).toBeInTheDocument();
    expect(screen.getByText('登录已失效，请重新获取验证码登录。')).toBeInTheDocument();
  });

  it('opens Terms and Privacy external links from LoginDialog and surfaces open-registration errors and neutral send toasts', async () => {
    const user = userEvent.setup();
    const errorQueue: Array<string | null> = [
      'upgrade_required',
      'unsupported_email_domain',
      'invalid_challenge',
      'challenge_required',
      'not_invited',
      null,
    ];
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status') return signedOut;
      if (cmd === 'cmd_hub_send_code') {
        const nextError = errorQueue.shift();
        if (nextError) throw { code: nextError, message: nextError };
        return { cooldownSeconds: 60, expiresInSeconds: 600 };
      }
      return null;
    });

    renderEntry();
    await user.click(await screen.findByRole('button', { name: '登录' }));
    const dialog = await screen.findByRole('dialog', { name: '登录 AgenTeam 账号' });

    await user.click(within(dialog).getByRole('button', { name: '服务条款' }));
    expect(mocks.openExternal).toHaveBeenCalledWith(HUB_TERMS_URL);
    await user.click(within(dialog).getByRole('button', { name: '隐私政策' }));
    expect(mocks.openExternal).toHaveBeenCalledWith(HUB_PRIVACY_URL);

    await user.type(within(dialog).getByLabelText('手机号'), '13800001111');
    const sendBtn = within(dialog).getByRole('button', { name: '获取验证码' });

    await user.click(sendBtn);
    expect(await screen.findByText('请更新至最新版 AgenTeam 后重试')).toBeInTheDocument();

    await user.click(sendBtn);
    expect(await screen.findByText('暂不支持该邮箱域名，请更换常用邮箱')).toBeInTheDocument();

    await user.click(sendBtn);
    expect(await screen.findByText('安全校验失败，请重试')).toBeInTheDocument();

    await user.click(sendBtn);
    expect(await screen.findByText('需要完成安全校验，请更新客户端后重试')).toBeInTheDocument();

    await user.click(sendBtn);
    expect(await screen.findByText('该手机号或邮箱尚未受邀，请联系组织管理员')).toBeInTheDocument();

    await user.click(sendBtn);
    expect(await screen.findByText('验证码短信已发送')).toBeInTheDocument();
  });

  it('supports joining and leaving teams in ProfileDialog with error mapping', async () => {
    const user = userEvent.setup();
    const initialStatus = {
      ...signedIn,
      displayName: '爱丽丝',
      teams: [{ id: 'team-1', slug: 'eentmzk', name: 'EENT 麻醉科', role: 'member', joinedAt: '2026-12-06T00:00:00Z' }],
      speechQuota: { enabled: true, dailyMinutes: 120, monthlyMinutes: 1800 },
    };
    const joinedStatus = {
      ...initialStatus,
      teams: [
        { id: 'team-1', slug: 'eentmzk', name: 'EENT 麻醉科', role: 'member', joinedAt: '2026-12-06T00:00:00Z' },
        { id: 'team-2', slug: 'beta', name: 'Beta', role: 'admin', joinedAt: '2026-12-07T00:00:00Z' },
      ],
    };
    const leftStatus = {
      ...initialStatus,
      teams: [{ id: 'team-2', slug: 'beta', name: 'Beta', role: 'admin', joinedAt: '2026-12-07T00:00:00Z' }],
    };

    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'cmd_hub_account_status' || cmd === 'cmd_hub_refresh_profile') return initialStatus;
      if (cmd === 'cmd_hub_join_team') {
        if (args?.code === 'BAD') throw { code: 'invalid_team_code', message: 'invalid_team_code' };
        if (args?.code === 'DUP') throw { code: 'already_team_member', message: 'already_team_member' };
        return joinedStatus;
      }
      if (cmd === 'cmd_hub_leave_team') return leftStatus;
      return null;
    });

    renderEntry();
    await user.click(await screen.findByRole('button', { name: '爱丽丝' }));
    // Sidebar account popover shows the organization badge strip when signed in with teams.
    const menuOrgStrip = document.querySelector('[data-account-menu-org-strip]') as HTMLElement;
    expect(menuOrgStrip).toBeInTheDocument();
    expect(within(menuOrgStrip).getByText('EENT 麻醉科')).toBeInTheDocument();
    await user.click(menuOrgStrip);

    const profileDialog = await screen.findByRole('dialog', { name: '个人资料' });
    expect(within(profileDialog).getByText('所属组织')).toBeInTheDocument();
    expect(within(profileDialog).getByText('已认证')).toBeInTheDocument();
    expect(within(profileDialog).getByText('EENT 麻醉科')).toBeInTheDocument();
    expect(within(profileDialog).getByText('语音 120分/日')).toBeInTheDocument();
    expect(within(profileDialog).getByText('@eentmzk')).toBeInTheDocument();

    // When teams exist, join form is collapsed behind "+ 加入其他组织".
    expect(within(profileDialog).queryByPlaceholderText('输入组织码')).not.toBeInTheDocument();
    await user.click(within(profileDialog).getByRole('button', { name: '加入其他组织' }));

    const teamCodeInput = within(profileDialog).getByPlaceholderText('输入组织码');
    const joinBtn = within(profileDialog).getByRole('button', { name: '加入' });
    expect(joinBtn).toBeDisabled();

    await user.type(teamCodeInput, 'BAD');
    await user.click(joinBtn);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_join_team', { code: 'BAD' });
    expect(await screen.findByText('组织码无效或已过期')).toBeInTheDocument();

    await user.clear(teamCodeInput);
    await user.type(teamCodeInput, 'DUP');
    await user.click(joinBtn);
    expect(await screen.findByText('已在该组织中')).toBeInTheDocument();

    await user.clear(teamCodeInput);
    await user.type(teamCodeInput, 'BETA-2026');
    await user.click(joinBtn);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_join_team', { code: 'BETA-2026' });
    expect(await within(profileDialog).findByText('Beta')).toBeInTheDocument();

    await user.click(within(profileDialog).getByRole('button', { name: '退出 EENT 麻醉科' }));
    expect(await screen.findByText('确认退出「EENT 麻醉科」？退出后将无法继续同步该组织专属插件与配额。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '退出' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_leave_team', { teamId: 'team-1' });
    await waitFor(() => {
      expect(within(profileDialog).queryByText('EENT 麻醉科')).not.toBeInTheDocument();
    });
    expect(within(profileDialog).getByText('Beta')).toBeInTheDocument();
  });

  it('completes self-service account deletion after verification code confirmation and handles sole_team_owner', async () => {
    const user = userEvent.setup();
    const dualIdentityStatus = {
      ...signedIn,
      displayName: '爱丽丝',
      identities: [
        { kind: 'phone', value: '+8613812345678' },
        { kind: 'email', value: 'alice@example.com' },
      ],
    };
    let failOwnerOnce = true;

    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_account_status' || cmd === 'cmd_hub_refresh_profile') return dualIdentityStatus;
      if (cmd === 'cmd_hub_send_delete_code') return { cooldownSeconds: 60, expiresInSeconds: 600 };
      if (cmd === 'cmd_hub_delete_account') {
        if (failOwnerOnce) {
          failOwnerOnce = false;
          throw { code: 'sole_team_owner', message: 'sole_team_owner' };
        }
        return undefined;
      }
      return null;
    });

    renderEntry();
    await user.click(await screen.findByRole('button', { name: '爱丽丝' }));
    await user.click(screen.getByRole('button', { name: '编辑资料' }));
    const profileDialog = await screen.findByRole('dialog', { name: '个人资料' });

    await user.click(within(profileDialog).getByRole('button', { name: '注销账号' }));
    const deleteDialog = await screen.findByRole('dialog', { name: '注销账号' });
    expect(within(deleteDialog).getByText('138****5678')).toBeInTheDocument();

    // Switch verification identity to email.
    await user.click(within(deleteDialog).getByRole('radio', { name: '邮箱' }));
    expect(within(deleteDialog).getByText('a***@example.com')).toBeInTheDocument();

    await user.click(within(deleteDialog).getByRole('button', { name: '获取验证码' }));
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_send_delete_code', { kind: 'email' });
    expect(await screen.findByText('验证码邮件已发送')).toBeInTheDocument();
    expect(within(deleteDialog).getByRole('button', { name: '60 秒后重发' })).toBeDisabled();

    const codeInput = within(deleteDialog).getByLabelText('验证码');
    const confirmBtn = within(deleteDialog).getByRole('button', { name: '确认注销' });
    expect(confirmBtn).toBeDisabled();

    await user.type(codeInput, '123456');
    await user.click(confirmBtn);
    expect(mocks.invoke).toHaveBeenCalledWith('cmd_hub_delete_account', { kind: 'email', code: '123456' });
    expect(await screen.findByText('你是组织的唯一所有者，请先移交所有权或解散组织后再注销')).toBeInTheDocument();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '注销账号' })).not.toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: '个人资料' })).not.toBeInTheDocument();
    });
    expect(await screen.findByRole('button', { name: '登录' })).toBeInTheDocument();
  });

  it('renders a symmetric 32x32 toolbar button without dashed border when signed out and centers a 20px round avatar when signed in', async () => {
    const user = userEvent.setup();
    mocks.invoke.mockResolvedValue(signedOut);
    renderEntry({ expanded: false, appearance: 'toolbar' });

    const signedOutTrigger = await screen.findByRole('button', { name: '登录' });
    expect(signedOutTrigger).toHaveAttribute('data-global-sidebar-footer-button');
    expect(signedOutTrigger).toHaveClass('w-8', 'h-8', 'rounded-lg', 'border');
    expect(signedOutTrigger.querySelector('.border-dashed')).toBeNull();
    expect(signedOutTrigger.querySelector('.app-icon-user')).toHaveClass('h-4', 'w-4');

    await user.click(signedOutTrigger);
    const loginDialog = await screen.findByRole('dialog', { name: '登录 AgenTeam 账号' });
    expect(loginDialog).toBeInTheDocument();
    expect(signedOutTrigger).toHaveClass('border-[var(--line-strong)]', 'bg-[var(--paper-elevated)]', 'shadow-xs');
    await user.click(within(loginDialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '登录 AgenTeam 账号' })).not.toBeInTheDocument();
    });
    expect(signedOutTrigger).toHaveFocus();

    // Transition to signed-in account and verify compact centered round avatar + menu focus restore.
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'cmd_hub_refresh_profile') return { ...signedIn, displayName: '鲁杰' };
      return null;
    });
    act(() => mocks.listener?.({ payload: { ...signedIn, displayName: '鲁杰' } }));

    const signedInTrigger = await screen.findByRole('button', { name: '鲁杰' });
    expect(signedInTrigger).toHaveClass('w-8', 'h-8', 'rounded-lg', 'border');
    const avatar = signedInTrigger.querySelector('.rounded-full') as HTMLElement;
    expect(avatar).toBeInTheDocument();
    expect(avatar).toHaveStyle({ width: '20px', height: '20px' });
    expect(avatar).toHaveTextContent('鲁');

    await user.click(signedInTrigger);
    expect(await screen.findByRole('dialog', { name: '账号菜单' })).toBeInTheDocument();
    expect(signedInTrigger).toHaveClass('border-[var(--line-strong)]', 'bg-[var(--paper-elevated)]', 'shadow-xs');
  });
});

describe('OrgEmblem', () => {
  it('derives deterministic monograms and palettes for mixed Latin, CJK, and fallback names', () => {
    expect(extractOrgMonogram('EENT 麻醉科', 'eentmzk')).toBe('EE');
    expect(extractOrgMonogram('核心团队', 'core')).toBe('核心');
    expect(extractOrgMonogram('A', 'a')).toBe('A');
    expect(extractOrgMonogram('   ', 'ops-team')).toBe('OP');
    expect(resolveOrgPalette('eentmzk').id).toBe('jade');
    expect(resolveOrgPalette('core-dev')).toEqual(resolveOrgPalette('core-dev'));
  });

  it('renders sm and md sizes with optional verified checkmark dot', () => {
    const { container: smContainer } = render(<OrgEmblem name="EENT 麻醉科" slug="eentmzk" size="sm" />);
    const smBadge = smContainer.querySelector('[data-org-emblem]') as HTMLElement;
    expect(smBadge).toHaveStyle({ width: '22px', height: '22px' });
    expect(smBadge).toHaveTextContent('EE');
    expect(smContainer.querySelector('[data-org-verified-dot]')).toBeNull();

    const { container: mdContainer } = render(<OrgEmblem name="核心团队" slug="core-dev" size="md" verified />);
    const mdBadge = mdContainer.querySelector('[data-org-emblem]') as HTMLElement;
    expect(mdBadge).toHaveStyle({ width: '42px', height: '42px' });
    expect(mdBadge).toHaveTextContent('核心');
    expect(mdContainer.querySelector('[data-org-verified-dot]')).toBeInTheDocument();
  });
});

describe('AvatarCropDialog', () => {
  it('computes rotation-aware cover scales and clamps pan offsets inside the crop circle', () => {
    expect(rotatedDimensions({ width: 400, height: 200 }, 0)).toEqual({ width: 400, height: 200 });
    expect(rotatedDimensions({ width: 400, height: 200 }, 90)).toEqual({ width: 200, height: 400 });
    expect(computeBaseScale({ width: 400, height: 200 }, 0, 200)).toBe(1);
    expect(clampCropOffset({ x: 500, y: 500 }, { width: 400, height: 200 }, 1, 0, 200)).toEqual({ x: 100, y: 0 });
    expect(clampCropOffset({ x: 500, y: -500 }, { width: 400, height: 200 }, 1, 90, 200)).toEqual({ x: 0, y: -100 });
  });

  it('supports zoom, 90° rotation, reset, and canvas export via onConfirm', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onRepick = vi.fn();

    const fakeCtx = {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'high',
      save: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: vi.fn(),
      restore: vi.fn(),
    };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation((cb) => {
        cb(new Blob(['fake-webp'], { type: 'image/webp' }));
      });

    render(
      <AvatarCropDialog
        imageSrc="data:image/png;base64,iVBORw0KGgo="
        onCancel={onCancel}
        onRepick={onRepick}
        onConfirm={onConfirm}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: '调整头像' });
    const viewportImg = dialog.querySelector('[data-avatar-crop-viewport] img') as HTMLImageElement;
    Object.defineProperty(viewportImg, 'naturalWidth', { value: 400, configurable: true });
    Object.defineProperty(viewportImg, 'naturalHeight', { value: 400, configurable: true });
    act(() => {
      viewportImg.dispatchEvent(new Event('load'));
    });

    expect(dialog.querySelector('[data-avatar-crop-zoom-value]')).toHaveTextContent('1.00×');
    await user.click(within(dialog).getByRole('button', { name: '放大' }));
    expect(dialog.querySelector('[data-avatar-crop-zoom-value]')).toHaveTextContent('1.15×');

    await user.click(within(dialog).getByRole('button', { name: '旋转 90°' }));
    await user.click(within(dialog).getByRole('button', { name: '重置' }));
    expect(dialog.querySelector('[data-avatar-crop-zoom-value]')).toHaveTextContent('1.00×');

    await user.click(within(dialog).getByRole('button', { name: '使用此头像' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(onConfirm.mock.calls[0][0]).toMatch(/^data:image\/webp;base64,/);

    getContextSpy.mockRestore();
    toBlobSpy.mockRestore();
  });
});
